// SSRF guard: block internal/private/metadata targets for server-side fetch.
import dns from "node:dns/promises";
import { Agent, fetch as undiciFetch } from "undici";

const BLOCKED_HOSTNAMES = new Set(["localhost", "ip6-localhost", "ip6-loopback"]);
const BLOCKED_SUFFIXES = [".internal", ".local", ".localhost"];
const PUBLIC_PROTOCOLS = new Set(["http:", "https:"]);

function ipv4ToInt(host) {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = value * 256 + octet;
  }
  return value >>> 0;
}

const BLOCKED_V4_RANGES = [
  [0, 8], [ipv4ToInt("10.0.0.0"), 8], [ipv4ToInt("127.0.0.0"), 8],
  [ipv4ToInt("169.254.0.0"), 16], [ipv4ToInt("172.16.0.0"), 12],
  [ipv4ToInt("192.168.0.0"), 16], [ipv4ToInt("100.64.0.0"), 10], [ipv4ToInt("224.0.0.0"), 4], [ipv4ToInt("240.0.0.0"), 4],
];

function isBlockedIpv4(host) {
  const ip = ipv4ToInt(host);
  if (ip === null) return false;
  return BLOCKED_V4_RANGES.some(([base, bits]) => {
    const mask = (0xffffffff << (32 - bits)) >>> 0;
    return (ip & mask) === (base & mask);
  });
}

function expandIpv6(host) {
  const clean = host.replace(/^\[|\]$/g, "").toLowerCase().split("%")[0];
  if (!clean.includes(":")) return null;
  const halves = clean.split("::");
  if (halves.length > 2) return null;
  const parsePart = (part) => (part ? part.split(":") : []);
  const left = parsePart(halves[0]);
  const right = halves.length === 2 ? parsePart(halves[1]) : [];
  // Normalize embedded IPv4 tail (e.g. ::ffff:127.0.0.1 or 64:ff9b::127.0.0.1)
  const expandV4Tail = (arr) => {
    const last = arr[arr.length - 1];
    if (last && last.includes(".")) {
      const ip = ipv4ToInt(last);
      if (ip === null) return null;
      return [...arr.slice(0, -1), ((ip >>> 16) & 0xffff).toString(16), (ip & 0xffff).toString(16)];
    }
    return arr;
  };
  const expLeft = expandV4Tail(halves.length === 2 ? left : left);
  const expRight = halves.length === 2 ? expandV4Tail(right) : [];
  if (!expLeft || !expRight) return null;
  const missing = 8 - (expLeft.length + expRight.length);
  if (halves.length === 2 ? missing < 0 : missing !== 0) return null;
  const groups = halves.length === 2
    ? [...expLeft, ...Array(missing).fill("0"), ...expRight]
    : expLeft;
  if (groups.length !== 8) return null;
  const nums = groups.map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
  return nums.some((n) => Number.isNaN(n)) ? null : nums;
}

function isBlockedIpv6(host) {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  const mapped = h.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isBlockedIpv4(mapped[1]);
  const groups = expandIpv6(h);
  if (!groups) {
    return h === "::1" || h === "::" || h.startsWith("::ffff:") || h.startsWith("fe80:") || h.startsWith("fc") || h.startsWith("fd") || h.startsWith("64:ff9b:") || h.startsWith("2001:0:") || h.startsWith("2001:0000:");
  }
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
  const allZeroPrefix = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;
  // :: and ::1
  if (allZeroPrefix && g5 === 0 && g6 === 0 && (g7 === 0 || g7 === 1)) return true;
  // ::ffff:0:0/96 (IPv4-mapped)
  if (allZeroPrefix && g5 === 0xffff) return true;
  // fe80::/10 (link-local), fc00::/7 (unique local)
  if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xfe00) === 0xfc00) return true;
  // 64:ff9b::/96 (NAT64 well-known prefix)
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return true;
  // 2001:0000::/32 (Teredo tunneling)
  if (g0 === 0x2001 && g1 === 0x0000) return true;
  return false;
}

function assertPublicLiteral(host) {
  if (BLOCKED_HOSTNAMES.has(host) || BLOCKED_SUFFIXES.some((s) => host.endsWith(s))) {
    throw new Error("Blocked URL: internal host");
  }
  if (isBlockedIpv4(host) || (host.includes(":") && isBlockedIpv6(host))) {
    throw new Error("Blocked URL: private IP");
  }
}

export async function assertPublicUrl(rawUrl) {
  const parsed = new URL(rawUrl);
  const host = parsed.hostname.toLowerCase();
  if (!PUBLIC_PROTOCOLS.has(parsed.protocol) || parsed.username || parsed.password) {
    throw new Error("Blocked URL: unsupported target");
  }
  assertPublicLiteral(host);
  let addresses;
  try {
    addresses = await dns.lookup(host, { all: true, verbatim: true });
  } catch {
    throw new Error("Blocked URL: DNS lookup failed");
  }
  if (!addresses.length || addresses.some(({ address }) => isBlockedIpv4(address) || (address.includes(":") && isBlockedIpv6(address)))) {
    throw new Error("Blocked URL: private IP");
  }
  return { url: parsed, addresses };
}

