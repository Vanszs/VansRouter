import { createHash, randomBytes, randomUUID } from "crypto";
import { CLAUDE_TOOL_SUFFIX, CC_DEFAULT_TOOLS, CLAUDE_SYSTEM_PROMPT } from "../config/appConstants.js";
import { CLAUDE_CODE_ENTRYPOINT } from "../providers/shared.js";
import { getClaudeCliVersion } from "./claudeCliVersion.js";
import { proxyAwareFetch } from "./proxyFetch.js";
import { PROVIDERS } from "../providers/index.js";
import { getCapabilitiesForModel } from "../providers/capabilities.js";
import { resolveSessionId } from "./sessionManager.js";
import { CLAUDE_BLOCK } from "../translator/schema/blocks.js";

const CC_ENTRYPOINT = CLAUDE_CODE_ENTRYPOINT;
import {
  BILLING_PREFIX,
  headerValue,
  setHeader,
  isBillingText,
  findBillingText,
  detectClaudeCodeRequest,
  applyClaudeFingerprintHeaders,
  selectClaudeBeta,
  isUnifiedRateLimitRejection,
  parseClaudeResetMs,
  classifyClaudeError,
} from "./claudeBetaAndErrors.js";
export {
  findBillingText,
  detectClaudeCodeRequest,
  applyClaudeFingerprintHeaders,
  selectClaudeBeta,
  isUnifiedRateLimitRejection,
  parseClaudeResetMs,
  classifyClaudeError,
};
// Claude Code's build fingerprint salt. The three sampled UTF-16 units are
// positions 4, 7 and 20 of the first user message text.
const FINGERPRINT_SALT = "59cf53e54c78";
const FINGERPRINT_POSITIONS = [4, 7, 20];
const CCH_SEED = 0x4D659218E32A3268n;
const CCH_LENGTH = 5;
const CCH_PLACEHOLDER = "00000";

// Account identity lookup: the real account uuid is read once per connection
// from Anthropic's OAuth profile endpoint and reused until it goes stale.
const ACCOUNT_IDENTITY_TTL_MS = 12 * 60 * 60 * 1000;
const ACCOUNT_IDENTITY_RETRY_MS = 5 * 60 * 1000;
const ACCOUNT_IDENTITY_TIMEOUT_MS = 5000;
const accountIdentityCache = new Map();
// Identity lines real Claude Code / Agent SDK clients place in system.
const CLAUDE_IDENTITY_MARKERS = ["You are Claude Code", "Claude Agent SDK"];


const MASK64 = (1n << 64n) - 1n;
const PRIME64_1 = 0x9E3779B185EBCA87n;
const PRIME64_2 = 0xC2B2AE3D27D4EB4Fn;
const PRIME64_3 = 0x165667B19E3779F9n;
const PRIME64_4 = 0x85EBCA77C2B2AE63n;
const PRIME64_5 = 0x27D4EB2F165667C5n;

function rotl64(value, bits) {
  return ((value << bits) | (value >> (64n - bits))) & MASK64;
}

function round64(accumulator, input) {
  return (rotl64((accumulator + input * PRIME64_2) & MASK64, 31n) * PRIME64_1) & MASK64;
}

function mergeRound64(accumulator, value) {
  return ((accumulator ^ round64(0n, value)) * PRIME64_1 + PRIME64_4) & MASK64;
}

