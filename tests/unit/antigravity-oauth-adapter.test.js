import { afterEach, describe, expect, it, vi } from "vitest";

import antigravity from "../../src/lib/oauth/providers/antigravity.js";
import { getProvider } from "../../src/lib/oauth/providers.js";
import { generateCodeChallenge, generateCodeVerifier } from "../../src/lib/oauth/utils/pkce.js";
import { ANTIGRAVITY_AICODE_SCOPE } from "open-sse/providers/registry/antigravity.js";

const originalFetch = globalThis.fetch;

function response(data, ok = true, status = ok ? 200 : 400) {
  return {
    ok,
    status,
    json: async () => data,
    text: async () => (typeof data === "string" ? data : JSON.stringify(data)),
  };
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe("Antigravity OAuth adapter", () => {
  it("is registered through the monolithic facade with PKCE enabled", () => {
    expect(getProvider("antigravity")).toBe(antigravity);
    expect(antigravity.flowType).toBe("authorization_code_pkce");
  });

  it("builds the exact authorization URL parameters including PKCE challenge", () => {
    const verifier = generateCodeVerifier();
    const challenge = generateCodeChallenge(verifier);
    const url = new URL(
      antigravity.buildAuthUrl(antigravity.config, "https://app.example/callback", "state-value-1", challenge),
    );
    expect(url.origin + url.pathname).toBe(antigravity.config.authorizeUrl);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: antigravity.config.clientId,
      response_type: "code",
      redirect_uri: "https://app.example/callback",
      scope: antigravity.config.scopes.join(" "),
      state: "state-value-1",
      access_type: "offline",
      prompt: "consent",
      code_challenge: challenge,
      code_challenge_method: "S256",
    });
  });

  it("exchanges a valid PKCE code and rejects mismatched state/verifier", async () => {
    const verifier = generateCodeVerifier();
    const challenge = generateCodeChallenge(verifier);
    antigravity.buildAuthUrl(antigravity.config, "https://app.example/callback", "state-pkce-ok", challenge);

    globalThis.fetch = vi.fn().mockResolvedValue(
      response({ access_token: "access", refresh_token: "refresh", expires_in: 3600 }),
    );
    const tokens = await antigravity.exchangeToken(
      antigravity.config,
      "auth-code",
      "https://app.example/callback",
      verifier,
      "state-pkce-ok",
    );
    expect(tokens).toEqual({ access_token: "access", refresh_token: "refresh", expires_in: 3600 });
    expect(globalThis.fetch).toHaveBeenCalledWith(
      antigravity.config.tokenUrl,
      expect.objectContaining({
        method: "POST",
        body: expect.any(URLSearchParams),
        redirect: "error",
      }),
    );

    await expect(
      antigravity.exchangeToken(antigravity.config, "auth-code", "https://app.example/callback", verifier, "state-pkce-ok"),
    ).rejects.toThrow(/Invalid or expired Antigravity sign-in session/);
  });

  it("rejects unverified Google accounts during postExchange", async () => {
    globalThis.fetch = vi.fn().mockResolvedValueOnce(
      response({ id: "123456", email: "user@example.com", verified_email: false }),
    );
    await expect(antigravity.postExchange({ access_token: "access" }))
      .rejects.toThrow(/verified Google account/);
  });

  it("rejects ineligible tiers during postExchange", async () => {
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(response({ id: "123456", email: "user@example.com", verified_email: true }))
      .mockResolvedValueOnce(response({
        cloudaicompanionProject: "my-gcp-project",
        currentTier: { id: "free-tier" },
        ineligibleTiers: [{ tierId: "free-tier", reasonCode: "UNSUPPORTED_LOCATION" }],
      }));
    await expect(antigravity.postExchange({ access_token: "access" }))
      .rejects.toThrow(/did not confirm Antigravity access/);
  });

  it("extracts default tier and provisions project ID via onboardUser when loadCodeAssist is empty", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response({ id: "123456", email: "user@example.com", verified_email: true }))
      .mockResolvedValueOnce(response({
        cloudaicompanionProject: "",
        allowedTiers: [{ id: "tier-default", isDefault: true }],
      }))
      .mockResolvedValueOnce(response({ done: true, response: { cloudaicompanionProject: "valid-project-1" } }));
    globalThis.fetch = fetchMock;

    const result = await antigravity.postExchange({ access_token: "access" });
    expect(result).toMatchObject({ email: "user@example.com", projectId: "valid-project-1" });
    expect(result.accountBinding).toMatch(/^[0-9a-f]{64}$/);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[2][0]).toBe(antigravity.config.onboardUserEndpoint);
    expect(JSON.parse(fetchMock.mock.calls[2][1].body)).toMatchObject({ tierId: "tier-default" });
  });

  it("maps tokens and account binding metadata", () => {
    expect(
      antigravity.mapTokens(
        {
          access_token: "access",
          refresh_token: "refresh",
          expires_in: 3600,
          scope: `openid ${ANTIGRAVITY_AICODE_SCOPE}`,
        },
        { email: "user@example.com", accountBinding: "abc123", projectId: "valid-project-1" },
      ),
    ).toEqual({
      accessToken: "access",
      refreshToken: "refresh",
      expiresIn: 3600,
      scope: `openid ${ANTIGRAVITY_AICODE_SCOPE}`,
      email: "user@example.com",
      projectId: "valid-project-1",
      providerSpecificData: {
        antigravityAccountBinding: "abc123",
        aicodeScopeGranted: true,
      },
    });
  });
});
