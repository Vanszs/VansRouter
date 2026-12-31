import { compressWithPxpipe, formatPxpipeLog } from "../rtk/pxpipe.js";
import { detectFormat, getTargetFormat, resolveTransport } from "../services/provider.js";
import { translateRequest } from "../translator/index.js";
import { AntigravityInlineDataError } from "../translator/errors.js";
import { FORMATS } from "../translator/formats.js";
import { normalizeClaudePassthrough, anchorClaudeCache, addDefaultThinking } from "../translator/formats/claude.js";
import { COLORS } from "../utils/stream.js";
import { createStreamController } from "../utils/streamHandler.js";
import { refreshWithRetry } from "../services/tokenRefresh.js";
import { createRequestLogger } from "../utils/requestLogger.js";
import { extractThinking, stripThinkingSuffix } from "../translator/concerns/thinkingUnified.js";
import { getModelTargetFormat, getModelSupportedFormats, getModelStrip, getModelUpstreamId, getModelType, PROVIDER_ID_TO_ALIAS } from "../config/providerModels.js";
import { PROVIDERS } from "../config/providers.js";
import { createErrorResult, parseUpstreamError, formatProviderError, rotationInProgressResponse } from "../utils/error.js";
import { checkFallbackError } from "../services/accountFallback.js";
import { classifyError, logGatewayError } from "../utils/errorLog.js";
import { upstreamResponseHeaders } from "../utils/upstreamHeaders.js";
import { HTTP_STATUS, TOKEN_SAVER_HEADER, OPENCODE_ROTATION_RETRY_AFTER_MS } from "../config/runtimeConfig.js";
import { handleBypassRequest } from "../utils/bypassHandler.js";
import { trackPendingRequest, appendRequestLog, saveRequestDetail } from "@/lib/usageDb.js";
import { getExecutor } from "../executors/index.js";
import { supportsGrokCliReasoningEffort } from "../config/grokCli.js";
import { buildRequestDetail, extractRequestConfig } from "./chatCore/requestDetail.js";
import { handleForcedSSEToJson } from "./chatCore/sseToJsonHandler.js";
import { handleNonStreamingResponse } from "./chatCore/nonStreamingHandler.js";
import { handleStreamingResponse, buildOnStreamComplete } from "./chatCore/streamingHandler.js";
import { buildCoercedSSEResponse } from "./chatCore/coercedSseHandler.js";
import { detectClientTool, isNativePassthrough } from "../utils/clientDetector.js";
import { dedupeTools } from "../utils/toolDeduper.js";
import { takeRenamedToolNames } from "../utils/opencodeFingerprint.js";
import { detectLoop } from "../utils/loopGuard.js";
import { injectCaveman } from "../rtk/caveman.js";
import { injectPonytail } from "../rtk/ponytail.js";
import { injectSystemPrompt } from "../rtk/systemInject.js";
import { injectTerminationPrompt, injectToolProtocolPrompt } from "../rtk/terminationPrompt.js";
import { injectCustomPrompt } from "../rtk/customPrompt.js";
import { applyReaAllow } from "../translator/concerns/systemPrompt.js";
import { resolveSessionId } from "../utils/sessionManager.js";
import { compressMessages, formatRtkLog } from "../rtk/index.js";
import { compressWithHeadroom, formatHeadroomLog, formatHeadroomSizeLog, isHeadroomPhantomSavings } from "../rtk/headroom.js";
import { getCapabilitiesForModel } from "../providers/capabilities.js";
import { stripUnsupportedModalities } from "../translator/concerns/modality.js";
import { prefetchRemoteImages } from "../translator/concerns/prefetch.js";
import { defaultClaudeToolType, shouldDefaultClaudeToolType } from "../translator/concerns/toolCall.js";
import { markPoolUnfit, earliestPoolUnfitUntil } from "../services/proxyPoolFitness.js";
import { captureReasoning, prepareReasoningInput } from "../services/codexThinkingStore.js";
import {
  captureSignedTurns, cleanChatMessage, completeImportedToolHistory, isolateThinkingBlocks, prepareSignedTurns, reasoningScope,
} from "../services/thoughtSignatureStore.js";
import { captureClaudeThinking, prepareClaudeTurns } from "../services/claudeThinkingStore.js";

const MAX_POOL_RETRIES = 2;
const TOOL_PROTOCOL_PROMPT_PROVIDERS = new Set(["kimchi", "nvidia"]);

export function needsTerminationPrompt(provider, model) {
  return /(?:^|[/_-])kimi(?:[/_-]|$)|(?:^|[/_-])kimi-k2\.(?:6|7)(?:\b|[-_/])/i.test(`${provider}/${model}`);
}

export function isNvidiaKimiStreamCoerce(provider, model) {
  return provider === "nvidia" && /kimi-k2\.[67]/i.test(model || "");
}

function extractToolNames(tools) {
  if (!Array.isArray(tools)) return [];
  return tools
    .map((tool) => tool?.function?.name || tool?.name)
    .filter((name) => typeof name === "string" && name.trim());
}

/**
 * Loop guard: detect repeated tool_call patterns in the translated conversation
 * history and, when found, append a stop-and-summarize hint to the last
 * user/tool message so the model breaks out of the loop. Stateless — reads
 * translatedBody.messages only. Idempotent: a hint already present is not
 * re-appended. Returns true when a hint was injected.
 */
export function applyLoopGuard(translatedBody, finalFormat, provider, model, log) {
  const loopCheck = detectLoop(translatedBody);
  if (!loopCheck.detected) return false;
  injectTerminationPrompt(translatedBody, finalFormat);
  const msgs = translatedBody?.messages;
  if (Array.isArray(msgs)) {
    let target = null;
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (m && (m.role === "user" || m.role === "tool")) {
        target = m;
        break;
      }
      // Text-only loop: last message is assistant (no user/tool after it).
      // Append the hint to the last assistant message so the model sees the
      // correction on its own repeated output.
      if (m && m.role === "assistant" && i === msgs.length - 1) {
        target = m;
        break;
      }
    }
    if (target) {
      const hint = `\n\n[ROUTER NOTE: ${loopCheck.hint}]`;
      if (typeof target.content === "string") {
        if (!target.content.includes("[ROUTER NOTE:")) target.content += hint;
      } else if (Array.isArray(target.content)) {
        if (!target.content.some((p) => p.text && p.text.includes("[ROUTER NOTE:")))
          target.content.push({ type: "text", text: hint });
      } else {
        target.content = hint.trimStart();
      }
    }
  }
  log?.warn?.("LOOPGUARD", `${provider}/${model} | loop detected, hint injected`);
  return true;
}