// xxHash64 over raw bytes. Pure JS so the fingerprint does not add a native
// dependency to the server package.
export function xxHash64(buffer, seed = 0n) {
  const length = buffer.length;
  let offset = 0;
  let hash;

  if (length >= 32) {
    let v1 = (seed + PRIME64_1 + PRIME64_2) & MASK64;
    let v2 = (seed + PRIME64_2) & MASK64;
    let v3 = seed & MASK64;
    let v4 = (seed - PRIME64_1) & MASK64;
    const limit = length - 32;

    while (offset <= limit) {
      v1 = round64(v1, buffer.readBigUInt64LE(offset)); offset += 8;
      v2 = round64(v2, buffer.readBigUInt64LE(offset)); offset += 8;
      v3 = round64(v3, buffer.readBigUInt64LE(offset)); offset += 8;
      v4 = round64(v4, buffer.readBigUInt64LE(offset)); offset += 8;
    }

    hash = (rotl64(v1, 1n) + rotl64(v2, 7n) + rotl64(v3, 12n) + rotl64(v4, 18n)) & MASK64;
    hash = mergeRound64(hash, v1);
    hash = mergeRound64(hash, v2);
    hash = mergeRound64(hash, v3);
    hash = mergeRound64(hash, v4);
  } else {
    hash = (seed + PRIME64_5) & MASK64;
  }

  hash = (hash + BigInt(length)) & MASK64;

  while (offset + 8 <= length) {
    hash ^= round64(0n, buffer.readBigUInt64LE(offset));
    hash = (rotl64(hash, 27n) * PRIME64_1 + PRIME64_4) & MASK64;
    offset += 8;
  }

  if (offset + 4 <= length) {
    hash ^= (BigInt(buffer.readUInt32LE(offset)) * PRIME64_1) & MASK64;
    hash = (rotl64(hash, 23n) * PRIME64_2 + PRIME64_3) & MASK64;
    offset += 4;
  }

  while (offset < length) {
    hash ^= (BigInt(buffer[offset]) * PRIME64_5) & MASK64;
    hash = (rotl64(hash, 11n) * PRIME64_1) & MASK64;
    offset += 1;
  }

  hash ^= hash >> 33n;
  hash = (hash * PRIME64_2) & MASK64;
  hash ^= hash >> 29n;
  hash = (hash * PRIME64_3) & MASK64;
  hash ^= hash >> 32n;
  return hash & MASK64;
}

function setBillingText(body, text) {
  if (Array.isArray(body.system)) {
    const index = body.system.findIndex((item) => isBillingText(item?.text));
    if (index >= 0) {
      const system = [...body.system];
      system[index] = { ...system[index], text };
      body.system = system;
      return;
    }
  }
  if (isBillingText(body.system)) {
    body.system = text;
    return;
  }
  if (isBillingText(body["x-anthropic-billing-header"])) {
    body["x-anthropic-billing-header"] = text;
  }
}

export function extractFirstUserMessageText(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  for (const message of messages) {
    if (message?.role !== "user") continue;
    if (typeof message.content === "string") return message.content;
    if (!Array.isArray(message.content)) continue;
    let fallback = "";
    for (const block of message.content) {
      if (block?.type !== "text" || typeof block.text !== "string") continue;
      const text = block.text;
      if (!fallback) fallback = text;
      if (!/^<system-reminder>/i.test(text.trim())) return text;
    }
    if (fallback) return fallback;
  }
  return "";
}

// Claude Code's cc_version suffix: SHA256(salt + text[4] + text[7] + text[20] + version)[:3].
export function computeBuildHash(messageText, version) {
  const sampled = FINGERPRINT_POSITIONS.map((index) =>
    index < messageText.length ? messageText.charCodeAt(index) : 0x30
  );
  const input = FINGERPRINT_SALT + String.fromCharCode(...sampled) + version;
  return createHash("sha256").update(input, "utf8").digest("hex").slice(0, 3);
}

// The server hashes a view of the serialized body: model strings emptied and
// numeric max_tokens members removed. This mirrors Claude Code's final-body CCH.
export function computeCch(bodyString) {
  const view = bodyString
    .replace(/"model":"[^"]*"/g, '"model":""')
    .replace(/"max_tokens":\d+,|,?"max_tokens":\d+/g, "");
  const hash = xxHash64(Buffer.from(view, "utf8"), CCH_SEED);
  return (hash & 0xFFFFFn).toString(16).padStart(CCH_LENGTH, "0");
}

