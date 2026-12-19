"use client";

import { DEFAULT_LOCALE } from "./config.js";
import { getPreferredLocale } from "./preference.js";

let translationMap = {};
let currentLocale = DEFAULT_LOCALE;
let reloadCallbacks = [];
const translationCache = new Map();
const translationLoads = new Map();
let observer = null;
let initializedLocale = null;
let initPromise = null;
let reloadSeq = 0;

// Fetch and cache translation map once per locale.
// Returns { map, ok } without mutating global translationMap so callers can guard against stale responses.
async function fetchTranslations(locale) {
  if (locale === "en") {
    return { map: {}, ok: true };
  }
  if (translationCache.has(locale)) {
    return { map: translationCache.get(locale), ok: true };
  }

  let pending = translationLoads.get(locale);
  if (!pending) {
    pending = fetch(`/i18n/literals/${locale}.json`)
      .then((response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return response.json();
      })
      .then((data) => {
        translationCache.set(locale, data);
        return data;
      })
      .finally(() => {
        translationLoads.delete(locale);
      });
    translationLoads.set(locale, pending);
  }

  try {
    return { map: await pending, ok: true };
  } catch (err) {
    console.error("Failed to load translations:", err);
    return { map: {}, ok: false };
  }
}

// Attributes translated in place; text nodes alone miss tooltips, placeholders
// and accessible labels.
export const TRANSLATABLE_ATTRIBUTES = ["placeholder", "title", "aria-label", "alt"];

// Source values live on the element itself (symbol props React leaves alone),
// so a locale switch can restore them before translating again.
const ATTRIBUTE_STATE = Symbol("i18nAttributeOriginals");
const ATTRIBUTE_LAST_TRANSLATED = Symbol("i18nAttributeLastTranslated");

// Translate text - exported for use in components
export function translate(text) {
  if (!text || typeof text !== "string") return text;
  const core = text.trim();
  if (!core) return text;
  if (currentLocale === "en") return text;
  const hit = translationMap[core];
  if (!hit) return text;
  const start = text.indexOf(core);
  return text.slice(0, start) + hit + text.slice(start + core.length);
}

// Translate one attribute, remembering its source value so locale switches and
// React re-renders stay idempotent.
function processAttribute(element, name) {
  if (!element || typeof element.hasAttribute !== "function" || !element.hasAttribute(name)) return;

  for (let el = element; el; el = el.parentElement) {
    if (el.hasAttribute && el.hasAttribute("data-i18n-skip")) return;
  }

  const current = element.getAttribute(name);
  if (!current || !current.trim()) return;

  const state = element[ATTRIBUTE_STATE] || (element[ATTRIBUTE_STATE] = {});
  const lastTranslatedState = element[ATTRIBUTE_LAST_TRANSLATED] || (element[ATTRIBUTE_LAST_TRANSLATED] = {});

  const original = state[name];
  const isOurTranslation = lastTranslatedState[name] != null && current === lastTranslatedState[name];
  if (original == null || (current !== original && !isOurTranslation)) {
    state[name] = current;
  }

  const translated = translate(state[name]);
  if (translated !== current) element.setAttribute(name, translated);
  lastTranslatedState[name] = translated;
}

// Put every translated attribute back to its source text before reloading.
function restoreAttributes() {
  if (typeof document.querySelectorAll !== "function") return;
  const selector = TRANSLATABLE_ATTRIBUTES.map((attr) => `[${attr}]`).join(",");
  document.querySelectorAll(selector).forEach((el) => {
    const state = el[ATTRIBUTE_STATE];
    const lastTranslatedState = el[ATTRIBUTE_LAST_TRANSLATED];
    if (!state) return;
    TRANSLATABLE_ATTRIBUTES.forEach((attr) => {
      if (state[attr] != null) {
        el.setAttribute(attr, state[attr]);
        if (lastTranslatedState) delete lastTranslatedState[attr];
      }
    });
  });
}

// Get current locale - exported for use in components
export function getCurrentLocale() {
  return currentLocale;
}

// Register callback for locale changes
export function onLocaleChange(callback) {
  reloadCallbacks.push(callback);
  return () => {
    reloadCallbacks = reloadCallbacks.filter((cb) => cb !== callback);
  };
}

