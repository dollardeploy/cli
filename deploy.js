#!/usr/bin/env node

/**
 * DollarDeploy CLI (ddc)
 */

const fs = require("fs");
const path = require("path");
const http = require("http");
const crypto = require("crypto");
const readline = require("readline");
const { execFileSync, spawn } = require("child_process");
const { Readable } = require("stream");
const { pipeline } = require("stream/promises");
const packageJson = require("./package.json");

const DEFAULT_PROVIDER = "hetzner";
const DEFAULT_BASE_URL = "https://dollardeploy.com";
const DEFAULT_TIMEOUT = 600000; // 10 minutes
const AUTH_DIR = path.join(require("os").homedir(), ".dollardeploy");
const AUTH_FILE = path.join(AUTH_DIR, "auth");
const OAUTH_CLIENT_NAME = "DollarDeploy CLI";
const OAUTH_LOGIN_TIMEOUT = 5 * 60 * 1000; // 5 minutes
const REVOKED_TOKEN_MESSAGE = "Token is unknown or revoked. Run `ddc auth` to sign in again.";

const PROVIDER_DEFAULTS = {
  hetzner: {
    type: "cax11",
    region: "fsn1",
    image: "ubuntu-24.04"
  },
  datacrunch: {
    type: "CPU.4V.16G",
    region: "FIN-01",
    image: "ubuntu-24.04"
  },
  do: {
    type: "s-2vcpu-4gb",
    region: "fra1",
    image: "ubuntu-24-04"
  }
};

// User-facing provider aliases mapped to the identifier the API expects.
// "verda" is the current brand for the provider the API still calls "datacrunch".
const PROVIDER_ALIASES = {
  verda: "datacrunch"
};

/** The user-facing name of a provider the API returns, i.e. datacrunch -> verda */
const displayProvider = provider =>
  Object.keys(PROVIDER_ALIASES).find(alias => PROVIDER_ALIASES[alias] === provider) ??
  provider ??
  "";

const normalizeProvider = provider =>
  provider ? (PROVIDER_ALIASES[provider] ?? provider) : provider;

/** @type {typeof console & { verbose: (...args: any[]) => void }} */
const logger = {
  ...console,
  /* eslint-disable-next-line no-console */
  info: (...args) => console.error(...args),
  /* eslint-disable-next-line no-console */
  warn: (...args) => console.error(...args),
  /* eslint-disable-next-line no-console */
  error: (...args) => console.error(...args),
  verbose: (...args) => {
    if (process.env.NEXT_PUBLIC_LOG_VERBOSE === "1") {
      /* eslint-disable-next-line no-console */
      console.error(...args);
    }
  }
};

// ─── Output helpers (AI agent friendly) ──────────────────────────────────────

let jsonOutput = false;

const output = data => {
  if (jsonOutput) {
    logger.log(JSON.stringify(data, null, 2));
  } else if (Array.isArray(data)) {
    if (data.length === 0) {
      logger.info("No results.");
      return;
    }
    const keys = Object.keys(data[0]);
    const widths = keys.map(k =>
      Math.max(k.length, ...data.map(row => String(row[k] ?? "").length))
    );
    const header = keys.map((k, i) => k.padEnd(widths[i])).join("  ");
    const separator = widths.map(w => "-".repeat(w)).join("  ");
    logger.log(header);
    logger.log(separator);
    for (const row of data) {
      logger.log(keys.map((k, i) => String(row[k] ?? "").padEnd(widths[i])).join("  "));
    }
    logger.log("total: " + data.length);
  } else {
    for (const [key, value] of Object.entries(data)) {
      logger.log(`${key}: ${value}`);
    }
  }
};

// Render a value for plain-text (non-JSON) output. Arrays are comma-joined and
// objects (e.g. env, provision) become a compact `key=value` string instead of
// the useless `[object Object]`.
const formatFieldValue = value => {
  if (value === null || value === undefined) {
    return "";
  }
  if (Array.isArray(value)) {
    return value
      .map(item => (item && typeof item === "object" ? JSON.stringify(item) : String(item)))
      .join(", ");
  }
  if (typeof value === "object") {
    return Object.entries(value)
      .map(([k, v]) => `${k}=${v && typeof v === "object" ? JSON.stringify(v) : v}`)
      .join(", ");
  }
  return String(value);
};

// URL query string from the params that are set, values encoded
const toQuery = params =>
  Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null && v !== "")
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join("&");

const withQuery = (url, params) => {
  const query = toQuery(params);
  return query ? `${url}?${query}` : url;
};

// ─── Auth helpers ────────────────────────────────────────────────────────────

const readAuthFile = () => {
  try {
    if (!fs.existsSync(AUTH_FILE)) {
      return {};
    }
    return JSON.parse(fs.readFileSync(AUTH_FILE, "utf-8").trim());
  } catch {
    throw new Error(
      "Failed to read auth file. Run `ddc auth` to set it, use --api-key argument or DOLLARDEPLOY_API_KEY env var."
    );
  }
};

/**
 * API key and base URL from the environment or the stored auth file.
 * `source` tells where the key came from: only a key from the auth file is replaced on re-login.
 * @returns {{ apiKey?: string, baseUrl: string, source?: "env" | "file" }}
 */
const findAuth = baseUrl => {
  const stored = readAuthFile();
  const resolvedBaseUrl =
    baseUrl ?? stored.baseUrl ?? process.env.DOLLARDEPLOY_BASE_URL ?? DEFAULT_BASE_URL;

  // 1. Environment variable takes priority
  if (process.env.DOLLARDEPLOY_API_KEY) {
    return {
      apiKey: process.env.DOLLARDEPLOY_API_KEY,
      baseUrl: resolvedBaseUrl,
      source: "env"
    };
  }

  // 2. Stored auth file
  if (stored.apiKey) {
    return { apiKey: stored.apiKey, baseUrl: resolvedBaseUrl, source: "file" };
  }

  return { baseUrl: resolvedBaseUrl };
};

/**
 * Saves the API key and base URL to the auth file.
 * @param {string} apiKey
 * @param {string} [baseUrl]
 * @param {{ oauth?: boolean }} [options] oauth: the key was minted by `ddc auth` browser sign-in,
 *   so the next browser sign-in may revoke it. Pasted keys are never revoked.
 */
const updateAuth = (apiKey, baseUrl, { oauth = false } = {}) => {
  let existing = {};
  if (fs.existsSync(AUTH_FILE)) {
    existing = JSON.parse(fs.readFileSync(AUTH_FILE, "utf-8").trim());
  }
  fs.mkdirSync(AUTH_DIR, { recursive: true });
  fs.writeFileSync(
    AUTH_FILE,
    JSON.stringify({ ...existing, apiKey, baseUrl, oauth: oauth || undefined }, null, 2) +
      "\n",
    {
      mode: 0o600
    }
  );
};

// ─── Prompt helper ───────────────────────────────────────────────────────────

/**
 * Asks a question on stderr and reads one line from stdin.
 * @param {string} question
 * @param {AbortSignal} [signal] Stops waiting for the answer and rejects
 */
const prompt = (question, signal) =>
  new Promise((resolve, reject) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stderr
    });
    const handleAbort = () => {
      rl.close();
      reject(signal.reason);
    };
    // Ctrl+C at the prompt cancels it; without this readline only pauses stdin and a pending
    // sign-in keeps the process alive until its deadline
    rl.on("SIGINT", () => {
      rl.close();
      reject(new Error("Cancelled."));
    });
    if (signal?.aborted) {
      handleAbort();
      return;
    }
    if (signal) {
      signal.addEventListener("abort", handleAbort, { once: true });
    }
    rl.question(question, answer => {
      if (signal) {
        signal.removeEventListener("abort", handleAbort);
      }
      rl.close();
      resolve(answer.trim());
    });
  });

const confirm = async question => {
  if (process.stdin.isTTY) {
    const answer = await prompt(`${question} [y/N] `);
    return answer.toLowerCase() === "y" || answer.toLowerCase() === "yes";
  } else {
    throw new Error("Not interactive mode. Use --yes to skip confirmation.");
  }
};

// --- Browser login (OAuth authorization code + PKCE) ---

const fetchOAuthJson = async (url, init = {}) => {
  const response = await fetch(url, {
    ...init,
    headers: { "User-Agent": "DollarDeploy-CLI/" + packageJson.version, ...init.headers }
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(
      `Sign-in request failed (${url}: ${response.status}): ${body.error || body.message || response.statusText}`
    );
  }
  return body;
};

const isHttpUrl = value => {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
};

/**
 * Finds the OAuth endpoints from the protected resource and authorization server metadata
 * @param {string} baseUrl
 * @param {AbortSignal} [signal] Cancels the requests
 */
const discoverOAuth = async (baseUrl, signal) => {
  const resource = await fetchOAuthJson(
    new URL("/.well-known/oauth-protected-resource", baseUrl).toString(),
    { signal }
  );
  const issuer = resource.authorization_servers?.[0];
  if (!isHttpUrl(issuer)) {
    throw new Error(`${baseUrl} does not announce an OAuth authorization server.`);
  }

  const server = await fetchOAuthJson(
    new URL("/.well-known/oauth-authorization-server", issuer).toString(),
    { signal }
  );
  const endpoints = ["authorization_endpoint", "token_endpoint", "registration_endpoint"];
  const missing = endpoints.filter(name => !isHttpUrl(server[name]));
  if (missing.length > 0) {
    throw new Error(`OAuth server ${issuer} is missing ${missing.join(", ")}.`);
  }
  return server;
};

const randomToken = () => crypto.randomBytes(32).toString("base64url");

/** PKCE S256: the verifier stays here, the server only sees its SHA-256 */
const createPkce = () => {
  const verifier = randomToken();
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
};

/**
 * Authorization code from the URL the browser was redirected to.
 * Throws when the state is not ours, the user denied access or there is no code.
 */
const parseCallbackUrl = (input, expectedState) => {
  if (!URL.canParse(input)) {
    throw new Error("That is not a URL. Paste the full address from the browser.");
  }
  const params = new URL(input).searchParams;
  if (params.get("state") !== expectedState) {
    throw new Error("The sign-in response does not belong to this `ddc auth` run.");
  }
  const error = params.get("error");
  if (error === "access_denied") {
    throw new Error("Access was denied in the browser.");
  }
  if (error) {
    throw new Error(`Sign-in failed: ${error}`);
  }
  const code = params.get("code");
  if (!code) {
    throw new Error("The sign-in response has no authorization code.");
  }
  return code;
};

const callbackPage = (title, message) =>
  `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head>` +
  `<body><h1>${title}</h1><p>${message}</p></body></html>`;

/**
 * Local server on a random 127.0.0.1 port that receives the OAuth redirect.
 * Requests with someone else's state are answered and ignored.
 */
const startCallbackServer = state =>
  new Promise((resolve, reject) => {
    let handleCode;
    let handleError;
    const code = new Promise((resolveCode, rejectCode) => {
      handleCode = resolveCode;
      handleError = rejectCode;
    });
    // Callers may start waiting later, a denial before that is not an unhandled rejection
    code.catch(() => {});

    const server = http.createServer((req, res) => {
      const reply = (status, title, message) => {
        res.writeHead(status, {
          "Content-Type": "text/html; charset=utf-8",
          Connection: "close"
        });
        res.end(callbackPage(title, message));
      };

      // A malformed request path (like //%5B) must not crash the sign-in
      if (!URL.canParse(req.url ?? "/", "http://127.0.0.1")) {
        reply(400, "Bad request", "This page is not part of the DollarDeploy sign-in.");
        return;
      }
      const url = new URL(req.url ?? "/", "http://127.0.0.1");

      if (url.pathname !== "/callback") {
        reply(404, "Not found", "This page is not part of the DollarDeploy sign-in.");
        return;
      }
      if (url.searchParams.get("state") !== state) {
        reply(400, "Sign-in failed", "This sign-in link is not from the running ddc.");
        return;
      }

      try {
        handleCode(parseCallbackUrl(url.toString(), state));
        reply(
          200,
          "Signed in to DollarDeploy",
          "You can close this tab and return to the terminal."
        );
      } catch (error) {
        handleError(error);
        reply(400, "Sign-in failed", "Check the terminal for details.");
      }
    });

    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      resolve({
        redirectUri: `http://127.0.0.1:${server.address().port}/callback`,
        code,
        close: () => {
          server.close();
          server.closeAllConnections();
        }
      });
    });
  });

/** Opens the URL in the default browser, without a shell. A missing opener only logs a warning. */
const openBrowser = url => {
  const [command, args] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
        : ["xdg-open", [url]];
  const child = spawn(command, args, { detached: true, stdio: "ignore" });
  child.on("error", () => logger.warn("Could not open the browser, open the URL above."));
  child.unref();
};

/** Reads the redirected URL pasted by the user, for when the browser is on another machine */
const promptCallbackUrl = async (state, signal) => {
  const input = await prompt(
    "After approving, paste the URL your browser was redirected to (it may fail to load):\n> ",
    signal
  );
  return parseCallbackUrl(input, state);
};

/**
 * Paste the redirected URL instead of opening a browser: with --no-browser, or over SSH where the
 * browser runs on another machine and its redirect can't reach this machine's 127.0.0.1.
 * @param {Record<string, unknown>} flags
 * @param {NodeJS.ProcessEnv} [env]
 */
const isNoBrowserLogin = (flags, env = process.env) =>
  Boolean(flags["no-browser"] || env.SSH_CONNECTION || env.SSH_TTY);

/** Rejects with the signal's reason once it is aborted */
const rejectOnAbort = signal =>
  new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });

/**
 * Revokes the token an earlier browser sign-in saved, so signing in again leaves no unused key.
 * Only a token minted by browser sign-in for the same server is revoked, never a pasted API key.
 * Best effort: a failure only logs a warning.
 * @param {string | undefined} revocationEndpoint From the OAuth server metadata
 * @param {{ apiKey?: string, baseUrl?: string, oauth?: boolean }} previous Auth file before sign-in
 * @param {string} token The new token
 * @param {string} baseUrl
 * @returns {Promise<boolean>} Whether a revoke request was sent
 */
const revokePreviousToken = async (revocationEndpoint, previous, token, baseUrl) => {
  if (
    !isHttpUrl(revocationEndpoint) ||
    !previous.oauth ||
    !previous.apiKey ||
    previous.apiKey === token ||
    previous.baseUrl !== baseUrl
  ) {
    return false;
  }

  try {
    await fetchOAuthJson(revocationEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: previous.apiKey, token_type_hint: "access_token" }),
      signal: AbortSignal.timeout(10000)
    });
    logger.verbose("Revoked the token of the previous sign-in");
  } catch (error) {
    logger.warn(`Could not revoke the previous token: ${error.message}`);
  }
  return true;
};

/**
 * Signs in through the browser and saves the token to the auth file.
 * One deadline covers the whole sign-in: discovery, registration, approval and token exchange.
 * @param {string} baseUrl
 * @param {{ noBrowser?: boolean }} [options] noBrowser: print the URL and read the redirect from stdin
 * @returns {Promise<string>} The new access token
 */
const browserLogin = async (baseUrl, { noBrowser = false } = {}) => {
  const deadline = new AbortController();
  const timer = setTimeout(
    () =>
      deadline.abort(
        new Error("Sign-in timed out after 5 minutes. Run `ddc auth` to try again.")
      ),
    OAUTH_LOGIN_TIMEOUT
  );
  const { signal } = deadline;
  let callback;
  // Read before any async work: a concurrent sign-in may save its token meanwhile, and that one
  // must not be revoked
  const previous = readAuthFile();

  try {
    const oauth = await discoverOAuth(baseUrl, signal);
    const state = randomToken();
    const pkce = createPkce();
    callback = await startCallbackServer(state);

    const client = await fetchOAuthJson(oauth.registration_endpoint, {
      signal,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: OAUTH_CLIENT_NAME,
        redirect_uris: [callback.redirectUri]
      })
    });
    if (!client.client_id) {
      throw new Error("OAuth client registration returned no client_id.");
    }

    const authorizeUrl = new URL(oauth.authorization_endpoint);
    authorizeUrl.searchParams.set("client_id", client.client_id);
    authorizeUrl.searchParams.set("redirect_uri", callback.redirectUri);
    authorizeUrl.searchParams.set("code_challenge", pkce.challenge);
    authorizeUrl.searchParams.set("code_challenge_method", "S256");
    authorizeUrl.searchParams.set("state", state);

    logger.info(`Open this URL to sign in to DollarDeploy:\n\n  ${authorizeUrl}\n`);
    if (!noBrowser) {
      openBrowser(authorizeUrl.toString());
      logger.info("Waiting for you to approve access in the browser...");
    }

    const sources = [callback.code, rejectOnAbort(signal)];
    if (noBrowser) {
      sources.push(promptCallbackUrl(state, signal));
    }
    const code = await Promise.race(sources);

    const token = await fetchOAuthJson(oauth.token_endpoint, {
      signal,
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        code_verifier: pkce.verifier,
        redirect_uri: callback.redirectUri,
        client_id: client.client_id
      })
    });
    if (!token.access_token) {
      throw new Error("The token endpoint returned no access_token.");
    }

    updateAuth(token.access_token, baseUrl, { oauth: true });
    await revokePreviousToken(
      oauth.revocation_endpoint,
      previous,
      token.access_token,
      baseUrl
    );
    return token.access_token;
  } finally {
    clearTimeout(timer);
    // Stops a pending paste prompt once the browser callback won the race
    deadline.abort(new Error("Sign-in finished"));
    if (callback) {
      callback.close();
    }
  }
};

// ─── API client ──────────────────────────────────────────────────────────────

