import { DefaultExecutor } from "./default.js";
import { HTTP_STATUS } from "../config/runtimeConfig.js";
import { storeClaudeThinking, rememberClaudeSignatures, buildThinkingRecoveryBody } from "../services/claudeThinkingStore.js";

// Claude Code replays its own signed thinking; it only needs its signatures remembered, not stored.
const NATIVE_CLIENT_TOOL = "claude";
const MAX_CAPTURE_BYTES = 4 * 1024 * 1024;
const CAPTURED_BLOCK_TYPES = new Set(["thinking", "redacted_thinking", "tool_use"]);

/**
 * Claude (Anthropic OAuth) executor. On top of the default transport it remembers every
 * thinking signature Anthropic issues (so replays survive signature format changes), keeps
 * signed thinking for clients that cannot replay it (OpenAI / Responses / Gemini...), and
 * resends once without restored blocks when Anthropic rejects them.
 */
export class ClaudeExecutor extends DefaultExecutor {
  constructor() {
    super("claude");
  }

  async execute(args) {
    let result = await super.execute(args);
    const recoveryBody = result.response?.status === HTTP_STATUS.BAD_REQUEST
      ? await buildThinkingRecoveryBody(result.response, args.body)
      : null;
    if (recoveryBody) {
      args.log?.warn?.("THINKING", `claude/${args.model} rejected restored thinking, resending without it`);
      result = await super.execute({ ...args, body: recoveryBody });
    }
    if (!result.response?.ok) return result;
    const binding = { provider: this.provider, model: args.model, connectionId: args.credentials?.connectionId };
    return { ...result, response: captureSignedThinking(result.response, binding, args.clientTool !== NATIVE_CLIENT_TOOL, args.signal) };
  }
}

// Read the response on a tee'd branch so the client stream is untouched.
function captureSignedThinking(response, binding, storeBlocks, signal) {
  if (!response.body) return response;
  const [clientBranch, captureBranch] = response.body.tee();
  const isStream = (response.headers.get("content-type") || "").includes("text/event-stream");
  collect(captureBranch, isStream, signal)
    .then((message) => {
      if (!message) return;
      const captured = { content: message.content, ...binding, model: message.model || binding.model };
      rememberClaudeSignatures(captured);
      if (storeBlocks) storeClaudeThinking(captured);
    })
    .catch(() => { /* capture is best-effort; the client response is unaffected */ });
  return new Response(clientBranch, { status: response.status, statusText: response.statusText, headers: response.headers });
}

async function readBoundedCapture(stream, signal) {
  if (signal?.aborted) {
    await stream.cancel().catch(() => {});
    return null;
  }
  const reader = stream.getReader();
  const onAbort = () => { reader.cancel().catch(() => {}); };
  signal?.addEventListener("abort", onAbort, { once: true });
  const chunks = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_CAPTURE_BYTES) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    try { reader.releaseLock(); } catch { /* already cancelled */ }
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function collect(stream, isStream, signal) {
  const text = await readBoundedCapture(stream, signal);
  if (!text) return null;
  return isStream ? assembleFromSse(text) : JSON.parse(text);
}

// Rebuild the assistant content (thinking + redacted_thinking + tool_use only) from Anthropic SSE events.
function assembleFromSse(text) {
  const blocks = [];
  let model = null;
  for (const line of text.split("\n")) {
    if (!line.startsWith("data:")) continue;
    let ev;
    try { ev = JSON.parse(line.slice(5)); } catch { continue; }
    if (ev.type === "message_start") model = ev.message?.model || null;
    else if (ev.type === "content_block_start") {
      if (CAPTURED_BLOCK_TYPES.has(ev.content_block?.type)) {
        blocks[ev.index] = { ...ev.content_block };
      }
    } else if (ev.type === "content_block_delta" && blocks[ev.index]) {
      const block = blocks[ev.index];
      if (ev.delta?.type === "thinking_delta") block.thinking = (block.thinking || "") + ev.delta.thinking;
      else if (ev.delta?.type === "signature_delta") block.signature = (block.signature || "") + ev.delta.signature;
    }
  }
  return { model, content: blocks.filter(Boolean) };
}
