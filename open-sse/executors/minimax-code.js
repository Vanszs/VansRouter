import { DefaultExecutor } from "./default.js";
import { refreshMiniMaxCodeToken } from "../services/tokenRefresh.js";
import { MINIMAX_CODE_RESPONSE_HEADERS_TIMEOUT_MS } from "../config/runtimeConfig.js";

// MiniMax Code reports credit/quota exhaustion as 402/403 (and 429) with a
// body that names the balance. chatCore treats 401/403 as refresh-and-retry,
// so a 403 that names the balance is remapped to 429 (switch account) instead
// of burning a single-use refresh token. 402 already fails over with a longer
// cooldown and must keep its billing_error classification; 429 is already the
// account-loop signal. The word list is deliberately anchored to balance
// terms: a bare "insufficient" or "limit" also appears in permission errors
// ("insufficient permissions"), which must stay 403 and reach the refresh path.
const QUOTA_RE = /balance|credit|quota|exhaust|余额|积分|额度|用完|上限/i;

// Exported for tests — exercises the status/body matrix without network.
export async function normalizeQuotaResponse(response) {
  const status = response?.status;
  if (!response || status !== 403) return response;

  const text = await response.text().catch(() => "");
  // A 403 that doesn't name the balance is a real auth refusal — pass it
  // through so the refresh path can see it.
  if (!QUOTA_RE.test(text)) {
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    headers.delete("content-encoding");
    return new Response(text, { status, statusText: response.statusText, headers });
  }

  let msg = text.trim();
  try {
    const v = JSON.parse(text);
    msg = v?.error?.message ?? v?.message ?? v?.msg ?? v?.base_resp?.status_msg ?? msg;
  } catch { /* keep raw text */ }
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  headers.set("content-type", "application/json");
  return new Response(
    JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: `usage limit reached: ${msg}` } }),
    { status: 429, statusText: "Too Many Requests", headers }
  );
}

export class MinimaxCodeExecutor extends DefaultExecutor {
  constructor(provider) {
    super(provider);
    this.config = { ...this.config, timeoutMs: MINIMAX_CODE_RESPONSE_HEADERS_TIMEOUT_MS };
  }

  async execute(args) {
    const result = await super.execute(args);
    if (!result?.response) return result;
    return { ...result, response: await normalizeQuotaResponse(result.response) };
  }

  // Route the on-401 refresh through REFRESH_HANDLERS' handler (single-use
  // refresh tokens, deduped by token value) instead of the generic grant
  // builder — the default path would re-send a spent refresh token.
  async refreshCredentials(credentials, log) {
    if (!credentials?.refreshToken) return null;
    return refreshMiniMaxCodeToken(this.provider, credentials.refreshToken, log);
  }
}
