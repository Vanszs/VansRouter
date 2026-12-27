import { AI_PROVIDERS } from "@/shared/constants/providers";
import { listTtsVoices } from "@/lib/ttsVoices.js";
import { authorizeModalityRequest, isProviderAllowed } from "@/sse/services/auth.js";
import { GET as elevenlabsVoices } from "@/app/api/media-providers/tts/elevenlabs/voices/route.js";
import { GET as deepgramVoices } from "@/app/api/media-providers/tts/deepgram/voices/route.js";
import { GET as inworldVoices } from "@/app/api/media-providers/tts/inworld/voices/route.js";

const DIRECT_VOICE_HANDLERS = {
  elevenlabs: elevenlabsVoices,
  deepgram: deepgramVoices,
  inworld: inworldVoices,
};

const SUPPORTED_PROVIDERS = [...Object.keys(DIRECT_VOICE_HANDLERS), "edge-tts", "local-device"];
const CORS_HEADERS = { "Access-Control-Allow-Origin": "*" };

export async function OPTIONS() {
  return new Response(null, {
    headers: { ...CORS_HEADERS, "Access-Control-Allow-Methods": "GET, OPTIONS" },
  });
}

// GET /v1/audio/voices?provider={p}[&lang=xx]
// Returns OpenAI-style list with each voice's full model id ready for /v1/audio/speech
export async function GET(request) {
  try {
    const auth = await authorizeModalityRequest(request, { kind: "tts", allowInternal: true, corsHeaders: CORS_HEADERS });
    if (auth.error) return auth.error;

    const { searchParams, origin } = new URL(request.url);
    const provider = searchParams.get("provider");
    const lang = searchParams.get("lang");

    if (!provider || !SUPPORTED_PROVIDERS.includes(provider)) {
      return Response.json(
        { error: { message: `provider must be one of: ${SUPPORTED_PROVIDERS.join(", ")}`, type: "invalid_request_error" } },
        { status: 400, headers: CORS_HEADERS },
      );
    }

    if (auth.apiKeyInfo && !(await isProviderAllowed(auth.apiKeyInfo, provider))) {
      return Response.json(
        { error: { message: `Provider "${provider}" is not allowed for this API key`, type: "permission_error" } },
        { status: 403, headers: CORS_HEADERS },
      );
    }

    let data;
    if (provider === "edge-tts" || provider === "local-device") {
      // Reuse the voice service directly so dashboardGuard never blocks a self-fetch.
      data = await listTtsVoices(provider, lang);
    } else {
      const qs = lang ? `?lang=${encodeURIComponent(lang)}` : "";
      const res = await DIRECT_VOICE_HANDLERS[provider](new Request(`${origin}/api/media-providers/tts/${provider}/voices${qs}`));
      data = await res.json();
      if (!res.ok || data.error) {
        return Response.json(
          { error: { message: data.error || `Upstream ${res.status}`, type: "server_error" } },
          { status: res.status, headers: CORS_HEADERS },
        );
      }
    }

    // Internal API shape: { voices } when lang filter, else { byLang, languages }
    const rawVoices = lang
      ? (data.voices || [])
      : Object.values(data.byLang || {}).flatMap((l) => l.voices || []);

    // Use provider alias for /v1/audio/speech model param (matches skill convention e.g. el/, dg/, edge-tts/)
    const alias = AI_PROVIDERS[provider]?.alias || provider;
    const data_out = rawVoices.map((v) => ({
      id: v.id,
      name: v.name,
      lang: v.lang || "",
      gender: v.gender || "",
      model: `${alias}/${v.id}`,
    }));

    return Response.json({ object: "list", data: data_out }, {
      headers: CORS_HEADERS,
    });
  } catch (err) {
    return Response.json(
      { error: { message: err.message || "Failed", type: "server_error" } },
      { status: 502, headers: CORS_HEADERS },
    );
  }
}
