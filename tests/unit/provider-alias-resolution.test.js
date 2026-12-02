import { describe, expect, it } from "vitest";

import REGISTRY from "../../open-sse/providers/registry/index.js";
import { parseModel, resolveProviderAlias } from "../../open-sse/services/model.js";

/**
 * The dashboard builds model ids as `${uiAlias}/${modelId}` and the SSE layer
 * resolves that string back through the registry. Both sides must agree:
 * issue #213 shipped `muse/muse-spark` — a model the picker offered — resolving
 * to the Meta Model API provider, which had no connection.
 */

const uiToken = (entry) => entry.uiAlias || entry.alias || entry.id;

const modelIds = (entry) =>
  (entry.models || [])
    .map((model) => (typeof model === "string" ? model : model.id))
    .filter(Boolean);

describe("provider alias resolution", () => {
  it("every provider id resolves to itself", () => {
    const broken = REGISTRY.filter((entry) => resolveProviderAlias(entry.id) !== entry.id).map(
      (entry) => `${entry.id} -> ${resolveProviderAlias(entry.id)}`
    );
    expect(broken).toEqual([]);
  });

  it("every visible provider's picker alias round-trips through parseModel", () => {
    const broken = [];
    for (const entry of REGISTRY) {
      // Hidden providers are never emitted by the picker.
      if (entry.hidden) continue;
      for (const modelId of modelIds(entry)) {
        const emitted = `${uiToken(entry)}/${modelId}`;
        const resolved = parseModel(emitted).provider;
        if (resolved !== entry.id) broken.push(`${emitted} -> ${resolved}`);
      }
    }
    expect(broken).toEqual([]);
  });

  it("never lets two providers claim the same alias token", () => {
    const owners = new Map();
    const conflicts = [];
    for (const entry of REGISTRY) {
      for (const token of [entry.alias, ...(entry.aliases || []), entry.uiAlias].filter(Boolean)) {
        if (owners.has(token) && owners.get(token) !== entry.id) {
          conflicts.push(`${token}: ${owners.get(token)} vs ${entry.id}`);
        }
        owners.set(token, entry.id);
      }
    }
    expect(conflicts).toEqual([]);
  });

  it("keeps the Meta Model API and the Meta web cookie provider apart (#213)", () => {
    expect(parseModel("muse/muse-spark").provider).toBe("muse");
    expect(parseModel("muse-spark-web/muse-spark").provider).toBe("muse-spark-web");
  });
});
