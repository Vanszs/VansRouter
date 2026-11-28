import { describe, it, expect } from "vitest";
import { applyThinking } from "../../open-sse/translator/concerns/thinkingUnified.js";

const schema = { type: "object", properties: { answer: { type: "string" } } };

describe("thinking normalization preserves structured output", () => {
  it("keeps output_config.format while rewriting effort", () => {
    const body = {
      thinking: { type: "adaptive" },
      output_config: {
        format: { type: "json_schema", schema },
        effort: "low",
      },
    };

    applyThinking("claude-adaptive", "claude-sonnet-4-6", body, "claude");

    expect(body.output_config.format).toEqual({ type: "json_schema", schema });
    expect(body.output_config.effort).toBe("low");
  });

  it("drops output_config only when it carried just the effort knob", () => {
    const body = {
      thinking: { type: "adaptive" },
      output_config: { effort: "low" },
    };

    applyThinking("claude-budget", "claude-haiku-3-5", body, "claude");

    expect(body.output_config).toBeUndefined();
  });
});
