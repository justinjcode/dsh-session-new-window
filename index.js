/**
 * Host half of dsh-session-window.
 *
 * DSH Desktop does not expose a plugin API for creating a second Electron
 * window. This Host therefore starts one small AppKit helper per request:
 * an NSWindow with a WKWebView, loaded through osascript. The helper receives
 * the Host's authenticated entry URL directly from the webserver entry-url
 * event; that token-bearing URL is never returned to the page.
 */
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

export const ROUTE_PATH = "/dsh-session-window/open";
export const CONFIRM_HEADER = "x-dsh-session-window";
export const SESSION_ID_PATTERN = /^[A-Za-z0-9._:@+-]{1,160}$/;
export const HELPER_PATH = fileURLToPath(new URL("./native/system-window.jxa", import.meta.url));

const HELPER_READY = "DSH_SESSION_WINDOW_READY";
const STARTUP_TIMEOUT_MS = 12000;
const MAX_BODY_LENGTH = 4096;
const liveHelpers = new Set();
let exitHookInstalled = false;

function respond(res, status, value) {
  try {
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    });
    res.end(JSON.stringify(value));
  } catch {}
}

/** Allow the desktop app origin and local web clients, never a foreign site. */
function requestOriginAllowed(req) {
  const origin = req.headers.origin;
  if (typeof origin !== "string" || origin === "") return true;
  return origin === "dsh-app://app"
    || /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/iu.test(origin);
}

function readOpenRequest(req) {
  return new Promise((resolve) => {
    let body = "";
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    req.on("data", (chunk) => {
      if (settled) return;
      body += chunk;
      if (body.length > MAX_BODY_LENGTH) {
        finish(null);
        try { req.destroy(); } catch {}
      }
    });
    req.on("end", () => {
      if (settled) return;
      let parsed = null;
      try { parsed = JSON.parse(body === "" ? "{}" : body); } catch {}
      const sessionId = parsed !== null && typeof parsed === "object" ? parsed.sessionId : undefined;
      finish(typeof sessionId === "string" && SESSION_ID_PATTERN.test(sessionId) ? sessionId : null);
    });
    req.on("error", () => finish(null));
  });
}

export function platformSupported(platform = process.platform) {
  return platform === "darwin";
}

/** The Host was spawned inside the DSH Desktop app rather than a plain dsh web server. */
export function inDesktopHost() {
  return typeof process.versions.electron === "string" && process.versions.electron !== "";
}

/** Build the URL one helper window loads, including its session hash marker. */
export function systemWindowTarget(authenticatedUrl, sessionId) {
  if (typeof authenticatedUrl !== "string" || authenticatedUrl === "") return null;
  if (typeof sessionId !== "string" || !SESSION_ID_PATTERN.test(sessionId)) return null;
  let url;
  try { url = new URL(authenticatedUrl); } catch { return null; }
  url.hash = "dsh-session-window=" + encodeURIComponent(sessionId);
  return url.href;
}

/**
 * Pick the authenticated client URL contributed through `webserver/entry-url`.
 * Only a URL for this server's origin and mount with exactly one non-empty
 * token parameter is usable.
 */
export function tokenEntryUrl(baseUrl, entries) {
  let root;
  try { root = new URL(baseUrl); } catch { return null; }
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (entry === null || typeof entry !== "object" || typeof entry.url !== "string") continue;
    let url;
    try { url = new URL(entry.url); } catch { continue; }
    if (url.origin !== root.origin || url.pathname !== root.pathname) continue;
    const tokens = url.searchParams.getAll("token");
    if (tokens.length !== 1 || tokens[0] === "") continue;
    return url.href;
  }
  return null;
}

export function authenticatedClientUrl(webCtx) {
  let baseUrl;
  try { baseUrl = webCtx.webServer.getOrigin() + "/"; } catch { return null; }
  const entries = [];
  try {
    // WebServer is the event's `this`; 0.3.x listeners are filtered through it.
    webCtx.emit(webCtx.webServer, "webserver/entry-url", baseUrl, entries);
  } catch {
    return null;
  }
  return tokenEntryUrl(baseUrl, entries);
}

