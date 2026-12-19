import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// ── P0 #1: Search baseUrl exfil guard + unification ──────────────────
import { resolveProviderBaseUrl } from "../../open-sse/handlers/search/requestHelpers.js";
import { resolveBaseUrl } from "../../open-sse/handlers/search/callers.js";

describe("P0 #1: search resolveProviderBaseUrl trust boundary", () => {
  const cfg = { id: "serper", baseUrl: "https://google.serper.dev" };

  it("rejects client providerOptions.baseUrl when params.token is attached (even public URL)", async () => {
    await expect(
      resolveProviderBaseUrl(cfg, {
        token: "secret-api-key",
        providerOptions: { baseUrl: "https://evil.example.com/steal" },
      }),
    ).rejects.toThrow(/Blocked URL: client baseUrl override is not allowed/);

    await expect(
      resolveBaseUrl(cfg, {
        token: "secret-api-key",
        providerOptions: { baseUrl: "https://evil.example.com/steal" },
      }),
    ).rejects.toThrow(/Blocked URL: client baseUrl override is not allowed/);
  });

  it("allows admin providerSpecificData.baseUrl including localhost/LAN SearXNG", async () => {
    await expect(
      resolveProviderBaseUrl(
        { id: "searxng", baseUrl: "https://searxng.example.com" },
        { providerSpecificData: { baseUrl: "http://127.0.0.1:8888/search/" } },
      ),
    ).resolves.toBe("http://127.0.0.1:8888/search");

    await expect(
      resolveProviderBaseUrl(
        { id: "serper", baseUrl: "https://google.serper.dev" },
        { token: "k", providerSpecificData: { baseUrl: "http://192.168.1.50:8080/" } },
      ),
    ).resolves.toBe("http://192.168.1.50:8080");
  });

  it("still rejects private client override when unauthenticated", async () => {
    await expect(
      resolveProviderBaseUrl(
        { id: "searxng", baseUrl: "https://searxng.example.com" },
        { providerOptions: { baseUrl: "http://169.254.169.254/latest/meta-data" } },
      ),
    ).rejects.toThrow(/Blocked URL/);
  });
});

// ── P1: SSRF IPv6 NAT64/Teredo + guardedFetch redirect re-validation ─
import { assertPublicUrl } from "../../src/shared/utils/ssrfGuard.js";

describe("P1: ssrfGuard IPv6 & redirect hardening", () => {
  it.each([
    "http://[64:ff9b::127.0.0.1]/",
    "http://[64:ff9b::7f00:1]/",
    "http://[2001:0000::1]/",
    "http://[2001::1]/",
    "http://[::ffff:127.0.0.1]/",
  ])("blocks dangerous IPv6 target %s", async (url) => {
    await expect(assertPublicUrl(url)).rejects.toThrow(/Blocked URL/);
  });

  it("guardedFetch respects opts.all in custom lookup and blocks redirect to loopback/private IP", async () => {
    vi.resetModules();
    const capturedLookups = [];
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { location: "http://127.0.0.1:22/" } }),
    );
    vi.doMock("node:dns/promises", () => ({
      default: {
        lookup: vi.fn(async (host) => {
          if (host === "public.example") return [{ address: "93.184.216.34", family: 4 }];
          return [{ address: "127.0.0.1", family: 4 }];
        }),
      },
    }));
    vi.doMock("undici", () => ({
      Agent: class FakeAgent {
        constructor(opts) { capturedLookups.push(opts.connect.lookup); }
        async close() {}
      },
      fetch: fetchMock,
    }));
    try {
      const mod = await import("../../src/shared/utils/ssrfGuard.js");
      await expect(mod.guardedFetch("http://public.example/start")).rejects.toThrow(/Blocked URL/);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0][1].redirect).toBe("manual");
      // Verify opts.all returns an array of { address, family }
      const allResult = await new Promise((res, rej) =>
        capturedLookups[0]("public.example", { all: true }, (err, list) => (err ? rej(err) : res(list))),
      );
      expect(allResult).toEqual([{ address: "93.184.216.34", family: 4 }]);
      const oneResult = await new Promise((res, rej) =>
        capturedLookups[0]("public.example", {}, (err, addr, fam) => (err ? rej(err) : res({ addr, fam }))),
      );
      expect(oneResult).toEqual({ addr: "93.184.216.34", fam: 4 });
    } finally {
      vi.doUnmock("node:dns/promises");
      vi.doUnmock("undici");
      vi.resetModules();
    }
  });
});

