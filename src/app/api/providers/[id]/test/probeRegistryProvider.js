import { PROVIDERS } from "open-sse/config/providers.js";
import { getDefaultModel } from "open-sse/config/providerModels.js";
import { deriveValidateUrl } from "open-sse/providers/schema.js";
import { ANTHROPIC_API_VERSION } from "open-sse/providers/shared.js";
import { validateAgentRouterConnection } from "open-sse/executors/agentrouter.js";
import { validateMuseSparkConnection } from "open-sse/executors/muse-spark-web.js";

/**
 * Generic registry-driven API key probe shared by validate/route.js and
 * testApiKeyConnection(). Returns null if provider has no registry baseUrl.
 */
export async function probeRegistryProvider(provider, apiKey, { fetchFn = fetch } = {}) {
  if (provider === "agentrouter") {
    const valid = await validateAgentRouterConnection(apiKey, fetchFn);
    return { valid, error: valid ? null : "Invalid API key" };
  }
  if (provider === "muse-spark-web") {
    const valid = await validateMuseSparkConnection(apiKey);
    return { valid, error: valid ? null : "Invalid session cookie — re-paste ecto_1_sess from meta.ai" };
  }

  const cfg = PROVIDERS[provider];
  if (!cfg || !cfg.baseUrl) return null;
  if (cfg.noAuth) return { valid: true, error: null };

  const trimmedKey = typeof apiKey === "string" ? apiKey.trim() : "";
  if (!trimmedKey) return { valid: false, error: "Invalid API key" };
  // opencode.ai/zen/v1/models treats missing/whitespace/"public" Bearer tokens as anonymous 200 OK.
  if (provider === "opencode-zen" && trimmedKey === "public") {
    return { valid: false, error: "Invalid API key" };
  }

  // Build auth headers/query based on registry metadata (mirror executors/default.js).
  const headers = { "Content-Type": "application/json", ...(cfg.headers || {}) };
  const authSpec = cfg.auth?.header ? cfg.auth : (cfg.auth?.apiKey?.header ? cfg.auth.apiKey : null);
  let queryParam = null;
  if (cfg.auth?.query) {
    queryParam = [cfg.auth.query, trimmedKey];
  } else if (authSpec) {
    headers[authSpec.header] = authSpec.scheme === "bearer" ? `Bearer ${trimmedKey}` : trimmedKey;
  } else {
    headers["Authorization"] = `Bearer ${trimmedKey}`;
  }
  if (cfg.auth?.anthropicVersion && !headers["anthropic-version"] && !headers["Anthropic-Version"]) {
    headers["anthropic-version"] = ANTHROPIC_API_VERSION;
  }

  const withQuery = (rawUrl) => {
    if (!queryParam) return rawUrl;
    const u = new URL(rawUrl);
    u.searchParams.set(queryParam[0], queryParam[1]);
    return u.toString();
  };

  // Prefer an explicit registry validation URL; derive the common path otherwise.
  const modelsUrl = deriveValidateUrl(cfg);
  try {
    const probeRes = await fetchFn(withQuery(modelsUrl), { headers, signal: AbortSignal.timeout(8000) });
    if (probeRes.status === 401 || probeRes.status === 403) {
      return { valid: false, error: "Invalid API key" };
    }
    if (probeRes.ok) {
      return { valid: true, error: null };
    }
  } catch { /* fallback to chat */ }

  // Fallback: minimal chat probe
  const defaultModel = getDefaultModel(provider) || "test";
  const chatRes = await fetchFn(withQuery(cfg.baseUrl), {
    method: "POST",
    headers,
    body: JSON.stringify({ model: defaultModel, messages: [{ role: "user", content: "ping" }], max_tokens: 1 }),
    signal: AbortSignal.timeout(10000),
  });
  const valid = chatRes.status !== 401 && chatRes.status !== 403;
  return { valid, error: valid ? null : "Invalid API key" };
}
