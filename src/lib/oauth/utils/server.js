import http from "http";
import { URL } from "url";
import { CODEX_CONFIG } from "../constants/oauth.js";
import { XAI_CONFIG } from "../constants/xai.js";
import { CHATGPT_FIXED_PORT } from "open-sse/config/chatgpt.js";

// Loopback origin guard for local callback proxies.
// Legit OAuth redirects are top-level navigations (no `Origin` header); a cross-site
// page issuing `fetch(..., {mode:"no-cors"})` to scan + hit 127.0.0.1 always sends
// `Origin: https://attacker`. Reject any non-loopback Origin to block login-CSRF.
function isLoopbackOrigin(origin) {
  if (!origin) return true; // navigation redirect — allow
  return /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin);
}

/**
 * Start a local HTTP server to receive OAuth callback
 * @param {Function} onCallback - Called with query params when callback received
 * @param {number} fixedPort - Optional fixed port number (default: random)
 * @returns {Promise<{server: http.Server, port: number, close: Function}>}
 */
export function startLocalServer(onCallback, fixedPort = null) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, `http://localhost`);

      if (url.pathname === "/callback" || url.pathname === "/auth/callback") {
        const params = Object.fromEntries(url.searchParams);

        // Send success response to browser with auto-close attempt
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>Authentication Successful</title>
  <style>
    body { font-family: system-ui; display: flex; justify-content: center; align-items: center; height: 100vh; margin: 0; background: #f5f5f5; }
    .container { text-align: center; padding: 2rem; background: white; border-radius: 8px; box-shadow: 0 2px 10px rgba(0,0,0,0.1); }
    .success { color: #22c55e; font-size: 3rem; }
    h1 { margin: 1rem 0; }
    p { color: #666; }
    #countdown { font-weight: bold; }
  </style>
</head>
<body>
  <div class="container">
    <div class="success">&#10003;</div>
    <h1>Authentication Successful</h1>
    <p id="message">Closing in <span id="countdown">3</span> seconds...</p>
  </div>
  <script>
    let count = 3;
    const countdown = document.getElementById("countdown");
    const message = document.getElementById("message");
    const timer = setInterval(() => {
      count--;
      countdown.textContent = count;
      if (count <= 0) {
        clearInterval(timer);
        window.close();
        setTimeout(() => {
          message.textContent = "Please close this tab manually.";
        }, 500);
      }
    }, 1000);
  </script>
</body>
</html>`);

        // Call callback with params
        onCallback(params);
      } else {
        res.writeHead(404);
        res.end("Not found");
      }
    });

    // Listen on fixed port or find available port
    const portToUse = fixedPort || 0;
    server.listen(portToUse, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        server,
        port,
        close: () => server.close(),
      });
    });

    server.on("error", (err) => {
      if (err.code === "EADDRINUSE" && fixedPort) {
        reject(new Error(`Port ${fixedPort} is already in use. Please close other applications using this port.`));
      } else {
        reject(err);
      }
    });
  });
}

/**
 * Wait for callback with timeout
 * @param {number} timeoutMs - Timeout in milliseconds
 * @returns {Promise<Object>} - Callback params
 */
export function waitForCallback(timeoutMs = 300000) {
  return new Promise((resolve, reject) => {
    let resolved = false;

    const timeout = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        reject(new Error("Authentication timeout"));
      }
    }, timeoutMs);

    const onCallback = (params) => {
      if (!resolved) {
        resolved = true;
        clearTimeout(timeout);
        resolve(params);
      }
    };

    // Return the callback function
    resolve.__onCallback = onCallback;
  });
}

const CALLBACK_PROXY_TIMEOUT_MS = 300000; // 5 minutes
const SESSION_TTL_MS = 10 * 60 * 1000; // 10 minutes

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderResultPage(success, message) {
  const color = success ? "#22c55e" : "#ef4444";
  const icon = success ? "&#10003;" : "&#10007;";
  const title = success ? "Authentication Successful" : "Authentication Failed";
  const safeMessage = escapeHtml(message);
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>${title}</title>
<style>body{font-family:system-ui;display:flex;justify-content:center;align-items:center;height:100vh;margin:0;background:#f5f5f5}.c{text-align:center;padding:2rem;background:#fff;border-radius:8px;box-shadow:0 2px 10px rgba(0,0,0,.1)}.i{color:${color};font-size:3rem}h1{margin:1rem 0}p{color:#666}</style>
</head><body><div class="c"><div class="i">${icon}</div><h1>${title}</h1><p>${safeMessage}</p><p>Closing in <span id="cd">3</span>s...</p>
<script>let n=3;const c=document.getElementById("cd");const t=setInterval(()=>{n--;c.textContent=n;if(n<=0){clearInterval(t);window.close();}},1000);</script>
</div></body></html>`;
}

/**
 * Create a fixed-port loopback callback proxy controller for an OAuth provider.
 * Mode A (server-side): if a session was registered for `state`, auto-exchange + save DB.
 * Mode B (channel fallback): otherwise 302 redirect to the app port's /callback route.
 */
export function createCallbackProxy({ provider, port, timeoutMs = CALLBACK_PROXY_TIMEOUT_MS, sessionTtlMs = SESSION_TTL_MS }) {
  let proxyServer = null;
  let proxyTimeout = null;
  const pendingExchanges = new Map();

  function evictExpiredSessions(now = Date.now()) {
    for (const [key, entry] of pendingExchanges) {
      if (now - entry.createdAt > sessionTtlMs) pendingExchanges.delete(key);
    }
  }

  function registerSession({ state, codeVerifier, redirectUri, meta }) {
    if (!state || !codeVerifier || !redirectUri) return false;
    evictExpiredSessions();
    pendingExchanges.set(state, {
      codeVerifier,
      redirectUri,
      ...(meta ? { meta } : {}),
      status: "pending",
      createdAt: Date.now(),
    });
    return true;
  }

  function getSessionStatus(state) {
    evictExpiredSessions();
    return pendingExchanges.get(state) || null;
  }

  function clearSession(state) {
    pendingExchanges.delete(state);
  }

  function stopProxy() {
    if (proxyTimeout) {
      clearTimeout(proxyTimeout);
      proxyTimeout = null;
    }
    if (proxyServer) {
      proxyServer.close();
      proxyServer = null;
    }
  }

  function startProxy(appPort) {
    return new Promise((resolve) => {
      if (proxyServer) {
        resolve({ success: true });
        return;
      }

      const server = http.createServer(async (req, res) => {
        const url = new URL(req.url, "http://localhost");
        if (url.pathname !== "/callback" && url.pathname !== "/auth/callback") {
          res.writeHead(404);
          res.end("Not found");
          return;
        }

        // Anti-CSRF: reject cross-origin fetches (legit redirects send no Origin)
        if (!isLoopbackOrigin(req.headers.origin)) {
          res.writeHead(403, { "Content-Type": "text/html; charset=utf-8" });
          res.end(renderResultPage(false, "Cross-origin callback rejected"));
          return;
        }

        const code = url.searchParams.get("code");
        const state = url.searchParams.get("state");
        const errorParam = url.searchParams.get("error");
        const callbackClientId = url.searchParams.get("client_id");
        const session = state ? getSessionStatus(state) : null;

        // Mode A: server-side exchange
        if (session) {
          if (session.status !== "pending") {
            res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
            res.end(renderResultPage(session.status === "done", session.status === "done" ? "You can close this window." : (session.error || "Callback already processed.")));
            return;
          }
          try {
            if (errorParam) {
              throw new Error(url.searchParams.get("error_description") || errorParam);
            }
            if (!code) throw new Error("No authorization code received");

            // Lazy import to avoid circular deps
            const { exchangeTokens } = await import("../providers.js");
            const { createProviderConnection } = await import("@/models");
            const exchangeMeta = (session.meta || callbackClientId)
              ? { ...(session.meta || {}), ...(callbackClientId ? { clientId: callbackClientId } : {}) }
              : undefined;
            const tokenData = await exchangeTokens(
              provider,
              code,
              session.redirectUri,
              session.codeVerifier,
              state,
              exchangeMeta
            );
            const expiresAt = tokenData.expiresIn
              ? new Date(Date.now() + tokenData.expiresIn * 1000).toISOString()
              : null;
            const connection = await createProviderConnection({
              provider,
              authType: "oauth",
              ...tokenData,
              expiresAt,
              testStatus: "active",
            });

            session.status = "done";
            session.connectionId = connection.id;
            session.email = connection.email;

            res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
            res.end(renderResultPage(true, "You can close this window."));
          } catch (err) {
            session.status = "error";
            session.error = err.message;
            res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
            res.end(renderResultPage(false, err.message));
          } finally {
            stopProxy();
          }
          return;
        }

        // Mode B: legacy channel fallback — 302 redirect to app /callback
        const redirectUrl = `http://localhost:${appPort}/callback${url.search}`;
        res.writeHead(302, { Location: redirectUrl });
        res.end();
        stopProxy();
      });

      server.listen(port, "127.0.0.1", () => {
        proxyServer = server;
        proxyTimeout = setTimeout(() => stopProxy(), timeoutMs);
        resolve({ success: true });
      });

      server.on("error", (err) => {
        if (err.code === "EADDRINUSE") {
          resolve({ success: false, reason: "port_busy" });
        } else {
          resolve({ success: false, reason: err.message });
        }
      });
    });
  }

  return {
    provider,
    port,
    registerSession,
    getSessionStatus,
    clearSession,
    startProxy,
    stopProxy,
  };
}

export const CALLBACK_PROXIES = {
  codex: createCallbackProxy({ provider: "codex", port: CODEX_CONFIG.fixedPort }),
  xai: createCallbackProxy({ provider: "xai", port: XAI_CONFIG.loopbackPort || 56121 }),
  chatgpt: createCallbackProxy({ provider: "chatgpt", port: CHATGPT_FIXED_PORT }),
};

export const registerCodexSession = CALLBACK_PROXIES.codex.registerSession;
export const getCodexSessionStatus = CALLBACK_PROXIES.codex.getSessionStatus;
export const clearCodexSession = CALLBACK_PROXIES.codex.clearSession;
export const startCodexProxy = CALLBACK_PROXIES.codex.startProxy;
export const stopCodexProxy = CALLBACK_PROXIES.codex.stopProxy;

export const registerXaiSession = CALLBACK_PROXIES.xai.registerSession;
export const getXaiSessionStatus = CALLBACK_PROXIES.xai.getSessionStatus;
export const clearXaiSession = CALLBACK_PROXIES.xai.clearSession;
export const startXaiProxy = CALLBACK_PROXIES.xai.startProxy;
export const stopXaiProxy = CALLBACK_PROXIES.xai.stopProxy;

export const registerChatgptSession = CALLBACK_PROXIES.chatgpt.registerSession;
export const getChatgptSessionStatus = CALLBACK_PROXIES.chatgpt.getSessionStatus;
export const clearChatgptSession = CALLBACK_PROXIES.chatgpt.clearSession;
export const startChatgptProxy = CALLBACK_PROXIES.chatgpt.startProxy;
export const stopChatgptProxy = CALLBACK_PROXIES.chatgpt.stopProxy;

