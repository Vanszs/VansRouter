import { PROVIDERS, PROVIDER_OAUTH } from "../config/providers.js";
import { OAUTH_ENDPOINTS, REFRESH_LEAD_MS } from "../config/appConstants.js";
import { dedupRefresh } from "./tokenRefresh/dedup.js";
import { refreshGoogleAiPlanToken } from "./googleAiPlanAuth.js";
import {
  refreshXaiToken,
  refreshAccessToken,
  refreshKimiToken,
  refreshClineToken,
  refreshClaudeOAuthToken,
  refreshGoogleToken,
  refreshQwenToken,
  refreshCodexToken,
  refreshKiroToken,
  refreshIflowToken,
  refreshGitHubToken,
  refreshCopilotToken,
  refreshCodebuddyToken,
  refreshCodebuddyIntlToken,
  refreshTraeToken,
  refreshZedToken,
  refreshWindsurfToken,
  refreshMiniMaxCodeToken,
  refreshNousToken,
  classifyOAuthRefreshError,
} from "./tokenRefresh/providers/index.js";

// Re-export all provider refresh functions (preserves public API for all consumers)
export {
  refreshAccessToken,
  refreshKimiToken,
  refreshClineToken,
  refreshClaudeOAuthToken,
  refreshGoogleToken,
  refreshQwenToken,
  refreshCodexToken,
  refreshKiroToken,
  refreshIflowToken,
  refreshGitHubToken,
  refreshCopilotToken,
  refreshCodebuddyToken,
  refreshCodebuddyIntlToken,
  refreshTraeToken,
  refreshZedToken,
  refreshWindsurfToken,
  refreshMiniMaxCodeToken,
  refreshNousToken,
  classifyOAuthRefreshError,
};

export const TOKEN_EXPIRY_BUFFER_MS = 5 * 60 * 1000;

export function isUnrecoverableRefreshError(result) {
  return (
    result &&
    typeof result === "object" &&
    (result.error === "unrecoverable_refresh_error" ||
      result.error === "refresh_token_reused" ||
      result.error === "invalid_request" ||
      result.error === "invalid_grant")
  );
}

export function getRefreshLeadMs(provider) {
  if (REFRESH_LEAD_MS[provider]) return REFRESH_LEAD_MS[provider];
  // Legacy id after kimi-coding → kimi merge
  if (provider === "kimi-coding" && REFRESH_LEAD_MS.kimi) return REFRESH_LEAD_MS.kimi;
  return TOKEN_EXPIRY_BUFFER_MS;
}

export function parseVertexSaJson(apiKey) {
  if (typeof apiKey !== "string") return null;
  try {
    const parsed = JSON.parse(apiKey);
    if (parsed.type === "service_account" && parsed.client_email && parsed.private_key && parsed.project_id) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

// Cache Vertex tokens keyed by service account email { token, expiresAt }
const vertexTokenCache = new Map();

export async function refreshVertexToken(saJson, log) {
  const cacheKey = saJson.client_email;
  const cached = vertexTokenCache.get(cacheKey);

  if (cached && cached.expiresAt - Date.now() > 5 * 60 * 1000) {
    return { accessToken: cached.token, expiresAt: cached.expiresAt };
  }

  try {
    const { SignJWT, importPKCS8 } = await import("jose");
    log?.debug?.("TOKEN_REFRESH", `Vertex minting token for ${saJson.client_email}`);
    const privateKey = await importPKCS8(saJson.private_key.replace(/\\n/g, "\n"), "RS256");
    const now = Math.floor(Date.now() / 1000);

    const jwt = await new SignJWT({ scope: "https://www.googleapis.com/auth/cloud-platform" })
      .setProtectedHeader({ alg: "RS256" })
      .setIssuer(saJson.client_email)
      .setAudience(OAUTH_ENDPOINTS.google.token)
      .setIssuedAt(now)
      .setExpirationTime(now + 3600)
      .sign(privateKey);

    const res = await fetch(OAUTH_ENDPOINTS.google.token, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: jwt,
      }),
    });

    if (!res.ok) {
      const err = await res.text();
      log?.error?.("TOKEN_REFRESH", `Vertex token mint failed: ${err}`);
      return null;
    }

    const { access_token, expires_in } = await res.json();
    const expiresAt = Date.now() + (expires_in ?? 3600) * 1000;

    vertexTokenCache.set(cacheKey, { token: access_token, expiresAt });
    log?.info?.("TOKEN_REFRESH", `Vertex token minted for ${saJson.client_email}`);

    return { accessToken: access_token, expiresAt };
  } catch (error) {
    log?.error?.("TOKEN_REFRESH", `Vertex token error: ${error.message}`);
    return null;
  }
}