/** 401 with `WWW-Authenticate: Bearer error="invalid_token"`: the key is unknown or revoked */
const isInvalidTokenResponse = response =>
  response.status === 401 &&
  (response.headers.get("www-authenticate") ?? "").includes('error="invalid_token"');

/**
 * @param {{ apiKey?: string, baseUrl?: string }} auth
 * @param {{ onInvalidToken?: () => Promise<string> }} [options]
 *   onInvalidToken: called once when the key is unknown or revoked, resolves to a new key and the
 *   request is retried with it. Without it such requests fail with "run `ddc auth`".
 * @returns {Object} API client
 */
const createApiClient = (auth, { onInvalidToken } = {}) => {
  if (!auth.apiKey) {
    throw new Error(
      "API key is required. Run `ddc auth` to set it, or use --api-key or DOLLARDEPLOY_API_KEY."
    );
  }

  let apiKey = auth.apiKey;
  const baseUrl = auth.baseUrl ?? DEFAULT_BASE_URL;
  // Shared by concurrent requests, so a revoked key opens the browser only once
  let relogin;

  const headers = () => ({
    "Content-Type": "application/json",
    Authorization: `Bearer ${apiKey}`,
    "User-Agent": "DollarDeploy-CLI/" + packageJson.version
  });

  const apiError = (response, message) =>
    Object.assign(
      new Error(
        `API Error (${response.url}: ${response.status}): ${message || response.statusText}`
      ),
      {
        url: response.url,
        status: response.status,
        statusText: response.statusText
      }
    );

  const assertOk = async response => {
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      throw apiError(response, body?.message);
    }
    return response;
  };

  const handleResponse = async response => {
    await assertOk(response);
    if (response.status === 204) {
      return {};
    }
    try {
      return await response.json();
    } catch (error) {
      throw apiError(response, error.message);
    }
  };

  const send = async (method, url, body) => {
    logger.verbose(`${method} ${url}...`);
    const startTime = Date.now();
    const response = await fetch(new URL(url, baseUrl).toString(), {
      method,
      headers: headers(),
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    logger.verbose(
      `${method} ${url} (status: ${response.status}) in ${Date.now() - startTime}ms`
    );
    return response;
  };

  // Sends the request, signing in again and retrying once if the key is unknown or revoked
  const request = async (method, url, body) => {
    const response = await send(method, url, body);
    if (!isInvalidTokenResponse(response)) {
      return response;
    }
    if (!onInvalidToken) {
      throw Object.assign(new Error(REVOKED_TOKEN_MESSAGE), {
        url: response.url,
        status: 401
      });
    }
    relogin ??= onInvalidToken();
    apiKey = await relogin;
    return send(method, url, body);
  };

  const post = (url, body) => request("POST", url, body).then(handleResponse);
  const patch = (url, body) => request("PATCH", url, body).then(handleResponse);
  const del = url => request("DELETE", url).then(handleResponse);
  const get = url => request("GET", url).then(handleResponse);
  // GET returning the response itself, to stream the body
  const download = url => request("GET", url).then(assertOk);

  return {
    baseUrl,
    createHost: name => post("/api/host/create", { name }),
    getHost: id => get(`/api/host/${id}`),
    listHosts: status => get(`/api/host${status ? `?status=${status}` : ""}`),
    updateHost: (id, data) => patch(`/api/host/${id}`, data),
    deleteHost: id => del(`/api/host/${id}`),
    getProvision: hostId =>
      get(`/api/host/${hostId}/provision`).catch(err => {
        if (err.status === 404) {
          return undefined;
        }
        throw err;
      }),
    saveProvision: (hostId, data) => patch(`/api/host/${hostId}/provision`, data),
    provisionHost: hostId => post(`/api/host/${hostId}/provision`),
    getProviderConfig: (provider, filters = {}) =>
      get(withQuery(`/api/provider/${provider}`, filters)),
    testConnection: hostId => post(`/api/host/${hostId}/test`),
    prepareHost: hostId => post(`/api/host/${hostId}/prepare`),
    inspectHost: (hostId, body) =>
      post(`/api/host/${encodeURIComponent(hostId)}/inspect`, body),
    getInspection: (hostId, inspectionId) =>
      get(withQuery(`/api/host/${encodeURIComponent(hostId)}/inspect`, { inspectionId })),
    listInspections: (hostId, limit) =>
      get(withQuery(`/api/host/${encodeURIComponent(hostId)}/inspect/list`, { limit })),
    downloadInspection: (hostId, inspectionId) =>
      download(
        withQuery(`/api/host/${encodeURIComponent(hostId)}/inspect/download`, { inspectionId })
      ),
    createService: (hostId, type) => post(`/api/host/${hostId}/service/create`, { type }),
    listServices: hostId => get(`/api/host/${hostId}/service`),
    getService: (hostId, serviceId) => get(`/api/host/${hostId}/service/${serviceId}`),
    deleteService: (hostId, serviceId) => del(`/api/host/${hostId}/service/${serviceId}`),
    startProvision: hostId => post(`/api/host/${hostId}/provision`),
    deprovisionHost: (hostId, deleteHost = true) =>
      post(`/api/host/${hostId}/deprovision`, { deleteHost }),
    getTask: id => get(`/api/task/${id}`),
    listTasks: status => get(`/api/task${status ? `?status=${status}` : ""}`),
    cancelTask: id => post(`/api/task/${id}/cancel`),
    getTaskJournal: id => get(`/api/journal/latest?taskId=${id}`),
    getLogs: params => get(withQuery("/api/journal/latest", params)),
    getTemplates: () => get("/api/template"),
    getTemplate: id => get(`/api/template/${id}`),
    launchTemplate: args => post("/api/task/launch", args),
    getApp: id => get(`/api/app/${id}`),
    getUser: () => get("/api/user"),
    listApps: () => get("/api/app"),
    createApp: args => post("/api/app/create", args),
    suggestApp: app => post("/api/app/suggest", app),
    updateApp: (id, data) => patch(`/api/app/${id}`, data),
    buildApp: (id, options = {}) => post(`/api/app/${id}/build`, options),
    deployApp: (id, options = {}) => post(`/api/app/${id}/deploy`, options),
    deleteApp: id => del(`/api/app/${id}`),
    removeApp: (id, options = { deleteApp: false }) => post(`/api/app/${id}/remove`, options),
    getAppHealth: (id, skipCache) =>
      get(withQuery(`/api/app/${encodeURIComponent(id)}/health`, { skipCache })),
    listAppBuilds: id => get(`/api/app/${encodeURIComponent(id)}/builds`),
    updateAppEnv: (id, data) => patch(`/api/app/${encodeURIComponent(id)}/env`, data),
    scanApp: (id, skipCache) =>
      post(withQuery(`/api/app/${encodeURIComponent(id)}/scan`, { skipCache })),
    getAppScan: id => get(`/api/app/${encodeURIComponent(id)}/scan`),
    downloadAppScanReport: (id, scanId) =>
      download(withQuery(`/api/app/${encodeURIComponent(id)}/scan/report`, { scanId })),
    writeAppPatch: (id, data) => post(`/api/app/${encodeURIComponent(id)}/patch`, data),
    listAppFiles: id => get(`/api/app/${encodeURIComponent(id)}/file`),
    startAgentRun: data => post("/api/ai/agent", data),
    listAgentRuns: query => get(withQuery("/api/ai/agent", query)),
    getAgentRun: id => get(`/api/ai/agent/${encodeURIComponent(id)}`),
    respondAgentApproval: (id, data) =>
      post(`/api/ai/agent/${encodeURIComponent(id)}/approval`, data),
    abortAgentRun: id => post(`/api/ai/agent/${encodeURIComponent(id)}/abort`),
    deleteAppFile: (id, fileId) =>
      del(`/api/app/${encodeURIComponent(id)}/file/${encodeURIComponent(fileId)}`),
    createChangeRequest: (id, data) =>
      post(`/api/app/${encodeURIComponent(id)}/change-request`, data),
    backupApp: id => post(`/api/app/${encodeURIComponent(id)}/backup`),
    backupHost: id => post(`/api/host/${encodeURIComponent(id)}/backup`),
    listBackups: status => get(withQuery("/api/backup", { status })),
    getBackup: id => get(`/api/backup/${encodeURIComponent(id)}`),
    downloadBackup: id => download(`/api/backup/${encodeURIComponent(id)}/download`),
    listSshKeys: () => get("/api/settings/privateKey"),
    createSshKey: data => post("/api/settings/privateKey/create", data),
    deleteSshKey: id => del(`/api/settings/privateKey/${id}`),
    listCrons: query => get(`/api/cron${query ? "?" + query : ""}`),
    getCron: id => get(`/api/cron/${id}`),
    createCron: data => post("/api/cron", data),
    updateCron: (id, data) => patch(`/api/cron/${id}`, data),
    deleteCron: id => del(`/api/cron/${id}`),
    runCron: id => post(`/api/cron/${id}/run`, {}),
    listCronRuns: (cronId, limit = 10) =>
      get(`/api/cron/${encodeURIComponent(cronId)}/runs?limit=${limit}`)
  };
};

// ─── Utility functions ───────────────────────────────────────────────────────

const shorten = (text, maxLength = 90) => {
  if (!text) {
    return "";
  }
  if (text.length <= maxLength) {
    return text;
  }
  return text.slice(0, maxLength - 3) + "...";
};

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const waitForTask = async (api, taskId, timeout = DEFAULT_TIMEOUT) => {
  const startTime = Date.now();
  const pollInterval = 2000;
  logger.verbose(`Waiting for task ${taskId}...`);

  while (Date.now() - startTime < timeout) {
    const task = await api.getTask(taskId);
    const journal = await api.getTaskJournal(taskId);

    const message = shorten(journal.logs[0]?.message?.trim());
    if (message) {
      logger.info(`Task (${task.type}) ${task.status}: ${message}`);
    } else {
      logger.info(`Task (${task.type}) ${task.status}`);
    }

    if (task.status === "completed") {
      if (task.nextTaskId) {
        return await waitForTask(api, task.nextTaskId, timeout);
      }
      return task;
    }

    if (task.status === "error" || task.status === "cancelled") {
      throw new Error(
        `Task ${taskId} failed: ${task.status} (${shorten(journal.logs[0]?.message?.trim() ?? "No message")})`
      );
    }

    await sleep(pollInterval);
  }

  throw new Error(`Task ${taskId} timed out after ${timeout}ms`);
};

/**
 * Waits until the app answers the deploy health check, probed by DollarDeploy (not from this
 * machine), so the accepted status codes and the health path match the deploy check.
 * @returns {Promise<{ ok: boolean, skipped?: boolean, status?: number, message?: string }>}
 */
const waitForAppHealth = async (api, appId, maxAttempts = 20, retryDelay = 2000) => {
  let health;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    health = await api.getAppHealth(appId, true);
    if (health.ok || health.skipped) {
      return health;
    }
    logger.verbose(
      `Attempt ${attempt}/${maxAttempts}: ${health.status ?? ""} ${health.message ?? ""}`
    );
    if (attempt < maxAttempts) {
      await sleep(retryDelay);
    }
  }
  return health;
};

// Verify the deployed app answers, but never fail the deploy over it: the app is already
// deployed, so a slow first boot shouldn't report an error.
const verifyDeployedUrl = async (api, appId, appUrl) => {
  logger.info(`Checking ${appUrl}...`);
  try {
    const health = await waitForAppHealth(api, appId);
    if (health.ok) {
      logger.info(`Deployed: ${appUrl}`);
    } else if (health.skipped) {
      logger.info(`Deployed: ${appUrl} (health check skipped: ${health.message ?? "n/a"})`);
    } else {
      logger.warn(
        `Deployed, but ${appUrl} is not healthy yet: ${health.status ?? ""} ${health.message ?? ""}`.trim()
      );
    }
  } catch (error) {
    logger.warn(`Deployed, but the health check of ${appUrl} failed: ${error.message}`);
  }
};

// ─── Local folder detection (git + env files) ────────────────────────────────

// Run a git command in `dir` and return trimmed stdout, or "" on any failure
// (not a repo, git missing, no remote). git errors are swallowed on purpose so
// detection degrades gracefully into a clear CLI message.
const runGit = (dir, args) => {
  try {
    return execFileSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"]
    }).trim();
  } catch {
    return "";
  }
};

// Normalize any git remote URL to a plain https GitHub-style URL:
//   git@github.com:org/repo.git       -> https://github.com/org/repo
//   ssh://git@github.com/org/repo.git -> https://github.com/org/repo
//   https://user:token@github.com/... -> https://github.com/...
const normalizeRepoUrl = raw => {
  if (!raw) {
    return undefined;
  }
  let url = raw.trim();
  const scpMatch = url.match(/^git@([^:]+):(.+)$/);
  if (scpMatch) {
    url = `https://${scpMatch[1]}/${scpMatch[2]}`;
  }
  url = url.replace(/^ssh:\/\/git@/, "https://").replace(/^git\+https:\/\//, "https://");
  url = url.replace(/^(https?:\/\/)[^@/]+@/, "$1");
  url = url.replace(/\/+$/, "").replace(/\.git$/, "");
  return url;
};

// True when both URLs point to the same repository, ignoring the differences
// normalizeRepoUrl removes (trailing slash, .git, ssh form) and letter case.
const isSameRepo = (a, b) =>
  !!a && !!b && normalizeRepoUrl(a).toLowerCase() === normalizeRepoUrl(b).toLowerCase();

// Pick an app name not used by any existing app: name, name2, name3, ...
const findAvailableAppName = (name, apps) => {
  const taken = new Set(apps.map(app => app.name));
  let candidate = name;
  let index = 1;
  while (taken.has(candidate)) {
    index++;
    candidate = name + index;
  }
  return candidate;
};

// Detect the git repository in `dir`: normalized remote URL, current branch,
// list of uncommitted changes, and count of commits not pushed upstream.
// Returns null when `dir` is not inside a git work tree.
const getGitInfo = dir => {
  if (runGit(dir, ["rev-parse", "--is-inside-work-tree"]) !== "true") {
    return null;
  }

  const branch = runGit(dir, ["rev-parse", "--abbrev-ref", "HEAD"]) || undefined;

  let rawUrl = runGit(dir, ["remote", "get-url", "origin"]);
  if (!rawUrl) {
    const firstRemote = runGit(dir, ["remote"]).split("\n").filter(Boolean)[0];
    if (firstRemote) {
      rawUrl = runGit(dir, ["remote", "get-url", firstRemote]);
    }
  }

  const status = runGit(dir, ["status", "--porcelain"]);
  const dirty = status ? status.split("\n").filter(Boolean) : [];

  const aheadRaw = runGit(dir, ["rev-list", "--count", "@{u}..HEAD"]);
  const ahead = /^\d+$/.test(aheadRaw) ? parseInt(aheadRaw, 10) : 0;

  return { repoUrl: normalizeRepoUrl(rawUrl), branch, dirty, ahead };
};

// Parse KEY=VALUE lines from a .env file body. Ignores blanks and comments,
// tolerates a leading `export `, and strips matching surrounding quotes.
const parseEnvFile = content => {
  const env = {};
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    const body = trimmed.startsWith("export ") ? trimmed.slice(7).trim() : trimmed;
    const eqIndex = body.indexOf("=");
    if (eqIndex === -1) {
      continue;
    }
    const key = body.slice(0, eqIndex).trim();
    if (!key) {
      continue;
    }
    let value = body.slice(eqIndex + 1).trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    env[key] = value;
  }
  return env;
};

// Real env files are read in priority order (first match wins per key). Keys
// present only in .env.example (or empty everywhere) become placeholders the
// user must fill at dollardeploy.com.
const LOCAL_ENV_FILES = [
  ".env.production",
  ".env.prod",
  ".env.production.local",
  ".env.local"
];

const readLocalEnv = dir => {
  const values = {};
  const sources = {};

  for (const file of LOCAL_ENV_FILES) {
    const full = path.join(dir, file);
    if (!fs.existsSync(full)) {
      continue;
    }
    const parsed = parseEnvFile(fs.readFileSync(full, "utf8"));
    for (const [key, value] of Object.entries(parsed)) {
      if (value === "" || values[key] !== undefined) {
        continue;
      }
      values[key] = value;
      sources[key] = file;
    }
  }

  const placeholders = [];
  const examplePath = path.join(dir, ".env.example");
  if (fs.existsSync(examplePath)) {
    const example = parseEnvFile(fs.readFileSync(examplePath, "utf8"));
    for (const key of Object.keys(example)) {
      if (values[key] === undefined) {
        placeholders.push(key);
      }
    }
  }

  return { values, sources, placeholders };
};

// Max number of env var names to list in the overview before summarizing the
// rest as "+ N more". Values are never printed (they may be secrets).
const MAX_ENV_PREVIEW = 5;

// Render a compact, capped list of names, e.g. "A, B, C, D, E + 3 more".
const formatNameList = names => {
  if (names.length <= MAX_ENV_PREVIEW) {
    return names.join(", ");
  }
  const shown = names.slice(0, MAX_ENV_PREVIEW).join(", ");
  return `${shown} + ${names.length - MAX_ENV_PREVIEW} more`;
};

// Read-only preview of which host a local deploy will target, for the overview.
const resolveHostLabel = async (api, hostId, flags) => {
  if (hostId) {
    const host = await api.getHost(hostId).catch(() => null);
    return host ? host.name || host.id : hostId;
  }
  if (flags["create-host"]) {
    const provider = normalizeProvider(flags.provider) || DEFAULT_PROVIDER;
    return `new ${provider} host (will be provisioned)`;
  }
  const activeHosts = (await api.listHosts("active")).filter(h => h.status === "active");
  if (activeHosts.length === 1) {
    return `${activeHosts[0].name || activeHosts[0].id} (only active host)`;
  }
  if (activeHosts.length > 1) {
    return "multiple active hosts - pick one with --hostId <id>";
  }
  return "none - an app entry will be created, select a server at dollardeploy.com";
};

