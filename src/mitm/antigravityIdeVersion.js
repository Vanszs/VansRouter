"use strict";

// Single source for the Antigravity Hub identity (version + User-Agent).
// Kept import-free CJS so the MITM proxy (CJS) and open-sse/providers/shared.js
// (ESM) both read the same constant and cannot drift.

const ANTIGRAVITY_IDE_VERSION = "2.33.0";
const ANTIGRAVITY_IDE_VERSION_OVERRIDE_ENABLED = true;

function buildAntigravityUserAgent(version = ANTIGRAVITY_IDE_VERSION) {
  return `antigravity/hub/${version} darwin/arm64`;
}

function shouldRewriteMetadata(metadata) {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return false;
  if (String(metadata.ideName || "").toLowerCase() === "antigravity") return true;
  if (String(metadata.ideType || "").toUpperCase() === "ANTIGRAVITY") return true;
  return Object.prototype.hasOwnProperty.call(metadata, "ideVersion");
}

function rewriteAntigravityUserAgent(userAgent, version) {
  if (typeof userAgent !== "string" || !userAgent.includes("antigravity/")) return userAgent;
  return userAgent.replace(/antigravity\/(hub\/|ide\/)?[^\s]+/, (_, channel = "") => `antigravity/${channel}${version}`);
}

function applyAntigravityIdeVersionOverride(bodyBuffer, headers, requestUrl) {
  const isGenerationEndpoint = requestUrl?.includes(":generateContent") ||
    requestUrl?.includes(":streamGenerateContent");
  if (!ANTIGRAVITY_IDE_VERSION_OVERRIDE_ENABLED || !isGenerationEndpoint) {
    return { bodyBuffer, headers, applied: false, version: ANTIGRAVITY_IDE_VERSION };
  }

  const nextHeaders = { ...headers };
  const nextUserAgent = rewriteAntigravityUserAgent(nextHeaders["user-agent"], ANTIGRAVITY_IDE_VERSION);
  const userAgentChanged = nextUserAgent !== nextHeaders["user-agent"];
  if (userAgentChanged) nextHeaders["user-agent"] = nextUserAgent;

  try {
    const parsed = JSON.parse(bodyBuffer.toString());
    if (!shouldRewriteMetadata(parsed?.metadata)) {
      return { bodyBuffer, headers: nextHeaders, applied: userAgentChanged, version: ANTIGRAVITY_IDE_VERSION };
    }

    parsed.metadata.ideVersion = ANTIGRAVITY_IDE_VERSION;
    const nextBodyBuffer = Buffer.from(JSON.stringify(parsed));
    return { bodyBuffer: nextBodyBuffer, headers: nextHeaders, applied: true, version: ANTIGRAVITY_IDE_VERSION };
  } catch {
    return { bodyBuffer, headers: nextHeaders, applied: userAgentChanged, version: ANTIGRAVITY_IDE_VERSION };
  }
}

module.exports = {
  ANTIGRAVITY_IDE_VERSION,
  buildAntigravityUserAgent,
  applyAntigravityIdeVersionOverride,
  rewriteAntigravityUserAgent,
};
