import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "../..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

describe("Slice C UI wiring, CSS, hydration, i18n, and leak invariants", () => {
  it("OAuthModal wires chatgpt through shared fixed-port proxy and fixes leaks/hydration/xai catch", () => {
    const src = read("src/shared/components/OAuthModal.js");
    expect(src).toContain("CHATGPT_FIXED_PORT");
    expect(src).toContain("FIXED_PORT_PROXIES");
    expect(src).toContain("chatgpt: { port: CHATGPT_FIXED_PORT, path: \"/auth/callback\", host: \"localhost\" }");
    // No unconditional rethrow in proxy catch so network errors fall back to manual mode
    expect(src).not.toContain("if (e?.message) throw e;");
    expect(src).toContain("portBusyError");
    // SSR-safe initializers (hydrated via useEffect)
    expect(src).toContain("useState(false)");
    expect(src).toContain("useState(\"/callback?code=...\")");
    // Stale flow guard inside startPolling catch + timer cleanup
    expect(src).toMatch(/catch \(err\) \{\s*if \(flowId !== flowIdRef\.current \|\| !openedRef\.current\) return;/);
    expect(src).toContain("clearTimeout(timerId)");
    expect(src).toContain("cancelSleep()");
    // Only clear localStorage callback entry on matching state
    expect(src).toMatch(/if \(data\.state === authData\.state\)[\s\S]*?localStorage\.removeItem\("oauth_callback_v1"\)/);
    // Spinner banner only renders while step === "waiting"
    expect(src).toContain('{step === "waiting" && (');
  });

  it("DefaultToolCard routes fallback icon through ProviderIcon and ProviderIcon resets error per src", () => {
    const card = read("src/app/(dashboard)/dashboard/cli-tools/components/DefaultToolCard.js");
    expect(card).toContain("<ProviderIcon");
    expect(card).not.toContain("`/providers/${toolId}.webp`");

    const icon = read("src/shared/components/ProviderIcon.js");
    expect(icon).toContain("const [failedSrc, setFailedSrc] = useState(null);");
    expect(icon).toContain("const errored = effectiveSrc != null && failedSrc === effectiveSrc;");
    expect(icon).toContain("setFailedSrc(effectiveSrc);");
  });

  it("ProviderLimits wires UsageCredentialModal, guards localStorage, and clears duplicate intervals", () => {
    const src = read("src/app/(dashboard)/dashboard/usage/components/ProviderLimits/index.js");
    expect(src).toContain("UsageCredentialModal");
    expect(src).toContain("AI_PROVIDERS[conn.provider]?.usageCredential");
    expect(src).toContain("setCredentialConnection(conn)");
    // Single visibility/interval lifecycle calling stopInterval() before setInterval()
    expect(src).toMatch(/const startInterval = \(\) => \{\s*stopInterval\(\);/);
    const autoRefreshRead = src.match(/try \{[\s\S]{0,160}AUTO_REFRESH_STORAGE_KEY[\s\S]{0,160}\} catch/);
    expect(autoRefreshRead).not.toBeNull();
  });

  it("ClaudeToolCard wires compactModel for GET, POST, reset, and manual config", () => {
    const src = read("src/app/(dashboard)/dashboard/cli-tools/components/ClaudeToolCard.js");
    expect(src).toContain("claudeStatus?.compactModel");
    expect(src).toContain("compactModel: trimmedCompactModel");
    expect(src).toContain("setCompactModelOverride(\"\")");
    expect(src).toContain("claudeCompactConfig(trimmedCompactModel");
  });

  it("removes undefined lg-menu / lg-scroll-locked classes and guards wenyan auto-PATCH + PATCH errors", () => {
    expect(read("src/app/(dashboard)/dashboard/token-saver/TokenSaverSettings.js")).not.toContain("lg-menu");
    expect(read("src/shared/components/Modal.js")).not.toContain("lg-scroll-locked");

    for (const rel of [
      "src/app/(dashboard)/dashboard/endpoint/EndpointPageClient.js",
      "src/app/(dashboard)/dashboard/token-saver/TokenSaverClient.js",
    ]) {
      const src = read(rel);
      expect(src).toContain("getPreferredLocale()");
      expect(src).toContain("if (!localeHydrated || !settingsLoaded) return;");
      expect(src).toContain("setSettingsError(");
      expect(src).toContain("if (!res.ok)");
    }
  });

  it("LanguageSwitcher awaits save before closing and RuntimeI18nProvider syncs document lang", () => {
    const switcher = read("src/shared/components/LanguageSwitcher.js");
    const saveIdx = switcher.indexOf("await savePreferredLocale(nextLocale);");
    const closeIdx = switcher.indexOf("setIsOpen(false);", saveIdx);
    expect(saveIdx).toBeGreaterThan(-1);
    expect(closeIdx).toBeGreaterThan(saveIdx);

    const provider = read("src/i18n/RuntimeI18nProvider.js");
    expect(provider).toMatch(/onLocaleChange\(\(\) => \{\s*document\.documentElement\.lang = getCurrentLocale\(\);/);
  });

  it("EditConnectionModal avoids render-time setState and merges region safely", () => {
    const src = read("src/shared/components/EditConnectionModal.js");
    expect(src).not.toContain("prevConnection");
    expect(src).toContain("dispatch({ type: \"RESET\" });");
    const regionUpdates = src.match(/if \(providerRegions && region\) \{\s*updates\.providerSpecificData/g) || [];
    expect(regionUpdates).toHaveLength(1);
    expect(src).toContain("...(updates.providerSpecificData || {}),");
  });

  it("providers/new guards OAuth-only submissions and removes dead OAuth2 button", () => {
    const src = read("src/app/(dashboard)/dashboard/providers/new/page.js");
    expect(src).toContain("AUTH_METHODS.apikey.id");
    expect(src).toContain("AUTH_METHODS.oauth.id");
    expect(src).not.toContain("\"api_key\"");
    expect(src).not.toContain("\"oauth2\"");
    expect(src).toContain("isOAuthOnly");
    expect(src).toContain("href={`/dashboard/providers/${formData.provider}`}");
  });

  it("UsageTable avoids SSR localStorage read and UsageStats keys table by tableView", () => {
    const table = read("src/app/(dashboard)/dashboard/usage/components/UsageTable.js");
    expect(table).toContain("useState(() => new Set())");
    expect(table).toContain("if (!hydrated) return;");
    const stats = read("src/shared/components/UsageStats.js");
    expect(stats).toMatch(/<UsageTable\s+key=\{tableView\}/);
  });
});
