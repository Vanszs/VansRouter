import { TRANSIENT_COOLDOWN_MS } from "../config/errorConfig.js";
import { mapStainlessArch, mapStainlessOs } from "../providers/shared.js";

export const BILLING_PREFIX = "x-anthropic-billing-header:";

const CLAUDE_REQUEST_HEADER_NAMES = [
  "x-client-request-id",
  "x-claude-code-agent-id",
  "x-claude-code-parent-agent-id",
];

export function headerValue(headers, name) {
  if (!headers) return "";
  if (typeof headers.get === "function") return headers.get(name) || "";
  const key = Object.keys(headers).find((candidate) => candidate.toLowerCase() === name);
  return key ? headers[key] : "";
}

// Overwrite case-insensitively so a forwarded lowercase header does not sit
// next to the static canonical one (fetch would merge both values).
export function setHeader(headers, name, value) {
  const key = Object.keys(headers).find((candidate) => candidate.toLowerCase() === name);
  headers[key || name] = value;
}

export function isBillingText(text) {
  return typeof text === "string" && text.startsWith(BILLING_PREFIX);
}

// Locate the billing header whether it is a system block, the system string, or
// the legacy top-level key.
export function findBillingText(body) {
  if (!body || typeof body !== "object") return null;
  if (Array.isArray(body.system)) {
    const block = body.system.find((item) => isBillingText(item?.text));
    if (block) return block.text;
  }
  if (isBillingText(body.system)) return body.system;
  if (isBillingText(body["x-anthropic-billing-header"])) return body["x-anthropic-billing-header"];
  return null;
}


const ANTHROPIC_BETA_CLAUDE_CODE = "claude-code-20250219";
const ANTHROPIC_BETA_OAUTH = "oauth-2025-04-20";
const ANTHROPIC_BETA_CONTEXT_1M = "context-1m-2025-08-07";
const ANTHROPIC_BETA_INTERLEAVED_THINKING = "interleaved-thinking-2025-05-14";
const ANTHROPIC_BETA_REDACT_THINKING = "redact-thinking-2026-02-12";
const ANTHROPIC_BETA_THINKING_TOKEN_COUNT = "thinking-token-count-2026-05-13";
const ANTHROPIC_BETA_CONTEXT_MANAGEMENT = "context-management-2025-06-27";
const ANTHROPIC_BETA_MID_CONVERSATION_SYSTEM = "mid-conversation-system-2026-04-07";
const ANTHROPIC_BETA_MID_CONVERSATION_OUTPUT_CONFIG = "mid-conversation-output-config-2026-07-01";
const ANTHROPIC_BETA_PER_TURN_CONTROL = "per-turn-control-2026-07-01";
const ANTHROPIC_BETA_TIMING = "timing-2026-09-09";
const ANTHROPIC_BETA_MID_CONVERSATION_TOOL_CHANGES = "mid-conversation-tool-changes-2026-07-01";
const ANTHROPIC_BETA_INLINE_TOOLS = "inline-tools-2026-09-15";
const ANTHROPIC_BETA_MID_CONVERSATION_CLEAR_AT = "mid-conversation-system-clear-at-2026-08-21";
const ANTHROPIC_BETA_DANGEROUS_TOOL_USE = "dangerous-tool-use-2026-09-03";
const ANTHROPIC_BETA_ADVISOR_TOOL = "advisor-tool-2026-03-01";
const ANTHROPIC_BETA_ADVANCED_TOOL_USE = "advanced-tool-use-2025-11-20";
const ANTHROPIC_BETA_EFFORT = "effort-2025-11-24";
const ANTHROPIC_BETA_SERVER_SIDE_FALLBACK = "server-side-fallback-2026-06-01";
const ANTHROPIC_BETA_FALLBACK_CREDIT = "fallback-credit-2026-06-01";
const ANTHROPIC_BETA_STRUCTURED_OUTPUTS = "structured-outputs-2025-12-15";
const ANTHROPIC_BETA_THINKING_DISPLAY_UPDATES = "thinking-display-updates-2026-08-18";
const ANTHROPIC_BETA_THINKING_BINDING = "thinking-binding-controls-2026-08-01";
const ANTHROPIC_BETA_THINKING_RESUMPTION = "thinking-resumption-2026-07-17";
const ANTHROPIC_BETA_EXTENDED_CACHE_TTL = "extended-cache-ttl-2025-04-11";
const ANTHROPIC_BETA_PROMPT_CACHING_EVICT = "prompt-caching-evict-2026-05-12";
const ANTHROPIC_BETA_CACHE_DIAGNOSIS = "cache-diagnosis-2026-04-07";
const ANTHROPIC_BETA_FAST_MODE = "fast-mode-2026-02-01";
const ANTHROPIC_BETA_AFK_MODE = "afk-mode-2026-01-31";

