import { getApiKeys } from "@/lib/localDb";
import { getApiKeyPeriodUsage } from "@/lib/db/index.js";
import { isKindAllowed, isComboAllowed, isProviderAllowed } from "@/sse/services/auth.js";
import { isKeyExpired, keyLimitStatus } from "@/shared/utils/keyLimits.js";
import { resolveProviderId } from "@/shared/constants/providers.js";
import { getModelMeta } from "open-sse/config/providerModels.js";
import { stripModelContextMarker } from "open-sse/utils/modelMarkers.js";
import { UPDATER_CONFIG } from "@/shared/constants/config";
import { getConsistentMachineId } from "@/shared/utils/machineId";
import { unwrapClinepassEnvelope } from "open-sse/utils/clinepassEnvelope.js";

const CLI_TOKEN_SALT = "9r-cli-auth";

// Timeout for a single model-test ping. Configurable for slow paths
// (e.g. proxy pools / Vercel relays / cold upstreams). Default 30s.
const TEST_TIMEOUT_MS = (() => {
  const n = Number(process.env.MODEL_TEST_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? n : 30000;
})();

function createSilentWavFile() {
  const sampleRate = 16000;
  const channels = 1;
  const bitsPerSample = 16;
  const durationMs = 250;
  const sampleCount = Math.max(1, Math.floor((sampleRate * durationMs) / 1000));
  const dataSize = sampleCount * channels * (bitsPerSample / 8);
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  const writeAscii = (offset, value) => {
    for (let i = 0; i < value.length; i += 1) {
      view.setUint8(offset + i, value.charCodeAt(i));
    }
  };

  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channels * (bitsPerSample / 8), true);
  view.setUint16(32, channels * (bitsPerSample / 8), true);
  view.setUint16(34, bitsPerSample, true);
  writeAscii(36, "data");
  view.setUint32(40, dataSize, true);

  return new Blob([buffer], { type: "audio/wav" });
}

async function isKeyAllowedForTarget(key, model, kind) {
  if (!key) return false;
  const targetKind = kind === "chat" || !kind ? "llm" : kind;
  if (!isKindAllowed(key, targetKind)) return false;
  if (typeof model === "string" && model) {
    if (model.startsWith("combo/") || !model.includes("/")) {
      if (!isComboAllowed(key, model)) return false;
    } else {
      const provider = resolveProviderId(model.split("/")[0]);
      if (!(await isProviderAllowed(key, provider))) return false;
    }
  }
  return true;
}

async function isKeyUsable(key) {
  if (isKeyExpired(key)) return false;
  if (!key.limit) return true;
  try {
    return !keyLimitStatus(key, await getApiKeyPeriodUsage(key.key, key.limit.reset)).blocked;
  } catch {
    return true;
  }
}

async function getInternalHeaders(model, kind) {
  let apiKey = null;
  try {
    const keys = await getApiKeys();
    const activeKeys = keys.filter((k) => k.isActive !== false && k.key && !isKeyExpired(k));
    const isUnrestricted = (k) => k.allowedProviders == null && k.allowedCombos == null && k.allowedKinds == null;
    for (const key of activeKeys.filter(isUnrestricted)) {
      if (await isKeyUsable(key)) { apiKey = key.key; break; }
    }
    if (!apiKey) {
      for (const key of activeKeys.filter((k) => !isUnrestricted(k))) {
        if ((await isKeyAllowedForTarget(key, model, kind)) && (await isKeyUsable(key))) {
          apiKey = key.key;
          break;
        }
      }
    }
    if (!apiKey) apiKey = activeKeys[0]?.key || null;
  } catch {}

  const headers = { "Content-Type": "application/json" };
  if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;
  headers["x-9r-cli-token"] = await getConsistentMachineId(CLI_TOKEN_SALT);
  return headers;
}

