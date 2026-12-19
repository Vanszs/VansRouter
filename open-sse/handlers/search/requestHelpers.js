import { assertPublicUrl } from "../../../src/shared/utils/ssrfGuard.js";

function nonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

export function getProviderSetting(params, key) {
  return nonEmptyString(params?.providerOptions?.[key]) ?? nonEmptyString(params?.providerSpecificData?.[key]);
}

function validateHttpUrl(rawUrl, label) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid ${label}: ${rawUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Invalid ${label} protocol: ${parsed.protocol}`);
  }
  return parsed;
}

/**
 * Resolve search provider base URL with strict separation of trust:
 * - Admin `providerSpecificData.baseUrl` is trusted (may target loopback/LAN SearXNG).
 * - Client `providerOptions.baseUrl` is rejected when credentials (`params.token`) are
 *   attached or `allowOverride` is false, and SSRF-validated via `assertPublicUrl` otherwise.
 */
export async function resolveProviderBaseUrl(config, params = {}, { allowOverride = true } = {}) {
  const clientOverride = nonEmptyString(params?.providerOptions?.baseUrl);
  if (clientOverride) {
    if (!allowOverride || params?.token) {
      throw new Error("Blocked URL: client baseUrl override is not allowed when credentials are attached");
    }
    validateHttpUrl(clientOverride, "baseUrl");
    await assertPublicUrl(clientOverride);
    return clientOverride.replace(/\/+$/, "");
  }

  const adminOverride = nonEmptyString(params?.providerSpecificData?.baseUrl);
  if (adminOverride) {
    validateHttpUrl(adminOverride, "baseUrl");
    return adminOverride.replace(/\/+$/, "");
  }

  return config.baseUrl.replace(/\/+$/, "");
}

export const resolveBaseUrl = resolveProviderBaseUrl;