const CLAUDE_NATIVE_ENTRYPOINTS = new Set(["cli", "sdk-cli", "sdk-ts", "claude-vscode"]);
const MAX_CLAUDE_RATE_LIMIT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000 + 60 * 60 * 1000;

function splitBetaFlags(value) {
  return (typeof value === "string" ? value : "")
    .split(",")
    .map((flag) => flag.trim())
    .filter(Boolean);
}

function canonicalModel(model = "") {
  return String(model).toLowerCase().replace(/\[[^\]]*\]$/, "").split("/").pop();
}

function isHeavyAgentModel(model = "") {
  return /^claude-(opus|sonnet)/.test(canonicalModel(model));
}

function shouldDropRedactThinking(body) {
  const display = body?.thinking?.display;
  return display === "summarized" || display === "updates";
}

// The mid-conversation-system beta is only meaningful when a role:"system"
// turn appears after the conversation has started. A leading system turn is
// the normal shape and needs no beta.
function bodyHasMidConversationSystem(body) {
  if (!Array.isArray(body?.messages)) return false;
  let sawUser = false;
  for (const message of body.messages) {
    if (message?.role === "user") sawUser = true;
    else if (message?.role === "system" && sawUser) return true;
  }
  return false;
}

function bodyHasMessageOutputConfig(body) {
  return Array.isArray(body?.messages) && body.messages.some((message) =>
    message && typeof message === "object" && "output_config" in message
  );
}

function bodyHasClearAt(body) {
  if (!Array.isArray(body?.messages)) return false;
  return body.messages.some((message) =>
    message?.clear_at != null ||
    (Array.isArray(message?.content) && message.content.some((block) => block?.clear_at != null))
  );
}

function bodyHasStructuredOutput(body) {
  return body?.output_config?.format?.type === "json_schema" ||
    (body?.response_format && typeof body.response_format === "object");
}

function bodyHasToolType(body, predicate) {
  return Array.isArray(body?.tools) && body.tools.some((tool) => {
    const type = String(tool?.type || "").toLowerCase();
    const name = String(tool?.name || "").toLowerCase();
    return predicate(type, name);
  });
}

function bodyHas1hCacheTtl(body) {
  const hasTtl = (value) => value?.cache_control?.ttl === "1h";
  if (Array.isArray(body?.system) && body.system.some(hasTtl)) return true;
  if (Array.isArray(body?.tools) && body.tools.some(hasTtl)) return true;
  if (!Array.isArray(body?.messages)) return false;
  return body.messages.some((message) =>
    Array.isArray(message?.content) && message.content.some(hasTtl)
  );
}

function addFlag(flags, flag) {
  if (flag && !flags.includes(flag)) flags.push(flag);
}

function hasClaudeUserId(body) {
  const userId = body?.metadata?.user_id;
  if (typeof userId !== "string" || !userId.trim()) return false;
  if (userId.startsWith("{")) {
    try {
      const parsed = JSON.parse(userId);
      return typeof parsed?.session_id === "string" && parsed.session_id.trim() !== "";
    } catch {
      return false;
    }
  }
  return /^claude:/i.test(userId);
}

/**
 * Strong-signal Claude Code detection, mirroring the reference proxies:
 * X-App: cli + a real claude-cli/<version> (external, <entrypoint>) UA +
 * (claude-code beta or billing header) + metadata.user_id, with a native
 * entrypoint. Used only to decide fingerprint handling, never for auth.
 */
