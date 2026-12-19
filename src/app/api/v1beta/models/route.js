import { PROVIDER_MODELS } from "@/shared/constants/models";
import { authorizeModalityRequest, isProviderAllowed } from "@/sse/services/auth.js";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "*"
};

function extractGeminiKey(request) {
  if (!request?.headers) return undefined;
  const authHeader = request.headers.get("Authorization");
  if (authHeader?.startsWith("Bearer ")) return authHeader.slice(7);
  const googleApiKey = request.headers.get("x-goog-api-key");
  if (googleApiKey) return googleApiKey;
  try {
    return new URL(request.url).searchParams.get("key") || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Handle CORS preflight
 */
export async function OPTIONS() {
  return new Response(null, { headers: CORS_HEADERS });
}

/**
 * GET /v1beta/models - Gemini compatible models list
 * Returns models in Gemini API format
 */
export async function GET(request) {
  try {
    let apiKeyInfo = null;
    if (request) {
      const auth = await authorizeModalityRequest(request, {
        allowInternal: true,
        apiKey: extractGeminiKey(request),
        corsHeaders: { "Access-Control-Allow-Origin": "*" },
      });
      if (auth.error) return auth.error;
      apiKeyInfo = auth.apiKeyInfo;
    }

    const models = [];
    const seen = new Set();

    function addModel({ name, displayName, description, methods = ["generateContent"] }) {
      if (seen.has(name)) return;
      seen.add(name);
      models.push({
        name,
        displayName,
        description,
        supportedGenerationMethods: methods,
        inputTokenLimit: 128000,
        outputTokenLimit: 8192,
      });
    }

    for (const [provider, providerModels] of Object.entries(PROVIDER_MODELS)) {
      if (apiKeyInfo && !(await isProviderAllowed(apiKeyInfo, provider))) continue;
      for (const model of providerModels) {
        addModel({
          name: `models/${provider}/${model.id}`,
          displayName: model.name || model.id,
          description: `${provider} model: ${model.name || model.id}`,
        });

        if (provider === "gemini") {
          addModel({
            name: `models/${model.id}`,
            displayName: model.name || model.id,
            description: `Gemini model: ${model.name || model.id}`,
            methods: ["generateContent", "streamGenerateContent"],
          });
        }
      }
    }

    return Response.json({ models }, { headers: { "Access-Control-Allow-Origin": "*" } });
  } catch (error) {
    console.log("Error fetching models:", error);
    return Response.json({ error: { message: error.message } }, { status: 500 });
  }
}