// Print the "what will be deployed" summary shown before a local-folder deploy.
const printDeployOverview = ({
  repoUrl,
  branch,
  dirty,
  ahead,
  hostLabel,
  values,
  cliEnv,
  placeholders,
  appExisted,
  canRedeploy
}) => {
  logger.info("");
  logger.info("Deploy overview");
  logger.info(`  Repository:  ${repoUrl}`);
  if (branch) {
    logger.info(`  Branch:      ${branch}`);
  }
  logger.info(`  Target host: ${hostLabel}`);

  if (dirty.length > 0) {
    logger.warn(
      `  Warning: ${dirty.length} uncommitted change(s) - the deploy builds from the remote, so uncommitted edits will not ship until committed and pushed.`
    );
  }
  if (ahead > 0) {
    logger.warn(
      `  Warning: ${ahead} commit(s) not pushed to the remote - they will not be included in this deploy.`
    );
  }

  // When the app already exists, its configuration is left untouched - a local
  // deploy only triggers a new build+deploy, so do not list env we won't apply.
  if (appExisted) {
    logger.info("  App already exists - its settings and env will not be changed.");
    if (canRedeploy) {
      logger.info("  This will trigger a redeploy of the existing app.");
    }
    logger.info("");
    return;
  }

  const envKeys = Array.from(new Set([...Object.keys(values), ...Object.keys(cliEnv)])).sort();
  if (envKeys.length > 0) {
    logger.info(
      `  Environment variables (${envKeys.length}, values hidden): ${formatNameList(envKeys)}`
    );
  }

  if (placeholders.length > 0) {
    logger.info(
      `  Needs a value at dollardeploy.com (from .env.example): ${formatNameList(placeholders)}`
    );
  }
  logger.info("");
};

// ─── Argument parser ─────────────────────────────────────────────────────────

/** Switches that never take a value, so `--no-browser <id>` keeps <id> as a positional argument */
const BOOLEAN_FLAGS = [
  "no-browser",
  "paste",
  "fresh",
  "wait",
  "force",
  "yes",
  "keep",
  "follow"
];
/** Flags that may repeat, e.g. `--env A=1 --env B=2` */
const MULTI_VALUE_FLAGS = ["env", "delete"];

const parseArgs = argv => {
  const positional = [];
  const flags = {};

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith("--") && !BOOLEAN_FLAGS.includes(key)) {
        if (flags[key] !== undefined && MULTI_VALUE_FLAGS.includes(key)) {
          // Repeated --env and --delete flags collect all their values
          if (!Array.isArray(flags[key])) {
            flags[key] = [flags[key]];
          }
          flags[key].push(next);
        } else {
          flags[key] = next;
        }
        i++;
      } else {
        flags[key] = true;
      }
    } else if (arg.startsWith("-") && arg.length === 2) {
      const shortMap = { v: "verbose", j: "json", h: "help", V: "version", f: "follow" };
      const mapped = shortMap[arg[1]];
      if (mapped) {
        flags[mapped] = true;
      }
    } else {
      positional.push(arg);
    }
  }

  return { positional, flags };
};

// ─── Commands ────────────────────────────────────────────────────────────────

const cmdAuth = async (_api, _positional, flags) => {
  const apiKey = flags["api-key"] || flags.apiKey;
  const baseUrl = flags["base-url"] || flags.baseUrl;

  if (flags.help) {
    logger.info(
      "ddc auth [--no-browser | --paste | --api-key <key>] [--base-url <url>]\n" +
        "  (default)          Sign in with the browser, the token is saved to ~/.dollardeploy/auth\n" +
        "  --no-browser       Print the URL, approve in any browser, paste the redirected URL\n" +
        "                     (the default over SSH)\n" +
        "  --paste            Paste an API key created in Settings -> API Keys\n" +
        "  --api-key <key>    Save the given API key"
    );
    process.exit(0);
  }

  if (apiKey) {
    updateAuth(apiKey, baseUrl);
    logger.info("API key saved to ~/.dollardeploy/auth");
    return;
  }

  // A key piped into `ddc auth` (`echo $KEY | ddc auth`) is saved, as before browser sign-in
  const isPipedKey = !process.stdin.isTTY && !flags["no-browser"];
  if (flags.paste || isPipedKey) {
    const key = await prompt("Enter your DollarDeploy API key: ");
    if (!key) {
      logger.error("No API key provided. Aborting.");
      process.exit(1);
    }
    if (URL.canParse(key)) {
      logger.error(
        "That is a URL, not an API key. To sign in with the browser, run `ddc auth --no-browser` in a terminal."
      );
      process.exit(1);
    }

    updateAuth(key, baseUrl);
    logger.info("API key saved to ~/.dollardeploy/auth");
    return;
  }

  await browserLogin(findAuth(baseUrl).baseUrl, { noBrowser: isNoBrowserLogin(flags) });
  logger.info("Signed in. Token saved to ~/.dollardeploy/auth");
  if (process.env.DOLLARDEPLOY_API_KEY) {
    logger.warn("DOLLARDEPLOY_API_KEY is set and is used instead of the saved token.");
  }
};

const cmdHostList = async (api, _positional, flags) => {
  const status = flags.status || undefined;
  const hosts = await api.listHosts(status);

  if (jsonOutput || flags.all) {
    output(hosts);
    return;
  }

  const rows = hosts.map(h => ({
    id: h.id,
    name: h.name || "",
    status: h.status ?? "draft",
    provider: displayProvider(h.provider),
    ip: h.ipAddress || "",
    apps: h.apps?.length ?? 0,
    createdAt: h.createdAt
  }));

  output(rows);
};

const cmdHostGet = async (api, positional, flags) => {
  const hostId = positional[0] || flags.hostId;
  const help = flags.help;

  if (!hostId || help) {
    logger.info("ddc host get <host-id> [--all]");
    process.exit(hostId ? 0 : 1);
  }

  const host = await api.getHost(hostId);
  const provision = await api.getProvision(hostId);

  if (jsonOutput || flags.all) {
    output({ ...host, provision });
    return;
  }

  // Plain text: show all host fields except noisy objects, plus formatted provision.
  const excluded = new Set(["health", "apps", "project"]);
  const row = {};
  for (const [key, value] of Object.entries(host)) {
    if (excluded.has(key)) {
      continue;
    }
    row[key] = formatFieldValue(value);
  }
  row.provision = provision ? formatFieldValue(provision) : "";
  output(row);
};

const cmdAppList = async (api, _positional, flags) => {
  const help = flags.help;

  if (help) {
    logger.info("ddc app list [--fields <fields>|--all]");
    process.exit(0);
  }

  const apps = await api.listApps();

  if (jsonOutput || flags.all) {
    output(apps);
    return;
  }

  const fields = flags.fields?.split(",") || [
    "id",
    "name",
    "status",
    "repositoryUrl",
    "hostname"
  ];

  const rows = apps.map(a =>
    Object.fromEntries(
      fields.map(f => [f, f === "hostname" && a[f] ? "https://" + a[f] : a[f]])
    )
  );

  output(rows);
};

const cmdAppGet = async (api, positional, flags) => {
  const appId = positional[0] || flags.appId;
  const help = flags.help;

  if (!appId || help) {
    logger.info("ddc app get <app-id> [--fields <fields>|--all]");
    process.exit(appId ? 0 : 1);
  }

  const app = await api.getApp(appId);

  if (jsonOutput || flags.all) {
    output(app);
    return;
  }

  if (flags.fields) {
    const fields = flags.fields.split(",");
    output(
      Object.fromEntries(
        fields.map(f => [f, f === "hostname" && app[f] ? "https://" + app[f] : (app[f] ?? "")])
      )
    );
    return;
  }

  // Plain text: show all app fields except noisy objects (host, project).
  const excluded = new Set(["host", "project"]);
  const row = {};
  for (const [key, value] of Object.entries(app)) {
    if (excluded.has(key)) {
      continue;
    }
    row[key] = key === "hostname" && value ? "https://" + value : formatFieldValue(value);
  }
  output(row);
};

const cmdSshList = async (api, _positional, flags) => {
  const sshKeys = await api.listSshKeys();
  const name = flags.name;
  const help = flags.help;

  if (help) {
    logger.info("ddc ssh list [--name <name>]");
    process.exit(1);
  }

  const rows = sshKeys
    .filter(k => (name ? k.name === name : true))
    .map(k => ({
      id: k.id,
      name: k.name || "",
      createdAt: k.createdAt,
      fingerprint: k.fingerprint
    }));

  output(rows);
};

const cmdHostCreate = async (api, _positional, flags) => {
  const name = flags.name || undefined;
  const provider = normalizeProvider(flags.provider);
  const providerType = flags.type || PROVIDER_DEFAULTS[provider]?.type;
  const providerRegion = flags.region || PROVIDER_DEFAULTS[provider]?.region;
  const image = flags.image || PROVIDER_DEFAULTS[provider]?.image;
  const timeout = parseInt(flags.timeout) || DEFAULT_TIMEOUT;
  const services = flags.services?.split(",") || ["docker"];
  const skipPrepare = flags["skip-prepare"] === true;

  logger.info("Creating host...");
  const host = await api.createHost(name);
  logger.info(`Host created: ${host.id} (${host.name})`);

  if (provider) {
    if (!providerType || !providerRegion || !image) {
      throw new Error(
        `Incomplete config for ${provider}: type=${providerType}, region=${providerRegion}, image=${image}`
      );
    }

    logger.info(`Provisioning ${provider} (${providerType} in ${providerRegion})...`);
    await api.saveProvision(host.id, {
      provider,
      providerType,
      providerRegion,
      image
    });

    const provisionTask = await api.startProvision(host.id);
    await waitForTask(api, provisionTask.id, timeout);
    logger.info("Instance provisioned.");

    const updatedHost = await api.getHost(host.id);
    if (updatedHost.status !== "active") {
      throw new Error(`Host is not active. Status: ${updatedHost.status}`);
    }

    if (!skipPrepare) {
      await api.updateHost(host.id, { swap: 4096 });

      logger.info("Testing connection...");
      await api.testConnection(host.id).then(task => waitForTask(api, task.id, timeout));

      for (const type of services) {
        const existingServices = await api.listServices(host.id);
        if (!existingServices?.find(s => s.type === type)) {
          logger.info(`Installing ${type}...`);
          await api.createService(host.id, type);
        }
      }

      logger.info("Preparing host...");
      await api.prepareHost(host.id).then(task => waitForTask(api, task.id, timeout));
    }
  }

  logger.info("Host ready.");

  const finalHost = await api.getHost(host.id);
  const provision = await api.getProvision(host.id);
  output({
    id: finalHost.id,
    name: finalHost.name,
    status: finalHost.status ?? "draft",
    ip: finalHost.ipAddress || "<not assigned>",
    provision: provision?.provider
  });
};

const cmdHostDestroy = async (api, positional, flags) => {
  const hostId = positional[0] || flags.hostId;
  if (!hostId) {
    logger.error("ddc host destroy <host-id>");
    process.exit(1);
  }

  const timeout = parseInt(flags.timeout) || DEFAULT_TIMEOUT;
  const host = await api.getHost(hostId);

  if (!flags.yes && !flags.force) {
    const ok = await confirm(
      `This will deprovision and permanently delete host "${host.name || host.id}" (${host.ipAddress || "no IP"}).\nContinue?`
    );
    if (!ok) {
      logger.info("Aborted.");
      return;
    }
  }

  // Remove all apps on the host first
  if (host.apps?.length > 0) {
    for (const app of host.apps) {
      logger.info(`Removing app ${app.name || app.id}...`);
      const removeTask = await api.removeApp(app.id, { deleteApp: true });
      await waitForTask(api, removeTask.id, timeout);
    }
  }

  logger.info("Deprovisioning host...");
  const deprovisionTask = await api.deprovisionHost(hostId);
  await waitForTask(api, deprovisionTask.id, timeout);
  logger.info(`Host ${hostId} destroyed.`);
};

const cmdHostRemove = async (api, positional, flags) => {
  const hostId = positional[0] || flags.hostId;
  if (!hostId) {
    logger.error("ddc host remove <host-id>");
    process.exit(1);
  }

  const host = await api.getHost(hostId);

  if (!flags.yes && !flags.force) {
    const ok = await confirm(
      `This will remove host "${host.name || host.id}" from DollarDeploy\nThe server instance will NOT be deprovisioned.\nContinue?`
    );
    if (!ok) {
      logger.info("Aborted.");
      return;
    }
  }

  await api.deleteHost(hostId);
  logger.info(`Host ${hostId} removed from DollarDeploy.`);
};

const splitList = value =>
  typeof value === "string"
    ? value
        .split(",")
        .map(item => item.trim())
        .filter(Boolean)
    : [];

const collectHostPayload = flags => {
  const payload = {};
  const fieldMap = {
    name: "name",
    description: "description",
    ip: "ipAddress",
    username: "username",
    sshKeyId: "privateKeyId",
    projectId: "projectId",
    backupSchedule: "backupSchedule"
  };

  for (const [flag, field] of Object.entries(fieldMap)) {
    if (flags[flag] !== undefined && flags[flag] !== true) {
      payload[field] = flags[flag];
    }
  }

  if (flags.swap !== undefined && flags.swap !== true) {
    const swap = parseInt(flags.swap, 10);
    if (Number.isNaN(swap) || swap < 0) {
      throw new Error(`Invalid --swap value: "${flags.swap}". Expected size in MB, e.g. 4096`);
    }
    payload.swap = swap;
  }

  if (flags.hostnames !== undefined && flags.hostnames !== true) {
    payload.hostnames = splitList(flags.hostnames);
  }

  const env = extractEnvFlags(flags);
  if (Object.keys(env).length > 0) {
    payload.env = env;
  }

  return payload;
};

const HOST_UPDATE_USAGE =
  "ddc host update <host-id> [--name <name>] [--description <text>] [--ip <ip>] [--username <user>] " +
  "[--sshKeyId <id>] [--swap <mb>] [--projectId <id>] [--backupSchedule <cron>] " +
  "[--hostnames <a,b>] [--add-hostname <a,b>] [--remove-hostname <a,b>] [--env NAME=VALUE ...]";

const cmdHostUpdate = async (api, positional, flags) => {
  const hostId = positional[0] || flags.hostId;

  if (!hostId || flags.help) {
    logger.info(HOST_UPDATE_USAGE);
    process.exit(hostId ? 0 : 1);
  }

  const payload = collectHostPayload(flags);
  const addHostnames = splitList(flags["add-hostname"]);
  const removeHostnames = splitList(flags["remove-hostname"]);
  const changesHostnames = addHostnames.length > 0 || removeHostnames.length > 0;

  // Env and hostnames are replaced as a whole by the API, so merge with the current host
  if (payload.env || changesHostnames) {
    const existing = await api.getHost(hostId);

    if (payload.env) {
      payload.env = { ...(existing.env ?? {}), ...payload.env };
    }

    if (changesHostnames) {
      const current = payload.hostnames ?? existing.hostnames ?? [];
      payload.hostnames = Array.from(new Set([...current, ...addHostnames])).filter(
        hostname => !removeHostnames.includes(hostname)
      );
    }
  }

  if (Object.keys(payload).length === 0) {
    throw new Error(`No fields to update.\n${HOST_UPDATE_USAGE}`);
  }

  logger.info(`Updating host ${hostId}...`);
  const host = await api.updateHost(hostId, payload);
  logger.info(`Host updated: ${host.id}`);

  output({
    id: host.id,
    name: host.name,
    status: host.status ?? "draft",
    ip: host.ipAddress || "",
    hostnames: jsonOutput ? host.hostnames : (host.hostnames ?? []).join(", "),
    projectId: host.projectId || "",
    swap: host.swap ?? ""
  });
};

const cmdUser = async api => {
  const user = await api.getUser();
  const roles = user.roles ?? [];
  output({
    id: user.id,
    name: user.name,
    email: user.email,
    tenantId: user.tenantId,
    roles: jsonOutput ? roles : roles.join(", ")
  });
};

const cmdHostPrepare = async (api, positional, flags) => {
  const timeout = parseInt(flags.timeout) || DEFAULT_TIMEOUT;
  const hostId = positional[0] || flags.hostId;
  if (!hostId) {
    logger.error("ddc host prepare <host-id>");
    process.exit(1);
  }

  await api.getHost(hostId);
  const task = await api.prepareHost(hostId);
  logger.info(`Host ${hostId} prepare task started.`);
  await waitForTask(api, task.id, timeout);
  logger.info(`Host ${hostId} prepared.`);
  const host = await api.getHost(hostId);
  output({ id: host.id, name: host.name, status: host.status });
};

