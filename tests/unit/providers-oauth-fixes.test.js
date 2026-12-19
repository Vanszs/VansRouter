import fs from "node:fs";
import path from "node:path";
import { describe, it, expect, vi, afterEach } from "vitest";
import { DEVICE_CODE_OAUTH_PROVIDERS } from "@/shared/constants/oauthProviders.js";

const mockProxyAwareFetch = vi.hoisted(() => vi.fn());
vi.mock("open-sse/utils/proxyFetch.js", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    proxyAwareFetch: (...args) => mockProxyAwareFetch(...args),
  };
});
import { getProvider, getProviderNames } from "@/lib/oauth/providers";
import googleAiPlan from "@/lib/oauth/providers/google-ai-plan.js";
import { createCallbackProxy, CALLBACK_PROXIES } from "@/lib/oauth/utils/server.js";
import { getProviderIconSrc } from "@/shared/utils/providerIcon.js";
import { MODEL_CAPABILITIES, getCapabilitiesForModel } from "open-sse/providers/capabilities.js";
import { OAUTH_TEST_CONFIG } from "@/app/api/providers/[id]/test/oauthTestConfig.js";
import { probeRegistryProvider } from "@/app/api/providers/[id]/test/testUtils.js";
import { getUsageForProvider } from "open-sse/services/usage.js";
import { getAccessToken, refreshTokenByProvider } from "open-sse/services/tokenRefresh.js";

const originalFetch = global.fetch;

afterEach(() => {
  global.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe("P0 #4: google-ai-plan has no cross-user reconsent state leak", () => {
  it("does not leak prompt=consent or login_hint across attempts", async () => {
    const config = googleAiPlan.config;

    // Attempt A fails without refresh_token (previously poisoned module global)
    const origFetch = global.fetch;
    global.fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      access_token: "at",
      id_token: `${Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url")}.${Buffer.from(JSON.stringify({
        iss: "https://accounts.google.com",
        aud: config.clientId,
        exp: Math.floor(Date.now() / 1000) + 3600,
        sub: "user-a",
        email: "alice@example.com",
      })).toString("base64url")}.sig`,
    }), { status: 200, headers: { "Content-Type": "application/json" } }));

    await expect(googleAiPlan.exchangeToken(config, "code-a", "http://localhost/cb", "verifier-a", "state-a"))
      .rejects.toThrow();
    global.fetch = origFetch;

    // Attempt B without meta must NOT inherit Alice's prompt=consent or login_hint
    const urlB = new URL(googleAiPlan.buildAuthUrl(config, "http://localhost/cb", "state-b", "chal-b"));
    expect(urlB.searchParams.get("prompt")).toBeNull();
    expect(urlB.searchParams.get("login_hint")).toBeNull();

    // Explicit per-attempt meta still works
    const urlC = new URL(googleAiPlan.buildAuthUrl(config, "http://localhost/cb", "state-c", "chal-c", {
      forceConsent: true,
      loginHint: "bob@example.com",
    }));
    expect(urlC.searchParams.get("prompt")).toBe("consent");
    expect(urlC.searchParams.get("login_hint")).toBe("bob@example.com");
  });
});

describe("P0 #5 + P0 #9: DEVICE_CODE_OAUTH_PROVIDERS parity & registry-derived PKCE", () => {
  it("matches every device_code provider in the live OAuth registry", () => {
    const registryDeviceProviders = getProviderNames()
      .filter((id) => getProvider(id).flowType === "device_code")
      .sort();
    const uiDeviceProviders = [...new Set(
      DEVICE_CODE_OAUTH_PROVIDERS.filter((id) => id !== "kimi-coding")
    )].sort();

    expect(uiDeviceProviders).toEqual(registryDeviceProviders);
    expect(DEVICE_CODE_OAUTH_PROVIDERS).toEqual(
      expect.arrayContaining(["opencode-go", "opencode-zen", "opendesign-go"])
    );
  });

  it("marks PKCE requirements accurately on registry entries", () => {
    expect(getProvider("qwen").pkce).toBe(true);
    expect(getProvider("minimax-code").pkce).toBe(true);
    expect(getProvider("minimax-code-global").pkce).toBe(true);
    expect(getProvider("qoder").pkce).toBe("self");

    expect(getProvider("grok-cli").pkce).toBeFalsy();
    expect(getProvider("muse").pkce).toBeFalsy();
    expect(getProvider("freebuff").pkce).toBeFalsy();
    expect(getProvider("clinepass").flowType).toBe("authorization_code");
    expect(getProvider("cline").flowType).toBe("authorization_code");
  });

  it("route derives PKCE from getProvider instead of drifting hardcoded arrays", () => {
    const routeSrc = fs.readFileSync("src/app/api/oauth/[provider]/[action]/route.js", "utf8");
    expect(routeSrc).not.toContain("noPkceDeviceProviders");
    expect(routeSrc).not.toContain("noPkceExchangeProviders");
    expect(routeSrc).not.toContain("noPkceProviders");
    expect(routeSrc).toContain("CALLBACK_PROXIES[provider]");
  });
});

