// frontend/api/client.js
//
// Centralized API client (spec §5 — "Do NOT scatter raw fetch() calls
// across every UI function"). Every other file under api/ goes through
// `request()` here. Typed via JSDoc rather than TypeScript so this can
// run directly in the browser with no build step, same as the rest of
// this prototype; the shapes below are the "strongly typed request/
// response interfaces" the spec asks for — see types.js for the shared
// typedefs referenced throughout.
//
// Token persistence: this file tries `window.storage` (Claude's
// artifact-persistence API) first, since this file is often previewed
// inside an artifact iframe where localStorage is explicitly unsupported
// and fails. If `window.storage` isn't present (e.g. you've downloaded
// this project and are running it as a normal static site against your
// own backend), it falls back to `localStorage`. If neither is
// available it falls back to an in-memory variable, which means the
// session will NOT survive a real page reload — a console warning is
// logged so this isn't a silent surprise. For a real production
// deployment outside of Claude's preview, localStorage (or better, an
// httpOnly refresh-token cookie issued by the backend) is the normal
// choice; adapt `TokenStore` below if you go that route.

export const LOCAL_API_BASE = "http://localhost:8000";
const PRODUCTION_API_BASE = "https://around-1ouj.onrender.com";

function withoutTrailingSlash(url) {
  return url.replace(/\/+$/, "");
}

export function resolveApiBase({ configuredBase } = {}) {
  const configured = configuredBase ?? window.AROUND_API_BASE;
  if (configured) return withoutTrailingSlash(configured);

  // Always talk to the Render backend by default, even when the frontend is
  // served locally. Set window.AROUND_API_BASE = LOCAL_API_BASE to use a
  // backend running on this machine instead.
  return PRODUCTION_API_BASE;
}

export const API_BASE = resolveApiBase();

export function getWebSocketBase(apiBase = API_BASE) {
  const url = new URL(apiBase);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.origin;
}

const TOKEN_KEY = "around:auth_token";

const TokenStore = {
  _memory: null,
  _mode: null, // 'artifact-storage' | 'localStorage' | 'memory'

  async init() {
    if (this._mode) return;
    if (typeof window !== "undefined" && window.storage && typeof window.storage.get === "function") {
      this._mode = "artifact-storage";
      return;
    }
    try {
      if (typeof window !== "undefined" && window.localStorage) {
        window.localStorage.setItem("__around_probe__", "1");
        window.localStorage.removeItem("__around_probe__");
        this._mode = "localStorage";
        return;
      }
    } catch (_) { /* storage disabled/unavailable — fall through */ }
    this._mode = "memory";
    console.warn(
      "[Around] No persistent storage available — you'll be signed out on refresh. " +
      "This is expected inside some preview sandboxes; a normal deployment has localStorage available."
    );
  },

  async get() {
    await this.init();
    if (this._mode === "artifact-storage") {
      try {
        const result = await window.storage.get(TOKEN_KEY, false);
        return result ? result.value : null;
      } catch (_) {
        return null; // key doesn't exist yet
      }
    }
    if (this._mode === "localStorage") {
      return window.localStorage.getItem(TOKEN_KEY);
    }
    return this._memory;
  },

  async set(token) {
    await this.init();
    if (this._mode === "artifact-storage") {
      try { await window.storage.set(TOKEN_KEY, token, false); } catch (e) { console.error("[Around] token save failed", e); }
      return;
    }
    if (this._mode === "localStorage") {
      window.localStorage.setItem(TOKEN_KEY, token);
      return;
    }
    this._memory = token;
  },

  async clear() {
    await this.init();
    if (this._mode === "artifact-storage") {
      try { await window.storage.delete(TOKEN_KEY, false); } catch (_) { /* already gone */ }
      return;
    }
    if (this._mode === "localStorage") {
      window.localStorage.removeItem(TOKEN_KEY);
      return;
    }
    this._memory = null;
  },
};

/**
 * Normalized API error. `status` is the HTTP status code (0 for
 * network-level failures where the request never reached the server).
 * `code` is a short machine string when the backend supplied one
 * (attendance_rules.py's Decision.reason values surface here as the
 * `detail` string — see note in events.js about mapping those).
 */
export class ApiError extends Error {
  constructor(message, status, detail) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.detail = detail;
  }
  get isNetworkError() { return this.status === 0; }
  get isAuthError() { return this.status === 401; }
}

/**
 * One retry, after a short delay, for a genuine fetch()-level failure
 * (DNS, connection refused, a dropped connection) only — never for an
 * HTTP error response, which fetch() resolves normally rather than
 * rejecting. This is aimed at exactly the class of failure users have
 * reported as "Can't reach the server" that a live server-side check
 * couldn't reproduce: a transient blip, or the first request landing
 * while a backend instance is still coming up, both of which a second
 * attempt a moment later commonly clears on its own. A hard failure
 * (backend genuinely down, request truly blocked) still fails the same
 * way, just ~1.5s later — the retry can only help, never make a real
 * failure worse.
 */
