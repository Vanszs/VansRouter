import { afterEach, describe, expect, it, vi } from "vitest";

import { pollForToken } from "../../src/lib/oauth/providers";

/**
 * Issue #212: the Meta device-code grant succeeded, the Muse key mint failed,
 * and the poll route answered 500 without a `fatal` flag. The modal ignores
 * non-fatal errors and the device code is one-shot, so it spun until the 600s
 * deadline. A failed post-exchange must be reported as fatal instead.
 */

const jsonResponse = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("pollForToken post-exchange contract", () => {
  it("marks a failed Muse key mint as fatal instead of throwing (#212)", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ access_token: "meta-access-token", token_type: "bearer" }))
      .mockResolvedValueOnce(jsonResponse({ title: "Forbidden", detail: "subscription inactive" }, 403));
    vi.stubGlobal("fetch", fetchMock);

    const result = await pollForToken("muse", "device-code", null, null);

    expect(result.success).toBe(false);
    expect(result.error).toBe("exchange_failed");
    expect(result.fatal).toBe(true);
    expect(result.errorDescription).toContain("subscription inactive");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("keeps the pending contract untouched", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(
          { error: "authorization_pending", error_description: "User has not yet completed authorization." },
          400
        )
      );
    vi.stubGlobal("fetch", fetchMock);

    const result = await pollForToken("muse", "device-code", null, null);

    expect(result).toEqual({
      success: false,
      error: "authorization_pending",
      errorDescription: "User has not yet completed authorization.",
      pending: true,
    });
  });

  it("still returns the minted key when the post-exchange succeeds", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ access_token: "meta-access-token", token_type: "bearer" }))
      .mockResolvedValueOnce(jsonResponse({ api_key: "LLM|minted", user_email: "User@Example.com" }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await pollForToken("muse", "device-code", null, null);

    expect(result.success).toBe(true);
    expect(result.tokens.accessToken).toBe("LLM|minted");
    expect(result.tokens.email).toBe("user@example.com");
    expect(result.tokens.refreshToken).toBeNull();
  });
});
