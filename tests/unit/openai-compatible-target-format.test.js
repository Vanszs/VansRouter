import { describe, it, expect } from "vitest";
import { getTargetFormat } from "../../open-sse/services/provider.js";

describe("getTargetFormat honors the stored apiType", () => {
  it("uses providerSpecificData.apiType when a chat node is edited to responses", () => {
    const provider = "openai-compatible-chat-1234";
    expect(getTargetFormat(provider)).toBe("openai");
    expect(getTargetFormat(provider, { providerSpecificData: { apiType: "responses" } })).toBe("openai-responses");
  });

  it("uses providerSpecificData.apiType when a responses node is edited to chat", () => {
    const provider = "openai-compatible-responses-1234";
    expect(getTargetFormat(provider)).toBe("openai-responses");
    expect(getTargetFormat(provider, { providerSpecificData: { apiType: "chat" } })).toBe("openai");
  });

  it("falls back to the node id when no apiType is stored", () => {
    expect(getTargetFormat("openai-compatible-responses-1234", { providerSpecificData: {} })).toBe("openai-responses");
    expect(getTargetFormat("openai", { providerSpecificData: { apiType: "responses" } })).toBe("openai");
  });
});
