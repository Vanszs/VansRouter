import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "9r-perf-6201-"));
process.env.DATA_DIR = dataDir;
const catalogFile = path.join(dataDir, "model-catalog.json");
fs.writeFileSync(
  catalogFile,
  JSON.stringify({
    v: 3,
    models: { "glm:glm-4.6v": { vision: true } },
    providers: { glm: { "glm-4.6v": { contextWindow: 200000, maxOutput: 65536 } } },
    prices: { "glm:glm-4.6v": { input: 1, output: 2 } },
  }),
);

const db = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  getCombos: vi.fn(async () => []),
  getCustomModels: vi.fn(async () => []),
  getModelAliases: vi.fn(async () => ({})),
  getCachedProviderModels: vi.fn(async () => []),
  saveCachedProviderModels: vi.fn(async () => {}),
}));

const disabledDb = vi.hoisted(() => ({
  getDisabledModels: vi.fn(async () => ({})),
}));

vi.mock("@/lib/localDb", () => db);
vi.mock("@/lib/disabledModelsDb", () => disabledDb);

const {
  getCatalogModalities,
  getCatalogLimits,
  getCatalogPricing,
  invalidateCatalog,
} = await import("../../open-sse/providers/catalogOverride.js");
const { matchPattern } = await import("../../open-sse/providers/pricing.js");
const { getCapabilitiesForModel } = await import("../../open-sse/providers/capabilities.js");
const { getThinkingLevels } = await import("../../open-sse/providers/thinkingLevels.js");
const {
  buildModelsList,
  invalidateAllowedModelsCache,
  resetModelsFetcherCache,
} = await import("../../src/sse/services/allowedModels.js");

afterAll(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe("issue #6201: /v1/models hot-path and opencode caching", () => {
  beforeEach(() => {
    invalidateCatalog();
    resetModelsFetcherCache();
    invalidateAllowedModelsCache();
    globalThis._modelsListCache?.clear?.();
    db.getProviderConnections.mockResolvedValue([
      {
        id: 1,
        provider: "claude",
        isActive: true,
        providerSpecificData: { enabledModels: ["claude-haiku-5-5"] },
      },
    ]);
    disabledDb.getDisabledModels.mockResolvedValue({});
  });

  it("throttles fs.statSync in catalogOverride within the TTL window and re-stats after invalidateCatalog", () => {
    const statSpy = vi.spyOn(fs, "statSync");
    try {
      expect(getCatalogModalities("glm", "glm-4.6v")).toEqual({ vision: true });
      expect(getCatalogLimits("glm", "glm-4.6v")).toEqual({ contextWindow: 200000, maxOutput: 65536 });
      expect(getCatalogPricing("glm", "glm-4.6v")).toEqual({ input: 1, output: 2 });
      for (let i = 0; i < 20; i++) {
        getCatalogModalities("glm", "glm-4.6v");
        getCatalogLimits("glm", "glm-4.6v");
      }
      expect(statSpy).toHaveBeenCalledTimes(1);

      invalidateCatalog();
      expect(getCatalogModalities("glm", "glm-4.6v")).toEqual({ vision: true });
      expect(statSpy).toHaveBeenCalledTimes(2);
    } finally {
      statSpy.mockRestore();
    }
  });

  it("memoizes compiled regexes in matchPattern while preserving matching semantics", () => {
    expect(matchPattern("MiniMax-*", "minimax-m2.5")).toBe(true);
    expect(matchPattern("MiniMax-*", "MiniMax-M3.1-pro")).toBe(true);
    expect(matchPattern("gpt-4.1*", "gpt-4x1")).toBe(false);
    expect(matchPattern("gpt-4.1*", "gpt-4.1-mini")).toBe(true);
    expect(matchPattern("claude-*-5-5", "CLAUDE-HAIKU-5-5")).toBe(true);
  });

  it("reuses precomputed capabilities in getThinkingLevels without changing results", () => {
    const caps = getCapabilitiesForModel("claude", "claude-haiku-5-5");
    expect(getThinkingLevels("claude", "claude-haiku-5-5", caps)).toEqual(
      getThinkingLevels("claude", "claude-haiku-5-5"),
    );
  });

  it("caches opencode live models across requests and passes an abort signal", async () => {
    const fetchMock = vi.fn(async (url) => ({
      ok: true,
      json: async () =>
        String(url).includes("opencode.ai")
          ? { models: [{ id: "mimo-v2.6-flash-free", name: "MiMo Free" }] }
          : { data: [] },
    }));
    const prevFetch = globalThis.fetch;
    globalThis.fetch = fetchMock;
    try {
      await buildModelsList(["llm"]);
      globalThis._modelsListCache?.clear?.();
      await buildModelsList(["llm"]);
      const opencodeCalls = fetchMock.mock.calls.filter(([url]) => String(url).includes("opencode.ai"));
      expect(opencodeCalls).toHaveLength(1);
      expect(opencodeCalls[0][1]?.signal).toBeInstanceOf(AbortSignal);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  it("skips opencode live fetch and models when disabled with wildcard '*'", async () => {
    disabledDb.getDisabledModels.mockResolvedValue({ oc: ["*"] });
    const fetchMock = vi.fn(async (url) => {
      if (String(url).includes("opencode.ai")) {
        throw new Error("should not fetch disabled opencode provider");
      }
      return { ok: true, json: async () => ({ data: [] }) };
    });
    const prevFetch = globalThis.fetch;
    globalThis.fetch = fetchMock;
    try {
      const models = await buildModelsList(["llm"]);
      const opencodeCalls = fetchMock.mock.calls.filter(([url]) => String(url).includes("opencode.ai"));
      expect(opencodeCalls).toHaveLength(0);
      expect(models.some((m) => m.owned_by === "opencode" || m.owned_by === "oc")).toBe(false);
      expect(models.some((m) => m.id.endsWith("/claude-haiku-5-5"))).toBe(true);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  it("applies failure backoff when opencode live fetch fails", async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error("network timeout");
    });
    const prevFetch = globalThis.fetch;
    globalThis.fetch = fetchMock;
    try {
      await buildModelsList(["llm"]);
      globalThis._modelsListCache?.clear?.();
      await buildModelsList(["llm"]);
      const opencodeCalls = fetchMock.mock.calls.filter(([url]) => String(url).includes("opencode.ai"));
      expect(opencodeCalls).toHaveLength(1);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });
});