describe("P0 #6: createCallbackProxy TTL eviction & chatgpt wiring", () => {
  it("registers codex, xai, and chatgpt (port 1456) proxies", () => {
    expect(CALLBACK_PROXIES.codex.port).toBe(1455);
    expect(CALLBACK_PROXIES.xai.port).toBe(56121);
    expect(CALLBACK_PROXIES.chatgpt.port).toBe(1456);
  });

  it("evicts expired pendingExchanges entries automatically", async () => {
    const proxy = createCallbackProxy({ provider: "test-evict", port: 0, sessionTtlMs: 25 });
    expect(proxy.registerSession({
      state: "s1",
      codeVerifier: "v1",
      redirectUri: "http://127.0.0.1:1456/auth/callback",
      meta: { nonce: "n1" },
    })).toBe(true);
    expect(proxy.getSessionStatus("s1")?.meta?.nonce).toBe("n1");

    await new Promise((r) => setTimeout(r, 40));
    expect(proxy.getSessionStatus("s1")).toBeNull();
  });
});

describe("P0 #7 + P1: probeRegistryProvider & OAUTH_TEST_CONFIG coverage", () => {
  it("covers all 8 previously missing OAuth/dual-auth providers in OAUTH_TEST_CONFIG", () => {
    for (const id of ["chatgpt", "opendesign-go", "glm", "zcode", "qwen", "freebuff", "zed", "clinepass"]) {
      expect(OAUTH_TEST_CONFIG[id], `missing OAUTH_TEST_CONFIG.${id}`).toBeDefined();
    }
    expect(OAUTH_TEST_CONFIG.qwen.buildUrl(null, { providerSpecificData: { resourceUrl: "custom.example.com" } }))
      .toBe("https://custom.example.com/v1/models");
    expect(OAUTH_TEST_CONFIG.zed.buildHeaders("tok-1", { providerSpecificData: { userId: "u-9" } }).Authorization)
      .toBe("u-9 tok-1");
  });

  it("probeRegistryProvider probes registry validateUrl and falls back on non-401/403", async () => {
    const calls = [];
    const fetchOk = vi.fn(async (url, opts) => {
      calls.push({ url, opts });
      return new Response("{}", { status: 200 });
    });
    const resOk = await probeRegistryProvider("deeprelay", "sk-test", { fetchFn: fetchOk });
    expect(resOk).toEqual({ valid: true, error: null });
    expect(calls[0].url).toContain("deeprelay");

    const fetch401 = vi.fn(async () => new Response("{}", { status: 401 }));
    const res401 = await probeRegistryProvider("deeprelay", "bad-key", { fetchFn: fetch401 });
    expect(res401).toEqual({ valid: false, error: "Invalid API key" });

    expect(await probeRegistryProvider("totally-nonexistent-provider", "k", { fetchFn: fetchOk })).toBeNull();
  });
});

