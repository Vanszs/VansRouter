import "open-sse/index.js";
import { createHash } from "node:crypto";
import { readBoundedJson } from "../utils/boundedBody.js";

import {
  getProviderCredentials,
  markAccountUnavailable,
  clearAccountError,
  extractApiKey,
  isValidApiKey,
  isProviderAllowed,
  isComboAllowed,
  isKindAllowed,
  isTrustedInternalRequest,
  checkKeyLimits,
} from "../services/auth.js";
import { handleAntigravityQuotaError } from "../services/antigravityQuota.js";
import {
  isKimchiQuotaExhausted,
  buildKimchiQuotaExhaustedUpdate,
  detectDailyQuotaExhaustion,
  buildDailyQuotaLockUpdate,
  isProviderInCooldown,
  isProviderFullyBlocked,
  getProviderShortestCooldownMs,
  recordProviderFailure,
  clearProviderFailure,
} from "open-sse/services/accountFallback.js";
import {
  acquire as acquireAccountSemaphore,
  resolveAccountSemaphoreKey,
  resolveAccountSemaphoreMaxConcurrency,
  isSemaphoreCapacityError,
} from "open-sse/services/accountSemaphore.js";
import { getProxyHash, resolveConnectionProxyConfig } from "@/lib/network/connectionProxy.js";
import { updateProviderConnection, getProviderConnections } from "@/lib/localDb";
import { isModelAllowed } from "../services/allowedModels.js";
import { cacheClaudeHeaders } from "open-sse/utils/claudeHeaderCache.js";
import { getSettings } from "@/lib/localDb";
import { getModelInfo, getComboModels } from "../services/model.js";
import { handleChatCore } from "open-sse/handlers/chatCore.js";
import { DEFAULT_HEADROOM_URL } from "@/lib/headroom/detect";
import { errorResponse, unavailableResponse, withSelectedConnectionHeader } from "open-sse/utils/error.js";
import { classifyClaudeError } from "open-sse/utils/claudeCloaking.js";
import { upstreamResponseHeaders } from "open-sse/utils/upstreamHeaders.js";
import { handleComboChat, handleFusionChat } from "open-sse/services/combo.js";
import { handleBypassRequest } from "open-sse/utils/bypassHandler.js";
import { HTTP_STATUS } from "open-sse/config/runtimeConfig.js";
import { detectFormatByEndpoint } from "open-sse/translator/formats.js";
import { resolveSessionIdentity } from "open-sse/utils/sessionManager.js";
import * as log from "../utils/logger.js";
import { updateProviderCredentials, checkAndRefreshToken } from "../services/tokenRefresh.js";
import { getProjectIdForConnection } from "open-sse/services/projectId.js";
import { maybeWaitForCooldown, MAX_COOLDOWN_RETRIES } from "open-sse/utils/cooldownRetry.js";
import { stripModelContextMarker } from "open-sse/utils/modelMarkers.js";
import { resolveSmartChoice } from "../services/systemoneRouter.js";
import { detectClientTool } from "open-sse/utils/clientDetector.js";
import { CLAUDE_COMPACT_HEADER, CLAUDE_COMPACT_TRIGGERS, isValidClaudeCompactModel } from "@/shared/constants/cliTools.js";

function getClaudeCompactModel({ headers, endpoint }, body) {
  const model = headers?.[CLAUDE_COMPACT_HEADER];
  if (!model || !isValidClaudeCompactModel(model)) return null;
  if (!/^\/(?:api\/)?v1\/(?:v1\/)?messages\/?$/.test(endpoint || "")) return null;
  if (detectClientTool(headers, body) !== "claude") return null;
  if (!CLAUDE_COMPACT_TRIGGERS.includes(headers["x-claude-code-compaction"])) return null;
  const requestClass = headers["x-claude-code-request-class"];
  if (requestClass && requestClass !== "compaction") return null;
  return model.trim();
}

function checkCircuitBreaker(provider, proxyHash = null, enabled = true) {
  if (!enabled) return false;
  return proxyHash ? isProviderInCooldown(provider, proxyHash) : isProviderFullyBlocked(provider);
}

/**
 * Handle chat completion request
 * Supports: OpenAI, Claude, Gemini, OpenAI Responses API formats
 * Format detection and translation handled by translator
 */
// Sticky router state must be tenant-scoped even when requireApiKey is off.
// Hash the raw key rather than storing it in a cache key.
function tenantSessionScope(apiKeyInfo, apiKey) {
  if (apiKeyInfo?.id) return apiKeyInfo.id;
  if (!apiKey) return "anon";
  return `key:${createHash("sha256").update(apiKey).digest("hex").slice(0, 12)}`;
}

