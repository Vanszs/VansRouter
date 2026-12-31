import { describe, expect, it } from "vitest";

import { getModelUpstreamId } from "../../open-sse/config/providerModels.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";
import { getThinkingLevels } from "../../open-sse/providers/thinkingLevels.js";
import { applyThinking } from "../../open-sse/translator/concerns/thinkingUnified.js";

describe("Gemini 4 Argon capabilities", () => {
  // Antigravity is not in this list on purpose: its catalogue
  // (v1internal:fetchAvailableModels) omits gemini-4 entirely and
  // generateContent answers 404 NOT_FOUND for every Argon id, so no
  // antigravity model is registered for it.
  it.each(["gemini", "vertex"])("declares level-based always-on reasoning on %s", (provider) => {
    const model = "gemini-4-argon";
    const caps = getCapabilitiesForModel(provider, model);
    expect(caps.reasoning).toBe(true);
    expect(caps.thinkingFormat).toBe("gemini-level");
    expect(caps.thinkingCanDisable).toBe(false);
    expect(caps.contextWindow).toBe(1048576);
    expect(caps.maxOutput).toBe(65536);
    expect(getThinkingLevels(provider, model)).toEqual(["low", "medium", "high"]);
  });
});

describe("Gemini 4 Argon thinking clamp", () => {
  // Argon rejects thinkingLevel "minimal" (and thinkingBudget) with HTTP 400 —
  // every path that would emit "minimal" must clamp to the lowest supported level.
  it("clamps an explicit reasoning_effort none to low", () => {
    const body = { reasoning_effort: "none" };
    applyThinking("gemini", "gemini-4-argon", body, "vertex");
    expect(body.generationConfig.thinkingConfig).toEqual({ thinkingLevel: "low", includeThoughts: true });
  });

  it("clamps a small thinking budget (minimal after conversion) to low", () => {
    const body = { thinking: { type: "enabled", budget_tokens: 512 } };
    applyThinking("gemini", "gemini-4-argon", body, "vertex");
    expect(body.generationConfig.thinkingConfig).toEqual({ thinkingLevel: "low", includeThoughts: true });
  });

  it("passes supported levels through untouched", () => {
    const body = { reasoning_effort: "high" };
    applyThinking("gemini", "gemini-4-argon", body, "vertex");
    expect(body.generationConfig.thinkingConfig.thinkingLevel).toBe("high");
  });

  it("keeps minimal for Gemini 3 models (regression guard)", () => {
    const body = { reasoning_effort: "none" };
    applyThinking("gemini", "gemini-3.8-flash", body, "gemini");
    expect(body.generationConfig.thinkingConfig).toEqual({ thinkingLevel: "minimal", includeThoughts: false });
  });
});

describe("Gemini 4 Argon is not registered on Antigravity", () => {
  // Live probe 2026-10-17 (see .audit/probe-gemini4-argon-2026-10-17.txt):
  // antigravity's v1internal:fetchAvailableModels lists 19 models and none of
  // them is gemini-4; v1internal:generateContent with gemini-4-argon /
  // gemini-4-argon-high answers 404 NOT_FOUND, while gemini-3.8-flash-tiered on
  // the same endpoint returns 429 quota. Registering Argon here would publish a
  // model that cannot be served, so the entry is intentionally absent.
  it("keeps the Argon tier out of the antigravity registry", async () => {
    const ag = await import("../../open-sse/providers/registry/antigravity.js");
    const ids = ag.default.models.map((m) => m.id);
    expect(ids.some((id) => id.startsWith("gemini-4-argon"))).toBe(false);
  });

  it("still resolves the gemini + vertex Argon entry", () => {
    for (const alias of ["gemini", "vertex"]) {
      expect(getModelUpstreamId(alias, "gemini-4-argon")).toBe("gemini-4-argon");
    }
  });

  it.each([
    ["gemini-4-neon-xhigh", { reasoning: { effort: "xhigh" } }, "gemini-4-neon-xhigh(xhigh)"],
    ["gemini-4-neon-xhigh", { reasoning: { effort: "max" } }, "gemini-4-neon-xhigh(xhigh)"],
    ["gemini-4-hydrogen-xhigh", { reasoning_effort: "xhigh" }, "gemini-4-hydrogen-xhigh(xhigh)"],
    ["claude-opus-5-5-max", { output_config: { effort: "max" } }, "claude-opus-5-5-max(max)"],
    ["claude-sonnet-5-5-max", { output_config: { effort: "max" } }, "claude-sonnet-5-5-max(max)"],
    ["gemini-4-neon-xhigh", { reasoning_effort: "low" }, "gemini-4-neon-xhigh(low)"],
  ])("preserves explicit tiered model %s when client body also sends effort", (modelId, clientBody, expectedUpstream) => {
    expect(getModelUpstreamId("ag", modelId, clientBody)).toBe(expectedUpstream);
  });
});