const cmdAppDeploy = async (api, _positional, flags) => {
  const timeout = parseInt(flags.timeout) || DEFAULT_TIMEOUT;
  let url = flags.url;
  const templateId = flags.template || flags.templateId;
  const help = flags.help;
  let appId = flags.appId;
  let hostId = flags.hostId;

  if (help) {
    logger.info(
      "ddc app deploy [--url <github-url> | --template <id> | --appId <id>] [--hostId <id>] [--env NAME=VALUE ...]\n" +
        "  With no --url/--template/--appId, deploys the git repo in the current folder\n" +
        "  (detects the remote URL, reads .env.production/.env.prod/.env.local and\n" +
        "  .env.example placeholders, shows a confirmation overview, then deploys).\n" +
        "  --path <dir>  deploy a different folder   --yes  skip the confirmation prompt"
    );
    process.exit(0);
  }

  // ─── Local-folder-aware deploy ─────────────────────────────────────────────
  // With no --url/--template/--appId, detect the git repo in the current folder
  // (Vercel-style): read the remote URL, branch, dirty state and local env files.
  let localEnv = {};
  let localPlaceholders = [];
  let sourceBranch = flags.sourceBranch;
  let gitInfo = null;
  let fromLocal = false;
  let appExisted = false;

  if (!url && !templateId && !appId) {
    const projectDir = flags.path || process.cwd();
    gitInfo = getGitInfo(projectDir);
    if (!gitInfo || !gitInfo.repoUrl) {
      logger.error(
        `ddc app deploy: no git repository with a remote found in ${projectDir}.\n` +
          "Run this inside a git repo, or pass --url <github-url>, --template <id>, or --appId <id>."
      );
      process.exit(1);
    }
    fromLocal = true;
    url = gitInfo.repoUrl;
    if (!sourceBranch) {
      sourceBranch = gitInfo.branch;
    }
    const local = readLocalEnv(projectDir);
    localEnv = local.values;
    localPlaceholders = local.placeholders;
  }

  // Derive a default app name from the repo URL when none was provided.
  const repoName = url ? normalizeRepoUrl(url).split("/").pop() : undefined;
  let appName = flags.name || templateId || repoName;

  // Resolve an existing app by repository URL so we redeploy instead of
  // creating a duplicate. Otherwise make sure the new app gets a unique name.
  if (url) {
    const apps = await api.listApps();
    const existing = apps.find(
      app => isSameRepo(app.repositoryUrl, url) && (hostId ? app.hostId === hostId : true)
    );
    if (existing) {
      logger.info(`Existing appId ${existing.id} name ${existing.name}`);
      appId = existing.id;
      appExisted = true;
    } else if (appName) {
      appName = findAvailableAppName(appName, apps);
    }
  }

  // Confirmation overview (Vercel-style) for local-folder deploys.
  if (fromLocal) {
    let hostLabel;
    let existingAppWithoutHost = null;
    if (appId) {
      const existingApp = await api.getApp(appId);
      if (existingApp.hostId) {
        const existingHost = await api.getHost(existingApp.hostId).catch(() => null);
        hostLabel = `${existingHost?.name || existingApp.hostId} (redeploy existing app)`;
      } else {
        existingAppWithoutHost = existingApp;
        hostLabel = "none - the existing app has no server yet";
      }
    } else {
      hostLabel = await resolveHostLabel(api, hostId, flags);
    }

    printDeployOverview({
      repoUrl: url,
      branch: sourceBranch,
      dirty: gitInfo.dirty,
      ahead: gitInfo.ahead,
      hostLabel,
      values: localEnv,
      placeholders: localPlaceholders,
      cliEnv: extractEnvFlags(flags),
      appExisted,
      canRedeploy: !existingAppWithoutHost
    });

    // An existing app with no server cannot be built or deployed - point the
    // user to dollardeploy.com to select a server instead of prompting.
    if (existingAppWithoutHost) {
      const appLink = `${api.baseUrl}/app/${existingAppWithoutHost.id}`;
      logger.info("\nThis app has no server selected yet, so there is nothing to deploy to.");
      logger.info(`Select a server to deploy it: ${appLink}`);
      output({
        id: existingAppWithoutHost.id,
        name: existingAppWithoutHost.name,
        status: existingAppWithoutHost.status,
        url: appLink
      });
      return;
    }

    if (!flags.yes) {
      const prompt = appExisted
        ? "Trigger a deploy of the existing app?"
        : "Proceed with this deploy?";
      const ok = await confirm(prompt);
      if (!ok) {
        logger.info("Aborted.");
        return;
      }
    }
  }

  // Redeploy existing app
  if (appId) {
    logger.info(`Redeploying app ${appId}...`);
    const app = await api.getApp(appId);
    logger.verbose(`App: ${app.name} on host ${app.hostId}`);

    // If the app already existed (matched by repo URL during a local deploy),
    // leave its configuration untouched - a bare deploy only triggers a new
    // build+deploy. Auto-detected local env and branch are NOT applied; only
    // explicit --env/--set/prop flags the user typed are honored.
    const autoEnv = appExisted ? {} : localEnv;
    const envOverrides = { ...autoEnv, ...extractEnvFlags(flags) };
    const propOverrides = extractAppFlags(flags);
    if (!appExisted && sourceBranch && propOverrides.sourceBranch === undefined) {
      propOverrides.sourceBranch = sourceBranch;
    }
    if (Object.keys(envOverrides).length > 0 || Object.keys(propOverrides).length > 0) {
      logger.info(`Updating app ${appId} with env and prop overrides...`);
      await api.updateApp(appId, {
        ...propOverrides,
        ...(Object.keys(envOverrides).length > 0
          ? { env: { ...app.env, ...envOverrides } }
          : {})
      });
    }

    logger.info(`Building and deploying app ${appId}...`);
    const task = await api.buildApp(appId, { deploy: true });
    await waitForTask(api, task.id, timeout);
    logger.info(`Deployed: https://${app.hostname}`);

    output({ id: app.id, name: app.name, url: `https://${app.hostname}`, status: "deployed" });
    return;
  }

  // Create host if needed
  if (!hostId && flags["create-host"]) {
    const provider = normalizeProvider(flags.provider) || DEFAULT_PROVIDER;
    const providerType = flags.type || PROVIDER_DEFAULTS[provider]?.type;
    const providerRegion = flags.region || PROVIDER_DEFAULTS[provider]?.region;
    const image = flags.image || PROVIDER_DEFAULTS[provider]?.image;

    logger.info("Creating host...");
    const host = await api.createHost();
    hostId = host.id;
    logger.info(`Host created: ${host.id}`);

    logger.info(`Provisioning ${provider} (${providerType} in ${providerRegion})...`);
    await api.saveProvision(hostId, { provider, providerType, providerRegion, image });

    const provisionTask = await api.startProvision(hostId);
    await waitForTask(api, provisionTask.id, timeout);
    logger.info("Instance provisioned.");

    const updatedHost = await api.getHost(hostId);
    if (updatedHost.status !== "active") {
      throw new Error(`Host is not active. Status: ${updatedHost.status}`);
    }

    await api.updateHost(hostId, { swap: 4096 });

    logger.info("Testing connection...");
    await api.testConnection(hostId).then(task => waitForTask(api, task.id, timeout));

    const services = flags.services?.split(",") || ["docker"];
    for (const type of services) {
      const existingServices = await api.listServices(hostId);
      if (!existingServices?.find(s => s.type === type)) {
        logger.info(`Installing ${type}...`);
        await api.createService(hostId, type);
      }
    }

    logger.info("Preparing host...");
    await api.prepareHost(hostId).then(task => waitForTask(api, task.id, timeout));
    logger.info("Host ready.");
  }

  // Auto-select the host when none was given and exactly one active host exists.
  if (!hostId) {
    const activeHosts = (await api.listHosts("active")).filter(h => h.status === "active");
    if (activeHosts.length === 1) {
      hostId = activeHosts[0].id;
      logger.info(`Using host ${activeHosts[0].name || hostId} (only active host).`);
    } else if (activeHosts.length > 1) {
      logger.error(
        "Multiple active hosts found. Specify one with --hostId <id>:\n" +
          activeHosts.map(h => `  ${h.id}  ${h.name || ""}`).join("\n")
      );
      process.exit(1);
    }
  }

  // No host available: for a repo deploy, create an app entry with no server
  // selected so the user can pick one at dollardeploy.com, then exit cleanly.
  if (!hostId && url) {
    const envOverrides = { ...localEnv, ...extractEnvFlags(flags) };
    const propOverrides = extractAppFlags(flags);
    if (sourceBranch && propOverrides.sourceBranch === undefined) {
      propOverrides.sourceBranch = sourceBranch;
    }
    const placeholderEnv = Object.fromEntries(localPlaceholders.map(key => [key, ""]));

    const app = await api.createApp({
      repositoryUrl: url,
      name: appName,
      ...propOverrides,
      env: { ...placeholderEnv, ...envOverrides }
    });

    const appLink = `${api.baseUrl}/app/${app.id}`;
    logger.info("No active host found - created an app entry with no server selected.");
    logger.info(`Select a server to deploy it: ${appLink}`);
    output({ id: app.id, name: app.name, status: app.status, url: appLink });
    return;
  }

  if (!hostId) {
    logger.error(
      "ddc app deploy: no active host found. Use --hostId <id> to deploy to an existing host, or --create-host to provision a new host."
    );
    process.exit(1);
  }

  const host = await api.getHost(hostId);
  if (host.status !== "active") {
    throw new Error(`Host is not active. Status: ${host.status}`);
  }

  // Resolve hostname
  let hostname = host.hostnames.find(h => !host.apps?.find(a => a.hostname === h));
  const wildcard = host.hostnames.find(
    h => h.endsWith(".dollardeploy.app") || h.endsWith(".dollardeploy.dev")
  );

  if (wildcard && appName) {
    hostname = appName + "." + wildcard.split(".").slice(1).join(".");
    let index = 1;
    while (host.hostnames.includes(hostname)) {
      index++;
      hostname = appName + index + "." + wildcard.split(".").slice(1).join(".");
    }
    await api.updateHost(hostId, {
      hostnames: Array.from(new Set([...host.hostnames, hostname]))
    });
  }

  if (!hostname) {
    throw new Error("No available hostname found on host: " + hostId);
  }

  if (url) {
    logger.info(`Deploying new app from ${url}...`);
    let app = await api.createApp({
      repositoryUrl: url,
      hostId,
      hostname,
      mainPort: Math.max(...(host.apps?.map(a => a.mainPort ?? 3000) ?? [3000])) + 1,
      name: appName
    });

    logger.info("Analyzing repository...");
    // The created app carries the DB default type ("next"); drop it so suggest
    // detects the real type (deno, bun, docker-compose, ...) like the web UI does.
    const suggestions = await api.suggestApp({ ...app, type: undefined });
    logger.verbose(
      `AI suggestions: ${suggestions.map(s => `${s.property}: ${JSON.stringify(s.value ?? s.values)}`).join(", ")}`
    );

    const envOverrides = { ...localEnv, ...extractEnvFlags(flags) };
    const propOverrides = extractAppFlags(flags);
    if (sourceBranch && propOverrides.sourceBranch === undefined) {
      propOverrides.sourceBranch = sourceBranch;
    }
    // .env.example keys become empty placeholders to fill at dollardeploy.com,
    // but never override an AI suggestion or a real local/CLI value.
    const placeholderEnv = Object.fromEntries(localPlaceholders.map(key => [key, ""]));

    app = await api.updateApp(app.id, {
      ...Object.fromEntries(
        suggestions.filter(s => s.property !== "env").map(s => [s.property, s.value])
      ),
      ...propOverrides,
      env: {
        ...placeholderEnv,
        ...Object.assign(
          {},
          ...suggestions.filter(s => s.property === "env").map(s => s.values)
        ),
        ...envOverrides
      }
    });

    logger.info("Building and deploying...");
    const task = await api.buildApp(app.id, { deploy: true });
    await waitForTask(api, task.id, timeout);

    const appUrl = `https://${hostname}`;
    await verifyDeployedUrl(api, app.id, appUrl);

    output({ id: app.id, name: app.name, url: appUrl, status: "deployed" });
  } else if (templateId) {
    logger.verbose("Fetching templates...");
    const templates = await api.getTemplates();
    const template = templates.find(t => t.id === templateId);
    if (!template) {
      throw new Error(
        `Template "${templateId}" not found. Run \`ddc template list\` to see available templates.`
      );
    }

    logger.info(`Launching ${template.name}...`);
    const launchTask = await api.launchTemplate({
      templateId,
      hostId,
      hostname,
      skipCache: true
    });

    await waitForTask(api, launchTask.id, timeout);

    const completedTask = await api.getTask(launchTask.id);
    if (!completedTask.appId) {
      throw new Error("Task completed but no appId found");
    }

    const appUrl = `https://${hostname}`;
    await verifyDeployedUrl(api, completedTask.appId, appUrl);

    output({ id: completedTask.appId, url: appUrl, status: "deployed" });
  }
};

const cmdAppBuild = async (api, positional, flags) => {
  const appId = positional[0] || flags.appId;
  const deploy = flags.deploy === true;
  const timeout = parseInt(flags.timeout) || DEFAULT_TIMEOUT;

  if (!appId) {
    logger.error("ddc build: use [<app-id> | --appId <app-id>] [--deploy]");
    process.exit(1);
  }

  const app = await api.getApp(appId);
  logger.info(`Building ${app.name}...`);

  const task = await api.buildApp(appId, { deploy });
  await waitForTask(api, task.id, timeout);

  if (deploy) {
    logger.info(`Built and deployed: https://${app.hostname}`);
  } else {
    logger.info("Build completed.");
  }

  output({ id: app.id, name: app.name, status: deploy ? "deployed" : "built" });
};

const collectAppPayload = flags => {
  const payload = {};
  const fieldMap = {
    name: "name",
    url: "repositoryUrl",
    type: "type",
    hostId: "hostId",
    hostname: "hostname",
    mainPort: "mainPort",
    sourcePath: "sourcePath",
    sourceBranch: "sourceBranch",
    startScript: "startScript",
    startCmd: "startCmd",
    buildScript: "buildScript",
    buildCmd: "buildCmd",
    installCmd: "installCmd",
    dockerComposeFile: "dockerComposeFile",
    preStartCmd: "preStartCmd",
    postStartCmd: "postStartCmd",
    buildPath: "buildPath",
    webPath: "webPath",
    buildIncludeFiles: "buildIncludeFiles",
    description: "description"
  };

  for (const [flag, field] of Object.entries(fieldMap)) {
    if (flags[flag] !== undefined && flags[flag] !== true) {
      payload[field] = flag === "mainPort" ? parseInt(flags[flag], 10) : flags[flag];
    }
  }

  const env = extractEnvFlags(flags);
  if (Object.keys(env).length > 0) {
    payload.env = env;
  }

  return payload;
};

const cmdAppCreate = async (api, _positional, flags) => {
  const help = flags.help;
  if (help) {
    logger.info(
      "ddc app create --name <name> --url <github-url> [--type <type>] [--hostId <id>] [--env NAME=VALUE ...]"
    );
    process.exit(1);
  }

  const payload = collectAppPayload(flags);

  if (!payload.name) {
    logger.error("ddc app create: --name is required");
    process.exit(1);
  }

  logger.info(`Creating app "${payload.name}"...`);
  const app = await api.createApp(payload);
  logger.info(`App created: ${app.id}`);

  output({
    id: app.id,
    name: app.name,
    status: app.status,
    type: app.type || "",
    hostId: app.hostId || "",
    hostname: app.hostname || "",
    repositoryUrl: app.repositoryUrl || ""
  });
};

const cmdAppModify = async (api, positional, flags) => {
  const appId = positional[0] || flags.appId;
  const help = flags.help;

  if (!appId || help) {
    logger.info(
      "ddc app modify <app-id> [--name <name>] [--url <github-url>] [--type <type>] [--env NAME=VALUE ...]"
    );
    process.exit(1);
  }

  const payload = collectAppPayload(flags);

  if (Object.keys(payload).length === 0) {
    throw new Error("No fields to update. Use --name, --url, --type, --env, etc.");
  }

  // Merge env with existing if updating env
  if (payload.env) {
    const existing = await api.getApp(appId);
    payload.env = { ...existing.env, ...payload.env };
  }

  logger.info(`Updating app ${appId}...`);
  const app = await api.updateApp(appId, payload);
  logger.info(`App updated: ${app.id}`);

  output({
    id: app.id,
    name: app.name,
    status: app.status,
    type: app.type || "",
    hostId: app.hostId || "",
    hostname: app.hostname || "",
    repositoryUrl: app.repositoryUrl || ""
  });
};

const cmdSshAdd = async (api, positional, flags) => {
  const privateKey = positional[0] || flags.key;
  const name = flags.name || "cli-added-key";

  if (!privateKey) {
    logger.error("ddc ssh add [<private-key-file>|--key <private-key-file>] [--name <name>]");
    process.exit(1);
  }

  if (!fs.existsSync(privateKey)) {
    logger.error(`SSH private key file ${privateKey} not found`);
    process.exit(1);
  }

  const content = fs.readFileSync(privateKey, "utf8");
  logger.info("Adding SSH key...");
  const result = await api.createSshKey({ name, privateKey: content });
  logger.info(`SSH key added: ${result.id}`);

  output({ id: result.id, name: result.name });
};

const cmdTemplateList = async (api, positional, flags) => {
  const search = positional[0] ?? flags.search;
  const templates = await api.getTemplates();
  const help = flags.help;
  const id = flags.id;

  if (help) {
    logger.info("ddc template list [--id <id>] [--search] <search>");
    process.exit(1);
  }

  output(
    templates
      .filter(t => !t.experimental)
      .filter(t => (id ? t.id === id : true))
      .filter(t =>
        search && search !== true
          ? t.name.toLowerCase().includes(search.toLowerCase()) ||
            t.tags?.some(tag => tag.toLowerCase().includes(search.toLowerCase())) ||
            t.intro?.toLowerCase().includes(search.toLowerCase())
          : true
      )
      .map(t => ({ id: t.id, name: t.name, tags: t.tags, intro: t.intro }))
  );
};

