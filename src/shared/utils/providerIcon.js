// Provider icon paths under /public/providers.
// Alias related brands; session-cache 404s so one miss never spams again.

const ICON_ALIASES = {
  "perplexity-agent": "perplexity",
  "gitlab-duo": "gitlab",
  "vercel-ai-gateway": "vercel",
  "perplexing": "perplexity",
  "kilo": "kilocode",
  "kilo-gateway": "kilocode",
  "codebuddy-intl": "codebuddy-cn",
  "alims-intl": "alicode-intl",
  "qoder-cn": "qoder",

  "ollama-search": "ollama",
  "minimax-code": "minimax",
  "minimax-code-global": "minimax",
  "chatgpt": "openai",
  "opencode-zen": "opencode",
};

// Runtime only — first 404 remembers id for the whole session
const failedIds = new Set();

function normalizeId(providerId) {
  if (!providerId || typeof providerId !== "string") return "";
  return providerId.trim().toLowerCase();
}

/** Resolve icon file id (after alias). Empty if previously failed this session. */
export function resolveProviderIconId(providerId) {
  const id = normalizeId(providerId);
  if (!id) return "";
  if (failedIds.has(id)) return "";
  const aliased = ICON_ALIASES[id] || id;
  if (failedIds.has(aliased)) return "";
  return aliased;
}

const PNG_PROVIDERS = new Set([
  "devin-cli",
  "vercel",
  "venice",
  "perplexity-agent",
  "morph",
  "novita",
  "agentrouter",
  "grok-cli",
  "clinepass",
  "freebuff",
  "mmf",
  "nous",
  "agnes",
  "atria",
  "bai",
  "bedrock",
  "bedrock-xai",
  "crush",
  "dahl",
  "deeprelay",
  "desearch",
  "forge",
  "google-ai-plan",
  "longcat",
  "muse",
  "nace",
  "omp",
  "opendesign-go",
  "qwencloud",
  "reka",
  "sensenova",
  "sensenova-intl",
  "synthetic",
  "tinyfish",
  "v1m",
  "xquik",
]);

/** `/providers/{id}.webp` (or .png) or null when previously failed. */
export function getProviderIconSrc(providerId) {
  const id = resolveProviderIconId(providerId);
  if (!id || id.startsWith("openai-compatible-") || id.startsWith("anthropic-compatible-")) return null;
  const ext = PNG_PROVIDERS.has(id) ? "png" : "webp";
  return `/providers/${id}.${ext}`;
}

/** Call from img onError so later mounts skip the request. */
export function markProviderIconMissing(providerId) {
  const id = normalizeId(providerId);
  if (id) failedIds.add(id);
  const aliased = ICON_ALIASES[id];
  if (aliased) failedIds.add(aliased);
}

const POPULAR_PROVIDERS = [
  "openai", "anthropic", "claude", "gemini", "github", "copilot", "cursor",
  "grok-cli", "kiro", "deepseek", "qwen", "mistral", "groq", "openrouter",
  "together", "cohere", "ollama", "cerebras", "sambanova", "fireworks",
  "siliconflow", "vllm", "vertex", "azure", "aws-polly", "deepgram", "elevenlabs",
  "searxng", "jina-ai", "tavily", "perplexing", "alicode", "cline", "roo", "kilo", "codex"
];

/** Non-blocking background preloader for provider icon webp images */
export function preloadProviderIcons(providerIds = POPULAR_PROVIDERS) {
  if (typeof window === "undefined") return;
  const schedule = window.requestIdleCallback || ((cb) => setTimeout(cb, 1000));
  schedule(() => {
    for (const pId of providerIds) {
      const src = getProviderIconSrc(pId);
      if (src) {
        const img = new Image();
        img.src = src;
      }
    }
  }, { timeout: 2000 });
}

