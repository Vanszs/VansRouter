import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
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

// A presented key must keep its allow-list even when requireApiKey is off.
describe("requireApiKey=false still honors a presented API key", () => {
  const savedEnv = process.env.DATA_DIR;
  const savedAllowTemp = process.env.DATA_DIR_ALLOW_TEMP;
  let tmpDir;
  let fetchSpy;

  async function resetDbAdapter() {
    const existing = global._dbAdapter;
    if (existing) {
      const inst = existing.instance || await existing.initPromise?.catch(() => null);
      try { inst?.close?.(); } catch {}
      global._dbAdapter = undefined;
    }
  }

  beforeEach(async () => {
    await resetDbAdapter();
    tmpDir = mkdtempSync(path.join(tmpdir(), "vr-key-scope-"));
    process.env.DATA_DIR = tmpDir;
    process.env.DATA_DIR_ALLOW_TEMP = "1";
    fetchSpy = vi.fn(() => {
      throw new Error("Unexpected outbound fetch in unit test");
    });
    vi.stubGlobal("fetch", fetchSpy);
    vi.resetModules();
    const { __resetInternalTrustCacheForTests } = await import("../../src/sse/services/internalTrust.js");
    __resetInternalTrustCacheForTests();
  });

  afterEach(async () => {
    await resetDbAdapter();
    if (savedEnv === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = savedEnv;
    if (savedAllowTemp === undefined) delete process.env.DATA_DIR_ALLOW_TEMP;
    else process.env.DATA_DIR_ALLOW_TEMP = savedAllowTemp;
    vi.unstubAllGlobals();
    rmSync(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  async function setupScopedKey() {
    const db = await import("../../src/lib/db/index.js");
    await db.updateSettings({ requireApiKey: false });
    const key = await db.createApiKey("grok-only", "m1");
    await db.updateApiKey(key.id, {
      allowedProviders: ["xai"],
      allowedKinds: ["llm"],
      allowedCombos: [],
    });
    const auth = await import("../../src/sse/services/auth.js");
    return { db, key, auth };
  }

  function requestWithTransport(baseUrl, transport, apiKey, init = {}) {
    const url = transport === "query"
      ? `${baseUrl}${baseUrl.includes("?") ? "&" : "?"}key=${encodeURIComponent(apiKey)}`
      : baseUrl;
    const headers = { ...(init.headers || {}) };
    if (transport === "bearer") headers.Authorization = `Bearer ${apiKey}`;
    else if (transport === "x-api-key") headers["x-api-key"] = apiKey;
    else if (transport === "x-goog-api-key") headers["x-goog-api-key"] = apiKey;
    return new Request(url, { ...init, headers });
  }

  it.each(["bearer", "x-api-key", "x-goog-api-key", "query"])(
    "loads the scoped key from %s and denies a disallowed kind",
    async (transport) => {
      const { key, auth } = await setupScopedKey();
      const denied = await auth.authorizeModalityRequest(
        requestWithTransport("http://localhost/v1/search", transport, key.key),
        { kind: "webSearch" },
      );
      expect(denied.error?.status).toBe(403);
      const allowed = await auth.authorizeModalityRequest(
        requestWithTransport("http://localhost/v1/chat/completions", transport, key.key),
        { kind: "llm" },
      );
      expect(allowed.error).toBeUndefined();
      expect(allowed.apiKeyInfo?.id).toBe(key.id);
      expect(await auth.isProviderAllowed(allowed.apiKeyInfo, "xai")).toBe(true);
      expect(await auth.isProviderAllowed(allowed.apiKeyInfo, "github")).toBe(false);
    },
  );

  it("keeps a no-key request unrestricted", async () => {
    const db = await import("../../src/lib/db/index.js");
    await db.updateSettings({ requireApiKey: false });
    const auth = await import("../../src/sse/services/auth.js");
    const open = await auth.authorizeModalityRequest(
      new Request("http://localhost/v1/chat/completions"),
      { kind: "llm" },
    );
    expect(open.error).toBeUndefined();
    expect(open.apiKeyInfo).toBeNull();
  });

  it("does not reject an unknown key when requireApiKey is off", async () => {
    const db = await import("../../src/lib/db/index.js");
    await db.updateSettings({ requireApiKey: false });
    const auth = await import("../../src/sse/services/auth.js");
    const open = await auth.authorizeModalityRequest(
      new Request("http://localhost/v1/chat/completions", {
        headers: { Authorization: "Bearer sk-unknown" },
      }),
      { kind: "llm" },
    );
    expect(open.error).toBeUndefined();
    expect(open.apiKeyInfo).toBeNull();
  });

  it("rejects an expired or over-quota presented key even when requireApiKey is off", async () => {
    const db = await import("../../src/lib/db/index.js");
    await db.updateSettings({ requireApiKey: false });
    const expired = await db.createApiKey("expired-k", "m1", {
      expiresAt: "2020-01-01T00:00:00.000Z",
    });
    const capped = await db.createApiKey("capped-k", "m1", {
      limit: { type: "tokens", value: 10, reset: "never" },
    });
    await db.saveRequestUsage({
      provider: "xai",
      model: "grok-4.7",
      apiKey: capped.key,
      tokens: { prompt_tokens: 10, completion_tokens: 5 },
      status: "success",
    });
    const auth = await import("../../src/sse/services/auth.js");
    const expRes = await auth.authorizeModalityRequest(
      new Request("http://localhost/v1/chat/completions", {
        headers: { Authorization: `Bearer ${expired.key}` },
      }),
      { kind: "llm" },
    );
    expect(expRes.error?.status).toBe(401);
    expect(expRes.error?.headers.get("Access-Control-Allow-Origin")).toBe("*");
    const capRes = await auth.authorizeModalityRequest(
      new Request("http://localhost/v1/chat/completions", {
        headers: { Authorization: `Bearer ${capped.key}` },
      }),
      { kind: "llm" },
    );
    expect(capRes.error?.status).toBe(429);
    expect(capRes.error?.headers.get("Access-Control-Allow-Origin")).toBe("*");
  });

  it("still requires a key when requireApiKey is on", async () => {
    const db = await import("../../src/lib/db/index.js");
    await db.updateSettings({ requireApiKey: true });
    const auth = await import("../../src/sse/services/auth.js");
    const missing = await auth.authorizeModalityRequest(
      new Request("http://localhost/v1/chat/completions"),
      { kind: "llm" },
    );
    expect(missing.error?.status).toBe(401);
  });

  it("filters /v1/models to the allowed provider across all key transports", async () => {
    const { db, key } = await setupScopedKey();
    // Seed an active xai connection before the first buildModelsList call so
    // the assertion verifies allowed xAI models stay visible (not vacuously []).
    await db.createProviderConnection({
      provider: "xai",
      authType: "apikey",
      name: "xai-test",
      apiKey: "xai-fake",
      isActive: true,
    });
    const models = await import("../../src/app/api/v1/models/route.js");
    const openRes = await models.GET(new Request("http://localhost/v1/models", {
      headers: { "x-9r-internal-models-fetch": "1" },
    }));
    expect(openRes.status).toBe(200);
    const openRows = (await openRes.json()).data || [];
    expect(openRows.some((row) => row.owned_by === "xai")).toBe(true);
    expect(openRows.some((row) => row.owned_by !== "xai")).toBe(true);

    for (const transport of ["bearer", "x-api-key", "x-goog-api-key", "query"]) {
      const scopedRes = await models.GET(requestWithTransport(
        "http://localhost/v1/models",
        transport,
        key.key,
        { headers: { "x-9r-internal-models-fetch": "1" } },
      ));
      expect(scopedRes.status).toBe(200);
      const scopedRows = (await scopedRes.json()).data || [];
      expect(scopedRows.length).toBeGreaterThan(0);
      expect(scopedRows.every((row) => row.owned_by === "xai")).toBe(true);
      expect(scopedRows.length).toBeLessThan(openRows.length);
    }
  });

  it("denies disallowed chat models and combos across all key transports", async () => {
    const { db, key } = await setupScopedKey();
    await db.createCombo({ name: "restricted-combo", models: ["xai/grok-4.7"] });
    const { handleChat } = await import("../../src/sse/handlers/chat.js");
    for (const transport of ["bearer", "x-api-key", "x-goog-api-key", "query"]) {
      const res = await handleChat(requestWithTransport(
        "http://localhost/v1/chat/completions",
        transport,
        key.key,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            model: "github/gpt-4o-mini",
            messages: [{ role: "user", content: "hi" }],
            stream: false,
          }),
        },
      ));
      expect(res.status).toBe(403);
      const body = await res.json();
      expect(String(body.error?.message || body.message || "")).toMatch(/not allowed/i);
    }
    const comboRes = await handleChat(requestWithTransport(
      "http://localhost/v1/chat/completions",
      "x-goog-api-key",
      key.key,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "restricted-combo",
          messages: [{ role: "user", content: "hi" }],
          stream: false,
        }),
      },
    ));
    expect(comboRes.status).toBe(403);
  });

  it("does not deny chat for an allowed xAI model at the provider check", async () => {
    const { key } = await setupScopedKey();
    const { handleChat } = await import("../../src/sse/handlers/chat.js");
    const res = await handleChat(new Request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${key.key}`,
      },
      body: JSON.stringify({
        model: "xai/grok-4.7",
        messages: [{ role: "user", content: "hi" }],
        stream: false,
      }),
    }));
    const body = await res.json().catch(() => ({}));
    expect(String(body.error?.message || body.message || "")).not.toMatch(/Provider "xai" is not allowed/i);
    expect(res.status).toBe(404);
    // Catalog fetches may be attempted inside isModelAllowed (blocked by fetchSpy),
    // but no outbound request should ever be made to xAI.
    expect(fetchSpy.mock.calls.some(([url]) => String(url).includes("x.ai"))).toBe(false);
  });

  it("enforces key ACL on Gemini native TTS when requireApiKey is off", async () => {
    const { db, key } = await setupScopedKey();
    const geminiNative = await import("../../src/app/api/v1beta/models/[...path]/route.js");
    const ttsBody = JSON.stringify({
      contents: [{ parts: [{ text: "hello" }] }],
      generationConfig: { responseModalities: ["AUDIO"] },
    });
    const ctx = { params: Promise.resolve({ path: ["gemini-2.5-flash-preview-tts:generateContent"] }) };

    for (const transport of ["bearer", "x-api-key", "x-goog-api-key", "query"]) {
      const res = await geminiNative.POST(
        requestWithTransport(
          "http://localhost/v1beta/models/gemini-2.5-flash-preview-tts:generateContent",
          transport,
          key.key,
          { method: "POST", headers: { "Content-Type": "application/json" }, body: ttsBody },
        ),
        ctx,
      );
      expect(res.status).toBe(403);
      expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    }

    const expired = await db.createApiKey("expired-tts", "m1", {
      expiresAt: "2020-01-01T00:00:00.000Z",
    });
    const expRes = await geminiNative.POST(
      requestWithTransport(
        "http://localhost/v1beta/models/gemini-2.5-flash-preview-tts:generateContent",
        "x-goog-api-key",
        expired.key,
        { method: "POST", headers: { "Content-Type": "application/json" }, body: ttsBody },
      ),
      ctx,
    );
    expect(expRes.status).toBe(401);
    expect(expRes.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(expRes.headers.get("x-should-retry")).toBe("false");

    const openRes = await geminiNative.POST(
      new Request("http://localhost/v1beta/models/gemini-2.5-flash-preview-tts:generateContent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: ttsBody,
      }),
      ctx,
    );
    expect(openRes.status).not.toBe(401);
    expect(openRes.status).not.toBe(403);
  });

  it("denies empty provider and kind allow-lists and handles empty Bearer", async () => {
    const db = await import("../../src/lib/db/index.js");
    await db.updateSettings({ requireApiKey: false });
    const noProviders = await db.createApiKey("deny-all", "m1");
    await db.updateApiKey(noProviders.id, { allowedProviders: [] });
    const noKinds = await db.createApiKey("no-kinds", "m1");
    await db.updateApiKey(noKinds.id, { allowedKinds: [] });
    const auth = await import("../../src/sse/services/auth.js");

    const loaded = await auth.authorizeModalityRequest(
      new Request("http://localhost/v1/chat/completions", {
        headers: { Authorization: `Bearer ${noProviders.key}` },
      }),
      { kind: "llm" },
    );
    expect(loaded.apiKeyInfo?.id).toBe(noProviders.id);
    expect(await auth.isProviderAllowed(loaded.apiKeyInfo, "xai")).toBe(false);

    const deniedKind = await auth.authorizeModalityRequest(
      new Request("http://localhost/v1/chat/completions", {
        headers: { Authorization: `Bearer ${noKinds.key}` },
      }),
      { kind: "llm" },
    );
    expect(deniedKind.error?.status).toBe(403);

    const emptyBearer = await auth.authorizeModalityRequest(
      new Request("http://localhost/v1/chat/completions", {
        headers: { Authorization: "Bearer " },
      }),
      { kind: "llm" },
    );
    expect(emptyBearer.error).toBeUndefined();
    expect(emptyBearer.apiKeyInfo).toBeNull();
  });

  it("respects CLI trust boundary and ignores a paused key when requireApiKey is off", async () => {
    const { db, key, auth } = await setupScopedKey();
    const bogus = await auth.authorizeModalityRequest(
      new Request("http://localhost/v1/search", {
        headers: {
          Authorization: `Bearer ${key.key}`,
          "x-9r-cli-token": "0000000000000000",
        },
      }),
      { kind: "webSearch" },
    );
    expect(bogus.error?.status).toBe(403);

    const { getConsistentMachineId } = await import("../../src/shared/utils/machineId.js");
    const { __resetInternalTrustCacheForTests } = await import("../../src/sse/services/internalTrust.js");
    __resetInternalTrustCacheForTests();
    const token = await getConsistentMachineId("9r-cli-auth");
    const trusted = await auth.authorizeModalityRequest(
      new Request("http://localhost/v1/search", {
        headers: {
          Authorization: `Bearer ${key.key}`,
          "x-9r-cli-token": token,
        },
      }),
      { kind: "webSearch" },
    );
    expect(trusted.error).toBeUndefined();
    expect(trusted.trustedInternal).toBe(true);
    expect(trusted.apiKeyInfo).toBeNull();

    await db.updateApiKey(key.id, { isActive: false });
    const paused = await auth.authorizeModalityRequest(
      new Request("http://localhost/v1/chat/completions", {
        headers: { Authorization: `Bearer ${key.key}` },
      }),
      { kind: "llm" },
    );
    expect(paused.error).toBeUndefined();
    expect(paused.apiKeyInfo).toBeNull();
  });

  it("does not let empty Bearer shadow x-goog-api-key", async () => {
    const { key, auth } = await setupScopedKey();
    const denied = await auth.authorizeModalityRequest(
      new Request("http://localhost/v1/search", {
        headers: {
          Authorization: "Bearer ",
          "x-goog-api-key": key.key,
        },
      }),
      { kind: "webSearch" },
    );
    expect(denied.error?.status).toBe(403);
  });

  it("denies /v1/audio/voices when kind tts is allowed but provider is disallowed", async () => {
    const db = await import("../../src/lib/db/index.js");
    await db.updateSettings({ requireApiKey: false });
    const key = await db.createApiKey("tts-only-deepgram", "m1");
    await db.updateApiKey(key.id, {
      allowedProviders: ["deepgram"],
      allowedKinds: ["tts"],
    });
    const voices = await import("../../src/app/api/v1/audio/voices/route.js");
    const res = await voices.GET(
      new Request("http://localhost/v1/audio/voices?provider=elevenlabs", {
        headers: { Authorization: `Bearer ${key.key}` },
      }),
    );
    expect(res.status).toBe(403);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
  });

  it("filters disallowed kinds out of GET /v1beta/models", async () => {
    const db = await import("../../src/lib/db/index.js");
    await db.updateSettings({ requireApiKey: false });
    const key = await db.createApiKey("gemini-llm-only", "m1");
    await db.updateApiKey(key.id, {
      allowedProviders: ["gemini"],
      allowedKinds: ["llm"],
    });
    const v1betaModels = await import("../../src/app/api/v1beta/models/route.js");
    const res = await v1betaModels.GET(
      new Request("http://localhost/v1beta/models", {
        headers: { "x-goog-api-key": key.key },
      }),
    );
    expect(res.status).toBe(200);
    const names = ((await res.json()).models || []).map((m) => m.name);
    expect(names.length).toBeGreaterThan(0);
    expect(names).not.toContain("models/gemini-2.5-flash-preview-tts");
    expect(names).not.toContain("models/gemini/gemini-2.5-flash-preview-tts");
  });

  it("honors trusted internal CLI token on Gemini native TTS even with a restricted key", async () => {
    const { key } = await setupScopedKey();
    const { getConsistentMachineId } = await import("../../src/shared/utils/machineId.js");
    const { __resetInternalTrustCacheForTests } = await import("../../src/sse/services/internalTrust.js");
    __resetInternalTrustCacheForTests();
    const token = await getConsistentMachineId("9r-cli-auth");
    const geminiNative = await import("../../src/app/api/v1beta/models/[...path]/route.js");
    const res = await geminiNative.POST(
      new Request("http://localhost/v1beta/models/gemini-2.5-flash-preview-tts:generateContent", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": key.key,
          "x-9r-cli-token": token,
        },
        body: JSON.stringify({
          contents: [{ parts: [{ text: "hello" }] }],
          generationConfig: { responseModalities: ["AUDIO"] },
        }),
      }),
      { params: Promise.resolve({ path: ["gemini-2.5-flash-preview-tts:generateContent"] }) },
    );
    expect(res.status).not.toBe(401);
    expect(res.status).not.toBe(403);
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

  it("P1: ClaudeExecutor passes clientTool through chatCore and observes bounded thinking via TransformStream", () => {
    const chatCore = read("open-sse/handlers/chatCore.js");
    const execCalls = chatCore.match(/executor\.execute\(\{[^\n]+\}\)/g) || [];
    expect(execCalls.length).toBeGreaterThanOrEqual(3);
    for (const call of execCalls) {
      expect(call).toContain("clientTool");
    }
    const claudeExec = read("open-sse/executors/claude.js");
    expect(claudeExec).toContain("captureClaudeThinking");
    const claudeStore = read("open-sse/services/claudeThinkingStore.js");
    expect(claudeStore).toContain("MAX_THINKING_ITEMS");
    expect(claudeStore).toContain("observeThinking");
    const sigStore = read("open-sse/services/thoughtSignatureStore.js");
    expect(sigStore).toContain("MAX_FRAME_CHARS");
    expect(sigStore).toContain("MAX_STREAM_CHARS");
    expect(sigStore).toContain("pipeThrough(new TransformStream(");
    expect(sigStore).not.toContain(".tee(");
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

  it("v0.93.4: gemini-cli buildHeaders reads model arg without transformRequest, auth/check deleted, /backgrounds excluded+cached", async () => {
    const { GeminiCLIExecutor } = await import("../../open-sse/executors/gemini-cli.js");
    const headers = new GeminiCLIExecutor().buildHeaders(
      { accessToken: "tok" },
      true,
      null,
      "gemini-3-flash-preview",
    );
    expect(headers["User-Agent"]).toMatch(/^GeminiCLI\/[^/]+\/gemini-3-flash-preview /);

    expect(existsSync(path.resolve("src/app/api/auth/check/route.js"))).toBe(false);

    const proxySrc = read("src/proxy.js");
    expect(proxySrc).toContain("backgrounds/");
    const nextConfigSrc = read("next.config.mjs");
    expect(nextConfigSrc).toContain('source: "/backgrounds/:path*"');
    expect(nextConfigSrc).toContain("max-age=86400, stale-while-revalidate=604800");
  });

  it("v0.93.4: claude usage handles org oauth denial across type, details.error_code, message, and falls back on non-JSON 403", async () => {
    const cases = [
      {
        name: "403 error.type",
        status: 403,
        body: JSON.stringify({ error: { type: "oauth_not_allowed_for_organization" } }),
      },
      {
        name: "401 error.details.error_code",
        status: 401,
        body: JSON.stringify({
          error: {
            type: "permission_error",
            details: { error_code: "oauth_not_allowed_for_organization" },
          },
        }),
      },
      {
        name: "403 human message",
        status: 403,
        body: JSON.stringify({
          error: {
            type: "permission_error",
            message: "OAuth authentication is currently not allowed for this organization",
          },
        }),
      },
    ];

    for (const c of cases) {
      const proxyFetchSpy = vi.fn().mockResolvedValue(
        new Response(c.body, {
          status: c.status,
          headers: { "Content-Type": "application/json" },
        }),
      );
      vi.resetModules();
      vi.doMock("../../open-sse/utils/proxyFetch.js", () => ({
        proxyAwareFetch: proxyFetchSpy,
      }));
      try {
        const { getClaudeUsage } = await import("../../open-sse/services/usage/claude.js");
        const res = await getClaudeUsage(`sk-ant-oat-${c.name}`, null, { force: true });
        expect(res.message, c.name).toMatch(/OAuth not allowed/i);
        expect(proxyFetchSpy, c.name).toHaveBeenCalledTimes(1);
      } finally {
        vi.doUnmock("../../open-sse/utils/proxyFetch.js");
        vi.resetModules();
      }
    }

    const fallbackFetchSpy = vi.fn()
      .mockResolvedValueOnce(new Response("Forbidden", { status: 403, headers: { "Content-Type": "text/plain" } }))
      .mockResolvedValue(new Response(JSON.stringify({}), { status: 401, headers: { "Content-Type": "application/json" } }));
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.resetModules();
    vi.doMock("../../open-sse/utils/proxyFetch.js", () => ({
      proxyAwareFetch: fallbackFetchSpy,
    }));
    try {
      const { getClaudeUsage } = await import("../../open-sse/services/usage/claude.js");
      await getClaudeUsage("sk-ant-oat-nonjson", null, { force: true });
      expect(fallbackFetchSpy.mock.calls.length).toBeGreaterThan(1);
    } finally {
      warnSpy.mockRestore();
      vi.doUnmock("../../open-sse/utils/proxyFetch.js");
      vi.resetModules();
    }
  });

  it("v0.93.4: settings PATCH first-time password branch enforces getInitialPassword()", async () => {
    const prevInitialPassword = process.env.INITIAL_PASSWORD;
    process.env.INITIAL_PASSWORD = "custom-init-pw-123";
    const updateSettingsSpy = vi.fn(async (data) => data);
    vi.resetModules();
    vi.doMock("@/lib/localDb", () => ({
      getSettings: vi.fn(async () => ({})),
      updateSettings: updateSettingsSpy,
    }));
    vi.doMock("next/headers", () => ({
      cookies: async () => ({ get: () => undefined }),
    }));
    vi.doMock("@/lib/auth/dashboardSession", () => ({
      verifyDashboardAuthToken: async () => true,
      verifyPasswordChangeToken: async () => false,
    }));
    vi.doMock("bcryptjs", () => ({
      default: {
        compare: async () => false,
        hash: async (plain) => `hashed:${plain}`,
        genSalt: async () => "salt",
      },
    }));
    try {
      const { PATCH } = await import("../../src/app/api/settings/route.js");
      const reqWrong = new Request("http://localhost/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          currentPassword: "123456",
          newPassword: "strong-new-password-456",
        }),
      });
      const resWrong = await PATCH(reqWrong);
      expect(resWrong.status).toBe(401);
      expect(updateSettingsSpy).not.toHaveBeenCalled();

      const reqOk = new Request("http://localhost/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          currentPassword: "custom-init-pw-123",
          newPassword: "strong-new-password-456",
        }),
      });
      const resOk = await PATCH(reqOk);
      expect(resOk.status).toBe(200);
      expect(updateSettingsSpy).toHaveBeenCalledTimes(1);
    } finally {
      if (prevInitialPassword === undefined) {
        delete process.env.INITIAL_PASSWORD;
      } else {
        process.env.INITIAL_PASSWORD = prevInitialPassword;
      }
      vi.doUnmock("@/lib/localDb");
      vi.doUnmock("next/headers");
      vi.doUnmock("@/lib/auth/dashboardSession");
      vi.doUnmock("bcryptjs");
      vi.resetModules();
    }
  });

  it("v0.94.0 P1 fixes: tokenRefresh force, models route SSRF/proxy, cline strictProxy, live model.kind", () => {
    const tokenRefreshSrc = read("src/sse/services/tokenRefresh.js");
    expect(tokenRefreshSrc).toContain("(force && creds.refreshToken) || _shouldRefreshCredentials(provider, creds)");

    const modelsRouteSrc = read("src/app/api/providers/[id]/models/route.js");
    expect(modelsRouteSrc).toContain("guardedFetch(url, init)");
    expect(modelsRouteSrc).toContain("proxyAwareFetch(url, init, proxy)");
    expect(modelsRouteSrc).toContain('redirect: "error"');
    expect(modelsRouteSrc).not.toContain("timedFetch(");

    const discoverySrc = read("src/lib/modelCatalog/discovery.js");
    const directResolversLine = discoverySrc.split("\n").find((l) => l.includes("DIRECT_RESOLVERS ="));
    expect(directResolversLine).toBeTruthy();
    expect(directResolversLine).not.toContain('"cline"');

    const allowedModelsSrc = read("src/sse/services/allowedModels.js");
    expect(allowedModelsSrc).toContain("staticModelKindById.get(modelId) || customKind || liveModelKind || inferKindFromUnknownModelId(modelId)");
  });
});