const cmdLogs = async (api, _positional, flags) => {
  if (flags.help) {
    logger.info(
      "ddc logs [--task <id>] [--app <id>] [--host <id>] [--type info,warn,error] [--limit <n>] [--follow]"
    );
    process.exit(1);
  }

  const params = {
    limit: flags.limit || 50,
    taskId: flags.task || flags.taskId,
    appId: flags.app || flags.appId,
    hostId: flags.host || flags.hostId,
    type: flags.type
  };

  const printLogs = logs => {
    if (jsonOutput) {
      output(logs);
      return;
    }
    for (const log of logs) {
      logger.log(
        `${new Date(log.createdAt).toISOString()}  ${String(log.type).padEnd(5)}  ${log.message}`
      );
    }
  };

  const follow = flags.follow === true || flags.f === true;

  if (!follow) {
    const { logs } = await api.getLogs(params);
    // API returns newest first; print in chronological order
    printLogs([...logs].reverse());
    return;
  }

  const seen = new Set();
  logger.info("Following logs (Ctrl+C to stop)...");
  while (true) {
    const { logs } = await api.getLogs(params);
    const fresh = [...logs].reverse().filter(log => !seen.has(log.id));
    for (const log of fresh) {
      seen.add(log.id);
    }
    printLogs(fresh);
    await sleep(2000);
  }
};

const cmdTask = async (api, positional, flags) => {
  const action = positional[0] || "list";

  if (action === "list" || action === "ls") {
    const status = flags.status || undefined;
    const tasks = await api.listTasks(status);
    output(
      tasks.map(t => ({
        id: t.id,
        type: t.type,
        status: t.status,
        app: t.app?.name || "",
        host: t.host?.name || "",
        createdAt: t.createdAt
      }))
    );
    return;
  }

  const taskId = positional[1] || flags.taskId;
  if (!taskId) {
    logger.error("ddc task <get|cancel> <task-id>");
    process.exit(1);
  }

  if (action === "get") {
    const task = await api.getTask(taskId);
    output({
      id: task.id,
      type: task.type,
      status: task.status,
      appId: task.appId || "",
      hostId: task.hostId || "",
      createdAt: task.createdAt,
      nextTaskId: task.nextTaskId || ""
    });
    return;
  }

  if (action === "cancel") {
    await api.cancelTask(taskId);
    logger.info(`Task ${taskId} cancelled.`);
    return;
  }

  logger.error("ddc task <list|get|cancel> [<task-id>]");
  process.exit(1);
};

const cmdHostService = async (api, positional, flags) => {
  const action = positional[0];
  const hostId = positional[1] || flags.hostId;

  if (!action || !hostId) {
    logger.error("ddc host service <list|get|add|remove> <host-id> [<type>|<service-id>]");
    process.exit(1);
  }

  if (action === "list" || action === "ls") {
    const services = await api.listServices(hostId);
    if (jsonOutput || flags.all) {
      output(services || []);
      return;
    }
    output(
      (services || []).map(s => ({
        id: s.id,
        type: s.type,
        status: s.status ?? ""
      }))
    );
    return;
  }

  if (action === "get") {
    const serviceId = positional[2] || flags.serviceId;
    if (!serviceId) {
      logger.error("ddc host service get <host-id> <service-id> [--all]");
      process.exit(1);
    }
    const service = await api.getService(hostId, serviceId);
    if (jsonOutput || flags.all) {
      output(service);
      return;
    }
    output({ id: service.id, type: service.type, status: service.status ?? "" });
    return;
  }

  if (action === "add") {
    const type = positional[2] || flags.type;
    if (!type) {
      logger.error("ddc host service add <host-id> <type>");
      process.exit(1);
    }
    logger.info(`Installing ${type} on host ${hostId}...`);
    const service = await api.createService(hostId, type);
    output({ id: service.id, type: service.type, status: service.status ?? "" });
    return;
  }

  if (action === "remove" || action === "rm") {
    const serviceId = positional[2] || flags.serviceId;
    if (!serviceId) {
      logger.error("ddc host service remove <host-id> <service-id>");
      process.exit(1);
    }
    await api.deleteService(hostId, serviceId);
    logger.info(`Service ${serviceId} removed from host ${hostId}.`);
    return;
  }

  logger.error("ddc host service <list|get|add|remove>");
  process.exit(1);
};

const cmdHostProvision = async (api, positional, flags) => {
  const timeout = parseInt(flags.timeout) || DEFAULT_TIMEOUT;
  const hostId = positional[0] || flags.hostId;
  if (!hostId) {
    logger.error(
      "ddc host provision <host-id> [--provider <p>] [--type <t>] [--region <r>] [--image <i>]"
    );
    process.exit(1);
  }

  const provider = normalizeProvider(flags.provider);
  if (provider) {
    const providerType = flags.type || PROVIDER_DEFAULTS[provider]?.type;
    const providerRegion = flags.region || PROVIDER_DEFAULTS[provider]?.region;
    const image = flags.image || PROVIDER_DEFAULTS[provider]?.image;
    if (!providerType || !providerRegion || !image) {
      throw new Error(
        `Incomplete config for ${provider}: type=${providerType}, region=${providerRegion}, image=${image}`
      );
    }
    logger.info(
      `Saving provision config (${provider} ${providerType} in ${providerRegion})...`
    );
    await api.saveProvision(hostId, { provider, providerType, providerRegion, image });
  }

  logger.info("Provisioning instance...");
  const task = await api.startProvision(hostId);
  await waitForTask(api, task.id, timeout);

  const host = await api.getHost(hostId);
  if (host.status !== "active") {
    throw new Error(`Host is not active. Status: ${host.status}`);
  }
  logger.info("Instance provisioned.");
  output({
    id: host.id,
    name: host.name,
    status: host.status,
    ip: host.ipAddress || "<not assigned>"
  });
};

const cmdHostDeprovision = async (api, positional, flags) => {
  const timeout = parseInt(flags.timeout) || DEFAULT_TIMEOUT;
  const hostId = positional[0] || flags.hostId;
  if (!hostId) {
    logger.error("ddc host deprovision <host-id> [--yes]");
    process.exit(1);
  }

  const host = await api.getHost(hostId);
  if (!flags.yes && !flags.force) {
    const ok = await confirm(
      `This will deprovision the server instance for host "${host.name || host.id}" (${host.ipAddress || "no IP"}) but keep the host in DollarDeploy.\nContinue?`
    );
    if (!ok) {
      logger.info("Aborted.");
      return;
    }
  }

  logger.info("Deprovisioning instance...");
  const task = await api.deprovisionHost(hostId, false);
  await waitForTask(api, task.id, timeout);
  logger.info(`Host ${hostId} deprovisioned (record kept).`);
};

const cmdHostTest = async (api, positional, flags) => {
  const timeout = parseInt(flags.timeout) || DEFAULT_TIMEOUT;
  const hostId = positional[0] || flags.hostId;
  if (!hostId) {
    logger.error("ddc host test <host-id>");
    process.exit(1);
  }

  logger.info(`Testing connection to host ${hostId}...`);
  const task = await api.testConnection(hostId);
  await waitForTask(api, task.id, timeout);
  logger.info(`Host ${hostId} connection OK.`);
};

const cmdAppRemove = async (api, positional, flags) => {
  const appId = positional[0] || flags.appId;
  if (!appId) {
    logger.error("ddc app remove <app-id> [--keep] [--yes]");
    process.exit(1);
  }

  const timeout = parseInt(flags.timeout) || DEFAULT_TIMEOUT;
  const deleteApp = flags.keep !== true;
  const app = await api.getApp(appId);

  if (!flags.yes && !flags.force) {
    const ok = await confirm(
      deleteApp
        ? `This will undeploy and permanently delete app "${app.name || app.id}".\nContinue?`
        : `This will undeploy app "${app.name || app.id}" but keep its configuration.\nContinue?`
    );
    if (!ok) {
      logger.info("Aborted.");
      return;
    }
  }

  logger.info(`Removing app ${appId}...`);
  const task = await api.removeApp(appId, { deleteApp });
  await waitForTask(api, task.id, timeout);
  logger.info(deleteApp ? `App ${appId} removed and deleted.` : `App ${appId} undeployed.`);
};

const cmdSshRemove = async (api, positional, flags) => {
  const keyId = positional[0] || flags.id;
  if (!keyId) {
    logger.error("ddc ssh remove <key-id> [--yes]");
    process.exit(1);
  }

  if (!flags.yes && !flags.force) {
    const ok = await confirm(`This will delete SSH key ${keyId}.\nContinue?`);
    if (!ok) {
      logger.info("Aborted.");
      return;
    }
  }

  await api.deleteSshKey(keyId);
  logger.info(`SSH key ${keyId} removed.`);
};

const cmdProvision = async (api, _positional, flags) => {
  const provider = normalizeProvider(flags.provider);
  if (!provider || flags.help) {
    logger.info(
      "ddc provision --provider <hetzner|do|verda> [--region <r>] [--type <t>] [--arch <a>] [--cpu <n>] [--memory <mb>] [--disk <gb>]"
    );
    logger.info(
      "Lists the regions, instance types and images available for a provider, so you know what to pass to `ddc host provision`."
    );
    process.exit(1);
  }

  const filters = {
    region: flags.region,
    type: flags.type,
    arch: flags.arch,
    cpu: flags.cpu,
    memory: flags.memory,
    disk: flags.disk
  };

  const config = await api.getProviderConfig(provider, filters);

  if (jsonOutput) {
    output(config);
    return;
  }

  logger.info(
    `Provider: ${config.id}  default region: ${config.defaultRegion}  default image: ${config.defaultImage}  default arch: ${config.defaultArch}`
  );

  logger.info("\nRegions:");
  output((config.regions || []).map(r => ({ id: r.id, label: r.label })));

  const hasFilters = Boolean(
    flags.region || flags.type || flags.arch || flags.cpu || flags.memory || flags.disk
  );
  const types = hasFilters ? config.types : config.available || config.types;

  logger.info(`\nInstance types${hasFilters ? " (matching filters)" : ""}:`);
  output(
    Object.entries(types || {}).map(([name, t]) => ({
      type: name,
      cpu: t.cpu,
      memoryGB: Math.round((t.memory / 1024) * 10) / 10,
      diskGB: t.disk,
      arch: (t.arch || config.arch || []).join(","),
      gpu: t.gpu ? `${t.gpu.count}x ${t.gpu.model}` : "",
      regions: t.regions ? t.regions.join(",") : "all"
    }))
  );

  logger.info("\nImages:");
  output((config.images || []).map(image => ({ image })));
};

// ─── Flag extraction helpers ─────────────────────────────────────────────────

const parseEnvValues = raw => {
  const env = {};
  if (!raw) {
    return env;
  }
  const items = Array.isArray(raw) ? raw : [raw];
  for (const item of items) {
    const eqIndex = item.indexOf("=");
    if (eqIndex === -1) {
      throw new Error(`Invalid env format: "${item}". Expected NAME=VALUE`);
    }
    env[item.slice(0, eqIndex)] = item.slice(eqIndex + 1);
  }
  return env;
};

const extractEnvFlags = flags => {
  const env = {};
  // --env NAME=VALUE format (can be specified multiple times)
  if (flags.env && flags.env !== true) {
    Object.assign(env, parseEnvValues(flags.env));
  }
  // --env:NAME value / --env.NAME value format
  for (const [key, value] of Object.entries(flags)) {
    if ((key.startsWith("env:") || key.startsWith("env.")) && value !== true) {
      env[key.slice(4)] = value;
    }
  }
  return env;
};

const extractAppFlags = flags => {
  const props = {};
  for (const [key, value] of Object.entries(flags)) {
    if (key.startsWith("set:") || key.startsWith("set.")) {
      props[key.slice(4)] = value;
    }
  }
  return props;
};

// ─── Host inspection ─────────────────────────────────────────────────────────

const INSPECT_COMMANDS_HELP = `  host inspect create <id>      Inspect a host, read-only (--wait to wait and show the report)
  host inspect get <id>         Show the latest inspection report (--inspection <id> for another)
  host inspect list <id>        List inspections of a host, newest first (--limit <n>, default 20)
  host inspect download <id>    Save the full inspection output as JSON (--inspection, --output)`;

const INSPECT_OPTIONS_HELP = `  --app <id>                    create: inspect only this app on the host
  --since <24h|3d|ISO date>     create: start of the inspected window, at most 7 days (default 24h)
  --sections <a,b>              create: sections to inspect (default all), e.g. docker,packages
  --wait                        create: wait for the inspection and show the report
  --timeout <ms>                create: wait timeout in ms (default: 10 minutes)
  --inspection <id>             get / download: an inspection from \`host inspect list\` (default latest)
  --output <file|->             download: file to save to (default the server file name), - for stdout
  --force                       download: overwrite an existing file`;

const RELATIVE_UNITS_MS = { m: 60_000, h: 3_600_000, d: 86_400_000 };

