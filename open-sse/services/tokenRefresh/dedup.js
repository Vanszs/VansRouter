const REFRESH_RESULT_TTL_MS = 10_000;
// Refresh tokens are rotated (MiniMax) so every refresh creates a new key.
// Without a cap this map retains every retired credential for the process
// lifetime. Keep the in-flight/recent window only.
const MAX_CACHED_REFRESHES = 500;
const refreshDedupCache = new Map();

function prune(now) {
  for (const [key, entry] of refreshDedupCache) {
    if (entry.expiresAt !== undefined && entry.expiresAt <= now) refreshDedupCache.delete(key);
  }
  while (refreshDedupCache.size >= MAX_CACHED_REFRESHES) {
    const oldest = refreshDedupCache.keys().next().value;
    if (oldest === undefined) break;
    refreshDedupCache.delete(oldest);
  }
}

export async function dedupRefresh(provider, oldToken, fn, log) {
  if (!oldToken) return fn();
  const key = `${provider}:${oldToken}`;
  prune(Date.now());
  const hit = refreshDedupCache.get(key);
  if (hit) {
    if (hit.promise) {
      log?.info?.("TOKEN_REFRESH", `Reusing in-flight refresh for ${provider}`);
      return hit.promise;
    }
    if (hit.expiresAt > Date.now()) {
      log?.info?.("TOKEN_REFRESH", `Reusing recent refresh result for ${provider}`);
      return hit.result;
    }
    refreshDedupCache.delete(key);
  }
  const promise = (async () => {
    try {
      const result = await fn();
      refreshDedupCache.set(key, { result, expiresAt: Date.now() + REFRESH_RESULT_TTL_MS });
      return result;
    } catch (err) {
      refreshDedupCache.delete(key);
      throw err;
    }
  })();
  refreshDedupCache.set(key, { promise });
  return promise;
}
