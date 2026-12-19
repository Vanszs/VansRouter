import { beforeEach, describe, expect, it, vi } from "vitest";
import { OpenCodeExecutor } from "../../open-sse/executors/opencode.js";
import { OpenCodeGoExecutor } from "../../open-sse/executors/opencode-go.js";
import { PROVIDERS } from "../../open-sse/config/providers.js";
import { OPENCODE_IP_LIMIT_POOL_TTL_MS, OPENCODE_TRANSIENT_POOL_TTL_MS } from "../../open-sse/config/runtimeConfig.js";
import { rotationInProgressResponse } from "../../open-sse/utils/error.js";

const { executeMock, markMock, earliestMock } = vi.hoisted(() => ({
  executeMock: vi.fn(),
  markMock: vi.fn(async () => {}),
  earliestMock: vi.fn(() => null),
}));

vi.mock("../../open-sse/executors/index.js", () => ({
  getExecutor: () => ({ noAuth: true, execute: executeMock }),
}));
vi.mock("../../open-sse/services/proxyPoolFitness.js", () => ({
  markPoolUnfit: markMock,
  earliestPoolUnfitUntil: earliestMock,
}));
vi.mock("../../open-sse/utils/requestLogger.js", () => ({
  createRequestLogger: async () => ({
    logClientRawRequest: vi.fn(),
    logRawRequest: vi.fn(),
    logTargetRequest: vi.fn(),
    logProviderResponse: vi.fn(),
    logConvertedResponse: vi.fn(),
    logError: vi.fn(),
  }),
}));
vi.mock("../../open-sse/utils/stream.js", () => ({
  COLORS: { red: "", reset: "" },
  createPassthroughStreamWithLogger: vi.fn(() => new TransformStream()),
}));
vi.mock("uuid", () => ({ v4: () => "00000000-0000-4000-8000-000000000000" }));
vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(),
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
}));

const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");

beforeEach(() => {
  vi.clearAllMocks();
});

const executor = new OpenCodeExecutor();
const parse = (status, text) => executor.parseError({ status }, text);

describe("OpenCode free-tier egress refusal", () => {
  it("marks an abusive-traffic 403 as pool-scoped and benches it for a day", () => {
    const body = "OpenCode's free models aren't available from your current network because we've detected abusive traffic from this IP address.";
    const result = parse(403, body);

    expect(result?.poolScoped).toMatchObject({
      reason: "ip-limit",
      deferRotation: true,
    });
    expect(result.resetsAtMs).toBeGreaterThan(Date.now() + 23 * 60 * 60 * 1000);
    expect(result.resetsAtMs).toBeLessThanOrEqual(Date.now() + OPENCODE_IP_LIMIT_POOL_TTL_MS + 1000);
  });

  it("marks a free-usage-limit 429 as pool-scoped", () => {
    const body = JSON.stringify({
      type: "error",
      error: { type: "FreeUsageLimitError", message: "Free usage limit reached. Free models work in OpenCode." },
    });
    const result = parse(429, body);

    expect(result?.poolScoped).toMatchObject({ reason: "ip-limit", deferRotation: true });
    expect(result.resetsAtMs).toBeGreaterThan(Date.now() + 23 * 60 * 60 * 1000);
  });

  it("treats a plain rate limit as transient, not a 24h IP ban", () => {
    const result = parse(429, "Rate limit exceeded. Please try again later.");
    expect(result?.poolScoped).toMatchObject({ reason: "rate-limit", deferRotation: true });
    expect(result.resetsAtMs).toBeGreaterThan(Date.now() + OPENCODE_TRANSIENT_POOL_TTL_MS - 5000);
    expect(result.resetsAtMs).toBeLessThan(Date.now() + OPENCODE_TRANSIENT_POOL_TTL_MS + 5000);
  });

  it("rotates a 403 without a recognizable body", () => {
    const result = parse(403, "Forbidden");
    expect(result?.poolScoped).toMatchObject({ reason: "egress", deferRotation: true });
  });

  it("rotates a 5xx upstream failure", () => {
    const result = parse(503, "Service unavailable");
    expect(result?.poolScoped).toMatchObject({ reason: "upstream-5xx", deferRotation: true });
  });

  it("keeps the model-unavailable classification", () => {
    const result = parse(400, "Model is unavailable");
    expect(result).toMatchObject({ status: 503, code: "model_unavailable" });
    expect(result.poolScoped).toBeUndefined();
  });
});