// "90m", "24h", "3d" or an ISO date as an ISO date
const parseSince = since => {
  const relative = /^(\d+)([mhd])$/.exec(since);
  if (relative) {
    const ms = Number(relative[1]) * RELATIVE_UNITS_MS[relative[2]];
    return new Date(Date.now() - ms).toISOString();
  }

  const date = new Date(since);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid --since "${since}", use e.g. 24h, 3d or an ISO date`);
  }
  return date.toISOString();
};

// Headline, then one row per inspected section
const printInspection = inspection => {
  if (jsonOutput) {
    output({ inspection });
    return;
  }

  if (!inspection) {
    logger.info("The host was not inspected yet. Run `ddc host inspect create <host-id>`.");
    return;
  }

  const { result } = inspection;
  logger.log(`${result.status.toUpperCase()}: ${inspection.message}`);
  logger.log(
    `id: ${inspection.id}  createdAt: ${inspection.createdAt}  window: ${result.startDate} - ${result.endDate}`
  );
  output(
    Object.entries(result.reports).map(([section, report]) => ({
      section,
      status: report.status,
      messages: shorten(report.messages.join("; "))
    }))
  );
};

// The file name the server suggests, without any directories
const dispositionFileName = response => {
  const match = /filename="([^"]+)"/.exec(response.headers.get("content-disposition") || "");
  return match ? path.basename(match[1]) : undefined;
};

const cmdHostInspect = async (api, positional, flags) => {
  const sub = positional[0];
  const hostId = positional[1] || flags.hostId || flags.host;

  if (flags.help || !sub || !hostId) {
    logger.info(`ddc host inspect <create|get|list|download> <host-id>

${INSPECT_COMMANDS_HELP}

OPTIONS
${INSPECT_OPTIONS_HELP}`);
    process.exit(flags.help ? 0 : 1);
  }

  if (sub === "create") {
    const body = {};
    if (flags.app || flags.appId) {
      body.appId = flags.app || flags.appId;
    }
    if (flags.since) {
      body.startDate = parseSince(String(flags.since));
    }
    if (flags.sections) {
      body.sections = String(flags.sections)
        .split(",")
        .map(s => s.trim())
        .filter(s => s !== "");
    }

    const task = await api.inspectHost(hostId, body);
    logger.info(`Inspection queued: task ${task.id}`);
    if (!flags.wait) {
      output(task);
      return;
    }

    await waitForTask(api, task.id, Number(flags.timeout) || DEFAULT_TIMEOUT);
    const { inspection } = await api.getInspection(hostId);
    if (inspection && inspection.taskId !== task.id) {
      logger.warn(
        `Showing a newer inspection (task ${inspection.taskId}) than task ${task.id}`
      );
    }
    printInspection(inspection);
    if (inspection?.result.status === "error") {
      process.exit(1);
    }
    return;
  }

  if (sub === "get") {
    const { inspection } = await api.getInspection(hostId, flags.inspection);
    printInspection(inspection);
    return;
  }

  if (sub === "list" || sub === "ls") {
    const { inspections } = await api.listInspections(hostId, Number(flags.limit) || 20);
    output(
      jsonOutput
        ? inspections
        : inspections.map(i => ({
            id: i.id,
            createdAt: i.createdAt,
            status: i.status,
            event: i.event || "",
            sections: i.sections.length,
            message: shorten(i.message, 70)
          }))
    );
    return;
  }

  if (sub === "download") {
    const response = await api.downloadInspection(hostId, flags.inspection);
    // Host logs are in the output (secrets masked), saveDownload keeps the file private
    const target = await saveDownload(
      response,
      flags.output || dispositionFileName(response) || `inspection-${hostId}.json`,
      flags.force === true
    );
    if (target !== "-") {
      logger.info(`Inspection output saved to ${target}`);
    }
    return;
  }

  logger.error("ddc host inspect <create|get|list|download> <host-id>");
  process.exit(1);
};

// --- App health, builds, env, scan, patch, pull request and backups ---

/** Backups of large apps or databases may run long, the server allows up to 30 minutes */
const BACKUP_TIMEOUT = 30 * 60 * 1000;

const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Env vars from KEY=VALUE arguments. The value may be empty or contain "=".
 * @param {string[]} assignments
 * @returns {Record<string, string>}
 */
const parseEnvAssignments = assignments => {
  const vars = {};
  for (const assignment of assignments) {
    const index = assignment.indexOf("=");
    const key = index > 0 ? assignment.slice(0, index) : "";
    if (!ENV_KEY_PATTERN.test(key)) {
      throw new Error(`"${assignment}" is not KEY=VALUE with a valid env var name`);
    }
    vars[key] = assignment.slice(index + 1);
  }
  return vars;
};

/**
 * Repository relative path of a local file: forward slashes, no leading "./".
 * Rejects absolute paths, paths outside the repository and control characters.
 */
const toRepoPath = file => {
  const normalized = path.posix.normalize(String(file).split(path.sep).join("/"));
  if (
    path.isAbsolute(file) ||
    normalized.startsWith("/") ||
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    /[\x00-\x1f\x7f]/.test(normalized)
  ) {
    throw new Error(`${file}: use a path relative to the repository root`);
  }
  return normalized;
};

/**
 * Files of a patch: changed files with their full local content, then deleted paths.
 * @param {string[]} changed Local paths, relative to the repository root (the current folder)
 * @param {string[]} deleted Repository paths to delete
 * @param {(file: string) => string} readFile
 */
const collectPatchFiles = (changed, deleted, readFile) => [
  ...changed.map(file => ({ path: toRepoPath(file), content: readFile(file) })),
  ...deleted.map(file => ({ path: toRepoPath(file), delete: true }))
];

const SCAN_SEVERITIES = [
  "critical",
  "high",
  "moderate",
  "low",
  "unknown",
  "malware",
  "exploited"
];

/** One row per scan: the headline and the number of findings per severity */
const formatScanSummary = scan => ({
  id: scan.id,
  createdAt: scan.createdAt,
  message: scan.message,
  ref: scan.result.ref,
  lockfile: scan.result.lockfile ?? "",
  scanned: scan.result.scanned,
  ...Object.fromEntries(
    SCAN_SEVERITIES.map(severity => [severity, (scan.result[severity] ?? []).length])
  ),
  risk: scan.result.risk?.score ?? ""
});

const formatSize = bytes => {
  if (bytes === null || bytes === undefined) {
    return "";
  }
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = Number(bytes);
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
};

/**
 * Streams a download to a private file (or stdout for "-"), never overwriting without --force.
 * @returns {Promise<string>} Where it was saved
 */
const saveDownload = async (response, target, force) => {
  const body = Readable.fromWeb(response.body);
  if (target === "-") {
    await pipeline(body, process.stdout);
    return target;
  }

  await pipeline(
    body,
    fs.createWriteStream(target, { flags: force ? "w" : "wx", mode: 0o600 })
  ).catch(err => {
    if (err.code === "EEXIST") {
      throw new Error(`${target} already exists, use --force to overwrite it`);
    }
    throw err;
  });
  return target;
};

const cmdAppHealth = async (api, positional, flags) => {
  const appId = positional[0] || flags.appId;
  if (!appId || flags.help) {
    logger.info("ddc app health <app-id> [--fresh]");
    process.exit(appId ? 0 : 1);
  }

  const health = await api.getAppHealth(appId, flags.fresh === true || undefined);
  output(
    jsonOutput
      ? health
      : {
          ok: health.ok,
          url: health.url ?? "",
          status: health.status ?? "",
          elapsed: health.elapsed != null ? `${health.elapsed}ms` : "",
          skipped: health.skipped ?? false,
          message: health.message ?? ""
        }
  );
  if (!health.ok && !health.skipped) {
    process.exitCode = 1;
  }
};

const cmdAppBuilds = async (api, positional, flags) => {
  const appId = positional[0] || flags.appId;
  if (!appId || flags.help) {
    logger.info("ddc app builds <app-id> [--limit <n>]");
    process.exit(appId ? 0 : 1);
  }

  const builds = (await api.listAppBuilds(appId)).slice(0, Number(flags.limit) || 20);
  output(
    jsonOutput
      ? builds
      : builds.map(build => ({
          id: build.id,
          status: build.status,
          createdAt: build.createdAt,
          commit: (build.gitLastCommit ?? "").slice(0, 7),
          tags: build.gitTags ?? "",
          elapsed: build.elapsed != null ? `${Math.round(build.elapsed / 1000)}s` : "",
          size: formatSize(build.buildSize),
          deploy: build.deploy?.status ?? "",
          current: build.current ? "*" : ""
        }))
  );
};

const APP_ENV_HELP = `ddc app env set <app-id> KEY=VALUE... [--from-file <file>]
ddc app env unset <app-id> KEY...

Sets or removes single env vars, the others stay. They apply on the next deploy.`;

const cmdAppEnv = async (api, positional, flags) => {
  const sub = positional[0];
  const appId = positional[1];
  const args = positional.slice(2);
  if (flags.help || !appId || (sub !== "set" && sub !== "unset")) {
    logger.info(APP_ENV_HELP);
    process.exit(flags.help ? 0 : 1);
  }

  if (sub === "set") {
    const fromFile = flags["from-file"]
      ? parseEnvFile(fs.readFileSync(String(flags["from-file"]), "utf8"))
      : {};
    const vars = { ...fromFile, ...parseEnvAssignments(args) };
    const keys = Object.keys(vars);
    if (keys.length === 0) {
      throw new Error("Nothing to set: give KEY=VALUE arguments or --from-file <file>");
    }

    const app = await api.updateAppEnv(appId, { update: vars });
    logger.info(`Set ${keys.length} env var(s) on ${app.name}: ${keys.sort().join(", ")}`);
    logger.info(`Redeploy to apply them: ddc app deploy --appId ${appId}`);
    output({ id: appId, set: jsonOutput ? keys : keys.join(", ") });
    return;
  }

  const invalid = args.filter(key => !ENV_KEY_PATTERN.test(key));
  if (args.length === 0 || invalid.length > 0) {
    throw new Error(
      invalid.length > 0
        ? `Not valid env var names: ${invalid.join(", ")}`
        : "Nothing to unset: give the env var names"
    );
  }

  const app = await api.updateAppEnv(appId, { delete: args });
  logger.info(`Removed ${args.length} env var(s) from ${app.name}: ${args.join(", ")}`);
  logger.info(`Redeploy to apply it: ddc app deploy --appId ${appId}`);
  output({ id: appId, unset: jsonOutput ? args : args.join(", ") });
};

const APP_SCAN_HELP = `ddc app scan <app-id> [--fresh]            Scan the dependencies for vulnerabilities, wait and show the result
ddc app scan get <app-id>                  Show the latest scan without running one
ddc app scan report <app-id> [--scan <id>] [--output <file>|-] [--force]
                                           Download the full JSON report (default the latest scan)`;

const printScan = scan => {
  if (!scan) {
    logger.info("The app was never scanned. Run `ddc app scan <app-id>`.");
    return;
  }
  output(jsonOutput ? scan : formatScanSummary(scan));
};

const cmdAppScan = async (api, positional, flags) => {
  const sub = positional[0];
  if (flags.help || !sub) {
    logger.info(APP_SCAN_HELP);
    process.exit(flags.help ? 0 : 1);
  }

  if (sub === "get" || sub === "report") {
    const appId = positional[1];
    if (!appId) {
      logger.info(APP_SCAN_HELP);
      process.exit(1);
    }
    if (sub === "get") {
      printScan((await api.getAppScan(appId)).scan);
      return;
    }

    const response = await api.downloadAppScanReport(appId, flags.scan);
    const target = await saveDownload(
      response,
      flags.output || dispositionFileName(response) || `scan-${appId}.json`,
      flags.force === true
    );
    if (target !== "-") {
      logger.info(`Scan report saved to ${target}`);
    }
    return;
  }

  const appId = sub;
  const task = await api.scanApp(appId, flags.fresh === true || undefined);
  logger.info(`Dependency scan queued: task ${task.id}`);
  await waitForTask(api, task.id, Number(flags.timeout) || DEFAULT_TIMEOUT);

  const { scan } = await api.getAppScan(appId);
  if (scan && scan.taskId !== task.id) {
    logger.warn(`Showing a newer scan (task ${scan.taskId}) than task ${task.id}`);
  }
  printScan(scan);
};

/** One row per patch: who wrote it, why, and its pull request */
const formatPatchRow = file => {
  const metadata = file.metadata ?? {};
  return {
    id: file.id,
    path: file.path,
    createdAt: file.createdAt,
    size: formatSize(file.size),
    by: metadata.agentType ?? "",
    reason: shorten(metadata.reason ?? "", 60),
    pr: metadata.changeRequestId
      ? `#${metadata.changeRequestId} ${metadata.changeRequestState ?? "open"}`
      : ""
  };
};

/**
 * The patches deleting this one removes: it and the later ones, which are made on top of it.
 * Undefined when it is not a patch of the app.
 * @param {{ id: string }[]} patches The app patches in build order
 */
const patchChainFrom = (patches, patchId) => {
  const index = patches.findIndex(patch => patch.id === patchId);
  return index === -1 ? undefined : patches.slice(index);
};

const APP_PATCH_HELP = `ddc app patch list <app-id>                List the app patches in the order builds apply them
ddc app patch remove <app-id> <patch-id> [--yes]
                                           Remove a patch and the later patches made on top of it
ddc app patch <app-id> <file>... [--delete <path>]... --reason <text>

Saves the local content of each file (path relative to the repository root, run it from there)
as a patch applied on every build, without pushing to git. At most 10 files per patch.
  --delete <path>    Delete the file in the build (repeat or comma separate)
  --reason <text>    Why the files change (required)
Propose the patches as a pull request with: ddc app pr <app-id>`;

const cmdAppPatch = async (api, positional, flags) => {
  const sub = positional[0];
  if (sub === "list" || sub === "ls" || sub === "remove" || sub === "rm") {
    const appId = positional[1];
    const patchId = positional[2];
    if (!appId || ((sub === "remove" || sub === "rm") && !patchId)) {
      logger.info(APP_PATCH_HELP);
      process.exit(1);
    }
    // The API lists the app files first, then the patches in build order
    const patches = (await api.listAppFiles(appId)).filter(file => file.type === "patch");
    if (sub === "list" || sub === "ls") {
      output(jsonOutput ? patches : patches.map(formatPatchRow));
      return;
    }

    const chain = patchChainFrom(patches, patchId);
    if (!chain) {
      throw new Error(
        `${patchId} is not a patch of app ${appId}, see \`ddc app patch list ${appId}\``
      );
    }
    if (!flags.yes && !flags.force) {
      const later =
        chain.length > 1
          ? ` and ${chain.length - 1} later patch(es) made on top of it:\n` +
            chain.map(patch => `  ${patch.id}  ${patch.path}`).join("\n")
          : "";
      const ok = await confirm(`This removes patch ${patchId}${later}\nContinue?`);
      if (!ok) {
        logger.info("Aborted.");
        return;
      }
    }

    await api.deleteAppFile(appId, patchId);
    logger.info(`Removed ${chain.length} patch(es). The next build runs without them.`);
    output({
      removed: jsonOutput ? chain.map(patch => patch.id) : chain.map(p => p.id).join(", ")
    });
    return;
  }

  const appId = positional[0];
  const changed = positional.slice(1);
  const deleted = [flags.delete]
    .flat()
    .filter(value => typeof value === "string")
    .flatMap(value => value.split(","))
    .map(value => value.trim())
    .filter(value => value !== "");
  if (flags.help || !appId || (changed.length === 0 && deleted.length === 0)) {
    logger.info(APP_PATCH_HELP);
    process.exit(flags.help ? 0 : 1);
  }
  if (typeof flags.reason !== "string" || !flags.reason.trim()) {
    throw new Error("--reason <text> is required: say why the files change");
  }

  const files = collectPatchFiles(changed, deleted, file => fs.readFileSync(file, "utf8"));
  const patch = await api.writeAppPatch(appId, { files, reason: flags.reason.trim() });
  if (jsonOutput) {
    output(patch);
    return;
  }

  logger.info(`Patch ${patch.id} saved as ${patch.path}, applied on every build:`);
  output(patch.files);
  logger.info(
    `Build it with \`ddc app build ${appId} --deploy\`, propose it with \`ddc app pr ${appId}\`.`
  );
};

const cmdAppPr = async (api, positional, flags) => {
  const appId = positional[0] || flags.appId;
  if (!appId || flags.help) {
    logger.info(
      "ddc app pr <app-id> [--patch <patch-id>] [--title <text>] [--body <text> | --body-file <file>]\n" +
        "  Opens a GitHub pull request with the app patches (up to --patch, default all)"
    );
    process.exit(appId ? 0 : 1);
  }

  const body = flags["body-file"]
    ? fs.readFileSync(String(flags["body-file"]), "utf8")
    : flags.body;
  const data = Object.fromEntries(
    Object.entries({ patchId: flags.patch, title: flags.title, body }).filter(
      ([, value]) => typeof value === "string" && value !== ""
    )
  );

  const changeRequest = await api.createChangeRequest(appId, data);
  logger.info(`Pull request #${changeRequest.changeRequestId}: ${changeRequest.url}`);
  output(
    jsonOutput
      ? changeRequest
      : {
          url: changeRequest.url,
          branch: changeRequest.branch,
          patches: changeRequest.patchIds.join(", "),
          files: changeRequest.files.map(file => `${file.action} ${file.path}`).join(", ")
        }
  );
};

const formatBackupRow = backup => ({
  id: backup.id,
  type: backup.type ?? "",
  status: backup.status ?? "draft",
  app: backup.app?.name ?? "",
  host: backup.host?.name ?? "",
  service: backup.service ?? "",
  size: formatSize(backup.size),
  createdAt: backup.createdAt
});

/**
 * Starts a backup task; with --wait waits for it and lists the backups it made.
 * @param {"appId" | "hostId"} owner Field linking the backups to what was backed up
 */
const runBackup = async (api, task, owner, ownerId, flags) => {
  logger.info(`Backup queued: task ${task.id}`);
  if (!flags.wait) {
    output(task);
    return;
  }

  await waitForTask(api, task.id, Number(flags.timeout) || BACKUP_TIMEOUT);
  const backups = (await api.listBackups("all")).filter(
    backup =>
      backup[owner] === ownerId && new Date(backup.createdAt) >= new Date(task.createdAt)
  );
  output(jsonOutput ? backups : backups.map(formatBackupRow));
};

const cmdAppBackup = async (api, positional, flags) => {
  const appId = positional[0] || flags.appId;
  if (!appId || flags.help) {
    logger.info("ddc app backup <app-id> [--wait] [--timeout <ms>]");
    process.exit(appId ? 0 : 1);
  }
  await runBackup(api, await api.backupApp(appId), "appId", appId, flags);
};

const cmdHostBackup = async (api, positional, flags) => {
  const hostId = positional[0] || flags.hostId;
  if (!hostId || flags.help) {
    logger.info("ddc host backup <host-id> [--wait] [--timeout <ms>]");
    process.exit(hostId ? 0 : 1);
  }
  await runBackup(api, await api.backupHost(hostId), "hostId", hostId, flags);
};

const BACKUP_HELP = `ddc backup list [--app <app-id>] [--host <host-id>] [--status <status>] [--limit <n>]
ddc backup get <backup-id>
ddc backup download <backup-id> [--output <file>|-] [--force]`;

const cmdBackup = async (api, positional, flags) => {
  const sub = positional[0];
  if (flags.help || !sub) {
    logger.info(BACKUP_HELP);
    process.exit(flags.help ? 0 : 1);
  }

  if (sub === "list" || sub === "ls") {
    const appId = flags.app || flags.appId;
    const hostId = flags.host || flags.hostId;
    const backups = (await api.listBackups(flags.status || "all"))
      .filter(backup => !appId || backup.appId === appId)
      .filter(backup => !hostId || backup.hostId === hostId)
      .slice(0, Number(flags.limit) || 20);
    output(jsonOutput ? backups : backups.map(formatBackupRow));
    return;
  }

  const backupId = positional[1];
  if (!backupId) {
    logger.info(BACKUP_HELP);
    process.exit(1);
  }

  if (sub === "get") {
    const backup = await api.getBackup(backupId);
    output(
      jsonOutput
        ? backup
        : Object.fromEntries(
            Object.entries(backup).map(([key, value]) => [key, formatFieldValue(value)])
          )
    );
    return;
  }

  if (sub === "download") {
    const response = await api.downloadBackup(backupId);
    const target = await saveDownload(
      response,
      flags.output || dispositionFileName(response) || `backup-${backupId}`,
      flags.force === true
    );
    if (target !== "-") {
      logger.info(`Backup saved to ${target}`);
    }
    return;
  }

  logger.error(BACKUP_HELP);
  process.exit(1);
};

// --- Ops AI agents ---

const DEFAULT_AGENT_TYPE = "dollardeploy-app-dep-fix";
const BUILD_FIX_AGENT_TYPE = "dollardeploy-app-build-fix";
/** Short names for --type, the full agent type works too */
const AGENT_TYPE_ALIASES = {
  "dep-fix": DEFAULT_AGENT_TYPE,
  "build-fix": BUILD_FIX_AGENT_TYPE,
  "deploy-fix": BUILD_FIX_AGENT_TYPE
};

/** The agent type for --type: a short name, a full type, or the default */
const toAgentType = type => (type ? (AGENT_TYPE_ALIASES[type] ?? type) : DEFAULT_AGENT_TYPE);
const AGENT_RUN_DONE_STATUSES = ["completed", "failed", "aborted"];
/** Agent runs take up to 150 steps, with builds in between */
const AGENT_FOLLOW_TIMEOUT = 60 * 60 * 1000;

/** The pull request of a run, i.e. "#222 open" */
const formatChangeRequest = run =>
  run.changeRequestId ? `#${run.changeRequestId} ${run.changeRequestState ?? "open"}` : "";

const formatAgentRunRow = run => ({
  id: run.threadId,
  type: run.agentType,
  app: run.appId ?? "",
  status: run.status,
  result: run.result?.status ?? "",
  pr: formatChangeRequest(run),
  step: shorten(run.step ?? "", 50),
  createdAt: run.createdAt
});

/**
 * Tool call arguments in a few readable lines: long strings shortened, lists of files as their
 * paths, so a patch approval does not print whole file contents.
 */
