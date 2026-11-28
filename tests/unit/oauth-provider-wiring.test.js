import { describe, it, expect } from "vitest";

import { DEVICE_CODE_OAUTH_PROVIDERS } from "../../src/shared/constants/oauthProviders.js";
// Extensionless on purpose: this is the specifier the API route uses, so the
// test resolves the same module production does (file wins over directory).
import { getProvider } from "../../src/lib/oauth/providers";

describe("OAuth provider wiring", () => {
  it("every device-code provider offered by the modal resolves in the live registry", () => {
    const missing = [];
    for (const id of DEVICE_CODE_OAUTH_PROVIDERS) {
      try {
        getProvider(id);
      } catch {
        missing.push(id);
      }
    }
    expect(missing).toEqual([]);
  });

  it("the live registry exposes the MiniMax Code and Nous handlers", () => {
    expect(getProvider("nous").flowType).toBe("device_code");
    expect(getProvider("minimax-code").flowType).toBe("device_code");
    expect(getProvider("minimax-code-global").flowType).toBe("device_code");
    expect(getProvider("muse").flowType).toBe("device_code");
  });
});
