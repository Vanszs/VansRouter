import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getPreferredLocale, savePreferredLocale } from "../../src/i18n/preference.js";
import { getCurrentLocale, initRuntimeI18n, translate } from "../../src/i18n/runtime.js";

describe("dashboard locale preference", () => {
  beforeEach(() => {
    const values = new Map();
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key) => values.get(key) ?? null,
        setItem: (key, value) => values.set(key, value),
      },
    });
    vi.stubGlobal("document", {
      cookie: "",
      body: {},
      createTreeWalker: () => ({ nextNode: () => null }),
    });
    vi.stubGlobal("NodeFilter", { SHOW_TEXT: 4 });
    vi.stubGlobal("MutationObserver", class { observe() {} disconnect() {} });
    vi.stubGlobal("fetch", vi.fn());
  });

  afterEach(() => vi.unstubAllGlobals());

  it("loads the chosen translations when the browser comes back without a locale cookie", async () => {
    fetch.mockResolvedValueOnce(Response.json({ success: true, locale: "zh-CN" }));
    fetch.mockResolvedValueOnce(Response.json({ Settings: "设置" }));

    await savePreferredLocale("zh-CN");
    expect(fetch).toHaveBeenCalledWith("/api/locale", expect.objectContaining({
      method: "POST", body: JSON.stringify({ locale: "zh-CN" }),
    }));
    expect(document.cookie).toBe("");
    await initRuntimeI18n();
    expect(fetch).toHaveBeenLastCalledWith("/i18n/literals/zh-CN.json");
    expect(getCurrentLocale()).toBe("zh-CN");
    expect(translate("Settings")).toBe("设置");
  });

  it("prefers the last saved language when an older cookie remains", async () => {
    document.cookie = "locale=en";
    fetch.mockResolvedValueOnce(Response.json({ success: true, locale: "zh-CN" }));
    await savePreferredLocale("zh-CN");
    expect(getPreferredLocale()).toBe("zh-CN");
  });

  it("keeps the existing cookie preference when no browser preference is saved", () => {
    document.cookie = "other=1; locale=zh-TW";
    expect(getPreferredLocale()).toBe("zh-TW");
  });

  it("uses the cookie when localStorage is blocked", async () => {
    Object.defineProperty(window, "localStorage", { get: () => { throw new Error("Storage is blocked"); } });
    document.cookie = "locale=ko";
    fetch.mockResolvedValueOnce(Response.json({ success: true, locale: "ko" }));
    await expect(savePreferredLocale("ko")).resolves.toBeUndefined();
    expect(getPreferredLocale()).toBe("ko");
  });

  it("does not save a rejected language change", async () => {
    document.cookie = "locale=ko";
    fetch.mockResolvedValueOnce(new Response(null, { status: 500 }));
    await expect(savePreferredLocale("zh-CN")).rejects.toThrow("Locale update failed (500)");
    expect(getPreferredLocale()).toBe("ko");
  });

  it("defaults to English when the cookie is malformed", () => {
    document.cookie = "locale=%ZZ";
    expect(getPreferredLocale()).toBe("en");
  });

  it("lets React characterData updates advance without freezing and restores source text on switch back to en", async () => {
    vi.resetModules();
    let observerCb = null;
    vi.stubGlobal("MutationObserver", class {
      constructor(cb) { observerCb = cb; }
      observe() {}
      disconnect() {}
    });
    const pref = await import("../../src/i18n/preference.js");
    const rt = await import("../../src/i18n/runtime.js");

    const makeTextNode = (value) => ({
      nodeType: 3,
      nodeValue: value,
      parentElement: { tagName: "SPAN", hasAttribute: () => false, parentElement: null, classList: { contains: () => false } },
    });
    const counterNode = makeTextNode("60");
    const labelNode = makeTextNode("Settings");
    const nodes = [counterNode, labelNode];
    let idx = 0;
    vi.stubGlobal("document", {
      cookie: "",
      body: {},
      createTreeWalker: () => ({ nextNode: () => nodes[idx++] || null }),
    });

    fetch.mockResolvedValueOnce(Response.json({ success: true, locale: "zh-CN" }));
    fetch.mockResolvedValueOnce(Response.json({ Settings: "设置" }));
    await pref.savePreferredLocale("zh-CN");
    await rt.reloadTranslations();

    expect(counterNode.nodeValue).toBe("60");
    expect(labelNode.nodeValue).toBe("设置");

    // Simulate in-place React text updates triggering characterData mutation
    counterNode.nodeValue = "59";
    observerCb([{ type: "characterData", target: counterNode }]);
    expect(counterNode.nodeValue).toBe("59");

    // Switch back to English and verify translated label restores to source
    idx = 0;
    fetch.mockResolvedValueOnce(Response.json({ success: true, locale: "en" }));
    await pref.savePreferredLocale("en");
    await rt.reloadTranslations();
    expect(labelNode.nodeValue).toBe("Settings");
    expect(counterNode.nodeValue).toBe("59");
  });

  it("ignores stale responses during rapid locale switches and retries after HTTP failure", async () => {
    vi.resetModules();
    const pref = await import("../../src/i18n/preference.js");
    const rt = await import("../../src/i18n/runtime.js");

    let resolveSlow;
    const slowPromise = new Promise((resolve) => { resolveSlow = resolve; });

    // Switch 1: zh-CN (slow response)
    fetch.mockResolvedValueOnce(Response.json({ success: true, locale: "zh-CN" }));
    fetch.mockReturnValueOnce(slowPromise);
    await pref.savePreferredLocale("zh-CN");
    const slowReload = rt.reloadTranslations();

    // Switch 2: ja (fast response finishes first)
    fetch.mockResolvedValueOnce(Response.json({ success: true, locale: "ja" }));
    fetch.mockResolvedValueOnce(Response.json({ Settings: "設定" }));
    await pref.savePreferredLocale("ja");
    await rt.reloadTranslations();

    // Now the stale zh-CN response arrives; ja must win
    resolveSlow(Response.json({ Settings: "设置" }));
    await slowReload;

    expect(rt.getCurrentLocale()).toBe("ja");
    expect(rt.translate("Settings")).toBe("設定");

    // HTTP failure allows retry on next reloadTranslations()
    fetch.mockResolvedValueOnce(Response.json({ success: true, locale: "ko" }));
    fetch.mockResolvedValueOnce(new Response(null, { status: 500 }));
    await pref.savePreferredLocale("ko");
    await rt.reloadTranslations();
    expect(rt.translate("Settings")).toBe("Settings");

    fetch.mockResolvedValueOnce(Response.json({ Settings: "설정" }));
    await rt.reloadTranslations();
    expect(rt.getCurrentLocale()).toBe("ko");
    expect(rt.translate("Settings")).toBe("설정");
  });

  it("tracks translated attributes via last-translated state and skips textarea text nodes", async () => {
    vi.resetModules();
    let observerCb = null;
    vi.stubGlobal("MutationObserver", class {
      constructor(cb) { observerCb = cb; }
      observe() {}
      disconnect() {}
    });
    const pref = await import("../../src/i18n/preference.js");
    const rt = await import("../../src/i18n/runtime.js");

    const attrs = new Map([["placeholder", "Search"]]);
    const inputEl = {
      hasAttribute: (name) => attrs.has(name),
      getAttribute: (name) => attrs.get(name) ?? null,
      setAttribute: (name, value) => attrs.set(name, value),
      parentElement: null,
    };
    const textareaText = {
      nodeType: 3,
      nodeValue: "Settings",
      parentElement: { tagName: "TEXTAREA", hasAttribute: () => false, parentElement: null, classList: { contains: () => false } },
    };
    const spanText = {
      nodeType: 3,
      nodeValue: "Settings",
      parentElement: { tagName: "SPAN", hasAttribute: () => false, parentElement: null, classList: { contains: () => false } },
    };
    const textNodes = [textareaText, spanText];
    let idx = 0;
    vi.stubGlobal("document", {
      cookie: "",
      body: {
        querySelectorAll: () => [inputEl],
      },
      querySelectorAll: () => [inputEl],
      createTreeWalker: () => ({ nextNode: () => textNodes[idx++] || null }),
    });

    fetch.mockResolvedValueOnce(Response.json({ success: true, locale: "zh-CN" }));
    fetch.mockResolvedValueOnce(Response.json({ Search: "搜索", Settings: "设置" }));
    await pref.savePreferredLocale("zh-CN");
    await rt.reloadTranslations();

    expect(attrs.get("placeholder")).toBe("搜索");
    expect(textareaText.nodeValue).toBe("Settings");
    expect(spanText.nodeValue).toBe("设置");

    // Simulate React overwriting placeholder with a brand-new dynamic string
    attrs.set("placeholder", "Settings");
    observerCb([{ type: "attributes", target: inputEl, attributeName: "placeholder" }]);
    expect(attrs.get("placeholder")).toBe("设置");

    // Switching back to English restores the updated source attribute value
    idx = 0;
    fetch.mockResolvedValueOnce(Response.json({ success: true, locale: "en" }));
    await pref.savePreferredLocale("en");
    await rt.reloadTranslations();
    expect(attrs.get("placeholder")).toBe("Settings");
    expect(textareaText.nodeValue).toBe("Settings");
    expect(spanText.nodeValue).toBe("Settings");
  });
});