export function detectClaudeCodeRequest(headers = {}, body = {}) {
  const userAgent = headerValue(headers, "user-agent");
  const entrypoint = userAgent.match(/claude-cli\/\d+\.\d+\.\d+\s+\(external,\s*([^,)]+)/i)?.[1]?.trim() || "";
  const xApp = headerValue(headers, "x-app").trim().toLowerCase();
  const betaFlags = splitBetaFlags(headerValue(headers, "anthropic-beta"));
  const hasClaudeCodeBeta = betaFlags.includes(ANTHROPIC_BETA_CLAUDE_CODE);
  const billing = Boolean(findBillingText(body));
  const userId = hasClaudeUserId(body);
  const native = CLAUDE_NATIVE_ENTRYPOINTS.has(entrypoint);
  const strong = xApp === "cli" && entrypoint !== "" && (hasClaudeCodeBeta || billing);
  return {
    confirmed: strong && native && (userId || billing),
    strong,
    native,
    entrypoint,
    hasClaudeCodeBeta,
    billing,
    userId,
  };
}

/**
 * Build the Anthropic-Beta header per request, matching the current Claude Code
 * wire shape instead of sending one static superset. A confirmed native client
 * owns its own beta list; body-derived flags it cannot know about are still
 * added. Translated clients get the assembled profile.
 */
export function applyClaudeFingerprintHeaders(headers, credentials, body) {
  if (!headers) return;
  headers["X-Stainless-Arch"] = mapStainlessArch();
  headers["X-Stainless-Os"] = mapStainlessOs();
  if (!detectClaudeCodeRequest(credentials?.rawHeaders || {}, body).confirmed) return;
  for (const name of CLAUDE_REQUEST_HEADER_NAMES) {
    const value = headerValue(credentials?.rawHeaders, name);
    if (value) setHeader(headers, name, value);
  }
}


