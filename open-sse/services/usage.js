/**
 * Usage Fetcher - Get usage data from provider APIs
 */

import { getGitHubUsage } from "./usage/github.js";
import { getGeminiUsage, getAntigravityUsage } from "./usage/google.js";
import { getClaudeUsage, consumeClaudeResetGrant } from "./usage/claude.js";
import { getCodexUsage, consumeCodexRateLimitResetCredit, getCodexRateLimitResetCredits } from "./usage/codex.js";

// Re-exported for codexQuotaRecovery, which probes the live usage endpoint
// before trusting a persisted model lock.
export { getCodexUsage };

export { consumeCodexRateLimitResetCredit, getCodexRateLimitResetCredits, consumeClaudeResetGrant };
import { getKiroUsage } from "./usage/kiro.js";
import { getCursorUsage } from "./usage/cursor.js";
import { getMiniMaxUsage } from "./usage/minimax.js";
import { getMiniMaxCodeUsage } from "./usage/minimax-code.js";
import { getCodeBuddyCnUsage, getCodeBuddyIntlUsage } from "./usage/codebuddy-cn.js";
import { getGrokCliUsage } from "./usage/grok-cli.js";
import { getKimiUsage } from "./usage/kimi.js";
import { getDeepseekUsage } from "./usage/deepseek.js";
import { getOpenRouterUsage } from "./usage/openrouter.js";
import { getOpenCodeGoUsage } from "./usage/opencode-go.js";
import { getOpenCodeZenUsage } from "./usage/opencode-zen.js";
import { getZedUsage } from "./usage/zed.js";
import { getSyntheticUsage } from "./usage/synthetic.js";
import { getGoogleAiPlanUsage } from "./usage/google-ai-plan.js";
import { getDeepRelayUsage } from "./usage/deeprelay.js";
import { getOpenDesignUsage } from "./usage/opendesign.js";
import { getClinepassUsage } from "./usage/clinepass.js";
import { resolveQoderCredentials } from "./qoderModels.js";
import getFreebuffUsage from "./usage/freebuff.js";
import { getGlmUsage } from "./usage/glm.js";
import {
  getQwenUsage,
  getIflowUsage,
  getOllamaUsage,
  getVercelAiGatewayUsage,
  getQoderUsage,
} from "./usage/misc.js";

/**
 * Get usage data for a provider connection
 * @param {Object} connection - Provider connection with accessToken
 * @returns {Object} Usage data with quotas
 */