export async function guardedFetch(rawUrl, options = {}, { maxRedirects = 5 } = {}) {
  let currentUrl = rawUrl;
  let currentOptions = { ...options };
  const redirectMode = options.redirect || "follow";

  for (let hop = 0; ; hop++) {
    const { url, addresses } = await assertPublicUrl(currentUrl);
    const address = addresses[0];
    const agent = new Agent({
      connect: {
        lookup(_host, opts, callback) {
          if (opts?.all) {
            callback(null, [{ address: address.address, family: address.family }]);
          } else {
            callback(null, address.address, address.family);
          }
        },
      },
    });
    let res;
    try {
      res = await undiciFetch(url, {
        ...currentOptions,
        redirect: redirectMode === "error" ? "error" : "manual",
        dispatcher: agent,
      });
    } finally {
      await agent.close();
    }

    if (redirectMode !== "follow" || res.status < 300 || res.status >= 400) return res;
    const location = res.headers.get("location");
    if (!location) return res;
    if (hop >= maxRedirects) {
      res.body?.cancel?.().catch(() => {});
      throw new Error("Blocked URL: too many redirects");
    }
    const nextUrl = new URL(location, currentUrl).toString();
    res.body?.cancel?.().catch(() => {});
    currentOptions = nextRedirectOptions(currentUrl, nextUrl, res.status, currentOptions);
    currentUrl = nextUrl;
  }
}


const SENSITIVE_REDIRECT_HEADERS = [
  "authorization",
  "proxy-authorization",
  "x-api-key",
  "cookie",
  "x-subscription-token",
];

function nextRedirectOptions(currentUrl, nextUrl, status, options) {
  let next = options;
  const crossOrigin = new URL(nextUrl).origin !== new URL(currentUrl).origin;
  const headers = next.headers ? new Headers(next.headers) : null;
  let headersChanged = false;
  if (crossOrigin && headers) {
    for (const h of SENSITIVE_REDIRECT_HEADERS) {
      if (headers.has(h)) {
        headers.delete(h);
        headersChanged = true;
      }
    }
  }
  const method = String(next.method || "GET").toUpperCase();
  if ((status === 301 || status === 302 || status === 303) && method === "POST") {
    if (headers) {
      if (headers.has("content-length")) { headers.delete("content-length"); headersChanged = true; }
      if (headers.has("content-type")) { headers.delete("content-type"); headersChanged = true; }
    }
    const { body: _body, ...rest } = next;
    next = { ...rest, method: "GET", ...(headersChanged ? { headers } : {}) };
  } else if (headersChanged) {
    next = { ...next, headers };
  }
  return next;
}

function isTrustedOrigin(rawUrl, trustedOrigins) {
  if (!trustedOrigins.length) return false;
  try {
    return trustedOrigins.includes(new URL(rawUrl).origin);
  } catch {
    return false;
  }
}

export async function fetchPublic(url, init = {}, { maxRedirects = 5, trustedOrigins = [] } = {}) {
  const assertAllowed = async (target) => {
    if (!isTrustedOrigin(target, trustedOrigins)) await assertPublicUrl(target);
  };
  await assertAllowed(url);
  let currentUrl = url;
  let currentInit = init;
  for (let hop = 0; ; hop++) {
    const res = await fetch(currentUrl, { ...currentInit, redirect: "manual" });
    if (res.status < 300 || res.status >= 400) return res;
    const location = res.headers.get("location");
    if (!location) return res;
    if (hop >= maxRedirects) {
      res.body?.cancel?.().catch(() => {});
      throw new Error("Blocked URL: too many redirects");
    }
    const nextUrl = new URL(location, currentUrl).toString();
    res.body?.cancel?.().catch(() => {});
    await assertAllowed(nextUrl);
    currentInit = nextRedirectOptions(currentUrl, nextUrl, res.status, currentInit);
    currentUrl = nextUrl;
  }
}

// Source embedded in edge/serverless relays; keep it dependency-free.
export const RELAY_TARGET_GUARD_SOURCE = `function assertTrustedTarget(rawUrl) {
  const parsed = new URL(rawUrl);
  const host = parsed.hostname.toLowerCase();
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new Error("Blocked URL: unsupported target");
  }
  if (["localhost", "ip6-localhost", "ip6-loopback"].includes(host) ||
      host.endsWith(".internal") || host.endsWith(".local") || host.endsWith(".localhost")) {
    throw new Error("Blocked URL: internal host");
  }
  const ipv4 = host.split(".");
  if (ipv4.length === 4 && ipv4.every((part) => /^\\d{1,3}$/.test(part) && Number(part) <= 255)) {
    const ip = ipv4.reduce((value, part) => value * 256 + Number(part), 0) >>> 0;
    const blocked = [[0, 8], [167772160, 8], [2130706432, 8], [2851995648, 16], [2852039168, 12], [2886729728, 12], [3232235520, 16], [1681915904, 10], [3758096384, 4], [4026531840, 4]];
    if (blocked.some(([base, bits]) => (ip & ((0xffffffff << (32 - bits)) >>> 0)) === (base & ((0xffffffff << (32 - bits)) >>> 0)))) {
      throw new Error("Blocked URL: private IP");
    }
  }
  const ipv6 = host.replace(/^\\[|\\]$/g, "").toLowerCase();
  if (ipv6 === "::" || ipv6 === "::1" || ipv6.startsWith("::ffff:") || ipv6.startsWith("fe80:") || ipv6.startsWith("fc") || ipv6.startsWith("fd") || ipv6.startsWith("64:ff9b:") || ipv6.startsWith("0064:ff9b:") || ipv6.startsWith("2001::") || ipv6.startsWith("2001:0:") || ipv6.startsWith("2001:0000:")) {
    throw new Error("Blocked URL: private IP");
  }
}`;