function vertexRefreshHandler(c, log) {
  const saJson = parseVertexSaJson(c.apiKey);
  if (!saJson) return null;
  return refreshVertexToken(saJson, log);
}

const CHATGPT_UNRECOVERABLE_CODES = new Set([
  "invalid_grant",
  "invalid_refresh_token",
  "token_expired",
  "refresh_token_expired",
  "refresh_token_invalidated",
  "refresh_token_reused",
  "invalid_client",
]);

function chatgptEarliestRefreshMs(value) {
  if (typeof value === "number") return value * 1000;
  if (typeof value === "string") return Date.parse(value);
  return 0;
}

export async function refreshOpencodeToken(refreshToken, log) {
  const tokenUrl = PROVIDER_OAUTH["opencode-go"]?.tokenUrl;
  if (!tokenUrl || !refreshToken) return null;
  return dedupRefresh("opencode-console", refreshToken, async () => {
    try {
      const response = await fetch(tokenUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "User-Agent": PROVIDER_OAUTH["opencode-go"]?.userAgent || "opencode",
        },
        body: JSON.stringify({
          grant_type: "refresh_token",
          refresh_token: refreshToken,
          client_id: PROVIDER_OAUTH["opencode-go"]?.clientId,
        }),
        signal: AbortSignal.timeout(30000),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok || data?.error) {
        if (response.status === 400 && data?.error === "invalid_grant") {
          log?.warn?.("TOKEN_REFRESH", "OpenCode Console refresh token rejected — sign-in gone");
          return { error: "invalid_grant" };
        }
        log?.error?.("TOKEN_REFRESH", "Failed to refresh OpenCode Console token", {
          status: response.status,
          error: data?.error || `HTTP ${response.status}`,
        });
        return null;
      }
      if (!data?.access_token) {
        log?.error?.("TOKEN_REFRESH", "OpenCode Console refresh returned no access_token");
        return null;
      }
      return {
        accessToken: data.access_token,
        refreshToken: data.refresh_token || refreshToken,
        expiresIn: data.expires_in,
        ...(data.org_id ? { providerSpecificData: { orgId: data.org_id } } : {}),
      };
    } catch (error) {
      log?.error?.("TOKEN_REFRESH", `Error refreshing OpenCode Console token: ${error.message}`);
      return null;
    }
  }, log);
}

