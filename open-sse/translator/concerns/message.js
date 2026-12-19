import { OPENAI_BLOCK } from "../schema/index.js";

// Client billing metadata must not become cached system instructions.
export function stripAnthropicBillingHeader(text) {
  if (typeof text !== "string") return "";
  return text.replace(/^x-anthropic-billing-header:[^\n]*(?:\r?\n)?/i, "");
}

// Collapse an OpenAI content-part array: if ALL parts are text, join into a plain string;
// otherwise return the array as-is. Matches OpenAI canonical format. Cache-aware targets
// keep the array so marked blocks survive the trip.
export function collapseTextParts(parts, opts = {}) {
  const preserve = opts.preserveCacheControl && parts.some((p) => p.cache_control);
  if (!preserve && parts.every((p) => p.type === OPENAI_BLOCK.TEXT)) {
    return parts.map((p) => p.text).join("\n");
  }
  return parts;
}