function redact(text) {
  return String(text).replace(/([?&]token=)[^&\s]+/gi, "$1[redacted]");
}

function killHelper(child) {
  try {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  } catch {}
}

/** Close every helper still alive when the Host exits. Installed once per process. */
function installExitHook() {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once("exit", () => {
    for (const child of liveHelpers) killHelper(child);
    liveHelpers.clear();
  });
}

/**
 * Start one osascript window helper and wait until it reports that its native
 * window is on screen. A helper that exits early or never reports ready is
 * treated as a failure instead of a silent no-op.
 */
function startHelper(target) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(
        "/usr/bin/osascript",
        ["-l", "JavaScript", HELPER_PATH, target],
        { detached: true, stdio: ["ignore", "ignore", "pipe"] },
      );
    } catch {
      reject(Object.assign(new Error("could not start the window helper"), { code: "spawn" }));
      return;
    }
    liveHelpers.add(child);
    let settled = false;
    let output = "";
    let timer = null;
    const clearTimer = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };
    const fail = (code, detail) => {
      if (settled) return;
      settled = true;
      clearTimer();
      liveHelpers.delete(child);
      try { child.kill(); } catch {}
      const error = new Error(detail || code);
      error.code = code;
      reject(error);
    };
    timer = setTimeout(
      () => fail("helper-timeout", "the window helper did not become ready"),
      STARTUP_TIMEOUT_MS,
    );
    child.once("error", (error) => {
      fail("spawn", String(error));
    });
    child.once("exit", (code, signal) => {
      liveHelpers.delete(child);
      if (settled) return;
      settled = true;
      clearTimer();
      const detail = redact(output.trim()).slice(-1200);
      const error = new Error(
        "window helper exited before ready: "
        + (detail || "code=" + String(code) + " signal=" + String(signal)),
      );
      error.code = "helper-exit";
      reject(error);
    });
    child.stderr.on("data", (chunk) => {
      output = (output + String(chunk)).slice(-8192);
      if (!settled && output.includes(HELPER_READY)) {
        settled = true;
        clearTimer();
        resolve(child);
      }
    });
    child.unref();
  });
}

async function handleOpen(webCtx, req, res) {
  if (req.method !== "POST") {
    respond(res, 405, { ok: false, error: "method" });
    return;
  }
  if (!requestOriginAllowed(req)) {
    respond(res, 403, { ok: false, error: "origin" });
    return;
  }
  if (req.headers[CONFIRM_HEADER] !== "1") {
    respond(res, 403, { ok: false, error: "confirm" });
    return;
  }
  if (!platformSupported()) {
    respond(res, 200, { ok: false, error: "unsupported-platform", platform: process.platform });
    return;
  }
  if (!inDesktopHost()) {
    respond(res, 200, { ok: false, error: "not-desktop" });
    return;
  }
  const sessionId = await readOpenRequest(req);
  if (sessionId === null) {
    respond(res, 400, { ok: false, error: "session" });
    return;
  }
  const authenticatedUrl = authenticatedClientUrl(webCtx);
  if (authenticatedUrl === null) {
    respond(res, 503, { ok: false, error: "auth" });
    return;
  }
  const target = systemWindowTarget(authenticatedUrl, sessionId);
  if (target === null) {
    respond(res, 400, { ok: false, error: "session" });
    return;
  }
  try {
    await startHelper(target);
    respond(res, 200, { ok: true, platform: process.platform });
  } catch (error) {
    console.warn(
      "[dsh-session-window] could not open a system window: "
      + redact(error instanceof Error ? error.message : String(error)).slice(0, 600),
    );
    respond(res, 502, { ok: false, error: "window-failed" });
  }
}

export function apply(ctx) {
  installExitHook();
  ctx.inject(["webServer"], (webCtx) => {
    webCtx.effect(
      () => webCtx.webServer.register({
        kind: "exact",
        path: ROUTE_PATH,
        handler: (req, res) => {
          void handleOpen(webCtx, req, res);
        },
      }),
      "dsh-session-window: open route",
    );
  });
}