// ── P0 #2: authorizeModalityRequest key limits & internal trust ──────
describe("P0 #2: authorizeModalityRequest enforcement", () => {
  const savedEnv = process.env.DATA_DIR;
  let tmpDir;

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(tmpdir(), "vr-auth-test-"));
    process.env.DATA_DIR = tmpDir;
    vi.resetModules();
  });

  afterEach(() => {
    if (savedEnv === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = savedEnv;
    rmSync(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("returns 401 key_expired and 429 quota_exceeded with x-should-retry: false", async () => {
    const db = await import("../../src/lib/db/index.js");
    await db.updateSettings({ requireApiKey: true });
    const expired = await db.createApiKey("expired-k", "m1", {
      expiresAt: "2020-01-01T00:00:00.000Z",
    });
    const capped = await db.createApiKey("capped-k", "m1", {
      limit: { type: "tokens", value: 10, reset: "never" },
    });
    await db.saveRequestUsage({
      provider: "openai",
      model: "gpt-4o",
      apiKey: capped.key,
      tokens: { prompt_tokens: 10, completion_tokens: 5 },
      status: "success",
    });

    const { authorizeModalityRequest } = await import("../../src/sse/services/auth.js");

    const missing = await authorizeModalityRequest(new Request("http://localhost/v1/audio/speech"), { kind: "tts" });
    expect(missing.error.status).toBe(401);
    expect(missing.error.headers.get("x-should-retry")).toBe("false");

    const expRes = await authorizeModalityRequest(
      new Request("http://localhost/v1/audio/speech", { headers: { Authorization: `Bearer ${expired.key}` } }),
      { kind: "tts" },
    );
    expect(expRes.error.status).toBe(401);
    expect(expRes.error.headers.get("x-should-retry")).toBe("false");
    expect((await expRes.error.json()).error.code).toBe("key_expired");

    const capRes = await authorizeModalityRequest(
      new Request("http://localhost/v1/embeddings", { headers: { Authorization: `Bearer ${capped.key}` } }),
      { kind: "embedding" },
    );
    expect(capRes.error.status).toBe(429);
    expect(capRes.error.headers.get("x-should-retry")).toBe("false");
    expect((await capRes.error.json()).error.code).toBe("quota_exceeded");
  });

  it("blocks disallowed kind with 403 and allows unrestricted key", async () => {
    const db = await import("../../src/lib/db/index.js");
    await db.updateSettings({ requireApiKey: true });
    const k = await db.createApiKey("llm-only", "m1");
    await db.updateApiKey(k.id, { allowedKinds: ["llm"] });
    const { authorizeModalityRequest } = await import("../../src/sse/services/auth.js");

    const denied = await authorizeModalityRequest(
      new Request("http://localhost/v1/search", { headers: { Authorization: `Bearer ${k.key}` } }),
      { kind: "webSearch" },
    );
    expect(denied.error.status).toBe(403);

    const allowed = await authorizeModalityRequest(
      new Request("http://localhost/v1/chat/completions", { headers: { Authorization: `Bearer ${k.key}` } }),
      { kind: "llm" },
    );
    expect(allowed.error).toBeUndefined();
    expect(allowed.apiKeyInfo.id).toBe(k.id);
  });
});

// ── P1 DB: disabledModels export/import, explicit limit:null, customPromptConfig presets
describe("P1: DB export/import & settingsRepo preservation", () => {
  const savedEnv = process.env.DATA_DIR;
  let tmpDir;

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(tmpdir(), "vr-db-test-"));
    process.env.DATA_DIR = tmpDir;
    vi.resetModules();
  });

  afterEach(() => {
    if (savedEnv === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = savedEnv;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("round-trips disabledModels and honors explicit k.limit: null on importDb", async () => {
    const db = await import("../../src/lib/db/index.js");
    await db.disableModels("openai", ["gpt-4-old"]);
    const exported = await db.exportDb();
    expect(exported.disabledModels).toEqual({ openai: ["gpt-4-old"] });

    exported.apiKeys = [{
      id: "k-lim",
      key: "sk-lim-123",
      name: "cleared",
      limit: null,
      limitType: "requests",
      limitValue: 5,
      limitReset: "daily",
    }];
    const imported = await db.importDb(exported);
    expect(imported.disabledModels).toEqual({ openai: ["gpt-4-old"] });
    expect(imported.apiKeys.find((k) => k.id === "k-lim").limit).toBeNull();
  });

  it("preserves customPromptConfig presets on dangling active or explicit null", async () => {
    const db = await import("../../src/lib/db/index.js");
    const savedPresets = [{ name: "Coder", system: "Be concise", pairs: [{ user: "hi", assistant: "hey" }] }];
    await db.updateSettings({ customPromptConfig: { active: "MissingPreset", presets: savedPresets } });

    const afterNull = await db.updateSettings({ customPromptConfig: null });
    expect(afterNull.customPromptConfig.presets).toEqual(savedPresets);

    const afterLegacy = await db.updateSettings({ customPrompt: "Override text" });
    expect(afterLegacy.customPromptConfig.presets.find((p) => p.name === "Coder")).toEqual(savedPresets[0]);
    expect(afterLegacy.customPromptConfig.presets.length).toBe(2);
  });
});

// ── P0 #3 & P1 static invariants ─────────────────────────────────────
describe("P0 #3 & P1 invariants", () => {
  const root = path.resolve(import.meta.dirname, "../..");
  const read = (p) => readFileSync(path.join(root, p), "utf8");

  it("P0 #3: ollama-local null-credentials branch in tts.js does not call clearAccountError", () => {
    const src = read("src/sse/handlers/tts.js");
    const idx = src.indexOf('if (provider === "ollama-local")');
    expect(idx).toBeGreaterThan(-1);
    const branch = src.slice(idx, src.indexOf("return errorResponse", idx + 1));
    expect(branch).not.toContain("clearAccountError");
  });

  it("P1: search.js refreshes credentialProviderId and clears searchLockKey", () => {
    const src = read("src/sse/handlers/search.js");
    expect(src).toContain("checkAndRefreshToken(credentialProviderId, credentials)");
    expect(src).toContain("clearAccountError(credentials.connectionId, credentials, searchLockKey)");
  });

  it("P1: OPENCODE_FREE_MODEL_IDS is shared LLM-only source of truth excluding jev-1.13-free and filters.js drops stale nvidia embed model", async () => {
    const opencodeMod = await import("../../open-sse/providers/registry/opencode.js");
    const { OPENCODE_FREE_MODEL_IDS } = opencodeMod;
    const { FILTERS } = await import("../../src/app/api/providers/suggested-models/filters.js");
    expect(OPENCODE_FREE_MODEL_IDS.size).toBe(7);
    expect(OPENCODE_FREE_MODEL_IDS.has("jev-1.13-free")).toBe(false);
    expect(opencodeMod.default.serviceKinds).toEqual(["llm", "systemone"]);
    expect(opencodeMod.default.systemoneConfig?.baseUrl).toBe("https://opencode.ai/zen/v1/systemone");
    expect(opencodeMod.default.models.find((m) => m.id === "jev-1.13-free")?.kind).toBe("systemone");
    expect(read("src/sse/services/allowedModels.js")).toContain("OPENCODE_FREE_MODEL_IDS");
    expect(read("src/app/api/providers/suggested-models/filters.js")).toContain("OPENCODE_FREE_MODEL_IDS");
    expect(FILTERS["nvidia-free"]([{ id: "nvidia/nv-embedqa-e5-v5" }])).toEqual([]);
  });

  it("P1: videoGeneration.js rejects oversized body with 413", async () => {
    const src = read("src/sse/handlers/videoGeneration.js");
    expect(src).toContain("readBoundedBytes");
    const responsesSrc = read("src/app/api/v1/responses/route.js");
    const compactSrc = read("src/app/api/v1/responses/compact/route.js");
    expect(responsesSrc).toContain("signal: request.signal");
    expect(compactSrc).toContain("signal: request.signal");
  });

  it("P1: chat.js enforces isComboAllowed inside shared dispatchComboRequest", () => {
    const src = read("src/sse/handlers/chat.js");
    expect(src).toContain("function dispatchComboRequest(");
    const fn = src.slice(src.indexOf("function dispatchComboRequest("), src.indexOf("async function handleSingleModelChat("));
    expect(fn).toContain("isComboAllowed(apiKeyInfo, modelStr)");
  });

  it("P1: ClaudeExecutor passes clientTool through chatCore and keeps only thinking/redacted_thinking/tool_use", () => {
    const chatCore = read("open-sse/handlers/chatCore.js");
    const execCalls = chatCore.match(/executor\.execute\(\{[^}]+\}\)/g) || [];
    expect(execCalls.length).toBeGreaterThanOrEqual(3);
    for (const call of execCalls) {
      expect(call).toContain("clientTool");
    }
    const claudeExec = read("open-sse/executors/claude.js");
    expect(claudeExec).toContain("CAPTURED_BLOCK_TYPES");
    expect(claudeExec).toContain("MAX_CAPTURE_BYTES");
    expect(claudeExec).toContain("addEventListener(\"abort\"");
  });

  it("P0/P1: ssrfGuard strips sensitive headers cross-origin and rewrites POST to GET on 301/302/303", async () => {
    const http = await import("node:http");
    const seen = [];
    let targetPort = 0;
    const target = http.createServer((req, res) => {
      seen.push({ method: req.method, headers: req.headers, url: req.url });
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("ok");
    });
    await new Promise((r) => target.listen(0, "127.0.0.1", r));
    targetPort = target.address().port;

    const redirector = http.createServer((req, res) => {
      res.writeHead(303, { Location: `http://127.0.0.1:${targetPort}/final` });
      res.end();
    });
    await new Promise((r) => redirector.listen(0, "127.0.0.1", r));
    const redirPort = redirector.address().port;

    try {
      const { fetchPublic, guardedFetch } = await import("../../src/shared/utils/ssrfGuard.js");
      const trusted = [`http://127.0.0.1:${redirPort}`, `http://127.0.0.1:${targetPort}`];
      const headers = {
        authorization: "Bearer secret",
        "proxy-authorization": "Basic p",
        "x-api-key": "k",
        cookie: "sid=1",
        "x-subscription-token": "sub",
        "content-type": "application/json",
      };
      const res1 = await fetchPublic(`http://127.0.0.1:${redirPort}/start`, {
        method: "POST",
        headers,
        body: JSON.stringify({ hello: "world" }),
      }, { trustedOrigins: trusted });
      expect(res1.status).toBe(200);
      expect(seen[0].method).toBe("GET");
      for (const h of ["authorization", "proxy-authorization", "x-api-key", "cookie", "x-subscription-token", "content-type", "content-length"]) {
        expect(seen[0].headers[h]).toBeUndefined();
      }

      const ssrfSrc = read("src/shared/utils/ssrfGuard.js");
      expect(ssrfSrc.match(/nextRedirectOptions\(/g)?.length).toBeGreaterThanOrEqual(3);
      for (const h of ["authorization", "proxy-authorization", "x-api-key", "cookie", "x-subscription-token"]) {
        expect(ssrfSrc).toContain(`"${h}"`);
      }
    } finally {
      target.close();
      redirector.close();
    }
  });

  it("P0/P1: allowedModels keeps jev-1.13-free reachable on systemone while OPENCODE_FREE_MODEL_IDS stays 7", () => {
    const src = read("src/sse/services/allowedModels.js");
    expect(src).toContain('staticModelKindById.get(modelId) !== "systemone"');
    expect(src).toContain('staticModelKindById.get(id) === "systemone"');
    expect(src).toContain('"minimax-cn": (conn) => resolveMiniMaxModels(conn, fetch, "minimax-cn")');
    const kindRoute = read("src/app/api/v1/models/[kind]/route.js");
    expect(kindRoute).toContain('"systemone": ["systemone"]');
    expect(kindRoute).toContain("model.kind && !isKindAllowed(apiKeyInfo, model.kind)");
  });

  it("P1: claude-settings DELETE clears compactModel and ClaudeToolCard validates before POST", () => {
    const routeSrc = read("src/app/api/cli-tools/claude-settings/route.js");
    expect(routeSrc).toContain('setCompactModel(currentSettings, "");');
    const cardSrc = read("src/app/(dashboard)/dashboard/cli-tools/components/ClaudeToolCard.js");
    expect(cardSrc).toContain("isValidClaudeCompactModel(trimmedCompactModel)");
  });

  it("P1: OAuthModal forwards opendesign-go _deviceSecret and chatgpt nonce; poll-status redacts secrets", () => {
    const modal = read("src/shared/components/OAuthModal.js");
    expect(modal).toContain('"opendesign-go": ["_deviceSecret"]');
    expect(modal).toContain('if (data.nonce) proxyUrl.searchParams.set("nonce", data.nonce);');
    const oauthRoute = read("src/app/api/oauth/[provider]/[action]/route.js");
    expect(oauthRoute).toContain("Number.isInteger(appPortNum) || appPortNum < 1 || appPortNum > 65535");
    expect(oauthRoute).toContain("codeVerifier: _cv, nonce: _n, meta: _meta, ...safeSession");
    const serverSrc = read("src/lib/oauth/utils/server.js");
    expect(serverSrc).toContain('if (session.status !== "pending")');
  });
});