// First-party Anthropic only. A custom gateway is not allowed to receive the
// billing/cch fingerprint just because its URL contains the Anthropic hostname.
export function isOfficialAnthropicBase(baseUrl) {
  const raw = String(baseUrl || "").trim();
  if (!raw) return true;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" &&
      url.hostname === "api.anthropic.com" &&
      (url.port === "" || url.port === "443");
  } catch {
    return false;
  }
}

function isThinkingActive(body) {
  const type = body?.thinking?.type;
  return type === "enabled" || type === "adaptive";
}

function isForcedToolChoice(toolChoice) {
  return toolChoice === "any" || toolChoice?.type === "any" || toolChoice?.type === "tool";
}

function autoToolChoice(toolChoice) {
  const disableParallel = toolChoice?.disable_parallel_tool_use;
  return { type: "auto", ...(disableParallel !== undefined ? { disable_parallel_tool_use: disableParallel } : {}) };
}

/**
 * Drop the parameter combinations Anthropic answers with HTTP 400:
 * - forced tool_choice while thinking is on (models that cannot turn thinking
 *   off fall back to auto tool choice, the rest lose thinking for this turn)
 * - top_k: deprecated on current Claude models and never sent by Claude Code
 * - top_p below 0.95 while thinking is on, or next to temperature
 */
export function sanitizeClaudeRequestParams(body, provider) {
  if (!body || typeof body !== "object") return body;
  const caps = getCapabilitiesForModel(provider, body.model);
  let result = body;
  const edit = () => (result === body ? (result = { ...body }) : result);

  if (isForcedToolChoice(body.tool_choice) && (caps.forcedToolChoice === false || isThinkingActive(body))) {
    if (caps.forcedToolChoice === false || caps.thinkingCanDisable === false) {
      edit().tool_choice = autoToolChoice(body.tool_choice);
    } else {
      delete edit().thinking;
      if (body.output_config && typeof body.output_config === "object" && body.output_config.effort !== undefined) {
        const { effort, ...rest } = body.output_config;
        if (Object.keys(rest).length) result.output_config = rest;
        else delete result.output_config;
      }
    }
  }

  if (result.top_k !== undefined) delete edit().top_k;
  if (result.top_p !== undefined) {
    const lowTopP = typeof result.top_p !== "number" || result.top_p < 0.95;
    if ((isThinkingActive(result) && lowTopP) || result.temperature !== undefined) delete edit().top_p;
  }
  return result;
}

export function finalizeClaudeRequest(body, provider, configFormat, credentials) {
  if (!body || typeof body !== "object" || configFormat !== "claude") return body;
  if (provider !== "claude" && !provider?.startsWith?.("anthropic-compatible-")) return body;

  const baseUrl = credentials?.runtimeTransport?.baseUrl || credentials?.providerSpecificData?.baseUrl || "";
  const officialAnthropic = provider === "claude" || isOfficialAnthropicBase(baseUrl);
  if (!officialAnthropic) return stripBillingHeader(body);

  body = sanitizeClaudeRequestParams(body, provider);
  if (!isClaudeOAuthToken(credentials)) return body;

  // Rebuild the client's own billing line and identity so cc_version,
  // cc_entrypoint and metadata.user_id always match the gateway fingerprint.
  const withIdentity = rebuildClaudeUserId(ensureClaudeIdentityPrompt(stripBillingHeader(body)), credentials);
  return signClaudeBody(ensureBillingHeader(withIdentity));
}