export async function handleChat(request, clientRawRequest = null) {
  const { body, bytes: requestBytes, error } = await readBoundedJson(request);
  if (error) {
    log.warn("CHAT", error.status === HTTP_STATUS.PAYLOAD_TOO_LARGE ? "Body too large" : "Invalid JSON body");
    return error;
  }

  // Accept header negotiation: curl/httpx send Accept: text/event-stream to
  // indicate they want SSE. If the client did so WITHOUT an explicit
  // stream:false in the body, treat it as stream=true. Do NOT override an
  // explicit stream=false — the OpenAI Python SDK sends Accept:
  // text/event-stream even for non-streaming calls.
  const acceptHeader = request.headers.get("accept") || "";
  if (acceptHeader.includes("text/event-stream") && body.stream === undefined) {
    body.stream = true;
  }

  // Build clientRawRequest for logging (if not provided)
  if (!clientRawRequest) {
    const url = new URL(request.url);
    clientRawRequest = {
      endpoint: url.pathname,
      body,
      headers: Object.fromEntries(request.headers.entries())
    };
  }
  cacheClaudeHeaders(clientRawRequest.headers);

  // Log request endpoint and model
  const url = new URL(request.url);
  // Claude Code marks a 1M-context request as `<model>[1m]`; the marker matches
  // no combo, alias or provider/model pair, so it must not reach resolution.
  // The capability travels in the anthropic-beta header, forwarded as-is.
  const { model: originalModel, contextMarker: originalMarker } = stripModelContextMarker(body.model);
  if (originalMarker) body.model = originalModel;

  const compactModel = getClaudeCompactModel(clientRawRequest, body);
  // This per-client preference is private to the gateway, including on normal turns.
  if (clientRawRequest?.headers) {
    const compactHeaderKeys = Object.keys(clientRawRequest.headers).filter(
      (k) => k.toLowerCase() === CLAUDE_COMPACT_HEADER
    );
    if (compactHeaderKeys.length > 0) {
      const headers = { ...clientRawRequest.headers };
      for (const k of compactHeaderKeys) delete headers[k];
      clientRawRequest = { ...clientRawRequest, headers };
    }
  }

  // Count messages (support both messages[] and input[] formats)
  const msgCount = body.messages?.length || body.input?.length || 0;
  const toolCount = body.tools?.length || 0;
  const effort = body.reasoning_effort || body.reasoning?.effort || null;
  log.request("POST", `${url.pathname} | ${originalModel} | ${msgCount} msgs${toolCount ? ` | ${toolCount} tools` : ""}${effort ? ` | effort=${effort}` : ""}`);
  const session = resolveSessionIdentity({ headers: clientRawRequest?.headers, body });
  const sessionId = session?.sessionId || null;

  // Log API key (masked)
  const authHeader = request.headers.get("Authorization");
  const apiKey = extractApiKey(request);
  if (authHeader && apiKey) {
    const masked = log.maskKey(apiKey);
    log.debug("AUTH", `API Key: ${masked}`);
  } else {
    log.debug("AUTH", "No API key provided (local mode)");
  }

  // Enforce API key if enabled in settings
  const settings = await getSettings();
  let apiKeyInfo = null;
  // Trusted internal (dashboard/CLI) requests act as the local owner — bypass ACL.
  const trustedInternal = await isTrustedInternalRequest(request);
  if (!trustedInternal && settings.requireApiKey) {
    if (!apiKey) {
      log.warn("AUTH", "Missing API key (requireApiKey=true)");
      return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Missing API key");
    }
    apiKeyInfo = await isValidApiKey(apiKey);
    if (!apiKeyInfo) {
      log.warn("AUTH", "Invalid API key (requireApiKey=true)");
      return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Invalid API key");
    }
    const limitDenied = await checkKeyLimits(apiKeyInfo);
    if (limitDenied) return limitDenied;
  }

  const sessionScope = tenantSessionScope(apiKeyInfo, apiKey);

  if (!originalModel) {
    log.warn("CHAT", "Missing model");
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Missing model");
  }

  // ACL: check if LLM kind is allowed for this API key
  if (!isKindAllowed(apiKeyInfo, "llm")) {
    log.warn("AUTH", "LLM kind not allowed for API key");
    return errorResponse(HTTP_STATUS.FORBIDDEN, "Chat/LLM requests are not allowed for this API key");
  }

  // If Claude Code requested a dedicated compaction model, authorize BOTH targets before bypass/combo/routing.
  const { model: modelStr, contextMarker } = compactModel
    ? stripModelContextMarker(compactModel)
    : { model: originalModel, contextMarker: originalMarker };
  if (modelStr !== originalModel) {
    const origCombo = await getComboModels(originalModel);
    if (origCombo && !isComboAllowed(apiKeyInfo, originalModel)) {
      log.warn("AUTH", `Combo "${originalModel}" not allowed for API key`);
      return errorResponse(HTTP_STATUS.FORBIDDEN, `Combo "${originalModel}" is not allowed for this API key`);
    }
    if (!origCombo && apiKeyInfo) {
      const origInfo = await getModelInfo(originalModel);
      if (origInfo.provider && !(await isProviderAllowed(apiKeyInfo, origInfo.provider))) {
        log.warn("AUTH", `Provider "${origInfo.provider}" not allowed for API key`);
        return errorResponse(HTTP_STATUS.FORBIDDEN, `Provider "${origInfo.provider}" is not allowed for this API key`);
      }
    }
    body.model = modelStr;
  }

  // Bypass naming/warmup requests before combo rotation to avoid wasting rotation slots
  const userAgent = request?.headers?.get("user-agent") || "";
  const bypassResponse = handleBypassRequest(body, modelStr, userAgent, !!settings.ccFilterNaming);
  if (bypassResponse) return bypassResponse.response || bypassResponse;

  // Check if model is a combo (has multiple models with fallback)
  const comboModels = await getComboModels(modelStr);
  if (comboModels) {
    // ACL: check if this combo is allowed for this API key
    if (!isComboAllowed(apiKeyInfo, modelStr)) {
      log.warn("AUTH", `Combo "${modelStr}" not allowed for API key`);
      return errorResponse(HTTP_STATUS.FORBIDDEN, `Combo "${modelStr}" is not allowed for this API key`);
    }
    // Check for combo-specific strategy first, fallback to global
    const comboStrategies = settings.comboStrategies || {};
    const comboSpecificStrategy = comboStrategies[modelStr]?.fallbackStrategy;
    const comboStrategy = comboSpecificStrategy || settings.comboStrategy || "fallback";

    if (comboStrategy === "fusion") {
      log.info("CHAT", `Combo "${modelStr}" with ${comboModels.length} models (strategy: fusion)`);
      return handleFusionChat({
        body,
        models: comboModels,
        handleSingleModel: (b, m, isPanel) => {
          let cleanRawReq = clientRawRequest;
          if (isPanel && clientRawRequest) {
            const { tools, tool_choice, ...cleanBody } = clientRawRequest.body || {};
            cleanRawReq = { ...clientRawRequest, body: cleanBody };
          }
          return handleSingleModelChat(b, m, cleanRawReq, request, apiKey, apiKeyInfo, { clientBodyBytes: requestBytes });
        },
        log,
        comboName: modelStr,
        judgeModel: comboStrategies[modelStr]?.judgeModel,
        tuning: comboStrategies[modelStr]?.fusionTuning,
      });
    }

    const comboStickyLimit = settings.comboStickyRoundRobinLimit;
    const comboCfg = comboStrategies[modelStr] || {};
    log.info("CHAT", `Combo "${modelStr}" with ${comboModels.length} models (strategy: ${comboStrategy}, sticky: ${comboStickyLimit})`);
    return handleComboChat({
      body,
      models: comboModels,
      handleSingleModel: (b, m, opts) => handleSingleModelChat(b, m, clientRawRequest, request, apiKey, apiKeyInfo, { ...opts, clientBodyBytes: requestBytes }),
      log,
      comboName: modelStr,
      comboStrategy,
      comboStickyLimit,
      signal: request?.signal ?? null,
      timeoutMs: comboStrategies[modelStr]?.targetTimeoutMs ?? null,
      queueDepth: comboStrategies[modelStr]?.queueDepth ?? null,
      sessionId: sessionId ? `${sessionScope}:${sessionId}` : null,
      smartPolicy: comboCfg.smartPolicy || "smart",
      sessionSticky: comboCfg.sessionSticky !== false,
      confidenceThreshold: typeof comboCfg.confidenceThreshold === "number" ? comboCfg.confidenceThreshold : 0.8,
      resolveSmartChoice: comboStrategy === "smart"
        ? (b, m) => resolveSmartChoice({
            body: b,
            models: m,
            routerModel: comboCfg.routerModel,
            log,
            apiKeyInfo,
          })
        : null,
    });
  }

  // Single model request
  return handleSingleModelChat(body, modelStr, clientRawRequest, request, apiKey, apiKeyInfo, { clientBodyBytes: requestBytes });
}