// Process text node
function processTextNode(node) {
  if (!node.nodeValue || !node.nodeValue.trim()) return;

  const parent = node.parentElement;
  if (!parent) return;

  // Skip if parent or any ancestor has data-i18n-skip attribute
  let element = parent;
  while (element) {
    if (element.hasAttribute && element.hasAttribute("data-i18n-skip")) {
      return;
    }
    element = element.parentElement;
  }

  const tagName = parent.tagName?.toLowerCase();

  // Skip elements that don't allow text nodes or icon font ligature containers
  const skipTags = [
    "script", "style", "code", "pre", "textarea",
    "colgroup", "table", "thead", "tbody", "tfoot", "tr",
    "select", "datalist", "optgroup",
  ];

  if (skipTags.includes(tagName)) return;

  // Never translate text nodes inside icon font containers (Material Symbols/Icons)
  const classList = parent.classList;
  if (
    classList &&
    (classList.contains("material-symbols-outlined") ||
      classList.contains("material-symbols") ||
      classList.contains("material-icons") ||
      classList.contains("material-icons-outlined"))
  ) {
    return;
  }

  const current = node.nodeValue;
  const original = node._originalText;
  const isOurTranslation = node._lastTranslated != null && current === node._lastTranslated;
  if (original == null || (current !== original && !isOurTranslation)) {
    node._originalText = current;
  }

  const translated = translate(node._originalText);
  if (translated !== current) {
    node.nodeValue = translated;
  }
  node._lastTranslated = translated;
}

// Process all text nodes and translatable attributes in element
function processElement(element) {
  if (!element) return;

  const walker = document.createTreeWalker(
    element,
    NodeFilter.SHOW_TEXT,
    null,
    false
  );

  let node;
  const nodesToProcess = [];
  while ((node = walker.nextNode())) {
    nodesToProcess.push(node);
  }
  nodesToProcess.forEach(processTextNode);

  TRANSLATABLE_ATTRIBUTES.forEach((attr) => processAttribute(element, attr));
  if (element.querySelectorAll) {
    const selector = TRANSLATABLE_ATTRIBUTES.map((attr) => `[${attr}]`).join(",");
    element.querySelectorAll(selector).forEach((el) => {
      TRANSLATABLE_ATTRIBUTES.forEach((attr) => processAttribute(el, attr));
    });
  }
}

function startObserver() {
  if (!observer) {
    // Watch for new nodes, in-place React text rewrites, and translatable attributes.
    observer = new MutationObserver((mutations) => {
      mutations.forEach((mutation) => {
        if (mutation.type === "characterData") {
          processTextNode(mutation.target);
          return;
        }
        if (mutation.type === "attributes") {
          processAttribute(mutation.target, mutation.attributeName);
          return;
        }
        mutation.addedNodes.forEach((node) => {
          if (node.nodeType === Node.ELEMENT_NODE) {
            processElement(node);
          } else if (node.nodeType === Node.TEXT_NODE) {
            processTextNode(node);
          }
        });
      });
    });
  }

  observer.observe(document.body, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: TRANSLATABLE_ATTRIBUTES,
  });
}

function stopObserver() {
  if (observer) observer.disconnect();
}

// Initialize runtime i18n once per locale. English needs no DOM observer.
export function initRuntimeI18n() {
  if (typeof window === "undefined") return Promise.resolve();
  if (initPromise) return initPromise;

  const seq = ++reloadSeq;
  initPromise = (async () => {
    const nextLocale = getPreferredLocale();
    if (nextLocale === "en") {
      if (seq !== reloadSeq) return;
      currentLocale = "en";
      initializedLocale = "en";
      translationMap = {};
      return;
    }

    const { map, ok } = await fetchTranslations(nextLocale);
    if (seq !== reloadSeq) return;
    currentLocale = nextLocale;
    initializedLocale = ok ? nextLocale : null;
    translationMap = map;
    if (!ok) return;
    processElement(document.body);
    startObserver();
  })().finally(() => {
    initPromise = null;
  });
  return initPromise;
}

// Reload only when the locale preference actually changes (or a previous load failed).
export async function reloadTranslations() {
  if (typeof window === "undefined") return;
  const nextLocale = getPreferredLocale();
  if (nextLocale === currentLocale && nextLocale === initializedLocale) return;

  const seq = ++reloadSeq;
  const { map, ok } = await fetchTranslations(nextLocale);
  if (seq !== reloadSeq) return;

  currentLocale = nextLocale;
  initializedLocale = ok ? nextLocale : null;
  translationMap = map;
  reloadCallbacks.forEach((callback) => callback());

  stopObserver();
  restoreAttributes();
  processElement(document.body);
  if (currentLocale !== "en" && ok) startObserver();
}