describe("P0 #8: MODEL_CAPABILITIES has zero duplicate keys and preserves authoritative specs", () => {
  it("contains zero duplicate top-level keys in source", () => {
    const lines = fs.readFileSync("open-sse/providers/capabilities.js", "utf8").split(/\r?\n/);
    let inCap = false;
    let depth = 0;
    const seen = new Set();
    const dupes = [];
    for (const line of lines) {
      if (line.includes("export const MODEL_CAPABILITIES = {")) {
        inCap = true;
        depth = 1;
        continue;
      }
      if (!inCap) continue;
      if (depth === 1) {
        const m = line.match(/^\s*(?:"([^"]+)"|'([^']+)'|([a-zA-Z0-9_]+))\s*:/);
        if (m) {
          const key = m[1] || m[2] || m[3];
          if (seen.has(key)) dupes.push(key);
          seen.add(key);
        }
      }
      depth += (line.match(/\{/g) || []).length - (line.match(/\}/g) || []).length;
      if (depth === 0) break;
    }
    expect(dupes).toEqual([]);
  });

  it("keeps authoritative specs for glm-5.3-flash-free and nemotron-3.5-super-vl-free", () => {
    const glm = getCapabilitiesForModel("opencode", "glm-5.3-flash-free");
    expect(glm.contextWindow).toBe(1000000);
    expect(glm.maxOutput).toBe(128000);
    expect(MODEL_CAPABILITIES["nemotron-3.5-super-vl-free"].vision).toBe(true);
    expect(MODEL_CAPABILITIES["claude-opus-5.5"].pdf).toBe(true);
    expect(MODEL_CAPABILITIES["claude-opus-5.5"].thinkingCanDisable).toBe(false);
    expect(MODEL_CAPABILITIES["claude-opus-5.5"].forcedToolChoice).toBe(false);
  });
});

describe("P0 #10: providerIcon PNG_PROVIDERS and ICON_ALIASES coverage", () => {
  it("lists every .png-only icon file in public/providers/ inside PNG_PROVIDERS", () => {
    const dir = path.resolve("public/providers");
    const files = fs.readdirSync(dir);
    const webps = new Set(files.filter((f) => f.endsWith(".webp")).map((f) => f.slice(0, -5)));
    const pngOnly = files
      .filter((f) => f.endsWith(".png"))
      .map((f) => f.slice(0, -4))
      .filter((id) => !webps.has(id));

    const missing = pngOnly.filter((id) => !getProviderIconSrc(id)?.endsWith(".png"));
    expect(missing).toEqual([]);
    expect(getProviderIconSrc("chatgpt")).toBe("/providers/openai.webp");
    expect(getProviderIconSrc("opencode-zen")).toBe("/providers/opencode.webp");
  });
});