// provider → usage handler (ctx carries every arg each handler needs)
const USAGE_HANDLERS = {
  github: (c) => getGitHubUsage(c.accessToken, c.providerSpecificData, c.proxyOptions),
  "gemini-cli": (c) => getGeminiUsage(c.accessToken, c.providerDataWithProjectId, c.proxyOptions),
  "google-ai-plan": (c) => getGoogleAiPlanUsage(c.accessToken, c.proxyOptions),
  antigravity: (c) => getAntigravityUsage(c.accessToken, c.providerSpecificData, c.proxyOptions),
  claude: (c) => getClaudeUsage(c.accessToken, c.proxyOptions, { force: c.force }),
  codex: (c) => getCodexUsage(c.accessToken, c.proxyOptions),
  kiro: (c) => getKiroUsage(c.accessToken, c.providerSpecificData, c.proxyOptions),
  cursor: (c) => getCursorUsage(c.accessToken, c.providerSpecificData, c.proxyOptions),
  qoder: async (c) => {
    const resolved = await resolveQoderCredentials(c, c.proxyOptions).catch(() => null);
    return getQoderUsage(resolved?.accessToken || c.accessToken, c.proxyOptions, "qoder");
  },
  "qoder-cn": async (c) => {
    const resolved = await resolveQoderCredentials(c, c.proxyOptions).catch(() => null);
    return getQoderUsage(resolved?.accessToken || c.accessToken, c.proxyOptions, "qoder-cn");
  },
  qwen: (c) => getQwenUsage(c.accessToken, c.providerSpecificData),
  iflow: (c) => getIflowUsage(c.accessToken),
  ollama: (c) => getOllamaUsage(c.apiKey, c.providerSpecificData, c.proxyOptions),
  // OAuth connections store the coding-plan key on accessToken (no apiKey)
  glm: (c) => getGlmUsage(c.apiKey || c.accessToken, c.provider, c.proxyOptions),
  "glm-cn": (c) => getGlmUsage(c.apiKey || c.accessToken, c.provider, c.proxyOptions),
  minimax: (c) => getMiniMaxUsage(c.apiKey, c.provider, c.proxyOptions),
  "minimax-cn": (c) => getMiniMaxUsage(c.apiKey, c.provider, c.proxyOptions),
  // MiniMax Code (mcode) credits lane — signed account API + plan windows
  "minimax-code": (c) => getMiniMaxCodeUsage(c),
  "minimax-code-global": (c) => getMiniMaxCodeUsage(c),
  "vercel-ai-gateway": (c) => getVercelAiGatewayUsage(c.apiKey, c.proxyOptions),
  "codebuddy-cn": (c) => getCodeBuddyCnUsage(c.accessToken, c.apiKey, c.providerSpecificData, c.proxyOptions),
  "codebuddy-intl": (c) => getCodeBuddyIntlUsage(c.accessToken, c.apiKey, c.providerSpecificData, c.proxyOptions),
  "grok-cli": (c) => getGrokCliUsage(c.accessToken, c.providerSpecificData, c.proxyOptions),
  kimi: (c) => getKimiUsage(c.accessToken, c.apiKey, c.proxyOptions, c.providerSpecificData),
  deepseek: (c) => getDeepseekUsage(c.apiKey, c.proxyOptions),
  openrouter: (c) => getOpenRouterUsage(c.apiKey || c.accessToken, c.proxyOptions),
  // OAuth (Console) connections carry the bearer on accessToken; API keys still win.
  "opencode-go": (c) => getOpenCodeGoUsage(c.apiKey || c.accessToken, c.proxyOptions),
  "opencode-zen": (c) => getOpenCodeZenUsage(c.apiKey || c.accessToken, c.proxyOptions),
  freebuff: (c) => getFreebuffUsage(c.accessToken, c.providerSpecificData, c.proxyOptions),
  zed: (c) => getZedUsage(c.accessToken, c.providerSpecificData, c.proxyOptions),
  synthetic: (c) => getSyntheticUsage(c.apiKey, c.proxyOptions),
  deeprelay: (c) => getDeepRelayUsage(c.apiKey, c.proxyOptions),
  // OpenDesign Go reads quota with the control-plane key from
  // `providerSpecificData`, never the runtime apiKey (sk-amr cannot see quota).
  "opendesign-go": (c) => getOpenDesignUsage(c),
  // OAuth WorkOS JWT (workos: prefix) or plain ClinePass API key — same usage-limits URL.
  clinepass: (c) => getClinepassUsage(c.accessToken, c.apiKey, c.proxyOptions),
  // OpenAI publishes no quota endpoint for third-party Sign in with ChatGPT clients.
  chatgpt: () => ({
    message: "OpenAI exposes no quota API for Sign in with ChatGPT. Check plan usage at https://chatgpt.com/settings/usage.",
  }),
};

export async function getUsageForProvider(connection, proxyOptions = null, options = {}) {
  const { provider, accessToken, apiKey, providerSpecificData, projectId } = connection;
  const providerDataWithProjectId = {
    ...(providerSpecificData || {}),
    ...(projectId ? { projectId } : {}),
  };

  const handler = USAGE_HANDLERS[provider];
  if (!handler) return { message: `Usage API not implemented for ${provider}` };
  return await handler({
    provider,
    accessToken,
    apiKey,
    providerSpecificData,
    providerDataWithProjectId,
    proxyOptions,
    force: options.force === true,
  });
}