describe("rotation wait response", () => {
  it("returns 503 + retry-after + rotation hint", async () => {
    const res = rotationInProgressResponse({
      message: "rotating",
      retryAfterMs: 1500,
      fromPoolId: "pool-a",
      toPoolId: "pool-b",
      reason: "ip-limit",
    });
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("2");
    expect(res.headers.get("x-vansroute-rotation")).toBe("pool-a>pool-b");
    expect(await res.json()).toMatchObject({
      error: { code: "rotation_in_progress", message: "rotating", reason: "ip-limit" },
    });
  });
});

describe("OpenCode Go stays account-scoped", () => {
  const go = new OpenCodeGoExecutor();
  const parseGo = (status, text) => go.parseError({ status }, text);

  it("does not mark HTTP refusals as pool-scoped", () => {
    for (const [status, text] of [
      [403, "we've detected abusive traffic from this IP address"],
      [429, "Rate limit exceeded"],
      [503, "Service unavailable"],
    ]) {
      expect(parseGo(status, text).poolScoped).toBeUndefined();
    }
  });

  it("keeps the default retry policy instead of egress retries=0", () => {
    expect(PROVIDERS["opencode-go"].retry).toBeUndefined();
    expect(PROVIDERS.opencode.retry[503].attempts).toBe(0);
  });
});

describe("OpenCode free all-pools-benched wait response", () => {
  it("does not report a same-pool rotation when every pool is benched", async () => {
    earliestMock.mockReturnValueOnce(Date.now() + 24 * 60 * 60 * 1000);
    executeMock.mockImplementationOnce(async () => {
      const error = new Error("free usage limit");
      error.poolScoped = { reason: "ip-limit", deferRotation: true };
      throw error;
    });

    const result = await handleChatCore({
      body: {
        model: "oc/deepseek-v4.1-flash-free",
        stream: false,
        messages: [{ role: "user", content: "hi" }],
      },
      modelInfo: { provider: "opencode", model: "deepseek-v4.1-flash-free" },
      credentials: {
        apiKey: "public",
        providerSpecificData: {
          connectionProxyEnabled: true,
          connectionProxyUrl: "http://pool",
          proxyRotationStrategy: "round-robin",
          proxyPoolIds: ["aff7", "c120"],
          proxyPoolId: "aff7",
        },
      },
      connectionId: "proxy:aff7",
      resolveProxyConfig: vi.fn(async () => null),
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    });

    expect(markMock).toHaveBeenCalledOnce();
    expect(earliestMock).toHaveBeenCalledWith(["aff7", "c120"], "opencode::*");
    expect(result.rotationPending).toMatchObject({ fromPoolId: "aff7", toPoolId: null });
    expect(result.response.headers.get("x-vansroute-rotation")).toBeNull();
    expect(Number(result.response.headers.get("retry-after"))).toBeGreaterThan(80_000);
  });

  it("advertises the real bench expiry for a static pool with no eligible list", async () => {
    earliestMock.mockReturnValueOnce(Date.now() + 24 * 60 * 60 * 1000);
    executeMock.mockImplementationOnce(async () => {
      const error = new Error("free usage limit");
      error.poolScoped = { reason: "ip-limit", deferRotation: true };
      throw error;
    });

    const result = await handleChatCore({
      body: {
        model: "oc/deepseek-v4.1-flash-free",
        stream: false,
        messages: [{ role: "user", content: "hi" }],
      },
      modelInfo: { provider: "opencode", model: "deepseek-v4.1-flash-free" },
      credentials: {
        apiKey: "public",
        providerSpecificData: {
          connectionProxyEnabled: true,
          connectionProxyUrl: "http://pool",
          proxyRotationStrategy: "none",
          proxyPoolIds: [],
          proxyPoolId: "aff7",
        },
      },
      connectionId: "proxy:aff7",
      resolveProxyConfig: vi.fn(async () => null),
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    });

    expect(earliestMock).toHaveBeenCalledWith(["aff7"], "opencode::*");
    expect(Number(result.response.headers.get("retry-after"))).toBeGreaterThan(80_000);
  });
});