export function selectClaudeBeta(model = "", body = null, options = {}) {
  const { oauth = false, clientBeta = "", rawHeaders = null, firstParty = false } = options;
  const confirmedNative = detectClaudeCodeRequest(rawHeaders || {}, body).confirmed;
  const requested = splitBetaFlags(clientBeta);
  const flags = confirmedNative && requested.length > 0
    ? requested.filter((flag) => flag !== ANTHROPIC_BETA_REDACT_THINKING || !shouldDropRedactThinking(body))
    : [];
  if (confirmedNative && oauth && !flags.includes(ANTHROPIC_BETA_OAUTH)) {
    const index = flags.indexOf(ANTHROPIC_BETA_CLAUDE_CODE);
    flags.splice(index >= 0 ? index + 1 : 0, 0, ANTHROPIC_BETA_OAUTH);
  }

  const heavy = isHeavyAgentModel(model);
  const thinkingDisabled = body?.thinking?.type === "disabled";
  const midConversation = bodyHasMidConversationSystem(body) ||
    requested.includes(ANTHROPIC_BETA_MID_CONVERSATION_SYSTEM);
  const sonnet5 = /^claude-sonnet-5($|-)/.test(canonicalModel(model));

  addFlag(flags, ANTHROPIC_BETA_CLAUDE_CODE);
  if (oauth) addFlag(flags, ANTHROPIC_BETA_OAUTH);
  if (requested.includes(ANTHROPIC_BETA_CONTEXT_1M) || /\[1m\]/i.test(String(model))) {
    addFlag(flags, ANTHROPIC_BETA_CONTEXT_1M);
  }
  addFlag(flags, ANTHROPIC_BETA_INTERLEAVED_THINKING);
  addFlag(flags, ANTHROPIC_BETA_THINKING_TOKEN_COUNT);
  addFlag(flags, ANTHROPIC_BETA_CONTEXT_MANAGEMENT);

  if (midConversation) addFlag(flags, ANTHROPIC_BETA_MID_CONVERSATION_SYSTEM);
  if (!sonnet5 && (firstParty && heavy || midConversation)) {
    addFlag(flags, ANTHROPIC_BETA_MID_CONVERSATION_TOOL_CHANGES);
  }
  if (requested.includes(ANTHROPIC_BETA_MID_CONVERSATION_OUTPUT_CONFIG) || bodyHasMessageOutputConfig(body)) {
    addFlag(flags, ANTHROPIC_BETA_MID_CONVERSATION_OUTPUT_CONFIG);
  }
  if (canonicalModel(model) === "claude-opus-5-5" || /fable-5-1/.test(canonicalModel(model)) ||
      requested.includes(ANTHROPIC_BETA_PER_TURN_CONTROL)) {
    addFlag(flags, ANTHROPIC_BETA_PER_TURN_CONTROL);
  }
  if (requested.includes(ANTHROPIC_BETA_TIMING)) addFlag(flags, ANTHROPIC_BETA_TIMING);
  if (requested.includes(ANTHROPIC_BETA_INLINE_TOOLS) || (firstParty && heavy)) {
    addFlag(flags, ANTHROPIC_BETA_INLINE_TOOLS);
  }
  if (requested.includes(ANTHROPIC_BETA_ADVISOR_TOOL) || (firstParty && heavy) ||
      bodyHasToolType(body, (type, name) => type.startsWith("advisor_") || name.startsWith("advisor_"))) {
    addFlag(flags, ANTHROPIC_BETA_ADVISOR_TOOL);
  }
  if (requested.includes(ANTHROPIC_BETA_ADVANCED_TOOL_USE) ||
      bodyHasToolType(body, (type, name) => type.includes("tool_search") || name.includes("tool_search"))) {
    addFlag(flags, ANTHROPIC_BETA_ADVANCED_TOOL_USE);
  }
  if (heavy) addFlag(flags, ANTHROPIC_BETA_ADVANCED_TOOL_USE);
  if (requested.includes(ANTHROPIC_BETA_MID_CONVERSATION_CLEAR_AT) || bodyHasClearAt(body)) {
    addFlag(flags, ANTHROPIC_BETA_MID_CONVERSATION_CLEAR_AT);
  }
  if (requested.includes(ANTHROPIC_BETA_DANGEROUS_TOOL_USE) || body?.safeguards) {
    addFlag(flags, ANTHROPIC_BETA_DANGEROUS_TOOL_USE);
  }
  if (heavy) addFlag(flags, ANTHROPIC_BETA_EFFORT);
  if (requested.includes(ANTHROPIC_BETA_SERVER_SIDE_FALLBACK) || body?.fallbacks) {
    addFlag(flags, ANTHROPIC_BETA_SERVER_SIDE_FALLBACK);
  }
  if (requested.includes(ANTHROPIC_BETA_FALLBACK_CREDIT) || body?.fallback_credit_token ||
      (oauth && body?.fallbacks)) {
    addFlag(flags, ANTHROPIC_BETA_FALLBACK_CREDIT);
  }
  if (requested.includes(ANTHROPIC_BETA_STRUCTURED_OUTPUTS) || bodyHasStructuredOutput(body)) {
    addFlag(flags, ANTHROPIC_BETA_STRUCTURED_OUTPUTS);
  }
  if (requested.includes(ANTHROPIC_BETA_THINKING_BINDING) || body?.thinking?.block_binding) {
    addFlag(flags, ANTHROPIC_BETA_THINKING_BINDING);
  }
  if (!thinkingDisabled &&
      (requested.includes(ANTHROPIC_BETA_THINKING_DISPLAY_UPDATES) || body?.thinking?.display === "updates")) {
    addFlag(flags, ANTHROPIC_BETA_THINKING_DISPLAY_UPDATES);
  }
  if (requested.includes(ANTHROPIC_BETA_THINKING_RESUMPTION)) {
    addFlag(flags, ANTHROPIC_BETA_THINKING_RESUMPTION);
  }
  if (requested.includes(ANTHROPIC_BETA_FAST_MODE) || body?.speed === "fast") {
    addFlag(flags, ANTHROPIC_BETA_FAST_MODE);
  }
  if (requested.includes(ANTHROPIC_BETA_AFK_MODE)) addFlag(flags, ANTHROPIC_BETA_AFK_MODE);
  if (oauth || requested.includes(ANTHROPIC_BETA_EXTENDED_CACHE_TTL) || bodyHas1hCacheTtl(body)) {
    addFlag(flags, ANTHROPIC_BETA_EXTENDED_CACHE_TTL);
  }
  if (requested.includes(ANTHROPIC_BETA_PROMPT_CACHING_EVICT) || body?.evict_on_complete) {
    addFlag(flags, ANTHROPIC_BETA_PROMPT_CACHING_EVICT);
  }
  if (requested.includes(ANTHROPIC_BETA_CACHE_DIAGNOSIS) || body?.diagnostics) {
    addFlag(flags, ANTHROPIC_BETA_CACHE_DIAGNOSIS);
  }

  // Newer clients can ship betas this profile does not know yet; forward them.
  for (const flag of requested) addFlag(flags, flag);
  return flags.join(",");
}

