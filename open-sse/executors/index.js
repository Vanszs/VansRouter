import { AntigravityExecutor } from "./antigravity.js";
import { ClaudeExecutor } from "./claude.js";
import { AzureExecutor } from "./azure.js";
import { BedrockExecutor } from "./bedrock.js";
import { GeminiCLIExecutor } from "./gemini-cli.js";
import { GoogleAiPlanExecutor } from "./google-ai-plan.js";
import { GithubExecutor } from "./github.js";
import { IFlowExecutor } from "./iflow.js";
import { QoderExecutor } from "./qoder.js";
import { KiroExecutor } from "./kiro.js";
import { KimiExecutor } from "./kimi.js";
import { CodexExecutor } from "./codex.js";
import { ChatGptExecutor } from "./chatgpt.js";
import { CursorExecutor } from "./cursor.js";
import { VertexExecutor } from "./vertex.js";
import { QwenExecutor } from "./qwen.js";
import { OpenCodeExecutor } from "./opencode.js";
import { OpenCodeGoExecutor } from "./opencode-go.js";
import { GrokWebExecutor } from "./grok-web.js";
import { GrokCliExecutor } from "./grok-cli.js";
import { PerplexityWebExecutor } from "./perplexity-web.js";
import { OllamaLocalExecutor } from "./ollama-local.js";
import { CommandCodeExecutor } from "./commandcode.js";
import { XiaomiTokenplanExecutor } from "./xiaomi-tokenplan.js";
import { MimoFreeExecutor } from "./mimo-free.js";
import { ZcodeExecutor } from "./zcode.js";
import { CodeBuddyExecutor } from "./codebuddy-cn.js";
import { AgentRouterExecutor } from "./agentrouter.js";
import { MuseSparkWebExecutor } from "./muse-spark-web.js";

import { CodeBuddyIntlExecutor } from "./codebuddy-intl.js";
import { DefaultExecutor } from "./default.js";
import { MinimaxCodeExecutor } from "./minimax-code.js";
import { DevinCliExecutor } from "./devin-cli.js";
import { MistralExecutor } from "./mistral.js";

import FreebuffExecutor from "./freebuff.js";


const executors = {
  antigravity: new AntigravityExecutor(),
  claude: new ClaudeExecutor(),
  azure: new AzureExecutor(),
  "gemini-cli": new GeminiCLIExecutor(),
  "google-ai-plan": new GoogleAiPlanExecutor(),
  github: new GithubExecutor(),
  iflow: new IFlowExecutor(),
  qoder: new QoderExecutor(),
  kiro: new KiroExecutor(),
  kimi: new KimiExecutor(),
  codex: new CodexExecutor(),
  chatgpt: new ChatGptExecutor(),
  cursor: new CursorExecutor(),
  cu: new CursorExecutor(), // Alias for cursor
  vertex: new VertexExecutor("vertex"),
  "vertex-partner": new VertexExecutor("vertex-partner"),
  qwen: new QwenExecutor(),
  opencode: new OpenCodeExecutor(),
  "opencode-zen": new OpenCodeExecutor("opencode-zen"),
  ocz: new OpenCodeExecutor("opencode-zen"), // Alias for opencode-zen
  "opencode-go": new OpenCodeGoExecutor(),
  "grok-web": new GrokWebExecutor(),
  "grok-cli": new GrokCliExecutor(),
  gcli: new GrokCliExecutor(), // Alias
  gb: new GrokCliExecutor(), // Alias (Grok Build)
  "perplexity-web": new PerplexityWebExecutor(),
  "ollama-local": new OllamaLocalExecutor(),
  commandcode: new CommandCodeExecutor(),
  "xiaomi-tokenplan": new XiaomiTokenplanExecutor(),
  "mimo-free": new MimoFreeExecutor(),
  mmf: new MimoFreeExecutor(), // Alias for mimo-free
  zcode: new ZcodeExecutor(),
  zc: new ZcodeExecutor(), // Alias for zcode
  "codebuddy-cn": new CodeBuddyExecutor(),
  agentrouter: new AgentRouterExecutor(),
  "muse-spark-web": new MuseSparkWebExecutor(),

  "codebuddy-intl": new CodeBuddyIntlExecutor(),
  "minimax-code": new MinimaxCodeExecutor("minimax-code"),
  "minimax-code-global": new MinimaxCodeExecutor("minimax-code-global"),
  "devin-cli": new DevinCliExecutor(),
  mistral: new MistralExecutor(),

  freebuff: new FreebuffExecutor(),
  bedrock: new BedrockExecutor(),
  br: new BedrockExecutor(), // Alias for bedrock
  // Second Bedrock entry for xAI's Grok, which speaks OpenAI Chat Completions rather than the
  // Anthropic Messages format. Same executor, different registry transport format — the pattern
  // vertex / vertex-partner already uses.
  "bedrock-xai": new BedrockExecutor("bedrock-xai"),
  brx: new BedrockExecutor("bedrock-xai"), // Alias for bedrock-xai
};

const defaultCache = new Map();

export function getExecutor(provider) {
  if (executors[provider]) return executors[provider];
  if (!defaultCache.has(provider)) defaultCache.set(provider, new DefaultExecutor(provider));
  return defaultCache.get(provider);
}

export function hasSpecializedExecutor(provider) {
  return !!executors[provider];
}

export { BaseExecutor } from "./base.js";
export { AntigravityExecutor } from "./antigravity.js";
export { ClaudeExecutor } from "./claude.js";
export { AzureExecutor } from "./azure.js";
export { BedrockExecutor } from "./bedrock.js";
export { GeminiCLIExecutor } from "./gemini-cli.js";
export { GoogleAiPlanExecutor } from "./google-ai-plan.js";
export { GithubExecutor } from "./github.js";
export { IFlowExecutor } from "./iflow.js";
export { QoderExecutor } from "./qoder.js";
export { KiroExecutor } from "./kiro.js";
export { KimiExecutor } from "./kimi.js";
export { CodexExecutor } from "./codex.js";
export { ChatGptExecutor } from "./chatgpt.js";
export { CursorExecutor } from "./cursor.js";
export { VertexExecutor } from "./vertex.js";
export { DefaultExecutor } from "./default.js";
export { QwenExecutor } from "./qwen.js";
export { OpenCodeExecutor } from "./opencode.js";
export { OpenCodeGoExecutor } from "./opencode-go.js";
export { GrokWebExecutor } from "./grok-web.js";
export { GrokCliExecutor } from "./grok-cli.js";
export { PerplexityWebExecutor } from "./perplexity-web.js";
export { OllamaLocalExecutor } from "./ollama-local.js";
export { CommandCodeExecutor } from "./commandcode.js";
export { XiaomiTokenplanExecutor } from "./xiaomi-tokenplan.js";
export { MimoFreeExecutor } from "./mimo-free.js";
export { ZcodeExecutor } from "./zcode.js";
export { CodeBuddyExecutor } from "./codebuddy-cn.js";
export { MuseSparkWebExecutor } from "./muse-spark-web.js";
export { DevinCliExecutor } from "./devin-cli.js";
export { MistralExecutor } from "./mistral.js";
export { CodeBuddyIntlExecutor } from "./codebuddy-intl.js";
export { FreebuffExecutor } from "./freebuff.js";
