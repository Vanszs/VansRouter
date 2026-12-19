import { authorizeModalityRequest, isValidApiKey, extractApiKey, isProviderAllowed, isComboAllowed, isKindAllowed } from "@/sse/services/auth.js";
import { getSettings } from "@/lib/localDb";
import { stripComboPrefix } from "open-sse/services/combo.js";
import { buildModelsList } from "@/sse/services/allowedModels.js";
import { capabilitiesFromServiceKind } from "open-sse/providers/capabilities.js";

const parseOpenAIStyleModels = (data) => {
  if (Array.isArray(data)) return data;
  return data?.data || data?.models || data?.results || [];
};
const _parseModelsGuard = (data) => parseOpenAIStyleModels(data);

const INTERNAL_MODELS_FETCH_HEADER = "x-9r-internal-models-fetch";
const LLM_KIND = "llm";

export { buildModelsList, capabilitiesFromServiceKind, parseOpenAIStyleModels, _parseModelsGuard };


/**
 * Handle CORS preflight
 */
export async function OPTIONS() {
  return new Response(null, {
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "*",
    },
  });
}

/**
 * GET /v1/models - OpenAI compatible models list (LLM/chat models only by default).
 * For other capabilities use /v1/models/{kind} (image, tts, stt, embedding, image-to-text, web).
 */
export async function GET(request) {
  try {
    const skipDynamicFetch = request?.headers?.get(INTERNAL_MODELS_FETCH_HEADER) === "1";

    const settings = await getSettings();
    const auth = await authorizeModalityRequest(request, {
      allowInternal: true,
      settings,
      corsHeaders: { "Access-Control-Allow-Origin": "*" },
      validateKey: (apiKey) => isValidApiKey(apiKey),
    });
    if (auth.error) return auth.error;
    const { apiKeyInfo } = auth;

    let data = await buildModelsList([LLM_KIND], { skipDynamicFetch });

    if (apiKeyInfo) {
      const allowedOwners = new Map();
      for (const model of data) {
        const isCombo = model.owned_by === "combo";
        const key = isCombo
          ? `combo:${stripComboPrefix(model.id)}`
          : `provider:${model.id.includes("/") ? model.id.split("/")[0] : model.owned_by}`;
        if (!allowedOwners.has(key)) {
          const allowed = isCombo
            ? isComboAllowed(apiKeyInfo, key.slice(6))
            : await isProviderAllowed(apiKeyInfo, key.slice(9));
          allowedOwners.set(key, allowed);
        }
      }
      data = data.filter((model) => {
        if (!isKindAllowed(apiKeyInfo, model.kind || LLM_KIND)) return false;
        const isCombo = model.owned_by === "combo";
        const key = isCombo
          ? `combo:${stripComboPrefix(model.id)}`
          : `provider:${model.id.includes("/") ? model.id.split("/")[0] : model.owned_by}`;
        return allowedOwners.get(key);
      });
    }

    return Response.json({ object: "list", data }, {
      headers: { "Access-Control-Allow-Origin": "*" },
    });

  } catch (error) {
    console.log("Error fetching models:", error);
    return Response.json(
      { error: { message: error.message, type: "server_error" } },
      { status: 500 }
    );
  }
}