export function isUnifiedRateLimitRejection(headers) {
  const status = headerValue(headers, "anthropic-ratelimit-unified-status").trim().toLowerCase();
  const status5h = headerValue(headers, "anthropic-ratelimit-unified-5h-status").trim().toLowerCase();
  const status7d = headerValue(headers, "anthropic-ratelimit-unified-7d-status").trim().toLowerCase();
  if (status5h === "rejected" || status7d === "rejected") return true;
  if (status !== "rejected") return false;

  // An overage-only or Fable-only rejection does not describe the shared
  // subscription window. When both shared windows are explicitly allowed, the
  // credential is healthy for ordinary traffic and must not be cooled down.
  const status7dOI = headerValue(headers, "anthropic-ratelimit-unified-7d_oi-status").trim().toLowerCase();
  const overageStatus = headerValue(headers, "anthropic-ratelimit-unified-overage-status").trim().toLowerCase();
  const overageDisabledReason = headerValue(headers, "anthropic-ratelimit-unified-overage-disabled-reason").trim();
  const representativeClaim = headerValue(headers, "anthropic-ratelimit-unified-representative-claim").trim().toLowerCase();
  const overageRejected = status7dOI === "rejected" || overageStatus === "rejected" ||
    overageDisabledReason !== "" || representativeClaim.includes("overage");
  const sharedAllowed = (value) => value === "allowed" || value === "allowed_warning";
  if (overageRejected && sharedAllowed(status5h) && sharedAllowed(status7d)) return false;

  return true;
}

function parseResetValue(raw) {
  const value = String(raw || "").trim();
  if (!value) return null;
  if (/^\d+(\.\d+)?$/.test(value)) {
    const numeric = Number(value);
    // Small values are relative seconds; large values are Unix seconds.
    return numeric < 1_000_000_000 ? Date.now() + numeric * 1000 : numeric * 1000;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function parseClaudeResetMs(headers) {
  if (!isUnifiedRateLimitRejection(headers)) return null;
  const now = Date.now();
  const candidates = [];
  const add = (raw) => {
    const value = parseResetValue(raw);
    if (value && value > now) candidates.push(value);
  };

  add(headerValue(headers, "retry-after"));
  if (headerValue(headers, "anthropic-ratelimit-unified-5h-status").trim().toLowerCase() === "rejected") {
    add(headerValue(headers, "anthropic-ratelimit-unified-5h-reset"));
  }
  if (headerValue(headers, "anthropic-ratelimit-unified-7d-status").trim().toLowerCase() === "rejected") {
    add(headerValue(headers, "anthropic-ratelimit-unified-7d-reset"));
  }
  if (headerValue(headers, "anthropic-ratelimit-unified-7d_oi-status").trim().toLowerCase() === "rejected") {
    add(headerValue(headers, "anthropic-ratelimit-unified-7d_oi-reset"));
  }
  add(headerValue(headers, "anthropic-ratelimit-unified-reset"));

  if (candidates.length === 0) return null;
  return Math.min(Math.max(...candidates), now + MAX_CLAUDE_RATE_LIMIT_WINDOW_MS);
}

/**
 * Classify a Claude upstream failure so the account loop can tell a healthy
 * credential from a shared-quota rejection. Returns null when the error is not
 * Claude-specific and should follow the generic fallback rules.
 */
export function classifyClaudeError(status, errorText, headers) {
  const text = typeof errorText === "string" ? errorText : JSON.stringify(errorText || "");
  const lower = text.toLowerCase();

  if (status === 502 && /ECONNRESET|EPIPE|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|ETIMEDOUT|socket hang up|other side closed|did not send response headers/i.test(text)) {
    return { requestScoped: true, errorScope: "transport" };
  }
  if (status !== 429) return null;

  if (isUnifiedRateLimitRejection(headers)) {
    const resetsAtMs = parseClaudeResetMs(headers);
    return {
      requestScoped: false,
      resetsAtMs,
      cooldownMs: resetsAtMs ? Math.max(resetsAtMs - Date.now(), 1000) : TRANSIENT_COOLDOWN_MS,
      errorScope: "quota",
    };
  }

  const entitlement = lower.includes("fast request rejected") ||
    (lower.includes("fast") &&
      (lower.includes("usage credits") || lower.includes("credits are required")));
  return { requestScoped: true, errorScope: entitlement ? "entitlement" : "model" };
}