export function applyClaudeRequestHeaders(headers, provider, model, body, credentials) {
  const isClaudeModel = typeof model === "string" && /^claude-/.test(model);
  if (!headers || !model || (provider !== "claude"
    && !(provider?.startsWith?.("anthropic-compatible-") && isClaudeModel))) return;

  const clientBeta = credentials?.rawHeaders?.["anthropic-beta"];
  const oauth = (credentials?.accessToken || credentials?.apiKey || "").includes("sk-ant-oat");
  const baseUrl = credentials?.runtimeTransport?.baseUrl || credentials?.providerSpecificData?.baseUrl || "";
  const officialAnthropic = provider === "claude" || isOfficialAnthropicBase(baseUrl);
  if (officialAnthropic) {
    // Claude Code 2.1.337 sends application/json even for stream:true requests;
    // Anthropic selects SSE from the body, not from Accept.
    headers["Accept"] = "application/json";
    headers["Accept-Encoding"] = "gzip, deflate, br, zstd";
  }
  headers["Anthropic-Beta"] = selectClaudeBeta(model, body, {
    oauth,
    clientBeta,
    rawHeaders: credentials?.rawHeaders,
    firstParty: provider === "claude",
  });
  if (provider === "claude") applyClaudeFingerprintHeaders(headers, credentials, body);
}


// Generate the billing header expected from current Claude Code clients.
// x-anthropic-billing-header: cc_version=<ver>.<build>; cc_entrypoint=<entrypoint>; cch=00000;
function generateBillingHeader(payload, { entrypoint = CC_ENTRYPOINT, version } = {}) {
  const cliVersion = version || getClaudeCliVersion();
  const buildHash = computeBuildHash(extractFirstUserMessageText(payload), cliVersion);
  return `${BILLING_PREFIX} cc_version=${cliVersion}.${buildHash}; cc_entrypoint=${entrypoint}; cch=${CCH_PLACEHOLDER};`;
}

export function ensureBillingHeader(body, options = {}) {
  if (!body || typeof body !== "object" || findBillingText(body)) return body;
  const billing = { type: "text", text: generateBillingHeader(body, options) };
  if (Array.isArray(body.system)) return { ...body, system: [billing, ...body.system] };
  if (typeof body.system === "string") {
    return { ...body, system: [billing, { type: "text", text: body.system }] };
  }
  return { ...body, system: [billing] };
}

export function stripBillingHeader(body) {
  if (!body || typeof body !== "object") return body;
  let changed = false;
  const result = { ...body };
  if (Array.isArray(result.system)) {
    const kept = result.system.filter((block) => !isBillingText(block?.text));
    if (kept.length !== result.system.length) {
      changed = true;
      if (kept.length) result.system = kept;
      else delete result.system;
    }
  } else if (isBillingText(result.system)) {
    delete result.system;
    changed = true;
  }
  if (isBillingText(result["x-anthropic-billing-header"])) {
    delete result["x-anthropic-billing-header"];
    changed = true;
  }
  return changed ? result : body;
}

// Replace the cch placeholder with the value computed over the final body.
// Only the billing header's own cch is touched; user text that looks like
// cch=xxxxx; is left alone.
export function signClaudeBody(body) {
  const billing = findBillingText(body);
  if (!billing) return body;

  const placeholder = billing.replace(/\bcch=[0-9a-f]{5};/, `cch=${CCH_PLACEHOLDER};`);
  let withPlaceholder = placeholder;
  if (!withPlaceholder.includes(`cch=${CCH_PLACEHOLDER};`)) {
    const entrypoint = withPlaceholder.match(/cc_entrypoint=[^;]+;/);
    if (!entrypoint) return body;
    withPlaceholder = withPlaceholder.replace(entrypoint[0], `${entrypoint[0]} cch=${CCH_PLACEHOLDER};`);
  }

  const result = { ...body };
  setBillingText(result, withPlaceholder);
  const cch = computeCch(JSON.stringify(result));
  setBillingText(result, withPlaceholder.replace(`cch=${CCH_PLACEHOLDER};`, `cch=${cch};`));
  return result;
}

