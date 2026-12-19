// OAuth providers that use the device-code flow. The modal branches on this
// list; tests assert every id here resolves through the live OAuth registry.
// Keep in sync with `flowType: "device_code"` in src/lib/oauth/providers.js.
export const DEVICE_CODE_OAUTH_PROVIDERS = [
  "github",
  "qwen",
  "kiro",
  "kimi",
  "kimi-coding",
  "kilocode",
  "codebuddy-cn",
  "codebuddy-intl",
  "qoder",
  "grok-cli",
  "freebuff",
  "glm",
  "muse",
  "nous",
  "minimax-code",
  "minimax-code-global",
  "opencode-go",
  "opencode-zen",
  "opendesign-go",
];