const summarizeToolArgs = args => {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return [shorten(JSON.stringify(args ?? null), 200)];
  }
  return Object.entries(args).map(([key, value]) => {
    if (typeof value === "string") {
      return `${key}: ${shorten(value, 200)}`;
    }
    if (Array.isArray(value) && value.every(item => item && typeof item.path === "string")) {
      return `${key}: ${value.map(item => (item.delete ? `delete ${item.path}` : item.path)).join(", ")}`;
    }
    return `${key}: ${shorten(JSON.stringify(value), 200)}`;
  });
};

const describePendingApproval = run =>
  [
    `Run ${run.threadId} waits for your approval of ${run.pendingApproval.toolName}:`,
    ...summarizeToolArgs(run.pendingApproval.args).map(line => "  " + line)
  ].join("\n");

const printAgentRun = run => {
  if (jsonOutput) {
    output(run);
    return;
  }
  output({
    id: run.threadId,
    title: run.title ?? "",
    type: run.agentType,
    app: run.appId ?? "",
    status: run.status,
    step: run.step ?? "",
    result: run.result?.status ?? "",
    fixed: (run.result?.fixed ?? []).join(", "),
    skipped: (run.result?.skipped ?? []).join("; "),
    summary: run.summary ?? "",
    patches: (run.patchIds ?? []).join(", "),
    pr: run.changeRequestUrl
      ? `${formatChangeRequest(run)} ${run.changeRequestUrl}`
      : formatChangeRequest(run),
    pendingApproval: run.pendingApproval ? run.pendingApproval.toolName : "",
    createdAt: run.createdAt,
    finishedAt: run.finishedAt ?? ""
  });
  if (run.pendingApproval) {
    logger.info("\n" + describePendingApproval(run));
  }
};

/**
 * Polls an agent run until it ends, printing each new status and step. A pending approval is
 * passed to ask once per tool call: it answers it (true/false), or returns undefined to leave it.
 * @param {{ getAgentRun: Function, respondAgentApproval: Function }} api
 * @param {string} runId
 * @param {{ ask?: (run: object) => Promise<boolean | undefined>, interval?: number, timeout?: number }} [options]
 * @returns {Promise<object>} The finished run
 */
const followAgentRun = async (
  api,
  runId,
  { ask, interval = 3000, timeout = AGENT_FOLLOW_TIMEOUT } = {}
) => {
  const startTime = Date.now();
  const askedToolCalls = new Set();
  let last = "";

  while (Date.now() - startTime < timeout) {
    const run = await api.getAgentRun(runId);
    const current = `${run.status} ${run.step ?? ""}`;
    if (current !== last) {
      logger.info(`Agent run ${run.status}${run.step ? ": " + run.step : ""}`);
      last = current;
    }

    if (AGENT_RUN_DONE_STATUSES.includes(run.status)) {
      return run;
    }

    const pending = run.status === "waiting" ? run.pendingApproval : undefined;
    if (pending && !askedToolCalls.has(pending.toolCallId)) {
      askedToolCalls.add(pending.toolCallId);
      logger.info(describePendingApproval(run));
      const approved = ask ? await ask(run) : undefined;
      if (approved === undefined) {
        logger.info(
          `Answer it with \`ddc agent approve ${runId}\` or \`ddc agent reject ${runId}\`.`
        );
      } else {
        await api.respondAgentApproval(runId, { toolCallId: pending.toolCallId, approved });
        logger.info(approved ? "Approved." : "Rejected.");
      }
    }

    await sleep(interval);
  }

  throw new Error(
    `Agent run ${runId} still runs after ${Math.round(timeout / 60000)} minutes, follow it again with \`ddc agent follow ${runId}\``
  );
};

/** Follows a run in the terminal, asking for approvals when someone is there to answer */
const followAgentRunInTerminal = async (api, runId, flags) => {
  logger.info(
    `Following run ${runId}. Ctrl+C stops following, the run goes on (stop it with \`ddc agent abort ${runId}\`).`
  );
  const canAsk = process.stdin.isTTY && process.stderr.isTTY;
  const run = await followAgentRun(api, runId, {
    ask: canAsk ? () => confirm("Approve?") : undefined,
    timeout: Number(flags.timeout) || AGENT_FOLLOW_TIMEOUT
  });
  printAgentRun(run);
  if (run.status !== "completed") {
    process.exitCode = 1;
  }
};

const AGENT_HELP = `ddc agent run <app-id> [--type <type>] [--task <task-id>] [--follow]
                                                     Start an agent run on an app
ddc agent follow <run-id>                            Show progress, answer approvals, wait for the end
ddc agent list [--app <app-id>] [--type <type>]      List agent runs
ddc agent get <run-id>                               Show a run, its result and pending approval
ddc agent approve <run-id>                           Approve the tool call the run waits on
ddc agent reject <run-id> [--reason <text>]          Reject it, the agent goes on without it
ddc agent abort <run-id> [--yes]                     Stop a run and remove its sandbox

Agent types (--type):
  dep-fix (${DEFAULT_AGENT_TYPE}, default)   Fixes the vulnerable dependencies found by
      \`ddc app scan\`, verifies the fix with a build and saves it as an app patch.
  deploy-fix (${BUILD_FIX_AGENT_TYPE}, or build-fix)   Fixes a failed build or deploy: app settings,
      env vars, custom files or a code patch, then builds or deploys again.
      --task <task-id> picks the failed task, default the app's latest failed one.`;

const cmdAgent = async (api, positional, flags) => {
  const sub = positional[0];
  const id = positional[1];
  if (flags.help || !sub || (sub !== "list" && sub !== "ls" && !id)) {
    logger.info(AGENT_HELP);
    process.exit(flags.help ? 0 : 1);
  }

  if (sub === "run") {
    const run = await api.startAgentRun({
      type: toAgentType(flags.type),
      appId: id,
      ...(flags.task ? { taskId: flags.task } : {})
    });
    logger.info(`Agent run ${run.threadId} started: ${run.title ?? run.agentType}`);
    if (flags.follow) {
      await followAgentRunInTerminal(api, run.threadId, flags);
      return;
    }
    output(jsonOutput ? run : formatAgentRunRow(run));
    logger.info(`Follow it with \`ddc agent follow ${run.threadId}\`.`);
    return;
  }

  if (sub === "follow") {
    await followAgentRunInTerminal(api, id, flags);
    return;
  }

  if (sub === "list" || sub === "ls") {
    const runs = await api.listAgentRuns({
      appId: flags.app || flags.appId,
      type: flags.type ? toAgentType(flags.type) : undefined
    });
    output(jsonOutput ? runs : runs.map(formatAgentRunRow));
    return;
  }

  if (sub === "get") {
    printAgentRun(await api.getAgentRun(id));
    return;
  }

  if (sub === "approve" || sub === "reject") {
    const run = await api.getAgentRun(id);
    if (run.status !== "waiting" || !run.pendingApproval) {
      throw new Error(`Run ${id} is ${run.status} and does not wait for an approval`);
    }
    logger.info(describePendingApproval(run));
    const approved = sub === "approve";
    const reason = typeof flags.reason === "string" ? flags.reason : undefined;
    const updated = await api.respondAgentApproval(id, {
      toolCallId: run.pendingApproval.toolCallId,
      approved,
      ...(reason ? { reason } : {})
    });
    logger.info(approved ? "Approved." : "Rejected.");
    output(jsonOutput ? updated : formatAgentRunRow(updated));
    return;
  }

  if (sub === "abort") {
    if (!flags.yes && !flags.force) {
      const ok = await confirm(
        `This stops agent run ${id} and removes its sandbox.\nContinue?`
      );
      if (!ok) {
        logger.info("Aborted.");
        return;
      }
    }
    const run = await api.abortAgentRun(id);
    output(jsonOutput ? run : formatAgentRunRow(run));
    return;
  }

  logger.error(AGENT_HELP);
  process.exit(1);
};

// ─── Cron ────────────────────────────────────────────────────────────────────

// Collect a cron create/update payload from CLI flags. On update, the target
// (appId/hostId) cannot change and is dropped.
const collectCronPayload = (flags, isUpdate = false) => {
  const p = {};
  if (flags.appId || flags.app) {
    p.appId = flags.appId || flags.app;
  }
  if (flags.hostId || flags.host) {
    p.hostId = flags.hostId || flags.host;
  }
  if (flags.name !== undefined) {
    p.name = flags.name;
  }
  if (flags.type) {
    p.type = flags.type;
  }
  if (flags.schedule) {
    p.schedule = flags.schedule;
  }
  if (flags.timezone || flags.tz) {
    p.timezone = flags.timezone || flags.tz;
  }
  if (flags.path) {
    p.path = flags.path;
  }
  if (flags.method) {
    p.method = flags.method;
  }
  if (flags.authEnvVar || flags.secret) {
    p.authEnvVar = flags.authEnvVar || flags.secret;
  }
  if (flags.command || flags.cmd) {
    p.command = flags.command || flags.cmd;
  }
  if (flags.retries !== undefined) {
    p.retries = Number(flags.retries);
  }
  if (flags.disabled) {
    p.enabled = false;
  } else if (flags.enabled !== undefined) {
    p.enabled = flags.enabled === true || flags.enabled === "true";
  }
  if (flags.notify !== undefined || flags.alert !== undefined) {
    const notify = flags.notify ?? flags.alert;
    p.notify = notify ? String(notify).split(",") : [];
  }
  if (isUpdate) {
    delete p.appId;
    delete p.hostId;
  }
  return p;
};

// A run task in the shape GET /api/cron/{id}/runs returns: the outcome is in the
// task result, the trigger in its args.
const toCronRun = task => {
  let result;
  try {
    result = task.result ? JSON.parse(task.result) : undefined;
  } catch {
    // An unparsable result still shows the task status.
  }
  return {
    id: task.id,
    createdAt: task.createdAt,
    taskStatus: task.status,
    trigger: task.args?.cronTrigger || "schedule",
    result
  };
};

// One row per cron run.
const formatCronRun = run => ({
  id: run.id,
  trigger: run.trigger,
  status: run.result?.status || run.taskStatus,
  code: run.result?.httpStatus ?? run.result?.exitCode ?? "",
  durationMs: run.result?.durationMs ?? "",
  createdAt: run.createdAt,
  error: run.result?.error || ""
});

const CRON_COMMANDS_HELP = `  cron list                     List crons (--app <id> / --host <id>)
  cron get <id>                 Show a cron
  cron create                   Create a cron (--app/--host --type --schedule ...)
  cron update <id>              Update a cron (--schedule, --enabled, --disabled, ...)
  cron delete <id>              Delete a cron
  cron run <id>                 Run a cron now (--wait to wait and show the result)
  cron runs <id>                Show recent runs of a cron (--limit <n>, default 10)`;

const CRON_OPTIONS_HELP = `  --app <id> | --host <id>      Target (create only): app crons run http or command, host crons command
  --name <name>                 Cron name (default "Cron #N")
  --type <http|command>         http calls the app URL + path, command runs over SSH
  --schedule <expr>             5-field cron expression, e.g. "*/15 * * * *"
  --timezone <tz>               IANA timezone (default UTC), alias --tz
  --path <path>                 http: path on the app, e.g. /api/cron
  --method <GET|POST>           http: request method (default GET)
  --authEnvVar <name>           http: app env var with the bearer secret (default CRON_SECRET), alias --secret
  --command <cmd>               command: shell command, alias --cmd
  --retries <0-3>               Retries on failure (default 0)
  --notify <failed,success>     When to send a notification (default failed)
  --enabled true|false          Enable or disable, or --disabled`;

const cmdCron = async (api, positional, flags) => {
  const sub = positional[0];
  const rest = positional.slice(1);

  // Before any request, so `--help` never creates, runs or deletes a cron
  if (flags.help || !sub) {
    logger.info(`ddc cron <list|get|create|update|delete|run|runs>

${CRON_COMMANDS_HELP}

OPTIONS (create / update)
${CRON_OPTIONS_HELP}`);
    process.exit(flags.help ? 0 : 1);
  }

  if (sub === "list" || sub === "ls") {
    const params = [];
    if (flags.appId || flags.app) {
      params.push(`appId=${flags.appId || flags.app}`);
    }
    if (flags.hostId || flags.host) {
      params.push(`hostId=${flags.hostId || flags.host}`);
    }
    const crons = await api.listCrons(params.join("&"));
    output(
      crons.map(c => ({
        id: c.id,
        name: c.name || "",
        type: c.type,
        schedule: c.schedule,
        timezone: c.timezone || "UTC",
        enabled: c.enabled,
        lastStatus: c.lastStatus || "",
        nextRunAt: c.nextRunAt || ""
      }))
    );
    return;
  }

  if (sub === "get") {
    const id = rest[0] || flags.id;
    if (!id) {
      throw new Error("Usage: ddc cron get <cron-id>");
    }
    output(await api.getCron(id));
    return;
  }

  if (sub === "create") {
    const data = collectCronPayload(flags);
    const cron = await api.createCron(data);
    logger.info(`Cron created: ${cron.id}`);
    output(cron);
    return;
  }

  if (sub === "update" || sub === "modify") {
    const id = rest[0] || flags.id;
    if (!id) {
      throw new Error("Usage: ddc cron update <cron-id> [flags]");
    }
    const data = collectCronPayload(flags, true);
    const cron = await api.updateCron(id, data);
    logger.info(`Cron updated: ${cron.id}`);
    output(cron);
    return;
  }

  if (sub === "delete" || sub === "rm" || sub === "remove") {
    const id = rest[0] || flags.id;
    if (!id) {
      throw new Error("Usage: ddc cron delete <cron-id>");
    }
    await api.deleteCron(id);
    logger.info(`Cron deleted: ${id}`);
    return;
  }

  if (sub === "run") {
    const id = rest[0] || flags.id;
    if (!id) {
      throw new Error("Usage: ddc cron run <cron-id> [--wait]");
    }
    const task = await api.runCron(id);
    logger.info(`Cron run queued: ${task.id}`);
    if (!flags.wait) {
      output(task);
      return;
    }

    // A failed run ends the task with status "error"; show its result either way.
    await waitForTask(api, task.id, Number(flags.timeout) || DEFAULT_TIMEOUT).catch(err =>
      logger.verbose(err.message)
    );
    const done = toCronRun(await api.getTask(task.id));
    const run = formatCronRun(done);
    output({ ...run, output: done.result?.outputSnippet || "" });
    if (run.status !== "ok") {
      process.exit(1);
    }
    return;
  }

  if (sub === "runs") {
    const id = rest[0] || flags.id;
    if (!id) {
      throw new Error("Usage: ddc cron runs <cron-id> [--limit <n>]");
    }
    const runs = await api.listCronRuns(id, Number(flags.limit) || 10);
    output(runs.map(formatCronRun));
    return;
  }

  logger.error("ddc cron <list|get|create|update|delete|run|runs>");
  process.exit(1);
};

// ─── Help ────────────────────────────────────────────────────────────────────

