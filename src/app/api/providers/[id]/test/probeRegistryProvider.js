import { PROVIDERS } from "open-sse/config/providers.js";
import { getDefaultModel } from "open-sse/config/providerModels.js";
import { deriveValidateUrl } from "open-sse/providers/schema.js";

/**
 * Generic registry-driven API key probe shared by validate/route.js and
 * testApiKeyConnection(). Returns null if provider has no registry baseUrl.
 */
export async function probeRegistryProvider(provider, apiKey, { fetchFn = fetch } = {}) {
  const cfg = PROVIDERS[provider];
  if (!cfg || !cfg.baseUrl) return null;
  if (cfg.noAuth) return { valid: true, error: null };

  // Build auth headers based on registry metadata (mirror executors/default.js setAuth).
  const headers = { "Content-Type": "application/json", ...(cfg.headers || {}) };
  if (cfg.auth?.header) {
    headers[cfg.auth.header] = cfg.auth.scheme === "bearer" ? `Bearer ${apiKey}` : apiKey;
  } else {
    headers["Authorization"] = `Bearer ${apiKey}`;
  }

  // Prefer an explicit registry validation URL; derive the common path otherwise.
  const modelsUrl = deriveValidateUrl(cfg);
  try {
    const probeRes = await fetchFn(modelsUrl, { headers, signal: AbortSignal.timeout(8000) });
    if (probeRes.status === 401 || probeRes.status === 403) {
      return { valid: false, error: "Invalid API key" };
    }
    if (probeRes.ok) {
      return { valid: true, error: null };
    }
  } catch { /* fallback to chat */ }

  // Fallback: minimal chat probe
  const defaultModel = getDefaultModel(provider) || "test";
  const chatRes = await fetchFn(cfg.baseUrl, {
    method: "POST",
    headers,
    body: JSON.stringify({ model: defaultModel, messages: [{ role: "user", content: "ping" }], max_tokens: 1 }),
    signal: AbortSignal.timeout(10000),
  });
  const valid = chatRes.status !== 401 && chatRes.status !== 403;
  return { valid, error: valid ? null : "Invalid API key" };
}