/**
 * Core chat handler - shared between SSE and Worker
 * @param {object} options.body - Request body
 * @param {object} options.modelInfo - { provider, model }
 * @param {object} options.credentials - Provider credentials
 * @param {string} options.sourceFormatOverride - Override detected source format (e.g. "openai-responses")
 */
/**
 * Remove translator-internal continuity fields from the outbound upstream
 * body. The Responses→Chat request translator stashes reasoning
 * `encrypted_content` on assistant messages so a later openai→responses
 * round-trip can restore the store=false continuity blob; that stash must
 * never reach an upstream provider. Chat-native proxies reject the unknown
 * assistant-message field and answer every turn with a literal "400" body
 * (observed with multi-turn Codex sessions via OpenAI-compatible nodes).
 */
export function stripContinuityFields(body) {
  if (Array.isArray(body?.messages)) body.messages = body.messages.map(cleanChatMessage);
  return body;
}

export async function handleChatCore({ body, modelInfo, credentials, accountChanged = false, log, onCredentialsRefreshed, onRequestSuccess, onDisconnect, clientRawRequest, connectionId, userAgent, apiKey, apiKeyInfo = null, apiKeyName = null, ccFilterNaming, rtkEnabled, clientBodyBytes, headroomEnabled, headroomUrl, headroomCompressUserMessages, headroomTimeoutMs = 3000, cavemanEnabled, cavemanLevel, ponytailEnabled, ponytailLevel, customPromptEnabled, customPrompt, customPromptPairs, reaAllowEnabled, pxpipeEnabled = false, pxpipeMinChars = 1000, pxpipeTimeoutMs = 10000, pxpipeTransform = "png", onPxpipeEvent = null, sourceFormatOverride, providerThinking, clientSignal, loopGuardEnabled = true, systemPrompt = null, clientModelId = null, resolveProxyConfig = null, providerOverrides = null }) {
  const { provider, model, accountCount = 0 } = modelInfo;
  const requestStartTime = Date.now();

  const sourceFormat = sourceFormatOverride || detectFormat(body);

  // Check for bypass patterns (warmup, skip, cc naming)
  const bypassResponse = handleBypassRequest(body, model, userAgent, ccFilterNaming);
  if (bypassResponse) return bypassResponse;

  const alias = PROVIDER_ID_TO_ALIAS[provider] || provider;
  const modelTargetFormat = getModelTargetFormat(alias, model);
  // Multi-endpoint providers: pick transport matching sourceFormat → zero translation
  const runtimeTransport = resolveTransport(provider, sourceFormat);
  const supportedFormats = getModelSupportedFormats(alias, model);
  // Per-model guard: when a model declares supportedFormats, only use the
  // sourceFormat-matched transport if that format is declared (opencode-go models
  // differ — kimi/glm only do /chat/completions). Undeclared models keep the
  // upstream default (use the transport), preserving behavior for glm/deepseek/...
  // When the client's wire format is NOT among the model's supportedFormats, fall
  // back to the transport for the model's declared targetFormat so the URL always
  // matches the translated body. Without this, a Responses-only model (e.g. Muse
  // Spark: supportedFormats ["openai-responses"]) requested by an OpenAI client is
  // translated to the Responses body (`input`) yet POSTed to the default Chat
  // Completions URL, and upstream rejects it: "unknown parameter `input`".
  const modelTargetTransport = modelTargetFormat ? resolveTransport(provider, modelTargetFormat) : null;
  const useTransport = (!supportedFormats || supportedFormats.includes(sourceFormat))
    ? runtimeTransport
    : modelTargetTransport;
  // A source-format-matched endpoint keeps the request lossless. Prefer it
  // over a model-level targetFormat, which is only the fallback for clients
  // whose wire format has no supported transport (for example MiniMax-M3:
  // OpenAI clients should stay on /chat/completions; other clients can fall
  // back to its declared Claude target).
  const targetFormat = useTransport?.format || modelTargetFormat || getTargetFormat(provider, credentials);
  if (useTransport && credentials) credentials.runtimeTransport = useTransport;
  const stripList = getModelStrip(alias, model);

  // Inject provider-level thinking config override (only if client hasn't set)
  // on/off → extended type (body.thinking), none/low/medium/high → effort type (body.reasoning_effort)
  // Gate on model capabilities: skip for non-reasoning models (prevents 400 on GLM-5.1 etc.)
  if (providerThinking?.mode && providerThinking.mode !== "auto") {
    const caps = getCapabilitiesForModel(provider, model);
    if (caps?.reasoning) {
      const mode = providerThinking.mode;
      if (mode === "on" && !body.thinking && !body.reasoning_effort) {
        body = provider === "opencode"
          ? { ...body, reasoning_effort: "medium" }
          : { ...body, thinking: { type: "enabled", budget_tokens: 10000 } };
      } else if (mode === "off" && !body.thinking && !body.reasoning_effort) {
        if (provider === "opencode") body = { ...body, reasoning_effort: "none" };
        else if (caps.thinkingCanDisable !== false) body = { ...body, thinking: { type: "disabled" } };
      } else if (!body.reasoning_effort) {
        body = { ...body, reasoning_effort: mode };
      }
    }
  }

  const upstreamModel = getModelUpstreamId(alias, model, body);

  // Per-request opt-out: client can bypass all token savers via header
  const tokenSaverEnabled = clientRawRequest?.headers?.[TOKEN_SAVER_HEADER]?.toLowerCase() !== "off";

  // Cursor's translator rewrites tool_result into user text, so RTK must run on
  // the source body before translation. Every other pair translates the tool
  // shapes 1:1 — keep the post-translate pass there so those providers are
  // untouched (and a retry never re-compresses an already-compressed body).
  const preTranslateRtk = provider === "cursor"
    ? compressMessages(body, tokenSaverEnabled && rtkEnabled, clientBodyBytes)
    : null;

  const clientRequestedStreaming = body.stream === true || sourceFormat === FORMATS.ANTIGRAVITY || sourceFormat === FORMATS.GEMINI || sourceFormat === FORMATS.GEMINI_CLI;
  const providerRequiresStreaming = PROVIDERS[provider]?.forceStream === true;
  let stream = providerRequiresStreaming ? true : (body.stream !== false);

  // NVIDIA NIM-hosted Kimi-k2.6/k2.7 degrade/empty-response when upstream is asked
  // for streaming. Force upstream stream:false while remembering the client wanted SSE.
  const shouldCoerceStream = isNvidiaKimiStreamCoerce(provider, model) && stream === true;
  const upstreamStream = shouldCoerceStream ? false : stream;
  if (shouldCoerceStream) {
    log?.debug?.("STREAMCOERCE", `${provider}/${model} | stream=true → false (upstream)`);
  }

  // Image generation models require non-streaming (Google v1internal:generateContent)
  const modelType = getModelType(alias, model);
  const isImageGenModel = modelType === "imageGen" || modelType === "image" || /image|imagen|image-generation|nano-?banana/i.test(model);
  if (isImageGenModel && (provider === "antigravity" || provider === "gemini-cli")) {
    stream = false;
  }

  // DeepSeek-TUI: interactive TUI panel sends stream:true and needs SSE.
  // Non-interactive mode (-p flag) sends without stream and can't parse SSE.
  // Only force non-streaming when client didn't explicitly request it.
  const detectedTool = detectClientTool(clientRawRequest?.headers || {}, body);
  if (detectedTool === "deepseek-tui" && body.stream !== true) stream = false;

  // Check client Accept header preference for non-streaming requests
  // This fixes AI SDK compatibility where clients send Accept: application/json
  const acceptHeader = clientRawRequest?.headers?.accept || "";
  const clientPrefersJson = acceptHeader.includes("application/json");
  const clientPrefersSSE = acceptHeader.includes("text/event-stream");
  if (clientPrefersJson && !clientPrefersSSE && body.stream !== true && !providerRequiresStreaming) {
    stream = false;
  }

  const reqLogger = await createRequestLogger(sourceFormat, targetFormat, model);
  if (clientRawRequest) reqLogger.logClientRawRequest(clientRawRequest.endpoint, clientRawRequest.body, clientRawRequest.headers);
  reqLogger.logRawRequest(body);
  log?.debug?.("FORMAT", `${sourceFormat} → ${targetFormat} | stream=${stream}`);

  // Native passthrough: CLI tool and provider are the same ecosystem
  // Skip all translation/normalization — only model and Bearer are swapped
  const clientTool = detectClientTool(clientRawRequest?.headers || {}, body);
  const passthrough = isNativePassthrough(clientTool, provider);

  // Expose raw client headers to translators/executors for session-id resolution
  if (credentials) credentials.rawHeaders = clientRawRequest?.headers || {};

  // Auto-strip media blocks the model can't read (vision/audio/pdf) before translation.
  if (!passthrough) {
    const caps = getCapabilitiesForModel(provider, model);
    if (stripUnsupportedModalities(body, sourceFormat, caps)) {
      log?.debug?.("MODALITY", `stripped unsupported media for ${provider}/${model}`);
    }
    // Convert remote image URLs to base64 for targets that can't fetch URLs.
    try {
      const requiresInline = PROVIDERS[provider]?.quirks?.requiresInlineImages === true;
      const n = await prefetchRemoteImages(body, sourceFormat, targetFormat, {
        force: requiresInline,
        onDrop: ({ reason }) => log?.warn?.("MODALITY", `image omitted for ${provider}/${model} (${reason})`),
      });
      if (n > 0) log?.debug?.("MODALITY", `${requiresInline ? "prefetched" : "normalized"} ${n} image(s) for ${targetFormat}`);
    } catch (e) { log?.warn?.("MODALITY", `image prefetch failed: ${e.message}`); }
  }

  const reasoning = reasoningScope({ provider, model: stripThinkingSuffix(upstreamModel), connectionId, credentials,
    headers: clientRawRequest?.headers, body, apiKey, sourceFormat, targetFormat, accountChanged });
  const claudeBinding = reasoning.policy.adapter === "claude" && reasoning.capture ? reasoning : null;
  body = isolateThinkingBlocks(body, reasoning);
  let translatedBody;
  let toolNameMap;
  if (passthrough) {
    log?.debug?.("PASSTHROUGH", `${clientTool} → ${provider} | native lossless`);
    translatedBody = { ...body, model: stripThinkingSuffix(upstreamModel) };
    // Normalize newer Cowork/CC beta shapes (adaptive thinking, mid-conversation system) the API rejects
    if (clientTool === "claude") normalizeClaudePassthrough(translatedBody, stripThinkingSuffix(upstreamModel), provider, claudeBinding);
  } else {
    try {
      translatedBody = translateRequest(sourceFormat, targetFormat, upstreamModel, body, upstreamStream, credentials, provider, reqLogger, stripList, connectionId, clientTool, claudeBinding);
    } catch (error) {
      if (error instanceof AntigravityInlineDataError) return createErrorResult(HTTP_STATUS.BAD_REQUEST, error.message);
      throw error;
    }
    if (!translatedBody) {
      return createErrorResult(HTTP_STATUS.BAD_REQUEST, `Failed to translate request for ${sourceFormat} → ${targetFormat}`);
    }
    toolNameMap = translatedBody._toolNameMap;
    delete translatedBody._toolNameMap;
    translatedBody.model = stripThinkingSuffix(upstreamModel);
  }

  // NVIDIA NIM-hosted Kimi-k2.6/k2.7: ensure upstream body also has stream:false
  if (shouldCoerceStream) {
    translatedBody.stream = false;
  }

  // Tool normalization: MCP-equivalent built-in dedup (Claude clients) + same-name
  // dedup for DeepSeek models (upstream rejects duplicate tool names on all endpoints).
  if (Array.isArray(translatedBody.tools)) {
    const { tools: deduped, stripped } = dedupeTools(translatedBody.tools, { clientTool, model, messages: translatedBody.messages });
    if (stripped.length > 0) {
      translatedBody.tools = deduped;
      log?.debug?.("TOOLDEDUP", `stripped ${stripped.length}: ${stripped.slice(0, 3).join(", ")}${stripped.length > 3 ? "..." : ""}`);
    }
  }

  // Token savers: applied at the final body just before dispatch
  // Covers both passthrough (source shape) and translated (target shape) flows
  const finalFormat = passthrough ? sourceFormat : targetFormat;

  // Request line: one correlated summary (fmt + thinking + counts + account)
  if (log?.line) {
    const reqTag = `${provider}/${model}`.slice(0, 20);
    const clientModel = clientRawRequest?.body?.model || `${provider}/${model}`;
    const msgN = translatedBody.messages?.length || translatedBody.input?.length || translatedBody.contents?.length || body.messages?.length || body.input?.length || 0;
    const toolN = translatedBody.tools?.length || body.tools?.length || 0;
    const fmtStr = passthrough ? `FMT: ${sourceFormat} (passthrough)` : `FMT: ${sourceFormat}→${targetFormat}`;
    const showThinking = provider !== "grok-cli" || supportsGrokCliReasoningEffort(model);
    const think = showThinking ? log.fmtThink?.(extractThinking(translatedBody)) : null;
    const acc = credentials?.connectionName || credentials?.connectionId?.slice(0, 8) || "-";
    const parts = [
      `POST ${clientModel} → ${provider}/${model}`,
      fmtStr,
      stream ? "STREAM" : "JSON",
      `${msgN} MSG`,
    ];
    if (toolN) parts.push(`${toolN} TOOL`);
    if (think) parts.push(`THINK:${think}`);
    parts.push(`ACC:${acc}`);
    log.line(reqTag, "▶", parts.join(" · "));
  }

  // TTS models don't support tool messages/function calling
  if (getModelType(alias, model) === "tts" && translatedBody.messages) {
    translatedBody.messages = translatedBody.messages.filter(msg => msg.role !== "tool");
    delete translatedBody.tools;
  }

  // Claude tool schema requires `type` only for gateways that declare the quirk.
  if (shouldDefaultClaudeToolType(provider, finalFormat, translatedBody.tools, PROVIDERS)) {
    translatedBody.tools = defaultClaudeToolType(translatedBody.tools);
  }

  // RTK: compress tool_result content. Skipped when already done pre-translate.
  const rtkStats = preTranslateRtk || compressMessages(translatedBody, tokenSaverEnabled && rtkEnabled, clientBodyBytes);
  const rtkLine = formatRtkLog(rtkStats);
  if (rtkLine) console.log(rtkLine);

  // Headroom: optional external proxy compression; fail open if proxy is absent.
  const headroomDiagnostics = {};
  const headroomStats = await compressWithHeadroom(translatedBody, { enabled: tokenSaverEnabled && headroomEnabled, url: headroomUrl, model: upstreamModel, format: finalFormat, compressUserMessages: headroomCompressUserMessages, timeoutMs: headroomTimeoutMs, diagnostics: headroomDiagnostics });
  const headroomLine = formatHeadroomLog(headroomStats);
  const headroomSizeLine = formatHeadroomSizeLog(headroomDiagnostics);
  if (headroomLine) {
    log?.info?.("HEADROOM", `${headroomLine}${headroomSizeLine ? ` | ${headroomSizeLine}` : ""}`);
    if (isHeadroomPhantomSavings(headroomStats, headroomDiagnostics)) {
      log?.warn?.("HEADROOM", `reported token delta, but messages and outbound JSON shrank <5% | ${headroomSizeLine}`);
    }
  } else if (tokenSaverEnabled && headroomEnabled) log?.warn?.("HEADROOM", `skipped: ${headroomDiagnostics.reason || "compression unavailable"}${headroomDiagnostics.endpoint ? ` (${headroomDiagnostics.endpoint})` : ""}`);

  // Default system prompt from settings: inject only when the request does
  // not already carry a system message. Token-saver prompts (caveman/ponytail)
  // below APPEND to it into the same system slot, preserving the default.
  if (systemPrompt) {
    injectSystemPrompt(translatedBody, finalFormat, systemPrompt);
    log?.debug?.("SYSPROMPT", `default injected | ${finalFormat}`);
  }

  // REA allow: strip built-in security-policy paragraphs, then inject REA guidance for every client.
  if (reaAllowEnabled && applyReaAllow(translatedBody, finalFormat)) {
    log?.debug?.("REAALLOW", `applied | ${finalFormat}`);
  }

  // Caveman: inject terse-style system prompt
  if (tokenSaverEnabled && cavemanEnabled && cavemanLevel) {
    injectCaveman(translatedBody, finalFormat, cavemanLevel);
    log?.debug?.("CAVEMAN", `${cavemanLevel} | ${finalFormat}`);
  }

  // Ponytail: inject lazy-senior-dev system prompt
  if (tokenSaverEnabled && ponytailEnabled && ponytailLevel) {
    injectPonytail(translatedBody, finalFormat, ponytailLevel);
    log?.debug?.("PONYTAIL", `${ponytailLevel} | ${finalFormat}`);
  }

  if (TOOL_PROTOCOL_PROMPT_PROVIDERS.has(provider)) {
    injectToolProtocolPrompt(translatedBody, finalFormat, extractToolNames(translatedBody.tools));
    log?.debug?.("TOOLPROTO", `${provider}/${model} | ${finalFormat}`);
  }

  if (loopGuardEnabled) {
    applyLoopGuard(translatedBody, finalFormat, provider, model, log);
  }

  if (needsTerminationPrompt(provider, model)) {
    injectTerminationPrompt(translatedBody, finalFormat);
    log?.debug?.("TERMINATION", `${provider}/${model} | ${finalFormat}`);
  }

  // Re-apply provider-level thinking override on the translated body.
  // translateRequest may strip non-standard fields (thinking, reasoning_effort)
  // so we re-inject them here to ensure upstream receives the override.
  // Gate on model capabilities: only inject thinking params for models that
  // actually support reasoning (prevents 400 on non-reasoning models like GLM-5.1).
  if (providerThinking?.mode && providerThinking.mode !== "auto") {
    const caps = getCapabilitiesForModel(provider, model);
    if (caps?.reasoning) {
      const mode = providerThinking.mode;
      if (mode === "off") {
        translatedBody.reasoning_effort = "none";
        if (provider !== "opencode" && caps.thinkingCanDisable !== false) translatedBody.thinking = { type: "disabled" };
        log?.debug?.("THINKING", `${provider}/${model} | disabled`);
      } else if (mode === "on") {
        if (provider === "opencode") translatedBody.reasoning_effort = "medium";
        else translatedBody.thinking = { type: "enabled", budget_tokens: 10000 };
        log?.debug?.("THINKING", provider === "opencode" ? `${provider}/${model} | effort=medium` : `${provider}/${model} | enabled (10k budget)`);
      } else {
        translatedBody.reasoning_effort = mode;
        log?.debug?.("THINKING", `${provider}/${model} | effort=${mode}`);
      }
    }
  }

  // Custom prompt: keep examples out of the original request, session detection and compression.
  if (customPromptEnabled) {
    const pairs = body.previous_response_id || body.conversation ? null : customPromptPairs;
    const originalInput = translatedBody.input;
    if (injectCustomPrompt(translatedBody, finalFormat, customPrompt, pairs)) {
      log?.debug?.("CUSTOMPROMPT", `${customPrompt?.trim().length || 0}c${pairs?.length ? `+${pairs.length}pairs` : ""} | ${finalFormat}`);
      if (provider === "codex" && pairs?.length && originalInput !== translatedBody.input && !translatedBody.prompt_cache_key) {
        const sessionSeed = resolveSessionId({ headers: clientRawRequest?.headers, body, connectionId });
        if (sessionSeed && sessionSeed !== connectionId) {
          translatedBody.prompt_cache_key = sessionSeed;
        }
      }
    }
  }

  // PXPIPE: image bulky context (Claude-format bodies only), last saver before dispatch
  let pxpipeSummary = null;
  if (pxpipeEnabled) {
    const pxpipeResult = await compressWithPxpipe(translatedBody, {
      enabled: true, format: finalFormat, model: upstreamModel,
      minChars: pxpipeMinChars, timeoutMs: pxpipeTimeoutMs, transform: pxpipeTransform,
    });
    pxpipeSummary = pxpipeResult.summary;
    if (pxpipeResult.body) translatedBody = pxpipeResult.body;
    const pxpipeLine = formatPxpipeLog(pxpipeSummary);
    if (pxpipeLine) log?.info?.("PXPIPE", pxpipeLine);
    else log?.debug?.("PXPIPE", `skipped: ${pxpipeSummary.reason}${pxpipeSummary.detail ? ` (${pxpipeSummary.detail})` : ""}`);
    try { onPxpipeEvent?.({ provider, model, ...pxpipeSummary }); } catch { /* stats must not break requests */ }
  }

  if (passthrough && (clientTool === "claude" || targetFormat === FORMATS.CLAUDE)) anchorClaudeCache(translatedBody);

  // Restore after prompt and tool transforms so changed history cannot match an old turn.
  if (!reasoning.codex && reasoning.policy.adapter === "responses" && Array.isArray(translatedBody.input)) {
    translatedBody = { ...translatedBody, input: prepareReasoningInput(translatedBody.input, reasoning, translatedBody) };
  } else if (claudeBinding) {
    prepareClaudeTurns(translatedBody, claudeBinding);
  } else if (!isImageGenModel) {
    prepareSignedTurns(translatedBody, reasoning);
    completeImportedToolHistory(translatedBody, reasoning);
  }
  if (targetFormat === FORMATS.CLAUDE) addDefaultThinking(translatedBody, provider, reasoning.policy);

  const executor = getExecutor(provider);
  const pending = trackPendingRequest(model, provider, connectionId, true);
  const trackDone = (failed = false) => pending?.finish(failed);
  appendRequestLog({ model, provider, connectionId, status: "PENDING" }).catch(() => { });

  const msgCount = translatedBody.messages?.length || translatedBody.input?.length || translatedBody.contents?.length || translatedBody.request?.contents?.length || 0;
  log?.debug?.("REQUEST", `${provider.toUpperCase()} | ${model} | ${msgCount} msgs`);

  const streamController = createStreamController({
    onDisconnect,
    onFinish: trackDone,
    onActivity: pending?.touch,
    log, provider, model
  });

  // Link the client's disconnect signal to the streamController so in-flight
  // upstream fetches are aborted when the client goes away. Without this, the
  // upstream fetch (which uses streamController.signal) keeps running even after
  // the client disconnects, wasting upstream calls and circuit-breaker probes.
  if (clientSignal) {
    if (clientSignal.aborted) {
      streamController.abort();
    } else {
      clientSignal.addEventListener("abort", () => streamController.abort(), { once: true });
    }
  }

  const buildProxyOptions = (psd = {}) => ({
    connectionProxyEnabled: psd?.connectionProxyEnabled === true,
    connectionProxyUrl: psd?.connectionProxyUrl || "",
    connectionNoProxy: psd?.connectionNoProxy || "",
    vercelRelayUrl: psd?.vercelRelayUrl || "",
    strictProxy: psd?.strictProxy === true || provider === "freebuff",
    proxyPoolId: psd?.proxyPoolId || psd?.connectionProxyPoolId || null,
    proxyRotationStrategy: psd?.proxyRotationStrategy || "none",
  });
  const proxyScope = `${provider}::${model}`;
  let proxyOptions = buildProxyOptions(credentials?.providerSpecificData || {});

  if (provider === "freebuff" && credentials?.providerSpecificData?.noFitPool === true) {
    const error = new Error(`Freebuff has no healthy proxy pool for ${model}; all assigned pools are cooling down after limited-IP errors.`);
    error.status = 503;
    error.poolScoped = { poolId: null, scope: proxyScope, reason: "no_fit_pool" };
    pending?.finish(true);
    return createErrorResult(503, error.message);
  }

  if (
    provider === "freebuff" &&
    !proxyOptions.vercelRelayUrl &&
    !(proxyOptions.connectionProxyEnabled && proxyOptions.connectionProxyUrl)
  ) {
    const error = new Error(`Freebuff requires a configured proxy pool for ${model}; direct egress is disabled to prevent limited-IP rate limits.`);
    error.status = 503;
    pending?.finish(true);
    return createErrorResult(503, error.message);
  }

  if (proxyOptions.vercelRelayUrl) {
    const connectionName = credentials?.connectionName || credentials?.connectionId || "unknown";
    const poolId = proxyOptions.proxyPoolId || "none";
    log?.info?.("PROXY", `${provider.toUpperCase()} | ${model} | conn=${connectionName} | pool=${poolId} | vercel-relay=${proxyOptions.vercelRelayUrl}`);
  } else if (proxyOptions.connectionProxyEnabled && proxyOptions.connectionProxyUrl) {
    let maskedProxyUrl = proxyOptions.connectionProxyUrl;
    try {
      const parsed = new URL(proxyOptions.connectionProxyUrl);
      const host = parsed.hostname || "";
      const port = parsed.port ? `:${parsed.port}` : "";
      const protocol = parsed.protocol || "http:";
      maskedProxyUrl = `${protocol}//${host}${port}`;
    } catch {
      // Keep raw if URL parsing fails
    }

    const poolId = credentials?.providerSpecificData?.connectionProxyPoolId || "none";
    const connectionName = credentials?.connectionName || credentials?.connectionId || "unknown";
    log?.info?.("PROXY", `${provider.toUpperCase()} | ${model} | conn=${connectionName} | pool=${poolId} | url=${maskedProxyUrl}`);
  }

  if (proxyOptions.connectionProxyEnabled && proxyOptions.connectionNoProxy) {
    const connectionName = credentials?.connectionName || credentials?.connectionId || "unknown";
    log?.debug?.("PROXY", `${provider.toUpperCase()} | ${model} | conn=${connectionName} | no_proxy=${proxyOptions.connectionNoProxy}`);
  }

  let parsedNonOk = null;

  // OpenCode free-lane failures are deferred: bench the egress pool, then hand
  // the client a 503 + Retry-After instead of silently replaying. The next
  // request excludes the benched pool through the fitness store.
  const deferredRotationResult = async (poolScoped, failedPool) => {
    const reason = poolScoped.reason || "egress";
    // Abusive-traffic bans are IP-wide; scope the bench to the provider so the
    // next model on the same egress does not rediscover the same ban.
    const benchScope = reason === "ip-limit" ? `${provider}::*` : (poolScoped.scope || proxyScope);
    await markPoolUnfit(failedPool, benchScope, poolScoped.resetsAtMs, reason);
    let nextPool = null;
    try {
      nextPool = await resolveProxyConfig(credentials, [failedPool]);
    } catch (resolveError) {
      log?.warn?.("PROXY", `${provider.toUpperCase()} | pool re-resolve failed: ${resolveError.message}`);
    }
    const hasNext = !!nextPool?.proxyPoolId && nextPool.proxyPoolId !== failedPool;
    // When nothing is left, advertise the real bench expiry: a same-pool value
    // here produced `aff7>aff7` + a 30s wait while every pool was benched 24h.
    const poolIds = (nextPool?.proxyPoolIds?.length ? nextPool.proxyPoolIds : null)
      || (credentials?.providerSpecificData?.proxyPoolIds?.length ? credentials.providerSpecificData.proxyPoolIds : null)
      || (failedPool ? [failedPool] : []);
    const waitMs = hasNext
      ? OPENCODE_ROTATION_RETRY_AFTER_MS
      : Math.max(1000, (earliestPoolUnfitUntil(poolIds, benchScope) ?? Date.now() + 30_000) - Date.now());
    const message = hasNext
      ? `OpenCode free tier refused this egress (${reason}); rotating network. Retry in ${Math.max(1, Math.ceil(waitMs / 1000))}s.`
      : `All OpenCode egress pools are cooling down; retry in ${Math.max(1, Math.ceil(waitMs / 1000))}s.`;
    log?.warn?.("PROXY", `${provider.toUpperCase()} | ${reason}: bench ${failedPool || "direct"} → ${hasNext ? nextPool.proxyPoolId : "none"}; returning wait error`);
    return {
      success: false,
      status: HTTP_STATUS.SERVICE_UNAVAILABLE,
      error: message,
      errorCode: "ROTATION_IN_PROGRESS",
      rotationPending: {
        fromPoolId: failedPool || null,
        toPoolId: hasNext ? nextPool.proxyPoolId : null,
        reason,
        retryAfterMs: waitMs,
      },
      response: rotationInProgressResponse({
        message,
        retryAfterMs: waitMs,
        fromPoolId: hasNext ? failedPool : null,
        toPoolId: hasNext ? nextPool.proxyPoolId : null,
        reason,
      }),
    };
  };

  const rotatePoolInline = async (poolScoped, failedPool, attempt, maxRetries) => {
    log?.warn?.("PROXY", `${provider.toUpperCase()} | ${poolScoped.reason || "pool-scoped"}: benching pool ${failedPool} and rotating (${attempt + 1}/${maxRetries})`);
    await markPoolUnfit(failedPool, poolScoped.scope || proxyScope, poolScoped.resetsAtMs, poolScoped.reason || "pool-scoped");
    try {
      const resolved = await resolveProxyConfig(credentials, [failedPool]);
      if (resolved?.proxyPoolId) {
        credentials.providerSpecificData = { ...(credentials.providerSpecificData || {}), ...resolved };
        proxyOptions = buildProxyOptions(credentials.providerSpecificData);
        return true;
      }
    } catch (resolveError) {
      log?.warn?.("PROXY", `${provider.toUpperCase()} | pool re-resolve failed: ${resolveError.message}`);
    }
    return false;
  };

  const executeWithPoolFallback = async (attempt = 0) => {
    let result;
    try {
      result = await executor.execute({ model, body: translatedBody, stream: upstreamStream, clientRequestedStreaming, credentials, ...(reasoning?.codex && { reasoningScope: reasoning }), ...(claudeBinding && { claudeBinding }), signal: streamController.signal, log, proxyOptions, accountCount, clientTool });
    } catch (error) {
      const errorMaxRetries = Number.isFinite(error?.poolScoped?.maxRetries)
        ? error.poolScoped.maxRetries
        : MAX_POOL_RETRIES;
      const hasEgressPool = !!proxyOptions?.proxyPoolId
        || proxyOptions?.connectionProxyEnabled === true
        || !!proxyOptions?.vercelRelayUrl;
      if (error?.poolScoped && hasEgressPool && typeof resolveProxyConfig === "function") {
        const failedPool = error.poolScoped.poolId || proxyOptions.proxyPoolId;
        if (error.poolScoped.deferRotation === true) {
          return await deferredRotationResult(error.poolScoped, failedPool);
        }
        if (attempt < errorMaxRetries
          && await rotatePoolInline(error.poolScoped, failedPool, attempt, errorMaxRetries)) {
          return executeWithPoolFallback(attempt + 1);
        }
      }
      throw error;
    }
    if (!result.response.ok) {
      const parsed = await parseUpstreamError(result.response, executor);
      const parsedMaxRetries = Number.isFinite(parsed.poolScoped?.maxRetries)
        ? parsed.poolScoped.maxRetries
        : MAX_POOL_RETRIES;
      const poolConfigured = !!proxyOptions?.proxyPoolId
        || proxyOptions?.connectionProxyEnabled === true
        || !!proxyOptions?.vercelRelayUrl;
      if (parsed.poolScoped && typeof resolveProxyConfig === "function") {
        const failedPool = parsed.poolScoped.poolId || proxyOptions.proxyPoolId;
        if (parsed.poolScoped.deferRotation === true && poolConfigured) {
          return await deferredRotationResult(parsed.poolScoped, failedPool);
        }
        if (attempt < parsedMaxRetries
          && await rotatePoolInline(parsed.poolScoped, failedPool, attempt, parsedMaxRetries)) {
          return executeWithPoolFallback(attempt + 1);
        }
      }
      parsedNonOk = parsed;
    }
    return result;
  };

  // Execute request
  let providerResponse, providerUrl, providerHeaders, finalBody;
  // Most executors return their registry format. Cursor AgentService is an
  // exception: it is decoded by the executor into OpenAI-compatible output.
  let providerResponseFormat = targetFormat;
  try {
    const result = await executeWithPoolFallback();
    // Deferred egress rotation is a terminal response for this request. Return
    // it before the generic non-ok path can re-parse the 503 body as a new
    // upstream failure (which would drop errorCode and lock the account).
    if (!result.success && result.errorCode === "ROTATION_IN_PROGRESS") {
      pending?.finish(true);
      appendRequestLog({ model, provider, connectionId, status: `FAILED ${HTTP_STATUS.SERVICE_UNAVAILABLE}` }).catch(() => { });
      return result;
    }
    providerResponse = result.response;
    providerUrl = result.url;
    providerHeaders = result.headers;
    finalBody = result.transformedBody;
    providerResponseFormat = result.responseFormat || targetFormat;
    // An executor may have renamed tools for the wire (OpenCode's free-tier
    // fingerprint); fold those renames into the map the response side uses.
    const renamedToolNames = takeRenamedToolNames(translatedBody);
    if (renamedToolNames?.size) {
      toolNameMap = new Map([...(toolNameMap || []), ...renamedToolNames]);
    }
    reqLogger.logTargetRequest(providerUrl, providerHeaders, finalBody);
  } catch (error) {
    pending?.finish(true);
    appendRequestLog({ model, provider, connectionId, status: `FAILED ${error.name === "AbortError" ? 499 : HTTP_STATUS.BAD_GATEWAY}` }).catch(() => { });
    saveRequestDetail(buildRequestDetail({
      provider, model, connectionId, apiKey, apiKeyName,
      latency: { ttft: 0, total: Date.now() - requestStartTime },
      tokens: { prompt_tokens: 0, completion_tokens: 0 },
      request: extractRequestConfig(body, upstreamStream),
      providerRequest: translatedBody || null,
      response: { error: error.message || String(error), status: error.name === "AbortError" ? 499 : 502, thinking: null },
      pxpipe: pxpipeSummary,
      status: "error"
    })).catch(() => { });

    if (error.name === "AbortError") {
      streamController.handleError(error);
      return createErrorResult(499, "Request aborted");
    }
    const errMsg = formatProviderError(error, provider, model, HTTP_STATUS.BAD_GATEWAY);
    console.log(`${COLORS.red}[ERROR] ${errMsg}${COLORS.reset}`);
    return createErrorResult(HTTP_STATUS.BAD_GATEWAY, errMsg, error?.resetsAtMs || undefined);
  }

  // Handle 401/403 - try token refresh (skip for noAuth providers)
  if (!executor.noAuth && (providerResponse.status === HTTP_STATUS.UNAUTHORIZED || providerResponse.status === HTTP_STATUS.FORBIDDEN)) {
    try {
      // Mutate credentials after each successful refresh: rotating refresh_token
      // providers (xAI/grok-cli) issue a new RT on every refresh; without this,
      // refreshWithRetry's 2nd/3rd attempt reuses the already-consumed RT →
      // invalid_grant → auth_failed retryable=false.
      const newCredentials = await refreshWithRetry(async () => {
        const result = await executor.refreshCredentials(credentials, log);
        if (result?.refreshToken && result.refreshToken !== credentials.refreshToken) {
          if (result.accessToken) credentials.accessToken = result.accessToken;
          credentials.refreshToken = result.refreshToken;
        }
        return result;
      }, 3, log);
      if (newCredentials?.accessToken || newCredentials?.copilotToken) {
        log?.info?.("TOKEN", `${provider.toUpperCase()} | refreshed`);
        Object.assign(credentials, newCredentials);
        if (onCredentialsRefreshed) {
          try { await onCredentialsRefreshed(newCredentials); } catch (e) { log?.warn?.("TOKEN", `onCredentialsRefreshed failed: ${e.message}`); }
        }
        try {
          const retryResult = await executor.execute({ model, body: translatedBody, stream: upstreamStream, clientRequestedStreaming, credentials, ...(reasoning?.codex && { reasoningScope: reasoning }), ...(claudeBinding && { claudeBinding }), signal: streamController.signal, log, proxyOptions, accountCount, clientTool });
          if (retryResult.response.ok) {
            providerResponse = retryResult.response;
            providerUrl = retryResult.url;
            providerResponseFormat = retryResult.responseFormat || targetFormat;
          }
        } catch { log?.warn?.("TOKEN", `${provider.toUpperCase()} | retry after refresh failed`); }
      } else {
        log?.warn?.("TOKEN", `${provider.toUpperCase()} | refresh failed`);
      }
    } catch (e) {
      log?.warn?.("TOKEN", `${provider.toUpperCase()} | refresh threw: ${e.message}`);
    }
  }

  // Provider returned error
  if (!providerResponse.ok) {
    const { statusCode, message, resetsAtMs } = parsedNonOk
      ? (pending?.finish(true), parsedNonOk)
      : await parseUpstreamError(providerResponse, executor).finally(() => pending?.finish(true));
    appendRequestLog({ model, provider, connectionId, status: `FAILED ${statusCode}` }).catch(() => { });
    saveRequestDetail(buildRequestDetail({
      provider, model, connectionId, apiKey, apiKeyName,
      latency: { ttft: 0, total: Date.now() - requestStartTime },
      tokens: { prompt_tokens: 0, completion_tokens: 0 },
      request: extractRequestConfig(body, upstreamStream),
      providerRequest: finalBody || translatedBody || null,
      response: { error: message, status: statusCode, thinking: null },
      pxpipe: pxpipeSummary,
      status: "error"
    })).catch(() => { });

    const errMsg = formatProviderError(new Error(message), provider, model, statusCode);
    console.log(`${COLORS.red}[ERROR] ${errMsg}${COLORS.reset}`);
    reqLogger.logError(new Error(message), finalBody || translatedBody);
const { isContentFilter } = checkFallbackError(statusCode, message);
    logGatewayError({
      class: classifyError({ status: statusCode, message, isPolicyError: isContentFilter }),
      provider,
      model,
      message,
      status: statusCode,
      connectionId,
    });
    return createErrorResult(statusCode, errMsg, resetsAtMs, isContentFilter, upstreamResponseHeaders(providerResponse.headers));
  }

  // Claude OAuth and Codex observe their own responses after handling provider-specific retries.
  if ((reasoning.capture || reasoning.trackIssuer) && !reasoning.policy.captureInExecutor && providerResponseFormat === targetFormat) {
    if (reasoning.policy.adapter === "responses") providerResponse = captureReasoning(providerResponse, reasoning);
    else if (claudeBinding) providerResponse = captureClaudeThinking(providerResponse, claudeBinding);
    else providerResponse = captureSignedTurns(providerResponse, reasoning);
  }

  const sharedCtx = { provider, model, body, stream, translatedBody, finalBody, requestStartTime, connectionId, apiKey, apiKeyInfo, apiKeyName, clientRawRequest, onRequestSuccess, clientModelId, pxpipe: pxpipeSummary };
  const appendLog = (extra) => appendRequestLog({ model, provider, connectionId, ...extra }).catch(() => { });
  pending?.touch();

  // NVIDIA Kimi: upstream was coerced to non-streaming, convert response back to SSE
  if (shouldCoerceStream && clientRequestedStreaming) {
    const result = await handleNonStreamingResponse({ ...sharedCtx, stream: upstreamStream, providerResponse, sourceFormat, targetFormat, reqLogger, toolNameMap, trackDone, appendLog });
    if (!result.success) return result;
    const jsonBody = await result.response.json();
    const sseResponse = buildCoercedSSEResponse(jsonBody);
    streamController.handleComplete();
    return { success: true, response: sseResponse };
  }

  // Provider forced streaming but client wants JSON. The Responses wire always
  // streams upstream (openaiToOpenAIResponsesRequest pins stream:true), so a
  // non-stream OpenAI/native client behind a Responses upstream must also take
  // this path — handleForcedSSEToJson returns null when the body is not SSE.
  if (!clientRequestedStreaming && (providerRequiresStreaming || providerResponseFormat === FORMATS.OPENAI_RESPONSES)) {
    const result = await handleForcedSSEToJson({ ...sharedCtx, providerResponse, sourceFormat, targetFormat: providerResponseFormat, toolNameMap, trackDone, appendLog });
    if (result) { streamController.handleComplete(); return result; }
  }

  // True non-streaming response
  if (!stream) {
    let result = await handleNonStreamingResponse({ ...sharedCtx, providerResponse, sourceFormat, targetFormat: providerResponseFormat || targetFormat, reqLogger, toolNameMap, trackDone, appendLog });

    // ClinePass sometimes returns {success:false, error:"empty response content"} transiently
    if (provider === "clinepass" && !result?.success && /empty/i.test(result?.error || "")) {
      log?.warn?.("RETRY", `clinepass returned empty content, retrying once after 2s`);
      await new Promise(r => setTimeout(r, 2000));
      try {
        const retry = await executor.execute({ model, body: translatedBody, stream: false, credentials, ...(reasoning?.codex && { reasoningScope: reasoning }), ...(claudeBinding && { claudeBinding }), signal: streamController.signal, log, proxyOptions, clientTool });
        if (retry?.response?.ok) {
          providerResponse = retry.response;
          result = await handleNonStreamingResponse({ ...sharedCtx, providerResponse, sourceFormat, targetFormat: providerResponseFormat || targetFormat, reqLogger, toolNameMap, trackDone, appendLog });
        }
      } catch (retryErr) {
        log?.warn?.("RETRY", `clinepass retry failed: ${retryErr.message}`);
      }
    }

    streamController.handleComplete();
    return result;
  }

  // Streaming response
  const { onStreamComplete, streamDetailId } = buildOnStreamComplete({ ...sharedCtx });
  try {
    const streamResult = await handleStreamingResponse({
      ...sharedCtx, providerResponse, sourceFormat, targetFormat: providerResponseFormat || targetFormat,
      userAgent, reqLogger, toolNameMap, streamController, onStreamComplete, onTerminal: trackDone,
      streamDetailId, pxpipe: pxpipeSummary, credentials,
    });
    if (!streamResult?.success) pending?.finish(true);
    return streamResult;
  } catch (error) {
    pending?.finish(true);
    throw error;
  }
}

export function isTokenExpiringSoon(expiresAt, bufferMs = 5 * 60 * 1000) {
  if (!expiresAt) return false;
  return new Date(expiresAt).getTime() - Date.now() < bufferMs;
}