/**
 * Handle single model chat request
 */
async function handleSingleModelChat(body, modelStr, clientRawRequest = null, request = null, apiKey = null, apiKeyInfo = null, options = null) {
  const clientBodyBytes = options?.clientBodyBytes;
  const externalSignal = options?.signal ?? null;
  const clientSignal = request?.signal && externalSignal
    ? AbortSignal.any([request.signal, externalSignal])
    : (request?.signal || externalSignal || null);
  const modelInfo = await getModelInfo(modelStr);

  // If provider is null, this might be a combo name - check and handle
  if (!modelInfo.provider) {
    const comboModels = await getComboModels(modelStr);
    if (comboModels) {
      const chatSettings = await getSettings();
      // Check for combo-specific strategy first, fallback to global
      const comboStrategies = chatSettings.comboStrategies || {};
      const comboSpecificStrategy = comboStrategies[modelStr]?.fallbackStrategy;
      const comboStrategy = comboSpecificStrategy || chatSettings.comboStrategy || "fallback";

      if (comboStrategy === "fusion") {
        log.info("CHAT", `Combo "${modelStr}" with ${comboModels.length} models (strategy: fusion)`);
        return handleFusionChat({
          body,
          models: comboModels,
          handleSingleModel: (b, m, isPanel) => {
            let cleanRawReq = clientRawRequest;
            if (isPanel && clientRawRequest) {
              const { tools, tool_choice, ...cleanBody } = clientRawRequest.body || {};
              cleanRawReq = { ...clientRawRequest, body: cleanBody };
            }
            return handleSingleModelChat(b, m, cleanRawReq, request, apiKey, apiKeyInfo, { clientBodyBytes });
          },
          log,
          comboName: modelStr,
          judgeModel: comboStrategies[modelStr]?.judgeModel,
          tuning: comboStrategies[modelStr]?.fusionTuning,
        });
      }

      const comboStickyLimit = chatSettings.comboStickyRoundRobinLimit;
      const comboCfg = comboStrategies[modelStr] || {};
      const nestedSession = resolveSessionIdentity({ headers: clientRawRequest?.headers, body });
      const nestedSessionId = nestedSession?.sessionId || null;
      log.info("CHAT", `Combo "${modelStr}" with ${comboModels.length} models (strategy: ${comboStrategy}, sticky: ${comboStickyLimit})`);
      return handleComboChat({
        body,
        models: comboModels,
        handleSingleModel: (b, m, opts) => handleSingleModelChat(b, m, clientRawRequest, request, apiKey, apiKeyInfo, { ...opts, clientBodyBytes }),
        log,
        comboName: modelStr,
        comboStrategy,
        comboStickyLimit,
        signal: request?.signal ?? null,
        timeoutMs: comboStrategies[modelStr]?.targetTimeoutMs ?? null,
        queueDepth: comboStrategies[modelStr]?.queueDepth ?? null,
        sessionId: nestedSessionId ? `${tenantSessionScope(apiKeyInfo, apiKey)}:${nestedSessionId}` : null,
        smartPolicy: comboCfg.smartPolicy || "smart",
        sessionSticky: comboCfg.sessionSticky !== false,
        confidenceThreshold: typeof comboCfg.confidenceThreshold === "number" ? comboCfg.confidenceThreshold : 0.8,
        resolveSmartChoice: comboStrategy === "smart"
          ? (b, m) => resolveSmartChoice({
              body: b,
              models: m,
              routerModel: comboCfg.routerModel,
              log,
              apiKeyInfo,
            })
          : null,
      });
    }
    log.warn("CHAT", "Invalid model format", { model: modelStr });
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid model format");
  }

  const { provider, model } = modelInfo;

  // ACL: check if provider is allowed for this API key
  if (!(await isProviderAllowed(apiKeyInfo, provider))) {
    log.warn("AUTH", `Provider "${provider}" not allowed for API key`, { provider });
    return errorResponse(HTTP_STATUS.FORBIDDEN, `Provider "${provider}" is not allowed for this API key`);
  }

  // ACL: check if model is in available models list.
  // A registry id can already carry its org prefix (nvidia/nvidia/nemotron-…),
  // while the allowlist built by buildConnectedProviderIds strips one prefix
  // (nvidia/nemotron-…). Probe both forms, like embeddings.js does.
  const resolvedModelStr = `${provider}/${model}`;
  const candidates = [resolvedModelStr];
  if (model.startsWith(`${provider}/`)) {
    candidates.push(`${provider}/${model.slice(provider.length + 1)}`);
  }
  if (modelStr !== resolvedModelStr && !candidates.includes(modelStr)) {
    candidates.push(modelStr);
  }
  let allowedModelStr = null;
  for (const c of candidates) {
    if (await isModelAllowed(c, apiKeyInfo)) {
      allowedModelStr = c;
      break;
    }
  }
  if (!allowedModelStr) {
    log.warn("CHAT", `Model not in available models list`, { model: resolvedModelStr, candidates });
    return errorResponse(HTTP_STATUS.NOT_FOUND, `Model "${resolvedModelStr}" is not available. Only models listed in /v1/models can be used.`);
  }

  // Log model routing (alias → actual model)
  if (modelStr !== `${provider}/${model}`) {
    log.info("ROUTING", `${modelStr} → ${provider}/${model}`);
  } else {
    log.info("ROUTING", `Provider: ${provider}, Model: ${model}`);
  }

  // Extract userAgent and preferred connection from request
  const userAgent = request?.headers?.get("user-agent") || "";
  const preferredConnectionId = request?.headers?.get("x-connection-id") || null;

  const chatSettings = await getSettings();
  const circuitBreakerEnabled = chatSettings.circuitBreakerEnabled !== false && chatSettings.circuitBreakerEnabled !== 0;

  // Pipeline gate: check circuit breaker state BEFORE credential lookup.
  // If ALL proxy buckets for this provider are OPEN, short-circuit immediately
  // — no point querying the DB when every bucket is blocked.
  if (checkCircuitBreaker(provider, null, circuitBreakerEnabled)) {
    const cooldownMs = getProviderShortestCooldownMs(provider);
    const retryAfterSec = Math.ceil(cooldownMs / 1000) || 30;
    const retryAfterTimestamp = new Date(Date.now() + cooldownMs).toISOString();
    log.warn("GATE", `${provider} circuit breaker OPEN on all proxy buckets — short-circuiting before credential lookup`);
    return withSelectedConnectionHeader(
      unavailableResponse(
        HTTP_STATUS.SERVICE_UNAVAILABLE,
        `[${provider}/${model}] Provider temporarily unavailable (circuit breaker open)`,
        retryAfterTimestamp,
        `${retryAfterSec}s`
      ),
      null
    );
  }

  // Count configured accounts for this provider so chatCore can cap per-account
  // retries: more accounts → fail faster and fall back to the next account.
  let providerAccountCount = 0;
  try {
    const allProviderConnections = await getProviderConnections({ provider });
    providerAccountCount = allProviderConnections?.length || 0;
  } catch (e) {
    log?.warn?.("AUTH", `Failed to count provider connections for ${provider}: ${e.message}`);
  }

  // Try with available accounts (fallback on errors)
  const excludeConnectionIds = new Set();
  let lastError = null;
  let lastStatus = null;
  let lastExcludedConnectionId = null;
  // Bug #3758: per-request counter bounding the early-close (STREAM_EARLY_EOF)
  // re-attempt to exactly one for the whole request. Declared outside the
  // credential retry loop so it can never reset and loop.
  let streamEarlyEofRetries = 0;
  // Cooldown-aware retry: when ALL accounts are rate-limited with a near-term
  // retryAfter, wait briefly (<=30s) and retry the whole credential loop once
  // instead of immediately returning 503. Bounded to 1 retry per request.
  let cooldownRetries = 0;

  // Bounded fallback attempts: prevent 100+ account cascade from exceeding Cloudflare 100s edge timeout.
  // ponytail: max 6 fallback attempts per request; return 429/503 early if accounts exhausted.
  const MAX_FALLBACK_ATTEMPTS = Math.max(providerAccountCount > 0 ? Math.min(providerAccountCount, 6) : 6, 1);
  let fallbackAttempts = 0;
  let lastHeaders = null;

  while (true) {
    if (fallbackAttempts >= MAX_FALLBACK_ATTEMPTS) {
      log.warn("CHAT", `[${provider}/${model}] fallback attempt limit reached (${MAX_FALLBACK_ATTEMPTS}) — aborting to prevent gateway timeout`);
      return withSelectedConnectionHeader(
        errorResponse(lastStatus || HTTP_STATUS.RATE_LIMITED, lastError || `Rate limit reached across ${MAX_FALLBACK_ATTEMPTS} accounts`),
        lastExcludedConnectionId
      );
    }
    fallbackAttempts++;
    // Abort check: stop trying accounts if the client already disconnected.
    // Prevents wasted upstream calls and circuit-breaker probe hits on a dead
    // connection.
    if (request?.signal?.aborted) {
      log.info("CHAT", `[${provider}/${model}] client disconnected — aborting fallback loop`);
      return withSelectedConnectionHeader(new Response(null, { status: 499 }), lastExcludedConnectionId);
    }

    const credentials = await getProviderCredentials(provider, excludeConnectionIds, model, { preferredConnectionId });

    // All accounts unavailable
    if (!credentials || credentials.allRateLimited) {
      if (credentials?.allRateLimited) {
        // Cooldown-aware retry: if the earliest account comes off cooldown soon,
        // wait for it (aborted on client disconnect) then retry once.
        if (credentials.retryAfter && cooldownRetries < MAX_COOLDOWN_RETRIES) {
          const waitDecision = await maybeWaitForCooldown({
            retryAfter: credentials.retryAfter,
            retriesSoFar: cooldownRetries,
            signal: request?.signal,
          });
          if (waitDecision.shouldRetry) {
            cooldownRetries++;
            log.info("CHAT", `[${provider}/${model}] all accounts rate-limited — waited ${waitDecision.waitedMs}ms, retrying (attempt ${cooldownRetries})`);
            // Re-enter the loop WITHOUT excluding accounts — they may be usable now.
            continue;
          }
          if (waitDecision.reason === "client_disconnected") {
            log.info("CHAT", `[${provider}/${model}] client disconnected during cooldown wait — aborting`);
            // Return a minimal response; client is gone anyway.
            return withSelectedConnectionHeader(new Response(null, { status: 499 }), credentials?.connectionId ?? null);
          }
          log.info("CHAT", `[${provider}/${model}] cooldown retry skipped: ${waitDecision.reason}`);
        }
        const errorMsg = lastError || credentials.lastError || "Unavailable";
        const status = lastStatus || Number(credentials.lastErrorCode) || HTTP_STATUS.SERVICE_UNAVAILABLE;
          log.warn("CHAT", `[${provider}/${model}] ${errorMsg} (${credentials.retryAfterHuman})`);
        return withSelectedConnectionHeader(
          unavailableResponse(status, `[${provider}/${model}] ${errorMsg}`, credentials.retryAfter, credentials.retryAfterHuman, lastHeaders),
          credentials?.connectionId ?? null
        );
      }
      if (excludeConnectionIds.size === 0) {
        log.warn("AUTH", `No active credentials for provider: ${provider}`);
        return withSelectedConnectionHeader(
          errorResponse(HTTP_STATUS.NOT_FOUND, `No active credentials for provider: ${provider}`),
          credentials?.connectionId ?? null
        );
      }
      log.warn("CHAT", "No more accounts available", { provider });
      return withSelectedConnectionHeader(
        errorResponse(lastStatus || HTTP_STATUS.SERVICE_UNAVAILABLE, lastError || "All accounts unavailable", lastHeaders),
        lastExcludedConnectionId
      );
    }

    // Compute proxy bucket key for this account — groups accounts by shared proxy.
    // Uses the original credentials: proxy config (connectionProxyUrl/proxyPoolId)
    // is a connection-level field that does not change on token refresh, and
    // refreshedCredentials is not assigned until after this circuit-breaker gate.
    const proxyHash = getProxyHash(credentials.providerSpecificData);

    // Proxy-aware circuit breaker: skip THIS account if its proxy bucket is OPEN.
    // Accounts on other proxies are still tried.
    if (checkCircuitBreaker(provider, proxyHash, circuitBreakerEnabled)) {
      log.warn("AUTH", `${provider} proxy bucket ${proxyHash} circuit breaker OPEN — skipping account ${credentials.connectionName}`);
      excludeConnectionIds.add(credentials.connectionId);
      lastExcludedConnectionId = credentials.connectionId;
      continue;
    }

    // Log account selection
    log.info("AUTH", `\x1b[32mUsing ${provider} account: ${credentials.connectionName}\x1b[0m`);

    const refreshedCredentials = await checkAndRefreshToken(provider, credentials);

    // Ensure real project ID is available for providers that need it (P0 fix: cold miss)
    if ((provider === "antigravity" || provider === "gemini-cli") && !refreshedCredentials.projectId) {
      const pid = await getProjectIdForConnection(credentials.connectionId, refreshedCredentials.accessToken, provider);
      if (pid) {
        refreshedCredentials.projectId = pid;
        // Persist to DB in background so subsequent requests have it immediately
        updateProviderCredentials(credentials.connectionId, { projectId: pid }).catch(() => { });
      }
    }

    // Acquire account semaphore (concurrency limiter per provider:account:proxy)
    const semaphoreKey = resolveAccountSemaphoreKey({ provider, model, connectionId: credentials.connectionId, credentials: refreshedCredentials, proxyHash });
    const semaphoreMax = resolveAccountSemaphoreMaxConcurrency(refreshedCredentials);
    const semaphoreEnabled = chatSettings.semaphoreEnabled !== false && chatSettings.semaphoreEnabled !== 0;
    let semaphoreRelease = () => {};
    if (semaphoreEnabled && semaphoreKey && semaphoreMax != null) {
      try {
        const semaphoreOptions = { maxConcurrency: semaphoreMax, timeoutMs: 30_000 };
        if (options?.maxQueueSize != null) {
          semaphoreOptions.maxQueueSize = options.maxQueueSize;
        }
        semaphoreRelease = await acquireAccountSemaphore(semaphoreKey, semaphoreOptions);
      } catch (e) {
        if (isSemaphoreCapacityError(e)) {
          log.warn("AUTH", `Account ${credentials.connectionName} at capacity, trying fallback`);
          excludeConnectionIds.add(credentials.connectionId);
          continue;
        }
        throw e;
      }
    }

    // Use shared chatCore — wrap in try/finally so semaphoreRelease() always runs
    let result;
    const { active: activePromptName, presets: promptPresets } = chatSettings.customPromptConfig || {};
    const promptPreset = chatSettings.customPromptEnabled && promptPresets?.find(p => p.name === activePromptName);
    const providerThinking = (chatSettings.providerThinking || {})[provider] || null;
    try {
      result = await handleChatCore({
      body: { ...body, model: `${provider}/${model}` },
      modelInfo: { provider, model, accountCount: providerAccountCount },
      credentials: refreshedCredentials,
      log,
      clientRawRequest,
      connectionId: credentials.connectionId,
      userAgent,
      apiKey,
      apiKeyName: apiKeyInfo?.name || null,
      ccFilterNaming: !!chatSettings.ccFilterNaming,
      clientBodyBytes,
      rtkEnabled: !!chatSettings.rtkEnabled,
      headroomEnabled: !!chatSettings.headroomEnabled,
      headroomUrl: chatSettings.headroomUrl || DEFAULT_HEADROOM_URL,
      headroomCompressUserMessages: !!chatSettings.headroomCompressUserMessages,
      headroomTimeoutMs: chatSettings.headroomTimeoutMs,
      cavemanEnabled: !!chatSettings.cavemanEnabled,
      cavemanLevel: chatSettings.cavemanLevel || "full",
      ponytailEnabled: !!chatSettings.ponytailEnabled,
      ponytailLevel: chatSettings.ponytailLevel || "full",
      customPromptEnabled: !!chatSettings.customPromptEnabled,
      customPrompt: promptPreset?.system ?? chatSettings.customPrompt ?? "",
      customPromptPairs: promptPreset?.pairs,
      reaAllowEnabled: !!chatSettings.reaAllowEnabled,
      loopGuardEnabled: chatSettings.loopGuardEnabled !== false && chatSettings.loopGuardEnabled !== 0,
      providerThinking,
      clientSignal,
      resolveProxyConfig: async (creds, excludePoolIds = []) => {
        const psd = { ...(creds?.providerSpecificData || {}) };
        if (psd.proxyPoolIds?.length) psd.proxyPoolScope = `${provider}::${model}`;
        const resolved = await resolveConnectionProxyConfig(psd, creds?.connectionId || creds?.id, excludePoolIds);
        if (!resolved?.proxyPoolId) return null;
        return {
          connectionProxyEnabled: resolved.connectionProxyEnabled,
          connectionProxyUrl: resolved.connectionProxyUrl,
          connectionNoProxy: resolved.connectionNoProxy,
          connectionProxyPoolId: resolved.proxyPoolId || null,
          vercelRelayUrl: resolved.vercelRelayUrl || "",
          proxyPoolId: resolved.proxyPoolId || null,
          strictProxy: resolved.strictProxy === true,
        };
      },
      // Detect source format by endpoint + body
      sourceFormatOverride: request?.url ? detectFormatByEndpoint(new URL(request.url).pathname, body) : null,
      onCredentialsRefreshed: async (newCreds) => {
        await updateProviderCredentials(credentials.connectionId, {
          ...newCreds,
          existingProviderSpecificData: credentials.providerSpecificData,
          testStatus: "active"
        });
      },
      onRequestSuccess: async () => {
        await clearAccountError(credentials.connectionId, credentials, model);
        clearProviderFailure(provider, proxyHash);
      }
    });
    } finally {
      // Always release the semaphore slot, even if handleChatCore throws
      semaphoreRelease();
    }

    if (result.success) return withSelectedConnectionHeader(result.response, credentials.connectionId); // sets X-VansRoute-Selected-Connection-Id

    // A request-scoped Claude failure (model-level 429, entitlement refusal,
    // transport error) belongs to this request. Rotating accounts or cooling
    // the credential down would evict a healthy connection.
    const claudeError = provider === "claude"
      ? classifyClaudeError(result.status, result.error?.message || result.error, result.response?.headers)
      : null;
    if (claudeError?.requestScoped) return withSelectedConnectionHeader(result.response, credentials.connectionId);

    // Client disconnected mid-flight: exit WITHOUT locking/marking the account —
    // the upstream failure may simply be our own abort rippling through.
    if (clientSignal?.aborted) {
      log.info("CHAT", `[${provider}/${model}] client disconnected — skipping account lock/fallback`);
      return withSelectedConnectionHeader(new Response(null, { status: 499 }), credentials.connectionId);
    }

    // Egress rotation: the pool is benched; return the wait error directly so
    // the account/breaker loop does not lock a healthy account for 30 minutes.
    if (result.errorCode === "ROTATION_IN_PROGRESS") {
      log.info("PROXY", `${provider}/${model} rotating egress (${result.rotationPending?.reason || "egress"}) — client should retry`);
      return withSelectedConnectionHeader(result.response, credentials.connectionId);
    }

    // STREAM_EARLY_EOF: flaky upstream sent HTTP 200 then closed the SSE before
    // any useful content frame. Transient upstream glitch — retry once on the
    // SAME connection without marking it unavailable. The finally block above
    // already released the semaphore slot; the loop will re-acquire on re-entry.
    if (result.errorCode === "STREAM_EARLY_EOF" && streamEarlyEofRetries < 1) {
      streamEarlyEofRetries++;
      log.warn("STREAM", `${provider}/${model} closed stream before useful content — retrying once (attempt ${streamEarlyEofRetries})`);
      continue;
    }

    // Normalize result.error to a string before passing to pattern matchers.
    // Some upstream paths may return an Error instance; JSON.stringify(new Error())
    // yields "{}" and breaks keyword matching in quota detectors.
    const errorText = result.error?.message || result.error;

    // Kimchi quota exhausted: deactivate the account until the 1st of next month.
    if (isKimchiQuotaExhausted(provider, errorText)) {
      try {
        const update = buildKimchiQuotaExhaustedUpdate();
        await updateProviderConnection(credentials.connectionId, update);
        log.warn("AUTH", `Kimchi quota exhausted: deactivated ${credentials.connectionName || credentials.connectionId} until ${update.rateLimitedUntil}`);
      } catch (e) {
        log.error("AUTH", `Failed to deactivate Kimchi account on quota exhausted: ${e.message}`);
      }
      // Fall through to fallback behavior — the next account or provider will be tried.
    }

    // Generalized daily quota detection (non-Kimchi): when a 429 error body
    const dailyQuota = detectDailyQuotaExhaustion(provider, errorText);
    if (dailyQuota && result.status === 429) {
      try {
        const lockUpdate = buildDailyQuotaLockUpdate(model);
        await updateProviderConnection(credentials.connectionId, lockUpdate);
        log.warn("AUTH", `Daily quota exhausted: locked model ${model} on ${credentials.connectionName || credentials.connectionId} until tomorrow 00:00 UTC`);
      } catch (e) {
        log.error("AUTH", `Failed to lock model on daily quota exhaustion: ${e.message}`);
      }
      // Fall through to fallback behavior — the next account will be tried.
    }

    // Antigravity 409/429: refresh live quota to get exact resetAt before locking
    let quotaResetMs = null;
    let resetsAtMs = result.resetsAtMs || claudeError?.resetsAtMs;
    if (provider === "antigravity" && (result.status === 409 || result.status === 429)) {
      quotaResetMs = await handleAntigravityQuotaError(
        credentials.connectionId, result.status, model,
        refreshedCredentials.accessToken, credentials.providerSpecificData
      );
      if (quotaResetMs) resetsAtMs = quotaResetMs;
    }

    // Exhausted Antigravity model is blocked only in RAM cache until upstream resetAt.
    // Do not persist a modelLock_* for this path.
    const { shouldFallback } = (provider === "antigravity" && quotaResetMs)
      ? { shouldFallback: true }
      : await markAccountUnavailable(credentials.connectionId, result.status, errorText, provider, model, resetsAtMs);

    // Record provider-level failure for circuit breaker — skip if it's a known
    // Kimchi quota-exhaustion (not a provider-wide outage). Proxy-aware: failure
    // is attributed to the specific proxy bucket.
    if (!isKimchiQuotaExhausted(provider, errorText)) {
      recordProviderFailure(provider, result.status, errorText, log, credentials.connectionId, proxyHash);
    }

    if (shouldFallback) {
      log.warn("AUTH", `Account ${credentials.connectionName} unavailable (${result.status}), trying fallback`);
      excludeConnectionIds.add(credentials.connectionId);
      lastError = errorText;
      lastStatus = result.status;
      lastHeaders = upstreamResponseHeaders(result.response?.headers);
      continue;
    }

    return withSelectedConnectionHeader(result.response, credentials.connectionId); // sets X-VansRoute-Selected-Connection-Id
  }
}