export async function refreshChatgptToken(credentials, log) {
  const clientId = credentials?.providerSpecificData?.clientId;
  if (typeof clientId !== "string" || !clientId.startsWith("oaiapp_") || !credentials?.refreshToken) {
    log?.warn?.("TOKEN_REFRESH", "ChatGPT refresh needs the issued client id; re-login required");
    return { error: "unrecoverable_refresh_error", code: "invalid_client" };
  }

  const earliestMs = chatgptEarliestRefreshMs(credentials.providerSpecificData?.earliestRefreshAt);
  const expiresMs = Date.parse(credentials.expiresAt || "");
  if (Number.isFinite(earliestMs) && earliestMs > Date.now()) {
    if (credentials.accessToken && expiresMs > Date.now()) {
      return {
        accessToken: credentials.accessToken,
        refreshToken: credentials.refreshToken,
        expiresAt: credentials.expiresAt,
        providerSpecificData: credentials.providerSpecificData,
      };
    }
    return { error: "temporary_refresh_error", code: "refresh_not_ready", status: 503 };
  }

  try {
    const { CHATGPT_RESOURCE, CHATGPT_TOKEN_URL } = await import("../config/chatgpt.js");
    const response = await fetch(CHATGPT_TOKEN_URL, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: clientId,
        refresh_token: credentials.refreshToken,
        resource: CHATGPT_RESOURCE,
      }),
    });
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      const code = typeof body?.error === "string" ? body.error : body?.error?.code;
      if (CHATGPT_UNRECOVERABLE_CODES.has(code)) return { error: "unrecoverable_refresh_error", code };
      return { error: "temporary_refresh_error", status: response.status };
    }

    const tokens = await response.json();
    if (!tokens?.access_token || !tokens?.expires_in) return null;
    return {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token || credentials.refreshToken,
      expiresIn: tokens.expires_in,
      expiresAt: new Date(Date.now() + tokens.expires_in * 1000).toISOString(),
      ...(tokens.id_token ? { idToken: tokens.id_token } : {}),
      providerSpecificData: {
        ...credentials.providerSpecificData,
        earliestRefreshAt: tokens.earliest_refresh_at ?? null,
        ...(tokens.scope !== undefined
          ? { scopes: String(tokens.scope).split(/\s+/).filter(Boolean) }
          : {}),
      },
    };
  } catch (error) {
    log?.warn?.("TOKEN_REFRESH", `ChatGPT refresh failed: ${error?.message || error}`);
    return null;
  }
}

const REFRESH_HANDLERS = {
  "gemini-cli": (c, log) => refreshGoogleToken(c.refreshToken, PROVIDERS["gemini-cli"].clientId, PROVIDERS["gemini-cli"].clientSecret, log),
  antigravity: (c, log) => refreshGoogleToken(c.refreshToken, PROVIDERS.antigravity.clientId, PROVIDERS.antigravity.clientSecret, log),
  "google-ai-plan": (c, log) => refreshGoogleAiPlanToken(c, log),
  claude: (c, log) => refreshClaudeOAuthToken(c.refreshToken, log),
  codex: (c, log) => refreshCodexToken(c.refreshToken, log),
  chatgpt: (c, log) => refreshChatgptToken(c, log),
  qwen: (c, log) => refreshQwenToken(c.refreshToken, log),
  iflow: (c, log) => refreshIflowToken(c.refreshToken, log),
  github: (c, log) => refreshGitHubToken(c.refreshToken, log),
  kiro: (c, log) => refreshKiroToken(c.refreshToken, c.providerSpecificData, log),
  xai: (c, log) => refreshXaiToken(c.refreshToken, log),
  // Grok CLI shares xAI OAuth client + token endpoint (device-code tokens refresh the same way)
  "grok-cli": (c, log) => refreshXaiToken(c.refreshToken, log),
  gcli: (c, log) => refreshXaiToken(c.refreshToken, log),
  "codebuddy-cn": (c, log) => refreshCodebuddyToken(c.refreshToken, log, "codebuddy-cn"),
  "codebuddy-intl": (c, log) => refreshCodebuddyToken(c.refreshToken, log, "codebuddy-intl"),
  gitlab: (c, log) => refreshAccessToken("gitlab", c.refreshToken, c, log),
  cline: (c, log) => refreshClineToken(c.refreshToken, log),
  clinepass: (c, log) => refreshClineToken(c.refreshToken, log),
  // Kimi Code OAuth (merged into id `kimi`); legacy id still routes here
  kimi: (c, log) => refreshKimiToken(c.refreshToken, c, log),
  "kimi-coding": (c, log) => refreshKimiToken(c.refreshToken, c, log),
  // MiniMax Code — single-use refresh tokens; the handler dedupes by token
  // value and classifies invalid_grant (docs/minimax-code-proxy-plan.md §2.3)
  "minimax-code": (c, log) => refreshMiniMaxCodeToken("minimax-code", c.refreshToken, log),
  "minimax-code-global": (c, log) => refreshMiniMaxCodeToken("minimax-code-global", c.refreshToken, log),
  nous: (c, log) => refreshNousToken(c.refreshToken, log),
  "opencode-go": (c, log) => refreshOpencodeToken(c.refreshToken, log),
  "opencode-zen": (c, log) => refreshOpencodeToken(c.refreshToken, log),
  vertex: vertexRefreshHandler,
  "vertex-partner": vertexRefreshHandler
};