const showHelp = () => {
  logger.info(`DollarDeploy CLI v${packageJson.version}

USAGE
  ddc <command> [options]

COMMANDS
  auth                          Sign in with the browser and save the token
  auth status                   Show current user, tenant and roles (alias of user)
  host list                     List all hosts
  host get <id>                 Show a single host
  host create                   Create and provision a new host
  host update <id>              Update host settings (alias: host modify)
  host provision <id>           Provision (or reprovision) a server for a host
  host deprovision <id>         Deprovision the server but keep the host record
  host test <id>                Test SSH connection to a host
  host destroy <id>             Deprovision and permanently delete a host
  host remove <id>              Remove a host from DollarDeploy (keeps the server)
  host prepare <id>             Prepare a host for deployment
  host backup <id>              Back up a host's services (--wait to wait for it)
${INSPECT_COMMANDS_HELP}
  host service list <id>        List services installed on a host
  host service get <id> <sid>   Show a single service on a host
  host service add <id> <type>  Install a service on a host (e.g. docker)
  host service remove <id> <sid> Remove a service from a host
  app list                      List all apps
  app get <id>                  Show a single app
  app create                    Create a new app (see below for options)
  app modify <id>               Modify an existing app
  app deploy                    Deploy the git repo in the current folder
  app deploy --url <url>        Deploy new app from GitHub to a host
  app deploy --template <id>    Deploy template to a host
  app deploy --appId <id>       Redeploy existing app
  app deploy --url <url>        Redeploy existing app with the same repository URL
  app build <app-id>            Build an app (optionally deploy)
  app remove <id>               Undeploy an app (and delete it unless --keep)
  app health <id>               Check the app answers, from DollarDeploy (--fresh)
  app builds <id>               List the app builds and their deploys
  app env set <id> K=V...       Set single env vars (--from-file .env), others stay
  app env unset <id> K...       Remove single env vars
  app scan <id>                 Scan dependencies for vulnerabilities and show the result
  app scan get <id>             Show the latest dependency scan
  app scan report <id>          Download the full scan report (JSON)
  app patch list <id>           List the app patches in build order, with their pull requests
  app patch remove <id> <pid>   Remove a patch and the later patches on top of it (--yes)
  app patch <id> <file>...      Save local files as a patch applied on every build (--reason)
  app pr <id>                   Open a GitHub pull request with the app patches
  app backup <id>               Back up an app (--wait to wait for it)
  agent run <app-id>            Start an Ops AI agent run: fix vulnerable deps, or a failed build or deploy (--type deploy-fix)
  agent follow <run-id>         Follow a run and answer its approvals
  agent list                    List agent runs (--app/--type)
  agent get <run-id>            Show a run, its result and pending approval
  agent approve|reject <run-id> Answer the tool call the run waits on
  agent abort <run-id>          Stop a run
  backup list                   List backups (--app/--host/--status)
  backup get <id>               Show a backup
  backup download <id>          Download a backup (--output <file>)
  ssh list                      List all SSH keys
  ssh add <private-key-file>    Add an SSH key to your account
  ssh remove <id>               Delete an SSH key from your account
  template list                 List all templates
  task list                     List tasks (--status to filter)
  task get <id>                 Show a task
  task cancel <id>              Cancel a running task
${CRON_COMMANDS_HELP}
  logs                          Show journal logs (--task/--app/--host/--follow)
  provision                     List available regions/types/images for a provider
  version                       Show CLI version
  help                          Show this help

GLOBAL OPTIONS
  --api-key <key>               API key (overrides stored auth and env var)
  --base-url <url>              API base URL (default: https://dollardeploy.com)
  --json                        Output results as JSON (machine-readable)
  --verbose, -v                 Enable verbose logging
  --help, -h                    Show help
  --version, -V                 Show version

AUTH & USER INFO
  ddc auth                      Sign in with the browser (opens it), token saved to ~/.dollardeploy/auth
  ddc auth --no-browser         Print the URL, approve in any browser, paste the redirected URL (default over SSH)
  ddc auth --paste              Interactive prompt to paste an API key from Settings
  ddc auth --api-key <key>      Save API key non-interactively
  ddc user                      Show user, tenant and roles
  ddc auth status               Same as ddc user
  If the saved token is revoked, commands run in a terminal sign in again with the browser
  (pass --no-browser to paste the redirected URL instead). With --api-key, DOLLARDEPLOY_API_KEY
  or without a terminal (CI) they fail instead.

HOST CREATE OPTIONS
  --name <name>                 Host name
  --provider <provider>         Required: Cloud provider: hetzner, do, verda
  --type <type>                 Instance type (default: ${PROVIDER_DEFAULTS["hetzner"]?.type} for Hetzner)
  --region <region>             Provider region (default: ${PROVIDER_DEFAULTS["hetzner"]?.region} for Hetzner)
  --image <image>               OS image (default: ${PROVIDER_DEFAULTS["hetzner"]?.image} for Hetzner)
  --services <list>             Comma-separated services to install (default: docker)
  --skip-prepare                Skip host preparation step
  --timeout <ms>                Timeout in ms (default: 10 minutes)

HOST UPDATE OPTIONS
  --name <name>                 Host name (min 3 chars)
  --description <text>          Host description
  --ip <ip>                     IP address or DNS name used for SSH
  --username <user>             SSH username
  --sshKeyId <id>               SSH key to use (see ddc ssh list)
  --swap <mb>                   Swap size in MB (applied on next prepare)
  --projectId <id>              Move host to a project
  --backupSchedule <cron>       Backup schedule (cron expression)
  --hostnames <a,b>             Replace all hostnames
  --add-hostname <a,b>          Add hostnames (comma-separated)
  --remove-hostname <a,b>       Remove hostnames (comma-separated)
  --env NAME=VALUE              Set host env var, merged with existing (repeatable)

CRON OPTIONS (ddc cron create / update)
${CRON_OPTIONS_HELP}

HOST INSPECT OPTIONS
${INSPECT_OPTIONS_HELP}

HOST PROVISION OPTIONS
  --provider <provider>         Provider to save before provisioning (hetzner, do, verda)
  --type <type>                 Instance type (uses provider default if omitted)
  --region <region>             Provider region (uses provider default if omitted)
  --image <image>               OS image (uses provider default if omitted)
  --timeout <ms>                Timeout in ms (default: 10 minutes)
  Tip: run \`ddc provision --provider <p>\` to see valid types/regions/images.

PROVISION OPTIONS (ddc provision — list available options for a provider)
  --provider <provider>         Required: hetzner, do, verda
  --region <region>             Filter instance types available in a region
  --type <type>                 Show details for a specific instance type
  --arch <arch>                 Filter by architecture (e.g. arm64, amd64)
  --cpu <n>                     Filter to types with at least N vCPUs
  --memory <mb>                 Filter to types with at least N MB memory
  --disk <gb>                   Filter to types with at least N GB disk

HOST DESTROY / REMOVE / DEPROVISION OPTIONS
  --yes, --force                DANGEROUS: Skip confirmation prompt, remove host and all data permanently

APP REMOVE OPTIONS
  --keep                        Keep the app configuration (undeploy only)
  --yes, --force                Skip confirmation prompt

TASK OPTIONS
  --status <status>             Filter task list by status

LOGS OPTIONS
  --task <id>                   Filter logs by task ID
  --app <id>                    Filter logs by app ID
  --host <id>                   Filter logs by host ID
  --type <types>                Log types (comma separated: info,warn,error,health,log,ai)
  --limit <n>                   Number of records (default: 50)
  --follow, -f                  Continuously poll for new logs

APP DEPLOY OPTIONS
  (no url/template/appId)       Deploy the git repo in the current folder:
                                detects the remote URL and branch, warns on
                                uncommitted/unpushed changes, reads env from
                                .env.production/.env.prod/.env.local and treats
                                .env.example keys as placeholders to fill at
                                dollardeploy.com, then shows a confirmation
                                overview before deploying (env values hidden,
                                names capped at 5 with "+ N more"). If the app
                                already exists it is left untouched and you are
                                only asked to trigger a redeploy (or, if it has
                                no server yet, pointed to dollardeploy.com).
  --path <dir>                  Folder to deploy (default: current directory)
  --yes                         Skip the local-deploy confirmation prompt
  --url <github-url>            Deploy from a GitHub repository
  --template <id>               Deploy from a template
  --appId <id>                  Redeploy an existing app
  --hostId <id>                 Deploy to an existing host ID
  --create-host                 Create a new host for deployment
  --name <name>                 App name
  --sourceBranch <branch>       Branch to deploy from (default: current branch)
  --env NAME=VALUE              Set environment variable (can be specified multiple times)
  --set:<key> <value>           Set app property
  --provider <provider>         Provider for --create-host (default: hetzner)
  --type <type>                 Instance type for --create-host
  --region <region>             Region for --create-host
  --services <list>             Services for --create-host (default: docker)
  --timeout <ms>                Timeout in ms (default: 10 minutes)

APP CREATE / MODIFY OPTIONS
  --name <name>                 App name (required for create)
  --url <github-url>            GitHub repository URL
  --type <type>                 App type: next, react, react-static, docker-compose, native, java, php
  --hostId <id>                 Host to assign the app to
  --hostname <hostname>         Hostname for the app
  --mainPort <port>             Main port the app listens on
  --sourcePath <path>           Source path within the repository
  --sourceBranch <branch>       Branch to deploy from
  --startScript <script>        Start script (e.g. "start")
  --startCmd <cmd>              Start command (e.g. "node server.js")
  --buildScript <script>        Build script (e.g. "build")
  --buildCmd <cmd>              Build command (e.g. "npm run build")
  --installCmd <cmd>            Install command (e.g. "npm install")
  --buildPath <path>            Build output path (for static builds, defaults to "dist")
  --webPath <path>              Web root path (for php apps, defaults to ".")
  --dockerComposeFile <file>    Docker Compose file path (default: docker-compose.yml)
  --preStartCmd <cmd>           Command to run before start
  --postStartCmd <cmd>          Command to run after start
  --description <text>          App description
  --env NAME=VALUE              Set environment variable (can be specified multiple times)

APP BUILD OPTIONS
  --deploy                      Deploy after building
  --timeout <ms>                Timeout in ms (default: 10 minutes)

TEMPLATE OPTIONS
  --id <id>                     Template ID
  [--search] <search>           Search templates by name or tags

SSH OPTIONS
  --name <name>                 Key name (default: cli-added-key)

EXAMPLES
  # Authenticate
  ddc auth

  # List all hosts
  ddc host list --json

  # Create a host on Hetzner
  ddc host create --name my-server --provider hetzner

  # List templates by name or tag
  ddc template list cms

  # Create an app
  ddc app create --name myapp --url https://github.com/org/repo --type next --env DATABASE_URL=postgres://localhost/db --env NODE_ENV=production

  # Modify an existing app
  ddc app modify <app-id> --name new-name --env API_KEY=secret

  # Deploy the git repo in the current folder (detects repo, env, shows overview)
  ddc deploy

  # Deploy the current folder without the confirmation prompt (CI-friendly)
  ddc deploy --yes

  # Deploy from GitHub to an existing host
  ddc app deploy --url https://github.com/org/repo --hostId <host-id>

  # Deploy from GitHub with automatically provisioned host
  ddc app deploy --url https://github.com/org/repo --create-host --provider hetzner

  # Deploy from a template
  ddc app deploy --template ghost-cms --hostId <host-id>

  # Redeploy an existing app
  ddc app deploy --appId <app-id>

  # Deploy a template
  ddc app deploy --template nextjs-boilerplate --hostId <host-id>

  # Build and deploy
  ddc app build <app-id> --deploy

  # Add SSH key from local file. DollarDeploy uses your private key to provision hosts on your behalf.
  ddc ssh add \${HOME}/.ssh/id_rsa [--name <name>]

  # List all SSH keys
  ddc ssh list [--name <name>]

ENVIRONMENT VARIABLES
  DOLLARDEPLOY_API_KEY          API key (can also use ddc auth or --api-key)
  DOLLARDEPLOY_BASE_URL         API base URL (default: https://dollardeploy.com)

DOCUMENTATION
  CLI docs: https://docs.dollardeploy.com/cli
  API docs: https://dollardeploy.com/apidocs
  Use DollarDeploy in AI agents: https://docs.dollardeploy.com/mcp/
  Install Claude Code skill: https://github.com/dollardeploy/agents/
`);
};

// ─── Main ────────────────────────────────────────────────────────────────────

const main = async () => {
  const { positional, flags } = parseArgs(process.argv.slice(2));

  // Global flags
  if (flags.verbose) {
    process.env.NEXT_PUBLIC_LOG_VERBOSE = "1";
  }

  jsonOutput = flags.json === true;

  if (flags.version) {
    logger.info(`ddc v${packageJson.version}`);
    process.exit(0);
  }

  const command = positional[0];
  const subcommand = positional[1];

  if (!command) {
    showHelp();
    process.exit(flags.help ? 0 : 1);
  }

  if (command === "version") {
    logger.info(`ddc v${packageJson.version}`);
    process.exit(0);
  }

  if (command === "help") {
    showHelp();
    process.exit(0);
  }

  try {
    // Auth doesn't need an API key, except `auth status` which is an alias of `user`
    const isAuthStatus = command === "auth" && subcommand === "status";
    if (command === "auth" && !isAuthStatus) {
      await cmdAuth(null, positional.slice(1), flags);
      return;
    }

    // All other commands require auth
    const flagApiKey = flags["api-key"] || flags.apiKey;
    const auth = flagApiKey
      ? { apiKey: flagApiKey, baseUrl: flags["base-url"] || flags.baseUrl, source: "flag" }
      : findAuth(flags["base-url"] || flags.baseUrl);

    // Sign in again only for a key from the auth file and when someone is at the terminal.
    // Keys from --api-key or DOLLARDEPLOY_API_KEY, and CI runs, fail and keep the auth file.
    // Only against the server the key was saved for: a --base-url or DOLLARDEPLOY_BASE_URL
    // pointing elsewhere must not replace the saved token. Checked last, so keys from flags or
    // env never read the auth file here.
    const canRelogin =
      auth.source === "file" &&
      process.stdin.isTTY &&
      process.stderr.isTTY &&
      auth.baseUrl === (readAuthFile().baseUrl ?? DEFAULT_BASE_URL);
    const handleInvalidToken = () => {
      logger.info("Your DollarDeploy token is unknown or was revoked, signing in again...");
      return browserLogin(auth.baseUrl, { noBrowser: isNoBrowserLogin(flags) });
    };

    const api = createApiClient(auth, {
      onInvalidToken: canRelogin ? handleInvalidToken : undefined
    });

    if (command === "user" || isAuthStatus) {
      await cmdUser(api);
    } else if (command === "host") {
      if (subcommand === "prepare") {
        await cmdHostPrepare(api, positional.slice(2), flags);
      } else if (subcommand === "list" || subcommand === "ls") {
        await cmdHostList(api, positional.slice(2), flags);
      } else if (subcommand === "get") {
        await cmdHostGet(api, positional.slice(2), flags);
      } else if (subcommand === "create") {
        await cmdHostCreate(api, positional.slice(2), flags);
      } else if (subcommand === "update" || subcommand === "modify") {
        await cmdHostUpdate(api, positional.slice(2), flags);
      } else if (subcommand === "provision") {
        await cmdHostProvision(api, positional.slice(2), flags);
      } else if (subcommand === "deprovision") {
        await cmdHostDeprovision(api, positional.slice(2), flags);
      } else if (subcommand === "test") {
        await cmdHostTest(api, positional.slice(2), flags);
      } else if (subcommand === "inspect") {
        await cmdHostInspect(api, positional.slice(2), flags);
      } else if (subcommand === "service" || subcommand === "services") {
        await cmdHostService(api, positional.slice(2), flags);
      } else if (subcommand === "backup") {
        await cmdHostBackup(api, positional.slice(2), flags);
      } else if (subcommand === "destroy") {
        await cmdHostDestroy(api, positional.slice(2), flags);
      } else if (subcommand === "remove" || subcommand === "rm") {
        await cmdHostRemove(api, positional.slice(2), flags);
      } else {
        logger.error(
          `ddc host <prepare|list|get|create|update|provision|deprovision|test|inspect|service|destroy|remove>`
        );
        process.exit(1);
      }
    } else if (command === "app") {
      if (subcommand === "list" || subcommand === "ls") {
        await cmdAppList(api, positional.slice(2), flags);
      } else if (subcommand === "get") {
        await cmdAppGet(api, positional.slice(2), flags);
      } else if (subcommand === "create") {
        await cmdAppCreate(api, positional.slice(2), flags);
      } else if (subcommand === "modify") {
        await cmdAppModify(api, positional.slice(2), flags);
      } else if (subcommand === "build") {
        await cmdAppBuild(api, positional.slice(2), flags);
      } else if (subcommand === "deploy") {
        await cmdAppDeploy(api, positional.slice(2), flags);
      } else if (subcommand === "health") {
        await cmdAppHealth(api, positional.slice(2), flags);
      } else if (subcommand === "builds") {
        await cmdAppBuilds(api, positional.slice(2), flags);
      } else if (subcommand === "env") {
        await cmdAppEnv(api, positional.slice(2), flags);
      } else if (subcommand === "scan") {
        await cmdAppScan(api, positional.slice(2), flags);
      } else if (subcommand === "patch") {
        await cmdAppPatch(api, positional.slice(2), flags);
      } else if (subcommand === "pr") {
        await cmdAppPr(api, positional.slice(2), flags);
      } else if (subcommand === "backup") {
        await cmdAppBackup(api, positional.slice(2), flags);
      } else if (subcommand === "remove" || subcommand === "rm") {
        await cmdAppRemove(api, positional.slice(2), flags);
      } else {
        logger.error(`ddc app <list|get|create|modify|build|deploy|remove>`);
        process.exit(1);
      }
    } else if (command === "deploy") {
      await cmdAppDeploy(api, positional.slice(1), flags);
    } else if (command === "build") {
      await cmdAppBuild(api, positional.slice(1), flags);
    } else if (command === "ssh") {
      if (subcommand === "list" || subcommand === "ls") {
        await cmdSshList(api, positional.slice(2), flags);
      } else if (subcommand === "add") {
        await cmdSshAdd(api, positional.slice(2), flags);
      } else if (subcommand === "remove" || subcommand === "rm") {
        await cmdSshRemove(api, positional.slice(2), flags);
      } else {
        logger.error(`ddc ssh <list|add|remove>`);
        process.exit(1);
      }
    } else if (command === "template") {
      if (subcommand === "list" || subcommand === "ls") {
        await cmdTemplateList(api, positional.slice(2), flags);
      } else {
        logger.error(`ddc template <list>`);
        process.exit(1);
      }
    } else if (command === "task") {
      await cmdTask(api, positional.slice(1), flags);
    } else if (command === "agent" || command === "agents") {
      await cmdAgent(api, positional.slice(1), flags);
    } else if (command === "backup" || command === "backups") {
      await cmdBackup(api, positional.slice(1), flags);
    } else if (command === "cron") {
      await cmdCron(api, positional.slice(1), flags);
    } else if (command === "logs") {
      await cmdLogs(api, positional.slice(1), flags);
    } else if (command === "provision") {
      await cmdProvision(api, positional.slice(1), flags);
    } else {
      logger.info(
        `ddc <auth|user|host|app|deploy|build|ssh|template|task|cron|logs|provision|version|help>`
      );
      process.exit(1);
    }
  } catch (error) {
    if (jsonOutput) {
      logger.warn(JSON.stringify({ error: error.message }, null, 2));
    } else {
      logger.warn(`Error: ${error.message}`);
      logger.verbose(error.stack);
    }
    process.exit(1);
  }
};

if (require.main === module) {
  main();
}

module.exports = {
  toAgentType,
  browserLogin,
  createApiClient,
  createPkce,
  isInvalidTokenResponse,
  isNoBrowserLogin,
  OAUTH_LOGIN_TIMEOUT,
  parseArgs,
  revokePreviousToken,
  parseCallbackUrl,
  startCallbackServer,
  REVOKED_TOKEN_MESSAGE,
  waitForTask,
  waitForAppHealth,
  parseEnvAssignments,
  collectPatchFiles,
  formatPatchRow,
  patchChainFrom,
  followAgentRun,
  summarizeToolArgs,
  formatScanSummary
};