async function pingModelByKindImpl(model, kind, baseUrl = `http://127.0.0.1:${process.env.PORT || UPDATER_CONFIG.appPort}`) {
  const accessModel = typeof model === "string" ? stripModelContextMarker(model).model : model;
  const headers = await getInternalHeaders(accessModel, kind);
  const start = Date.now();

  if (kind === "embedding") {
    const res = await fetch(`${baseUrl}/api/v1/embeddings`, {
      method: "POST",
      headers,
      body: JSON.stringify({ model, input: "test" }),
      signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
    });
    const latencyMs = Date.now() - start;
    const rawText = await res.text().catch(() => "");
    let parsed = null;
    try { parsed = rawText ? JSON.parse(rawText) : null; } catch {}

    if (!res.ok) {
      const detail = parsed?.error?.message || parsed?.error || rawText;
      return { ok: false, latencyMs, error: `HTTP ${res.status}${detail ? `: ${String(detail).slice(0, 240)}` : ""}`, status: res.status };
    }
    const hasEmbedding = Array.isArray(parsed?.data) && parsed.data.length > 0 && Array.isArray(parsed.data[0]?.embedding);
    if (!hasEmbedding) {
      return { ok: false, latencyMs, status: res.status, error: "Provider returned no embedding data" };
    }
    return { ok: true, latencyMs, error: null, status: res.status };
  }

  if (kind === "image") {
    const res = await fetch(`${baseUrl}/api/v1/images/generations`, {
      method: "POST",
      headers,
      body: JSON.stringify({ model, prompt: "test" }),
      signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
    });
    const latencyMs = Date.now() - start;
    const rawText = await res.text().catch(() => "");
    let parsed = null;
    try { parsed = rawText ? JSON.parse(rawText) : null; } catch {}

    if (!res.ok) {
      const detail = parsed?.error?.message || parsed?.msg || parsed?.message || parsed?.error || rawText;
      return { ok: false, latencyMs, error: `HTTP ${res.status}${detail ? `: ${String(detail).slice(0, 240)}` : ""}`, status: res.status };
    }

    const hasImages = Array.isArray(parsed?.data) && parsed.data.length > 0;
    if (!hasImages) {
      return { ok: false, latencyMs, status: res.status, error: "Provider returned no image data for this model" };
    }
    return { ok: true, latencyMs, error: null, status: res.status };
  }

  if (kind === "stt") {
    const form = new FormData();
    const sampleAudio = createSilentWavFile();
    form.append("file", sampleAudio, "test.wav");
    form.append("model", model);

    const res = await fetch(`${baseUrl}/api/v1/audio/transcriptions`, {
      method: "POST",
      headers: Object.fromEntries(Object.entries(headers).filter(([key]) => key.toLowerCase() !== "content-type")),
      body: form,
      signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
    });
    const latencyMs = Date.now() - start;
    const rawText = await res.text().catch(() => "");
    let parsed = null;
    try { parsed = rawText ? JSON.parse(rawText) : null; } catch {}

    if (!res.ok) {
      const detail = parsed?.error?.message || parsed?.msg || parsed?.message || parsed?.error || rawText;
      return { ok: false, latencyMs, error: `HTTP ${res.status}${detail ? `: ${String(detail).slice(0, 240)}` : ""}`, status: res.status };
    }

    const text = typeof parsed?.text === "string" ? parsed.text : "";
    if (!text.trim()) {
      return { ok: false, latencyMs, status: res.status, error: "Provider returned no transcription text for this model" };
    }
    return { ok: true, latencyMs, error: null, status: res.status };
  }

  if (kind === "systemone") {
    const slashIdx = typeof model === "string" ? model.indexOf("/") : -1;
    const rawProvider = slashIdx > 0 ? model.slice(0, slashIdx) : "";
    const rawModelId = slashIdx > 0 ? model.slice(slashIdx + 1) : model;
    const resolvedProvider = rawProvider ? (resolveProviderId(rawProvider) || rawProvider) : "";
    const meta = resolvedProvider ? (getModelMeta(resolvedProvider, rawModelId) || getModelMeta(rawProvider, rawModelId)) : null;
    const isFieldsShape = meta?.payloadShape === "fields";

    const res = await fetch(`${baseUrl}/api/v1/systemone`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model,
        state: "Customer: I was charged twice for my order this morning.",
        ...(isFieldsShape
          ? {
              fields: {
                probe: { type: "text", instructions: "Extract the billing issue reported by the customer." },
              },
            }
          : {
              questions: {
                probe: { type: "noul", instructions: "Is the customer reporting a billing problem?" },
              },
            }),
      }),
      signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
    });
    const latencyMs = Date.now() - start;
    const rawText = await res.text().catch(() => "");
    let parsed = null;
    try { parsed = rawText ? JSON.parse(rawText) : null; } catch {}

    if (!res.ok) {
      const detail = parsed?.error?.message || parsed?.msg || parsed?.message || parsed?.error || rawText;
      return { ok: false, latencyMs, error: `HTTP ${res.status}${detail ? `: ${String(detail).slice(0, 240)}` : ""}`, status: res.status };
    }

    const answerMap = isFieldsShape
      ? (parsed?.fields || parsed?.values || parsed?.answers || parsed?.result)
      : parsed?.answers;
    const hasAnswers = answerMap && typeof answerMap === "object" && Object.keys(answerMap).length > 0;
    if (!hasAnswers) {
      return {
        ok: false,
        latencyMs,
        status: res.status,
        error: isFieldsShape
          ? "Provider returned no extracted fields for this model"
          : "Provider returned no answers for this model",
      };
    }
    return { ok: true, latencyMs, error: null, status: res.status };
  }

  const res = await fetch(`${baseUrl}/api/v1/chat/completions`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model,
      max_tokens: 1024,
      stream: false,
      messages: [{ role: "user", content: "hi" }],
    }),
    signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
  });
  const latencyMs = Date.now() - start;

  const rawText = await res.text().catch(() => "");
  let parsed = null;
  try { parsed = rawText ? JSON.parse(rawText) : null; } catch {}

  const providerId = resolveProviderId(String(model).split("/")[0]);
  const unwrapped = unwrapClinepassEnvelope(parsed, providerId);
  parsed = unwrapped.body;
  if (unwrapped.error) {
    const detail = typeof unwrapped.error === "string" ? unwrapped.error : (unwrapped.error.message || JSON.stringify(unwrapped.error));
    const errorStatus = unwrapped.error?.status || unwrapped.error?.statusCode || res.status || 200;
    return { ok: false, latencyMs, error: `Provider error: ${detail}`, status: errorStatus };
  }

  if (!res.ok) {
    const detail = parsed?.error?.message || parsed?.msg || parsed?.message || parsed?.error || rawText;
    return { ok: false, latencyMs, error: `HTTP ${res.status}${detail ? `: ${String(detail).slice(0, 500)}` : ""}`, status: res.status };
  }

  const providerStatus = parsed?.status;
  const providerMsg = parsed?.msg || parsed?.message;
  const hasProviderErrorStatus = providerStatus !== undefined
    && providerStatus !== null
    && String(providerStatus) !== "200"
    && String(providerStatus) !== "0";
  if (hasProviderErrorStatus && providerMsg) {
    return {
      ok: false,
      latencyMs,
      status: res.status,
      error: `Provider status ${providerStatus}: ${String(providerMsg).slice(0, 240)}`,
    };
  }

  if (parsed?.error) {
    const providerError = parsed?.error?.message || parsed?.error || "Provider returned an error";
    return {
      ok: false,
      latencyMs,
      status: res.status,
      error: String(providerError).slice(0, 240),
    };
  }

  const hasChoices = Array.isArray(parsed?.choices) && parsed.choices.length > 0;
  const firstChoice = parsed?.choices?.[0] || {};
  const hasReasoning = firstChoice.message?.reasoning || firstChoice.message?.reasoning_content || firstChoice.message?.thinking || firstChoice.message?.thinking_content;
  if (hasChoices && firstChoice.finish_reason === "length" && !String(firstChoice.message?.content || "").trim() && hasReasoning) {
    return { ok: true, latencyMs, error: null, status: res.status, note: "reasoning-only response (length-limited)" };
  }
  if (!hasChoices) {
    return {
      ok: false,
      latencyMs,
      status: res.status,
      error: "Provider returned no completion choices for this model",
    };
  }

  return { ok: true, latencyMs, error: null, status: res.status };
}

/**
 * Ping a model and normalize transport failures into clear, user-facing errors.
 * Wraps pingModelByKindImpl so an aborted/timed-out fetch (slow proxy/relay or a
 * non-existent model that never responds) yields an actionable message instead
 * of the cryptic "The operation was aborted due to timeout".
 */
export async function pingModelByKind(model, kind, baseUrl) {
  const start = Date.now();
  try {
    return await pingModelByKindImpl(model, kind, baseUrl);
  } catch (err) {
    const latencyMs = Date.now() - start;
    const name = err?.name || "";
    const msg = err?.message || "";
    if (name === "TimeoutError" || /abort|timed?\s*out/i.test(msg)) {
      const secs = Math.round(TEST_TIMEOUT_MS / 1000);
      return {
        ok: false,
        latencyMs,
        error: `Test timed out after ${secs}s — provider too slow or unreachable. The model may not exist on this provider, or the route (proxy pool / relay) is slow. Increase MODEL_TEST_TIMEOUT_MS to allow more time.`,
      };
    }
    return { ok: false, latencyMs, error: msg || "Test failed" };
  }
}
