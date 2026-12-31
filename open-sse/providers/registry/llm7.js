export default {
  id: "llm7",
  alias: "llm7",
  aliases: [
    "llm-7",
  ],
  uiAlias: "llm7",
  display: {
    name: "LLM7",
    icon: "pool",
    color: "#7C3AED",
    textIcon: "L7",
    website: "https://llm7.io",
    notice: {
      apiKeyUrl: "https://llm7.io",
    },
  },
  category: "freeTier",
  hasFree: true,
  authType: "apikey",
  authModes: [
    "apikey",
  ],
  transport: {
    baseUrl: "https://api.llm7.io/v1/chat/completions",
    validateUrl: "https://api.llm7.io/v1/models",
  },
  models: [
    { id: "gpt-4o-mini-2024-07-18", name: "GPT-4o mini (LLM7)" },
    { id: "ergo", name: "Amazon Ergo (LLM7)", contextLength: 1000000 },
    { id: "glm-5.4", name: "GLM 5.4 (LLM7)", contextLength: 1000000 },
    { id: "gpt-6.3-astra", name: "GPT-6.3 Astra (LLM7)", contextLength: 1050000 },
    { id: "kimi-k3.1-pro", name: "Kimi K3.1 Pro (LLM7)", contextLength: 1000000 },
    { id: "minimax-m3.1-flash", name: "MiniMax M3.1 Flash (LLM7)", contextLength: 975000 },
    { id: "gpt-4.1-nano-2025-04-14", name: "GPT-4.1 nano (LLM7)" },
    { id: "deepseek-r1-0528", name: "DeepSeek R1 (LLM7)" },
    { id: "qwen2.5-coder-32b-instruct", name: "Qwen2.5 Coder 32B (LLM7)" },
  ],
  passthroughModels: true,
};