async function fetchWithOneRetry(url, fetchOpts) {
  try {
    return await fetch(url, fetchOpts);
  } catch (firstErr) {
    await new Promise(resolve => setTimeout(resolve, 1500));
    try {
      return await fetch(url, fetchOpts);
    } catch (secondErr) {
      throw secondErr;
    }
  }
}

/**
 * @param {string} path - e.g. "/events/123/join"
 * @param {{method?: string, body?: any, auth?: boolean, query?: Record<string,any>}} [opts]
 */
async function request(path, opts = {}) {
  const { method = "GET", body, auth = true, query } = opts;

  let url = API_BASE + path;
  if (query) {
    const qs = Object.entries(query)
      .filter(([, v]) => v !== undefined && v !== null)
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
      .join("&");
    if (qs) url += (url.includes("?") ? "&" : "?") + qs;
  }

  const headers = { "Content-Type": "application/json" };
  if (auth) {
    const token = await TokenStore.get();
    if (token) headers["Authorization"] = `Bearer ${token}`;
  }

  const fetchOpts = {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  };

  let res;
  try {
    res = await fetchWithOneRetry(url, fetchOpts);
  } catch (networkErr) {
    // fetch() throws on DNS failure, connection refused, CORS block, a
    // dropped connection mid-request, etc. — this is the "backend
    // unavailable" case from spec §21. The real browser-level reason
    // (e.g. "Failed to fetch", a specific CORS violation message, or a
    // timeout) was previously discarded here entirely — logging it is
    // the difference between "can't reach the server" being the whole
    // story and it being a starting point for actually diagnosing a
    // report of this happening in production.
    console.error(`[Around] network-level failure calling ${method} ${path}:`, networkErr);
    throw new ApiError("Can't reach Around's server. Check your connection and try again.", 0, networkErr && networkErr.message);
  }

  let data = null;
  const text = await res.text();
  if (text) {
    try { data = JSON.parse(text); } catch (_) { data = text; }
  }

  if (!res.ok) {
    const detail = (data && typeof data === "object" && "detail" in data) ? data.detail : null;
    const message = detail || `Request failed (${res.status})`;
    if (res.status === 401) {
      // expired/invalid token — clear it so the app doesn't keep retrying
      // with a dead token; the UI layer is responsible for redirecting to
      // the login screen when it sees an ApiError with isAuthError.
      await TokenStore.clear();
    }
    throw new ApiError(message, res.status, detail);
  }

  return data;
}

export const apiClient = {
  request,
  tokens: TokenStore,
  get: (path, opts) => request(path, { ...opts, method: "GET" }),
  post: (path, body, opts) => request(path, { ...opts, method: "POST", body }),
  patch: (path, body, opts) => request(path, { ...opts, method: "PATCH", body }),
  delete: (path, opts) => request(path, { ...opts, method: "DELETE" }),
};

/**
 * Quick reachability check with a short timeout, used once on boot to
 * decide between "real backend available" and "offline/demo mode" (see
 * app.js). Deliberately does NOT throw — returns a boolean — since a
 * failed health check is an expected, normal outcome (e.g. this file
 * opened standalone with no backend running), not an error to surface.
 */
export async function isBackendReachable(timeoutMs = 1500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(API_BASE + "/health", { signal: controller.signal });
    return res.ok;
  } catch (_) {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Cold-start-aware backend check, built on isBackendReachable() above
 * without changing it. A single 1.5s check (what boot() used to call
 * directly) almost always fails against a Render free-tier instance
 * that's spun down from inactivity — cold starts commonly take
 * 30-60s+, so that one check would incorrectly drop straight into
 * demo/offline mode every time the backend was merely asleep, not
 * actually down.
 *
 * This retries on a fixed, non-hammering interval (one attempt every
 * `intervalMs`, not a tight loop) until either a check succeeds or
 * `totalTimeoutMs` elapses — at the defaults, ~19 requests total
 * against one lightweight /health endpoint over ~75s, which is well
 * within what a free-tier service is expected to handle and nowhere
 * near continuous polling. `onStatusChange` lets the caller show
 * "Checking..." then "Waking up..." without this module knowing
 * anything about the DOM.
 *
 * @param {{onStatusChange?: (status: 'checking'|'waking') => void, totalTimeoutMs?: number, intervalMs?: number, attemptTimeoutMs?: number}} [opts]
 * @returns {Promise<boolean>} true the moment any attempt succeeds, false once the whole window elapses with no success
 */
export async function waitForBackend(opts = {}) {
  const { onStatusChange, totalTimeoutMs = 75000, intervalMs = 4000, attemptTimeoutMs = 4000 } = opts;
  const start = Date.now();

  if (onStatusChange) onStatusChange("checking");
  if (await isBackendReachable(attemptTimeoutMs)) return true;

  if (onStatusChange) onStatusChange("waking");
  while (Date.now() - start < totalTimeoutMs) {
    await new Promise(resolve => setTimeout(resolve, intervalMs));
    if (await isBackendReachable(attemptTimeoutMs)) return true;
  }
  return false;
}
