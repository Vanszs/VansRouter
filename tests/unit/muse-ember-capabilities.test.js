import { describe, expect, it } from "vitest";

import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";
import { getModelTargetFormat } from "../../open-sse/config/providerModels.js";
import { opencodeFamilyFormats } from "../../open-sse/providers/models/helpers.js";

describe("Muse Ember capabilities", () => {
  it("opencode-go/muse-ember-1.1 has a 1M window, 270000 output, vision and reasoning", () => {
    const caps = getCapabilitiesForModel("opencode-go", "muse-ember-1.1");
    expect(caps.contextWindow).toBe(1048576);
    expect(caps.maxOutput).toBe(270000);
    expect(caps.vision).toBe(true);
    expect(caps.reasoning).toBe(true);
    // main already pins muse-ember-1.1 on opencode-go to MUSE_EMBER_CAPS (openai-responses, thinkingCanDisable: false)
    expect(caps.thinkingFormat).toBe("openai-responses");
    expect(caps.thinkingCanDisable).toBe(false);
  });

  it("openrouter/meta/muse-ember-1.1 has a 1M window and 524288 output", () => {
    const caps = getCapabilitiesForModel("openrouter", "meta/muse-ember-1.1");
    expect(caps.contextWindow).toBe(1048576);
    expect(caps.maxOutput).toBe(524288);
    expect(caps.vision).toBe(true);
    expect(caps.reasoning).toBe(true);
  });

  it("does not change Muse Spark", () => {
    const caps = getCapabilitiesForModel("opencode-go", "muse-spark-1.2-contributor");
    expect(caps.contextWindow).toBe(1048576);
    expect(caps.maxOutput).toBe(131072);
  });
});

describe("Muse Ember on OpenCode Go uses /responses", () => {
  it("the curated opencode-go entry targets openai-responses", () => {
    expect(getModelTargetFormat("opencode-go", "muse-ember-1.1")).toBe("openai-responses");
  });

  it("the family fallback routes other muse-ember ids to /responses", () => {
    expect(opencodeFamilyFormats("muse-ember-1.2")?.targetFormat).toBe("openai-responses");
    expect(opencodeFamilyFormats("muse-spark-1.3-contributor")?.targetFormat).toBe("openai-responses");
  });
});