describe("P1: opencode registry, qoder-cn usage, vertex SA refresh, authQuery encoding", () => {
  it("opencode registry has zero duplicate top-level keys", () => {
    const lines = fs.readFileSync("open-sse/providers/registry/opencode.js", "utf8").split(/\r?\n/);
    let inDefault = false;
    let depth = 0;
    const seen = new Set();
    const dupes = [];
    for (const line of lines) {
      if (line.startsWith("export default {")) {
        inDefault = true;
        depth = 1;
        continue;
      }
      if (!inDefault) continue;
      if (depth === 1) {
        const m = line.match(/^\s*([a-zA-Z0-9_]+)\s*:/);
        if (m) {
          if (seen.has(m[1])) dupes.push(m[1]);
          seen.add(m[1]);
        }
      }
      depth += (line.match(/\{/g) || []).length - (line.match(/\}/g) || []).length;
      if (depth === 0) break;
    }
    expect(dupes).toEqual([]);
  });

  it("getUsageForProvider dispatches qoder-cn to the CN quota host", async () => {
    const seenUrls = [];
    mockProxyAwareFetch.mockReset().mockImplementation(async (url) => {
      seenUrls.push(String(url));
      return new Response(JSON.stringify({ userQuota: { used: 1, total: 10 } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const result = await getUsageForProvider({
      provider: "qoder-cn",
      accessToken: "dt-cn-token",
    });
    expect(seenUrls.some((u) => u.includes("openapi.qoder.com.cn"))).toBe(true);
    expect(result.message || "").not.toContain("Usage API not implemented");
  });

  it("tokenRefresh invokes vertex SA refresh without refreshToken", async () => {
    // Generate a real ephemeral RSA keypair in PKCS8 PEM format so signJWT succeeds offline.
    const { generateKeyPairSync } = await import("node:crypto");
    const { privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    global.fetch = vi.fn(async () => new Response(JSON.stringify({
      access_token: "ya29.vertex-minted",
      expires_in: 3600,
    }), { status: 200, headers: { "Content-Type": "application/json" } }));

    const saKey = JSON.stringify({
      type: "service_account",
      client_email: "sa-test@example.iam.gserviceaccount.com",
      private_key: privateKey,
      project_id: "test-project",
    });
    const r1 = await refreshTokenByProvider("vertex", { apiKey: saKey }, null);
    expect(r1?.accessToken).toBe("ya29.vertex-minted");

    const r2 = await getAccessToken("vertex-partner", { apiKey: saKey }, null);
    expect(r2?.accessToken).toBe("ya29.vertex-minted");
  });

  it("models route encodes authQuery and preserves existing query strings", () => {
    const src = fs.readFileSync("src/app/api/providers/[id]/models/route.js", "utf8");
    expect(src).toContain('url.includes("?") ? "&" : "?"');
    expect(src).toContain("encodeURIComponent(token)");
    expect(src).toContain("clinepass:");
    expect(src).toContain("zed:");
  });

  it("probeRegistryProvider rejects blank/public opencode-zen keys and handles agentrouter", async () => {
    const fetchFn = vi.fn(async () => new Response("{}", { status: 200 }));
    expect(await probeRegistryProvider("opencode-zen", "public", { fetchFn })).toEqual({ valid: false, error: "Invalid API key" });
    expect(await probeRegistryProvider("opencode-zen", "   ", { fetchFn })).toEqual({ valid: false, error: "Invalid API key" });
    expect(fetchFn).not.toHaveBeenCalled();

    const fetch401 = vi.fn(async () => new Response("{}", { status: 401 }));
    expect(await probeRegistryProvider("agentrouter", "sk-bad", { fetchFn: fetch401 })).toEqual({ valid: false, error: "Invalid API key" });
    expect(fetch401).toHaveBeenCalledTimes(1);
    expect(String(fetch401.mock.calls[0][0])).toContain("agentrouter.org");
  });

  it("OpenCodeExecutor, OpenCodeGoExecutor, and DefaultExecutor wire refreshCredentials", async () => {
    const { OpenCodeExecutor } = await import("../../open-sse/executors/opencode.js");
    const { OpenCodeGoExecutor } = await import("../../open-sse/executors/opencode-go.js");
    const { DefaultExecutor } = await import("../../open-sse/executors/default.js");

    const freeExec = new OpenCodeExecutor("opencode");
    expect(await freeExec.refreshCredentials({ refreshToken: "rt-1" })).toBeNull();

    const origFetch = global.fetch;
    global.fetch = vi.fn(async () => new Response(JSON.stringify({ access_token: "at-oc", refresh_token: "rt-oc2", expires_in: 3600 }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }));
    try {
      const zenExec = new OpenCodeExecutor("opencode-zen");
      expect((await zenExec.refreshCredentials({ refreshToken: "rt-zen" }))?.accessToken).toBe("at-oc");
      const goExec = new OpenCodeGoExecutor();
      expect((await goExec.refreshCredentials({ refreshToken: "rt-go" }))?.accessToken).toBe("at-oc");
    } finally {
      global.fetch = origFetch;
    }

    const defaultSrc = fs.readFileSync("open-sse/executors/default.js", "utf8");
    expect(defaultSrc).toContain("nous: () => refreshNousToken");
    expect(defaultSrc).toContain("xai: () => refreshXaiToken");
    expect(defaultSrc).toContain('gitlab: () => refreshAccessToken("gitlab"');
  });

  it("resolveMiniMaxModels routes minimax-cn to api.minimaxi.com", async () => {
    const { resolveMiniMaxModels } = await import("../../open-sse/services/minimaxModels.js");
    const urls = [];
    const res = await resolveMiniMaxModels({ apiKey: "mm-cn-key" }, async (url) => {
      urls.push(String(url));
      return new Response(JSON.stringify({ data: [{ id: "MiniMax-CN-Test", display_name: "CN Test" }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }, "minimax-cn");
    expect(urls.length).toBe(2);
    expect(urls.every((u) => u.startsWith("https://api.minimaxi.com/"))).toBe(true);
    expect(res?.models?.some((m) => m.id === "MiniMax-CN-Test")).toBe(true);
  });
});