const NO_REFRESH_TOKEN_PROVIDERS = new Set(["vertex", "vertex-partner"]);

export async function getAccessToken(provider, credentials, log) {
  if (!credentials) {
    log?.warn?.("TOKEN_REFRESH", `No valid refresh token available for provider: ${provider}`);
    return null;
  }
  if (!NO_REFRESH_TOKEN_PROVIDERS.has(provider) && (!credentials.refreshToken || typeof credentials.refreshToken !== "string")) {
    log?.warn?.("TOKEN_REFRESH", `No valid refresh token available for provider: ${provider}`);
    return null;
  }
  return _getAccessTokenInternal(provider, credentials, log);
}

async function _getAccessTokenInternal(provider, credentials, log) {
  if (provider === "gemini") {
    return refreshGoogleToken(credentials.refreshToken, PROVIDERS.gemini.clientId, PROVIDERS.gemini.clientSecret, log);
  }
  const handler = REFRESH_HANDLERS[provider];
  if (!handler) {
    log?.warn?.("TOKEN_REFRESH", `Unsupported provider for token refresh: ${provider}`);
    return null;
  }
  return handler(credentials, log);
}

export async function refreshTokenByProvider(provider, credentials, log) {
  if (!credentials) return null;
  const handler = REFRESH_HANDLERS[provider];
  if (handler && NO_REFRESH_TOKEN_PROVIDERS.has(provider)) {
    return handler(credentials, log);
  }
  if (!credentials.refreshToken) return null;
  return handler ? handler(credentials, log) : refreshAccessToken(provider, credentials.refreshToken, credentials, log);
}

export function formatProviderCredentials(provider, credentials, log) {
  const config = PROVIDERS[provider];
  if (!config) {
    log?.warn?.("TOKEN_REFRESH", `No configuration found for provider: ${provider}`);
    return null;
  }

  switch (provider) {
    case "gemini":
      return {
        apiKey: credentials.apiKey,
        accessToken: credentials.accessToken,
        projectId: credentials.projectId
      };

    case "claude":
      return {
        apiKey: credentials.apiKey,
        accessToken: credentials.accessToken
      };

    case "codex":
    case "qwen":
    case "iflow":
    case "openai":
    case "openrouter":
    case "xai":
    case "grok-cli":
      return {
        apiKey: credentials.apiKey,
        accessToken: credentials.accessToken
      };

    case "antigravity":
    case "gemini-cli":
      return {
        accessToken: credentials.accessToken,
        refreshToken: credentials.refreshToken,
        projectId: credentials.projectId
      };

    default:
      return {
        apiKey: credentials.apiKey,
        accessToken: credentials.accessToken,
        refreshToken: credentials.refreshToken
      };
  }
}

export async function getAllAccessTokens(userInfo, log) {
  const results = {};

  if (userInfo.connections && Array.isArray(userInfo.connections)) {
    const activeConns = userInfo.connections.filter(c => c.isActive && c.provider);
    const tokens = await Promise.all(activeConns.map(connection =>
      getAccessToken(connection.provider, { refreshToken: connection.refreshToken }, log)
        .then(token => ({ provider: connection.provider, token }))
    ));
    for (const { provider, token } of tokens) {
      if (token) results[provider] = token;
    }
  }

  return results;
}

export async function refreshWithRetry(refreshFn, maxRetries = 3, log = null) {
  async function attempt(n) {
    if (n > 0) {
      const delay = n * 1000;
      log?.debug?.("TOKEN_REFRESH", `Retry ${n}/${maxRetries} after ${delay}ms`);
      await new Promise(r => setTimeout(r, delay));
    }

    try {
      const result = await refreshFn();
      if (result) return result;
    } catch (error) {
      log?.warn?.("TOKEN_REFRESH", `Attempt ${n + 1}/${maxRetries} failed: ${error.message}`);
    }

    if (n + 1 >= maxRetries) {
      log?.error?.("TOKEN_REFRESH", `All ${maxRetries} retry attempts failed`);
      return null;
    }
    return attempt(n + 1);
  }

  return attempt(0);
}