// Derive a deterministic UUID-v4-shaped string from a seed (stable per account)
function deriveUuid(seed) {
  const h = createHash("sha256").update(seed).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${((parseInt(h[16], 16) & 0x3) | 0x8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

// Generate fake user ID in the current Claude Code JSON format:
// {"device_id":"<64hex>","account_uuid":"<uuid>","session_id":"<uuid>"}
// Placeholder only: finalizeClaudeRequest rebuilds it from the connection identity.
function generateFakeUserID(sessionId, apiKey) {
  const deviceId = apiKey ? createHash("sha256").update(`device:${apiKey}`).digest("hex") : randomBytes(32).toString("hex");
  const accountUuid = apiKey ? deriveUuid(`account:${apiKey}`) : randomUUID();
  const cleanSessionId = typeof sessionId === "string" ? sessionId.replace(/^claude:/i, "").trim() : null;
  const sessionUuid = cleanSessionId || randomUUID();
  return `{"device_id":"${deviceId}","account_uuid":"${accountUuid}","session_id":"${sessionUuid}"}`;
}

function isClaudeOAuthToken(credentials) {
  return (credentials?.accessToken || credentials?.apiKey || "").includes("sk-ant-oat");
}

// OAuth requests that end on api.anthropic.com and therefore carry the CLI identity.
export function needsClaudeIdentity(provider, configFormat, credentials) {
  if (configFormat !== "claude" || !isClaudeOAuthToken(credentials)) return false;
  if (provider === "claude") return true;
  if (!provider?.startsWith?.("anthropic-compatible-")) return false;
  const baseUrl = credentials?.runtimeTransport?.baseUrl || credentials?.providerSpecificData?.baseUrl || "";
  return isOfficialAnthropicBase(baseUrl);
}

async function fetchClaudeAccountUuid(accessToken, proxyOptions) {
  const profileUrl = PROVIDERS.claude?.usage?.profileUrl;
  if (!profileUrl) return null;
  const response = await proxyAwareFetch(profileUrl, {
    method: "GET",
    headers: {
      "Authorization": `Bearer ${accessToken}`,
      "Accept": "application/json",
      "anthropic-beta": "oauth-2025-04-20",
      "anthropic-version": "2023-06-01",
      "User-Agent": `claude-cli/${getClaudeCliVersion()} (external, ${CC_ENTRYPOINT})`,
    },
    signal: AbortSignal.timeout(ACCOUNT_IDENTITY_TIMEOUT_MS),
  }, proxyOptions);
  if (!response.ok) return null;
  const profile = await response.json().catch(() => null);
  const uuid = profile?.account?.uuid;
  return typeof uuid === "string" && /^[0-9a-f-]{36}$/i.test(uuid) ? uuid : null;
}

/**
 * Resolve the real account uuid for an OAuth connection before the request is
 * built. Never throws: a failed lookup leaves the stable per-connection
 * fallback in place and is retried later.
 */
export async function ensureClaudeAccountIdentity(credentials, proxyOptions = null, log = null) {
  const connectionId = credentials?.connectionId;
  const accessToken = credentials?.accessToken;
  if (!connectionId || !accessToken?.includes?.("sk-ant-oat")) return;

  const now = Date.now();
  const cached = accountIdentityCache.get(connectionId);
  if (cached?.pending) return cached.pending;
  if (cached?.uuid && now - cached.fetchedAt < ACCOUNT_IDENTITY_TTL_MS) return;
  if (cached && !cached.uuid && now - cached.fetchedAt < ACCOUNT_IDENTITY_RETRY_MS) return;

  const pending = fetchClaudeAccountUuid(accessToken, proxyOptions)
    .catch((error) => {
      log?.warn?.("CLAUDE", `account identity lookup failed: ${error?.message || error}`);
      return null;
    })
    .then((uuid) => {
      // Keep a previously known uuid when a refresh lookup fails.
      accountIdentityCache.set(connectionId, { uuid: uuid || cached?.uuid || null, fetchedAt: Date.now() });
    });
  accountIdentityCache.set(connectionId, { ...cached, pending });
  return pending;
}

// device_id and account_uuid are bound to the connection, never to the access
// token, so a token refresh does not make the account look like a new device.
function connectionIdentity(credentials) {
  const seed = credentials?.connectionId || credentials?.refreshToken || credentials?.accessToken || "";
  const deviceId = createHash("sha256").update(`claude-device:${seed}`).digest("hex");
  const accountUuid = accountIdentityCache.get(credentials?.connectionId)?.uuid || deriveUuid(`claude-account:${seed}`);
  return { deviceId, accountUuid };
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseUserIdObject(userId) {
  if (typeof userId !== "string" || userId[0] !== "{") return {};
  try {
    const parsed = JSON.parse(userId);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function rebuildClaudeUserId(body, credentials) {
  const { deviceId, accountUuid } = connectionIdentity(credentials);
  const existing = parseUserIdObject(body.metadata?.user_id);
  const clientSession = extractClaudeSessionIdFromUserId(body.metadata?.user_id);
  const resolved = UUID_PATTERN.test(clientSession || "")
    ? clientSession
    : resolveSessionId({ headers: credentials?.rawHeaders, body, connectionId: credentials?.connectionId, scope: "claude" });
  // Gateway-derived session keys are not UUIDs; map them to a stable UUID.
  const sessionId = UUID_PATTERN.test(resolved || "") ? resolved : deriveUuid(`claude-session:${resolved || randomUUID()}`);
  const identity = { device_id: deviceId, account_uuid: accountUuid, session_id: sessionId };
  if (typeof existing.parent_session_id === "string" && UUID_PATTERN.test(existing.parent_session_id)) {
    identity.parent_session_id = existing.parent_session_id;
  }
  return { ...body, metadata: { ...body.metadata, user_id: JSON.stringify(identity) } };
}

function systemHasClaudeIdentity(system) {
  const texts = typeof system === "string" ? [system] : Array.isArray(system) ? system.map((block) => block?.text) : [];
  return texts.some((text) => typeof text === "string" &&
    !isBillingText(text) && CLAUDE_IDENTITY_MARKERS.some((marker) => text.includes(marker)));
}

// Clients that are not Claude Code send no identity line; the CLI always has one.
function ensureClaudeIdentityPrompt(body) {
  if (systemHasClaudeIdentity(body.system)) return body;
  const identity = { type: CLAUDE_BLOCK.TEXT, text: CLAUDE_SYSTEM_PROMPT };
  if (Array.isArray(body.system)) return { ...body, system: [identity, ...body.system] };
  if (typeof body.system === "string" && body.system.trim()) {
    return { ...body, system: [identity, { type: CLAUDE_BLOCK.TEXT, text: body.system }] };
  }
  return { ...body, system: [identity] };
}

export function extractClaudeSessionIdFromUserId(userId) {
  if (typeof userId !== "string" || !userId) return null;
  if (userId[0] === "{") {
    try {
      const sid = JSON.parse(userId)?.session_id;
      return typeof sid === "string" && sid ? sid.replace(/^claude:/i, "").trim() || null : null;
    } catch {
      return null;
    }
  }
  const clean = userId.replace(/^claude:/i, "").trim();
  return clean || null;
}

/**
 * Cloak tools before sending to Claude provider (anti-ban):
 * - Rename client tools with the CLAUDE_TOOL_SUFFIX ("_ide") in tools[] and messages[]
 * - Skip tools that carry a `type` (server-side built-ins) — sent as-is
 * - Skip tools already named like a CC native tool (Bash, Read, …) — sent as-is
 * - Inject CC_DECOY_TOOLS after client tools, except names the client already declares
 * Returns { body, toolNameMap } where toolNameMap maps suffixed → original
 * @param {object} body - Claude API request body
 * @returns {{ body: object, toolNameMap: Map|null }}
 */
export function cloakClaudeTools(body) {
  const tools = body.tools;
  if (!tools || tools.length === 0) return { body, toolNameMap: null };

  const suffix = (name) => `${name}${CLAUDE_TOOL_SUFFIX}`;
  const toolNameMap = new Map();
  const clientToolNames = new Set();
  const nativeToolNames = new Set();
  const clientDeclarations = [];

  // Built-in server tools (web_search_20250305, etc.) carry a `type` and require
  // an exact reserved `name` — never suffix those or Claude rejects the request.
  // CC native names (Bash, Read, …) are what the model is trained on — suffixing
  // them makes the model alternate between "Bash" and "Bash_ide" across turns.
  for (const tool of tools) {
    if (tool.type) { clientDeclarations.push(tool); continue; }
    if (CC_DEFAULT_TOOLS.has(tool.name)) {
      nativeToolNames.add(tool.name);
      clientDeclarations.push(tool);
      continue;
    }
    const suffixed = suffix(tool.name);
    toolNameMap.set(suffixed, tool.name);
    clientToolNames.add(tool.name);
    clientDeclarations.push({ ...tool, name: suffixed });
  }

  // Client tools first, then CC decoys for native names the client didn't declare
  // (duplicate tool names are rejected by Claude).
  const decoyTools = CC_DECOY_TOOLS.filter(tool => !nativeToolNames.has(tool.name));
  const allTools = [...clientDeclarations, ...decoyTools];

  // Deferred tool loading returns tool_reference blocks inside a tool_result.
  // They resolve against tools[] by name, so they must follow the rename or
  // Claude rejects the request: "Tool reference '<name>' not found in available tools".
  // Only rewrite names we actually renamed — never a decoy/built-in name.
  const renameToolReferences = (content) => content.map(part =>
    part?.type === CLAUDE_BLOCK.TOOL_REFERENCE && clientToolNames.has(part.tool_name)
      ? { ...part, tool_name: suffix(part.tool_name) }
      : part
  );

  // Rename tool_use and tool_reference in message history (CC native names stay as-is)
  const renamedMessages = body.messages?.map(msg => {
    if (!Array.isArray(msg.content)) return msg;
    const renamedContent = msg.content.map(block => {
      if (block.type === CLAUDE_BLOCK.TOOL_USE && !CC_DEFAULT_TOOLS.has(block.name)) {
        return { ...block, name: suffix(block.name) };
      }
      if (block.type === CLAUDE_BLOCK.TOOL_RESULT && Array.isArray(block.content)) {
        return { ...block, content: renameToolReferences(block.content) };
      }
      return block;
    });
    return { ...msg, content: renamedContent };
  });

  const cloakedBody = { ...body, tools: allTools, messages: renamedMessages || body.messages };

  // A forced tool_choice ({ type: "tool", name }) must point at the suffixed
  // tool name, otherwise Claude rejects it: "Tool '<name>' not found in provided tools".
  // Only rewrite when the choice targets one of the client tools we actually
  // renamed — never a decoy/built-in name (those are sent unsuffixed).
  if (
    body.tool_choice?.type === "tool" &&
    clientToolNames.has(body.tool_choice.name)
  ) {
    cloakedBody.tool_choice = { ...body.tool_choice, name: suffix(body.tool_choice.name) };
  }

  return {
    body: cloakedBody,
    toolNameMap: toolNameMap.size > 0 ? toolNameMap : null
  };
}

// Strip a trailing CLAUDE_TOOL_SUFFIX from a cloaked name as a last-resort
// fallback when the name isn't in toolNameMap (e.g. map lost across a retry/
// reconnect). Never strips decoy names — those are meant to reach the client
// unresolved so it can see "tool unavailable" instead of silently no-oping.
function stripCloakSuffix(name) {
  if (typeof name !== "string" || !name.endsWith(CLAUDE_TOOL_SUFFIX)) return null;
  if (CC_DEFAULT_TOOLS.has(name)) return null;
  const original = name.slice(0, -CLAUDE_TOOL_SUFFIX.length);
  return original.length > 0 ? original : null;
}

// Decloak tool_use names in non-streaming Claude response body (INPUT side)
export function decloakToolNames(body, toolNameMap) {
  if (!Array.isArray(body?.content)) return body;
  const content = body.content.map(block => {
    if (block?.type !== "tool_use") return block;
    if (toolNameMap?.has(block.name)) {
      return { ...block, name: toolNameMap.get(block.name) };
    }
    // toolNameMap missing/stale for this name — fall back to suffix stripping
    // rather than forwarding an unresolvable "<tool>_ide" name to the client.
    const fallback = stripCloakSuffix(block.name);
    return fallback ? { ...block, name: fallback } : block;
  });
  return { ...body, content };
}

/**
 * Decloak the tool name inside a single streamed Claude SSE event.
 *
 * Streaming counterpart of decloakToolNames(). Required for claude→claude
 * proxying: translateResponse() returns same-format chunks untouched, so
 * without this the client receives the cloaked ("_ide"-suffixed) tool name
 * and rejects the call as an unknown tool. In a Claude SSE stream a tool
 * name appears exactly once per call — on the content_block_start event of
 * a tool_use block; argument deltas carry no name.
 *
 * Falls back to stripping the literal CLAUDE_TOOL_SUFFIX when the name isn't
 * in toolNameMap (map lost across a retry/reconnect), matching the
 * non-streaming decloak behavior. Decoy tool names (real CC tool names) and
 * anything else pass through unchanged.
 *
 * @param {object|null} chunk - Parsed SSE event (may be null on stream flush)
 * @param {Map|null} toolNameMap - Suffixed → original name map from cloakClaudeTools()
 * @returns {object|null} The chunk, with the tool_use name restored when cloaked
 */
export function decloakStreamChunk(chunk, toolNameMap) {
  if (!chunk || typeof chunk !== "object") return chunk;
  if (chunk.type !== "content_block_start") return chunk;
  const block = chunk.content_block;
  if (block?.type !== "tool_use" || typeof block.name !== "string") return chunk;
  const original = toolNameMap?.get(block.name) || stripCloakSuffix(block.name);
  if (!original) return chunk;
  return { ...chunk, content_block: { ...block, name: original } };
}

// CC decoy tools — Claude Code native tool names, marked unavailable
const CC_DECOY_TOOLS = [
  { name: "Task", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
  { name: "TaskOutput", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
  { name: "TaskStop", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
  { name: "TaskCreate", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
  { name: "TaskGet", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
  { name: "TaskUpdate", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
  { name: "TaskList", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
  { name: "Bash", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
  { name: "Glob", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
  { name: "Grep", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
  { name: "Read", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
  { name: "Edit", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
  { name: "Write", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
  { name: "NotebookEdit", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
  { name: "WebFetch", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
  { name: "WebSearch", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
  { name: "AskUserQuestion", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
  { name: "Skill", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
  { name: "EnterPlanMode", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
  { name: "ExitPlanMode", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
];

/**
 * Apply Claude cloaking to request body:
 * 1. Inject billing header as first system block
 * 2. Inject fake user ID into metadata (JSON format, session_id aligned with X-Claude-Code-Session-Id)
 * Only applies when using OAuth token (sk-ant-oat).
 * @param {object} body - Claude API request body
 * @param {string} apiKey - API key or OAuth token
 * @param {string} [sessionId] - Session ID to align with X-Claude-Code-Session-Id header
 * @returns {object} Modified body
 */
export function applyCloaking(body, apiKey, sessionId) {
  if (!apiKey || !apiKey.includes("sk-ant-oat")) return body;

  const result = { ...body };

  // Inject billing header as system[0], preserve existing system blocks.
  const billingText = generateBillingHeader(body);
  const billingBlock = { type: "text", text: billingText };

  if (!findBillingText(result)) {
    if (Array.isArray(result.system)) {
      result.system = [billingBlock, ...result.system];
    } else if (typeof result.system === "string") {
      result.system = [billingBlock, { type: "text", text: result.system }];
    } else {
      result.system = [billingBlock];
    }
  }

  // Inject fake user ID into metadata (session_id must match X-Claude-Code-Session-Id)
  const existingUserId = result.metadata?.user_id;
  if (!existingUserId) {
    result.metadata = { ...result.metadata, user_id: generateFakeUserID(sessionId, apiKey) };
  }

  return result;
}
