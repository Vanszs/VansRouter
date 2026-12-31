import { createHash } from "node:crypto";
import minimaxProvider from "../providers/registry/minimax.js";
import minimaxCnProvider from "../providers/registry/minimax-cn.js";

const TTL_MS = 10 * 60 * 1000;
const MAX_ACCOUNTS = 128;
const cache = new Map();

const MINIMAX_ORIGINS = {
  minimax: { host: "https://api.minimax.io", registry: minimaxProvider },
  "minimax-cn": { host: "https://api.minimaxi.com", registry: minimaxCnProvider },
};

async function fetchModels(url, headers, fetchImpl) {
  try {
    const response = await fetchImpl(url, {
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return null;
    const { data } = await response.json();
    if (!Array.isArray(data)) return null;
    const models = data.filter((m) => typeof m?.id === "string" && m.id.trim());
    return models.length ? models : null;
  } catch {
    return null;
  }
}

export async function resolveMiniMaxModels(connection, fetchImpl = fetch, provider = "minimax", forceRefresh = false) {
  const key = connection?.apiKey;
  if (!key) return null;
  const target = MINIMAX_ORIGINS[provider] || MINIMAX_ORIGINS.minimax;
  const fingerprint = `${provider}:${createHash("sha256").update(key).digest("hex")}`;
  const previous = cache.get(fingerprint);
  if (previous?.pending) return previous.pending;
  if (!forceRefresh && previous?.expiresAt > Date.now()) return previous.result;

  const pending = (async () => {
    const [openai, anthropic] = await Promise.all([
      fetchModels(`${target.host}/v1/models`, { Authorization: `Bearer ${key}` }, fetchImpl),
      fetchModels(`${target.host}/anthropic/v1/models`, {
        "x-api-key": key,
        "anthropic-version": "2023-06-01",
      }, fetchImpl),
    ]);
    const lists = {
      openai: openai ?? previous?.lists?.openai,
      anthropic: anthropic ?? previous?.lists?.anthropic,
    };
    const names = new Map();
    for (const model of [...(lists.openai ?? []), ...(lists.anthropic ?? [])]) {
      names.set(model.id, model.display_name || names.get(model.id) || model.id);
    }

    // Keep statically declared service models and provide an offline fallback.
    // The existing catalog layer fills context and output metadata.
    const byId = new Map(target.registry.models.map((model) => [model.id, model]));
    for (const [id, name] of names) {
      const existing = byId.get(id);
      byId.set(id, { ...existing, id, name: name === id ? existing?.name || id : name });
    }
    const result = names.size ? { models: [...byId.values()] } : null;
    cache.set(fingerprint, {
      result,
      lists,
      expiresAt: Date.now() + (openai && anthropic ? TTL_MS : 30_000),
    });
    return forceRefresh && !openai && !anthropic ? null : result;
  })();
  if (cache.size >= MAX_ACCOUNTS && !previous) cache.delete(cache.keys().next().value);
  cache.set(fingerprint, { pending });
  return pending;
}
