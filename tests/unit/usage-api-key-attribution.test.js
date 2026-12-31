import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

let tempDir;
let db;

beforeEach(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-api-key-"));
  process.env.DATA_DIR = tempDir;
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  await db.initDb();
});

afterEach(() => {
  delete process.env.DATA_DIR;
});

describe("Usage stats API key attribution", () => {
  it("keeps API keys with the same masked prefix in separate buckets", async () => {
    const apiKeyA = "sk-machine-aaaaaa-11111111";
    const apiKeyB = "sk-machine-bbbbbb-22222222";

    await db.saveRequestUsage({
      provider: "openai",
      model: "gpt-4",
      connectionId: "c1",
      apiKey: apiKeyA,
      tokens: { prompt_tokens: 10, completion_tokens: 5 },
      endpoint: "/v1/chat",
      status: "ok",
    });

    await db.saveRequestUsage({
      provider: "openai",
      model: "gpt-4",
      connectionId: "c1",
      apiKey: apiKeyB,
      tokens: { prompt_tokens: 20, completion_tokens: 10 },
      endpoint: "/v1/chat",
      status: "ok",
    });

    const stats = await db.getUsageStats("24h");
    const apiKeyEntries = Object.values(stats.byApiKey);

    expect(apiKeyEntries).toHaveLength(2);

    expect(
      apiKeyEntries
        .map((entry) => entry.promptTokens)
        .sort((a, b) => a - b)
    ).toEqual([10, 20]);
  });

  it("keeps distinct tokenless image requests in history and recentRequests", async () => {
    const timestamp = new Date().toISOString();
    for (let i = 0; i < 2; i++) {
      await db.saveRequestUsage({
        timestamp,
        provider: "openai",
        model: "gpt-image-1",
        connectionId: "c1",
        apiKey: "sk-img-test-1234",
        tokens: {},
        endpoint: "/v1/images/generations",
        status: "success",
      });
    }

    const stats = await db.getUsageStats("24h");
    expect(stats.byModel["gpt-image-1 (openai)"].requests).toBe(2);
    expect(stats.recentRequests.filter((r) => r.model === "gpt-image-1")).toHaveLength(2);
  });

  it("masks API key buckets in daily-summary stats (7d/30d/all) and never leaks raw keys", async () => {
    const rawKey = "sk-secret-daily-9876543210";
    await db.saveRequestUsage({
      provider: "openai",
      model: "gpt-4",
      connectionId: "c1",
      apiKey: rawKey,
      tokens: { prompt_tokens: 15, completion_tokens: 5 },
      endpoint: "/v1/chat",
      status: "ok",
    });

    const stats = await db.getUsageStats("7d");
    const keys = Object.keys(stats.byApiKey);
    expect(keys.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(stats.byApiKey)).not.toContain(rawKey);
    const matching = Object.values(stats.byApiKey).find((entry) => entry.promptTokens === 15);
    expect(matching).toBeDefined();
    expect(matching.apiKeyMasked).not.toBe(rawKey);
  });
});
