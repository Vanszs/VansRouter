import { getProviderConnections, getProviderConnectionById, validateApiKey, updateProviderConnection, getSettings, getProviderNodeById, getProxyPools } from "@/lib/localDb";
import { getApiKeyPeriodUsage } from "@/lib/db/index.js";
import { resolveConnectionProxyConfig, pickProxyPoolId } from "@/lib/network/connectionProxy";
import { formatRetryAfter, checkFallbackError, isModelLockActive, buildModelLockUpdate, getEarliestModelLockUntil, MODEL_LOCK_ALL, MODEL_LOCK_PREFIX } from "open-sse/services/accountFallback.js";
import { classify429 } from "open-sse/utils/classify429.js";
import { resolveAntigravityProxyConfig } from "open-sse/utils/proxyFetch.js";
import { loadPoolFitness, earliestPoolUnfitUntil } from "open-sse/services/proxyPoolFitness.js";
import { MAX_RATE_LIMIT_COOLDOWN_MS } from "open-sse/config/errorConfig.js";
import { getAzureDeploymentPool } from "open-sse/providers/azureDeployment.js";
import { HTTP_STATUS } from "open-sse/config/runtimeConfig.js";
import { resolveProviderId, FREE_PROVIDERS, getProviderAlias, isOpenAICompatibleProvider, isAnthropicCompatibleProvider, isCustomEmbeddingProvider } from "@/shared/constants/providers.js";
import { getAntigravityQuotaCache, getAntigravityModelQuota } from "./antigravityQuota.js";
import { recoverCodexRateLimitLocks } from "./codexQuotaRecovery.js";
import { isClaudeUsageAvailable, recoverClaudeRateLimitLocks } from "./claudeQuotaRecovery.js";
import { isKeyExpired, keyLimitStatus, formatLimitAmount } from "@/shared/utils/keyLimits.js";
import * as log from "../utils/logger.js";

// Re-export the internal-trust gate so handlers can import it alongside the
// other ACL helpers. Implementation lives in internalTrust.js (dependency-light
// + independently unit-tested for exploit resistance).
import { isTrustedInternalRequest } from "./internalTrust.js";
export { isTrustedInternalRequest };
// The free OpenCode lane is egress-scoped: when every pool is benched, return
// a wait response instead of falling back to direct. Account-based lanes
// (opencode-go/zen) keep their normal account fallback.
function allPoolsCooling(providerId, model, poolIds, connectionId = "noauth") {
  const scope = `${providerId}::${model || "*"}`;
  const until = earliestPoolUnfitUntil(poolIds, scope) ?? Date.now() + 30_000;
  return {
    allRateLimited: true,
    retryAfter: new Date(until).toISOString(),
    retryAfterHuman: formatRetryAfter(until),
    lastError: "All OpenCode egress pools are cooling down",
    connectionId,
    providerSpecificData: {},
  };
}


// Per-provider mutex — allows parallel credential selection across different providers
// while preventing races within the same provider's account rotation.
const _providerMutexes = new Map();

export function filterConnectionsForModel(providerId, connections, model, settings = {}) {
  const override = (settings.providerStrategies || {})[providerId] || {};
  if (providerId !== "freebuff" || override.strictModelAssignment !== true || !model) return connections;
  return connections.filter((connection) => {
    const data = connection.providerSpecificData || {};
    const assignedModel = Object.prototype.hasOwnProperty.call(data, "assignedModel")
      ? data.assignedModel
      : (providerId === "freebuff" ? data.freebuffModel : null);
    return assignedModel === model;
  });
}

function getProviderMutex(provider) {
  if (!_providerMutexes.has(provider)) {
    _providerMutexes.set(provider, Promise.resolve());
  }
  return _providerMutexes.get(provider);
}

function recoverRateLimitLocks(providerId, model) {
  if (providerId === "codex") return recoverCodexRateLimitLocks(providerId, model);
  if (providerId === "claude") return recoverClaudeRateLimitLocks(providerId, model);
  return Promise.resolve(false);
}

/**
 * Get provider credentials from localDb
 * Filters out unavailable accounts and returns the selected account based on strategy
 * @param {string} provider - Provider name
 * @param {Set<string>|string|null} excludeConnectionIds - Connection ID(s) to exclude (for retry with next account)
 * @param {string|null} model - Model name for per-model rate limit filtering
 * @param {object} options - Optional constraints (preferredConnectionId, requestedModel, strictPreferredConnection, authType)
 */
export async function getProviderCredentials(provider, excludeConnectionIds = null, model = null, options = {}) {
  const credentials = await selectProviderCredentials(provider, excludeConnectionIds, model, options);
  const providerId = resolveProviderId(provider);
  if (!credentials?.allRateLimited) {
    recoverRateLimitLocks(providerId, model);
    return credentials;
  }
  if (!await recoverRateLimitLocks(providerId, model)) return credentials;
  return selectProviderCredentials(provider, excludeConnectionIds, model, options);
}

async function selectProviderCredentials(provider, excludeConnectionIds = null, model = null, options = {}) {
  // Normalize to Set for consistent handling
  const excludeSet = excludeConnectionIds instanceof Set
    ? excludeConnectionIds
    : (excludeConnectionIds ? new Set([excludeConnectionIds]) : new Set());
  const preferredConnectionId = options?.preferredConnectionId || null;
  const requestedModel = options?.requestedModel || model;
  const strictPreferredConnection = options?.strictPreferredConnection === true;
  const requiredAuthType = options?.authType;
  // Acquire per-provider mutex to prevent race conditions within same provider
  const currentMutex = getProviderMutex(provider);
  let resolveMutex;
  _providerMutexes.set(provider, new Promise(resolve => { resolveMutex = resolve; }));

  try {
    await currentMutex;

    // Resolve alias to provider ID (e.g., "kc" -> "kilocode")
    const providerId = resolveProviderId(provider);

    // Inject a virtual connection for no-auth free providers (with optional proxy pool from settings)
    if (FREE_PROVIDERS[providerId]?.noAuth) {
      const settings = await getSettings();
      const override = (settings.providerStrategies || {})[providerId] || {};
      const strategy = override.rotateStrategy || "none";
      const configuredPoolId = override.proxyPoolId || null;
      let pickedId = configuredPoolId;
      let eligiblePoolIds = [];
      if (strategy !== "none") {
        const allPools = await getProxyPools({ isActive: true });
        const poolIds = allPools
          .filter((pool) => pool.proxyUrl && !excludeSet.has(`proxy:${pool.id}`) && !excludeSet.has(pool.id))
          .map((pool) => pool.id);
        if (poolIds.length === 0 && allPools.some((pool) => pool.proxyUrl)) {
          return allPoolsCooling(providerId, model, allPools.filter((pool) => pool.proxyUrl).map((pool) => pool.id));
        }
        const scope = `${providerId}::${model || "*"}`;
        // Durable benches from a previous request/process must be loaded before
        // selection, not only when the strategy is "smart".
        await Promise.all(poolIds.map((id) => loadPoolFitness(id)));
        pickedId = pickProxyPoolId(poolIds, strategy, providerId, { scope });
        eligiblePoolIds = poolIds;
        // Every configured pool is benched: return a wait response instead of
        // silently leaving from the server IP.
        if (!pickedId && eligiblePoolIds.length > 0) {
          return allPoolsCooling(providerId, model, eligiblePoolIds);
        }
      } else if (configuredPoolId && (excludeSet.has(`proxy:${configuredPoolId}`) || excludeSet.has(configuredPoolId))) {
        return allPoolsCooling(providerId, model, [configuredPoolId]);
      }
      const resolvedProxy = await resolveConnectionProxyConfig({ proxyPoolId: pickedId || "" });
      // Keep the full eligible set so a retry can rotate to another pool; the
      // selected id is still carried in proxyPoolId for the initial request.
      const selectedPoolIds = strategy !== "none" ? eligiblePoolIds : [];
      const connectionId = pickedId ? `proxy:${pickedId}` : "noauth";
      const connectionName = pickedId
        ? (resolvedProxy.proxyPool?.name || `Proxy (${pickedId.slice(0, 8)})`)
        : "Public";
      return {
        id: connectionId,
        connectionId,
        connectionName,
        isActive: true,
        accessToken: "public",
        providerSpecificData: {
          connectionProxyEnabled: resolvedProxy.connectionProxyEnabled,
          connectionProxyUrl: resolvedProxy.connectionProxyUrl,
          connectionNoProxy: resolvedProxy.connectionNoProxy,
          connectionProxyPoolId: resolvedProxy.proxyPoolId || null,
          vercelRelayUrl: resolvedProxy.vercelRelayUrl || "",
          proxyPoolId: resolvedProxy.proxyPoolId || null,
          strictProxy: resolvedProxy.strictProxy === true,
          proxyPoolIds: selectedPoolIds,
          proxyRotationStrategy: strategy,
          proxyPoolScope: `${providerId}::${model || "*"}`,
        },
      };
    }

    const activeConnections = await getProviderConnections({ provider: providerId, isActive: true });
    let connections = requiredAuthType
      ? activeConnections.filter((connection) => connection.authType === requiredAuthType)
      : activeConnections;
    const settings = await getSettings();
    connections = filterConnectionsForModel(providerId, connections, model, settings);
    log.debug("AUTH", `${provider} | total connections: ${connections.length}, excludeIds: ${excludeSet.size > 0 ? [...excludeSet].join(",") : "none"}, model: ${model || "any"}`);

    if (connections.length === 0) {
      log.warn("AUTH", `No credentials for ${provider}`);
      return null;
    }

    // Antigravity quota cache is lazy: only populated after that account returns 409/429.
    const isAntigravity = providerId === "antigravity";
    const antigravityQuotaCache = isAntigravity && model ? getAntigravityQuotaCache() : null;
    const isAzureDeployment = providerId === "azure" && model;
    const azurePoolOwnsModel = isAzureDeployment && connections.some((conn) =>
      getAzureDeploymentPool(conn.providerSpecificData).includes(model));

    // Filter out model-locked, excluded, and Antigravity quota-exhausted connections
    const availableConnections = connections.filter(c => {
      if (excludeSet.has(c.id)) return false;
      if (isModelLockActive(c, model)) return false;
      if (isAzureDeployment) {
        const data = c.providerSpecificData;
        if (data?.deploymentMode === "pool" && !getAzureDeploymentPool(data).includes(model)) return false;
        if (data?.deploymentMode !== "pool" && azurePoolOwnsModel && data?.deployment !== model) return false;
      }
      const enabled = c.providerSpecificData?.enabledModels;
      if (providerId === "codex" && Array.isArray(enabled) && enabled.length && requestedModel && !enabled.includes(requestedModel)) return false;
      // Antigravity: skip if live quota exhausted for this model
      if (isAntigravity && model && antigravityQuotaCache) {
        const connQuotas = antigravityQuotaCache.get(c.id);
        const quota = getAntigravityModelQuota(connQuotas, model) || connQuotas?.[model];
        if (quota && quota.remainingPercentage <= 0 && quota.resetAt && new Date(quota.resetAt).getTime() > Date.now()) {
          const account = c.id?.slice(0, 8) || "unknown";
          log.info("AG_QUOTA", `${account} | CACHE_BLOCK ${model} — skip upstream until ${quota.resetAt}`);
          return false;
        }
      }
      return true;
    });

    log.debug("AUTH", `${provider} | available: ${availableConnections.length}/${connections.length}`);
    connections.forEach(c => {
      const excluded = excludeSet.has(c.id);
      const locked = isModelLockActive(c, model);
      if (excluded || locked) {
        const lockUntil = getEarliestModelLockUntil(c);
        log.debug("AUTH", `  → ${c.id?.slice(0, 8)} | ${excluded ? "excluded" : ""} ${locked ? `modelLocked(${model}) until ${lockUntil}` : ""}`);
      }
    });

    if (availableConnections.length === 0) {
      if (strictPreferredConnection && preferredConnectionId) return null;
      // Find earliest persistent lock or lazy Antigravity quota-cache reset for retry timing
      const lockedConns = connections.filter(c => isModelLockActive(c, model));
      const expiries = lockedConns.flatMap(c => { const t = getEarliestModelLockUntil(c); return t ? [t] : []; });
      if (isAntigravity && model && antigravityQuotaCache) {
        connections.forEach((c) => {
          const connQuotas = antigravityQuotaCache.get(c.id);
          const quota = getAntigravityModelQuota(connQuotas, model) || connQuotas?.[model];
          const resetAt = quota?.resetAt;
          if (resetAt && new Date(resetAt).getTime() > Date.now()) expiries.push(resetAt);
        });
      }
      const earliest = expiries.length > 0 ? expiries.reduce((a, b) => a < b ? a : b) : null;
      if (earliest) {
        const earliestConn = lockedConns[0];
        log.warn("AUTH", `${provider} | all ${connections.length} accounts locked for ${model || "all"} (${formatRetryAfter(earliest)}) | lastError=${earliestConn?.lastError?.slice(0, 50)}`);
        return {
          allRateLimited: true,
          connectionId: earliestConn?.id || null,
          retryAfter: earliest,
          retryAfterHuman: formatRetryAfter(earliest),
          lastError: earliestConn?.lastError || null,
          lastErrorCode: earliestConn?.errorCode || null
        };
      }
      log.warn("AUTH", `${provider} | all ${connections.length} accounts unavailable`);
      return null;
    }

    // Per-provider strategy overrides global setting
    const providerOverride = (settings.providerStrategies || {})[providerId] || {};
    const strategy = providerOverride.fallbackStrategy || settings.fallbackStrategy || "fill-first";

    let connection;
    // Pin to preferred connection if specified and available
    if (preferredConnectionId) {
      connection = availableConnections.find((c) => c.id === preferredConnectionId);
      if (connection) {
        log.info("AUTH", `${provider} | pinned to ${connection.id?.slice(0, 8)} (${connection.name || connection.email || "unnamed"})`);
      }
    }
    if (connection) {
      // skip strategy
    } else if (strictPreferredConnection && preferredConnectionId) {
      return null;
    } else if (strategy === "round-robin") {
      const stickyLimit = providerOverride.stickyRoundRobinLimit || settings.stickyRoundRobinLimit || 3;

      // Sort by lastUsed (most recent first) to find current candidate
      const byRecency = availableConnections.toSorted((a, b) => {
        if (!a.lastUsedAt && !b.lastUsedAt) return (a.priority || 999) - (b.priority || 999);
        if (!a.lastUsedAt) return 1;
        if (!b.lastUsedAt) return -1;
        return new Date(b.lastUsedAt) - new Date(a.lastUsedAt);
      });

      const current = byRecency[0];
      const currentCount = current?.consecutiveUseCount || 0;

      if (current && current.lastUsedAt && currentCount < stickyLimit) {
        // Stay with current account
        connection = current;
        // Update lastUsedAt and increment count (await to ensure persistence)
        await updateProviderConnection(connection.id, {
          lastUsedAt: new Date().toISOString(),
          consecutiveUseCount: (connection.consecutiveUseCount || 0) + 1
        });
      } else {
        // Pick the least recently used (excluding current if possible)
        const sortedByOldest = availableConnections.toSorted((a, b) => {
          if (!a.lastUsedAt && !b.lastUsedAt) return (a.priority || 999) - (b.priority || 999);
          if (!a.lastUsedAt) return -1;
          if (!b.lastUsedAt) return 1;
          return new Date(a.lastUsedAt) - new Date(b.lastUsedAt);
        });

        connection = sortedByOldest[0];

        // Update lastUsedAt and reset count to 1 (await to ensure persistence)
        await updateProviderConnection(connection.id, {
          lastUsedAt: new Date().toISOString(),
          consecutiveUseCount: 1
        });
      }
    } else {
      // Default: fill-first (already sorted by priority in getProviderConnections)
      connection = availableConnections[0];
    }

    const psdForProxy = providerId === "freebuff"
      ? { ...(connection.providerSpecificData || {}), proxyPoolScope: `${providerId}::${model || ""}` }
      : connection.providerSpecificData?.proxyPoolIds?.length
        ? { ...connection.providerSpecificData, proxyPoolScope: `${providerId}::${model || ""}` }
        : connection.providerSpecificData;
    const resolvedProxy = providerId === "antigravity"
      ? resolveAntigravityProxyConfig(psdForProxy)
      : await resolveConnectionProxyConfig(psdForProxy || {}, connection.id);

    return {
      authType: connection.authType,
      apiKey: connection.apiKey,
      accessToken: connection.accessToken,
      refreshToken: connection.refreshToken,
      idToken: connection.idToken,
      expiresAt: connection.expiresAt,
      expiresIn: connection.expiresIn,
      lastRefreshAt: connection.lastRefreshAt,
      projectId: connection.projectId,
      connectionName: connection.displayName || connection.name || connection.email || connection.id,
      copilotToken: connection.providerSpecificData?.copilotToken,
      providerSpecificData: {
        ...(connection.providerSpecificData || {}),
        connectionProxyEnabled: resolvedProxy.connectionProxyEnabled,
        connectionProxyUrl: resolvedProxy.connectionProxyUrl,
        connectionNoProxy: resolvedProxy.connectionNoProxy,
        connectionProxyPoolId: resolvedProxy.proxyPoolId || null,
        vercelRelayUrl: resolvedProxy.vercelRelayUrl || "",
        proxyPoolId: resolvedProxy.proxyPoolId || null,
        noFitPool: resolvedProxy.noFitPool === true,
        strictProxy: resolvedProxy.strictProxy === true,
      },
      connectionId: connection.id,
      availableAccountCount: availableConnections.length,
      // Include current status for optimization check
      testStatus: connection.testStatus,
      lastError: connection.lastError,
      // Pass full connection for clearAccountError to read modelLock_* keys
      _connection: connection
    };
  } finally {
    if (resolveMutex) resolveMutex();
  }
}

/**
 * Mark account+model as unavailable — locks modelLock_${model} in DB.
 * All errors (429, 401, 5xx, etc.) lock per model, not per account.
 * @param {string} connectionId
 * @param {number} status - HTTP status code from upstream
 * @param {string} errorText
 * @param {string|null} provider
 * @param {string|null} model - The specific model that triggered the error
 * @returns {{ shouldFallback: boolean, cooldownMs: number }}
 */
export async function markAccountUnavailable(connectionId, status, errorText, provider = null, model = null, resetsAtMs = null, options = {}) {
  if (!connectionId || connectionId === "noauth") return { shouldFallback: false, cooldownMs: 0 };
  if (connectionId.startsWith("proxy:")) {
    const { shouldFallback, cooldownMs } = checkFallbackError(status, errorText, 0, resolveProviderId(provider));
    return { shouldFallback, cooldownMs };
  }
  const connections = await getProviderConnections({ provider });
  const conn = connections.find(c => c.id === connectionId);
  const backoffLevel = conn?.backoffLevel || 0;

  // Provider-specific precise cooldown (e.g. codex usage_limit_reached resets_at) overrides backoff
  let shouldFallback, cooldownMs, newBackoffLevel;
  const isA6 = provider === "a6api" || provider === "a6api-cli";
  if (isA6 && status !== 401 && status !== 402 && status !== 404) {
    shouldFallback = true;
    cooldownMs = 3000; // 3 seconds cooldown for all non-401/402/404 errors
    newBackoffLevel = 0;
  } else if (resetsAtMs && resetsAtMs > Date.now()) {
    shouldFallback = true;
    // Antigravity quota API and Anthropic's unified 5h/7d windows provide an
    // exact reset. Do not truncate those to the generic 30-minute cap.
    const providerId = resolveProviderId(provider);
    cooldownMs = providerId === "antigravity" || providerId === "claude"
      ? resetsAtMs - Date.now()
      : Math.min(resetsAtMs - Date.now(), MAX_RATE_LIMIT_COOLDOWN_MS);
    newBackoffLevel = 0;
  } else if (status === 429) {
    // Use classify429 for all 429 responses so rate_limit, quota_exhausted,
    // and daily_quota get deterministic, semantically correct cooldowns
    // instead of generic exponential backoff. This also prevents the daily
    // quota lock set earlier in the request path from being overwritten with
    // a shorter backoff cooldown.
    const classification = classify429({ status, body: errorText, provider });
    shouldFallback = true;
    cooldownMs = classification.cooldownMs;
    newBackoffLevel = backoffLevel;
  } else {
    ({ shouldFallback, cooldownMs, newBackoffLevel } = checkFallbackError(status, errorText, backoffLevel, resolveProviderId(provider)));
  }
  if (!shouldFallback) return { shouldFallback: false, cooldownMs: 0 };

  // When the circuit-breaker / loop-guard toggle is OFF, do NOT write a per-account
  // model lock (mirrors chat behavior when the toggle is disabled). We still return
  // shouldFallback so the request falls through to the next account/provider, but we
  // leave the account lock state untouched.
  const disableLock = options && options.disableLock === true;

  const reason = typeof errorText === "string" ? errorText.slice(0, 200) : "Provider error";

  if (disableLock) {
    // Toggle OFF: skip the lock write entirely so the account stays usable.
    return { shouldFallback: true, cooldownMs };
  }

  const lockUpdate = buildModelLockUpdate(model, cooldownMs);

  await updateProviderConnection(connectionId, {
    ...lockUpdate,
    testStatus: "unavailable",
    lastError: reason,
    errorCode: status,
    lastErrorAt: new Date().toISOString(),
    backoffLevel: newBackoffLevel ?? backoffLevel
  });

  const lockKey = Object.keys(lockUpdate)[0];
  const connName = conn?.displayName || conn?.name || conn?.email || connectionId.slice(0, 8);
  log.warn("AUTH", `${connName} locked ${lockKey} for ${Math.round(cooldownMs / 1000)}s [${status}]`);

  if (provider && status && reason) {
    console.error(`❌ ${provider} [${status}]: ${reason}`);
  }

  return { shouldFallback: true, cooldownMs };
}

/**
 * Clear account error status on successful request.
 * - Clears modelLock_${model} (the model that just succeeded)
 * - Lazy-cleans any other expired modelLock_* keys
 * - Resets error state only if no active locks remain
 * @param {string} connectionId
 * @param {object} currentConnection - credentials object (has _connection) or raw connection
 * @param {string|null} model - model that succeeded
 */
export async function clearAccountError(connectionId, currentConnection, model = null) {
  if (!connectionId || connectionId === "noauth") return;
  const conn = currentConnection._connection || currentConnection;
  const now = Date.now();
  const allLockKeys = Object.keys(conn).filter(k => k.startsWith("modelLock_"));

  if (!conn.testStatus && !conn.lastError && allLockKeys.length === 0) return;

  // Keys to clear: current model's lock + all expired locks
  const keysToClear = allLockKeys.filter(k => {
    if (model && k === `modelLock_${model}`) return true; // succeeded model
    if (model && k === "modelLock___all") return true;    // account-level lock
    const expiry = conn[k];
    return expiry && new Date(expiry).getTime() <= now;   // expired
  });

  if (keysToClear.length === 0 && conn.testStatus !== "unavailable" && !conn.lastError) return;

  // Check if any active locks remain after clearing
  const remainingActiveLocks = allLockKeys.filter(k => {
    if (keysToClear.includes(k)) return false;
    const expiry = conn[k];
    return expiry && new Date(expiry).getTime() > now;
  });

  const clearObj = Object.fromEntries(keysToClear.map(k => [k, null]));

  // Only reset error state if no active locks remain
  if (remainingActiveLocks.length === 0) {
    Object.assign(clearObj, {
      testStatus: "active",
      lastError: null,
      errorCode: null,
      lastErrorAt: null,
      backoffLevel: 0
    });
  }

  await updateProviderConnection(connectionId, clearObj);
}

const RATE_LIMIT_STATUS = 429;

function getWindowRemainingPercent(window) {
  if (!window || typeof window !== "object" || window.unlimited) return null;
  if (typeof window.remainingPercentage === "number") return window.remainingPercentage;
  const total = Number(window.total);
  const used = Number(window.used);
  if (total > 0 && Number.isFinite(used)) return ((total - used) / total) * 100;
  return null;
}

/** True only when the usage read measured at least one window and none is exhausted. */
function hasQuotaCapacity(quotas) {
  const measured = Object.values(quotas || {}).map(getWindowRemainingPercent).filter((v) => v !== null);
  return measured.length > 0 && measured.every((v) => v > 0);
}

/** Whether a usage read proves the upstream limit behind this lock key is free again. */
function isLockReleasedByUsage(provider, usage, lockKey) {
  if (provider === "codex") return usage.limitReached === false;
  if (provider === "claude") {
    const model = lockKey === MODEL_LOCK_ALL ? null : lockKey.slice(MODEL_LOCK_PREFIX.length);
    return isClaudeUsageAvailable(usage, model);
  }
  return hasQuotaCapacity(usage.quotas);
}

/**
 * Unlock a 429-limited account when a usage read shows its quota is available again
 * (reset or quota bought outside 9router). Other errors (401/403/5xx) are left alone.
 */
export async function releaseRateLimitFromUsage(connectionId, usage, readStartedAt) {
  if (!usage?.quotas || usage.message) return false;
  // Re-read: a fresh 429 may have landed while usage was in flight.
  const conn = await getProviderConnectionById(connectionId);
  if (!conn || Number(conn.errorCode) !== RATE_LIMIT_STATUS) return false;
  if (new Date(conn.lastErrorAt).getTime() > readStartedAt) return false;

  const now = Date.now();
  const lockKeys = Object.keys(conn).filter((k) => k.startsWith(MODEL_LOCK_PREFIX) && conn[k]);
  const activeLocks = lockKeys.filter((k) => new Date(conn[k]).getTime() > now);
  let released;
  if (activeLocks.length) {
    released = activeLocks.filter((k) => isLockReleasedByUsage(conn.provider, usage, k));
    if (released.length === 0) return false;
  } else {
    if (!isLockReleasedByUsage(conn.provider, usage, MODEL_LOCK_ALL)) return false;
    released = [];
  }

  const update = Object.fromEntries(lockKeys
    .filter((k) => released.includes(k) || !activeLocks.includes(k))
    .map((k) => [k, null]));
  if (released.length === activeLocks.length) {
    Object.assign(update, { testStatus: "active", lastError: null, errorCode: null, lastErrorAt: null, backoffLevel: 0 });
  }
  await updateProviderConnection(conn.id, update);
  log.info("AUTH", `${conn.provider} | usage shows quota available, released ${released.length || "stale"} 429 lock(s) for ${conn.id?.slice(0, 8)}`);
  return true;
}

function keyLimitResponse(status, type, code, message, retryAfterSec = null, extraHeaders = null) {
  const headers = { "Access-Control-Allow-Origin": "*", ...extraHeaders, "Content-Type": "application/json", "x-should-retry": "false" };
  if (retryAfterSec !== null) headers["Retry-After"] = String(retryAfterSec);
  return new Response(JSON.stringify({ error: { message, type, code } }), { status, headers });
}

function attachHeaders(response, extraHeaders) {
  if (!extraHeaders || !response) return response;
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(extraHeaders)) {
    if (!headers.has(k)) headers.set(k, v);
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/**
 * Enforce API key authentication, key expiry/quota limits, and optional kind ACL.
 * Returns `{ apiKey, apiKeyInfo, settings, trustedInternal }` or `{ error: Response }`.
 */
export async function authorizeModalityRequest(request, {
  kind = null,
  kindLabel = null,
  allowInternal = true,
  settings = null,
  apiKey = undefined,
  corsHeaders = null,
  validateKey = isValidApiKey,
} = {}) {
  const resolvedSettings = settings || await getSettings();
  const resolvedApiKey = apiKey === undefined ? extractApiKey(request) : apiKey;
  let apiKeyInfo = null;

  const trustedInternal = allowInternal ? await isTrustedInternalRequest(request) : false;
  // requireApiKey only decides whether a key is mandatory. A presented valid
  // key still loads its allow-list, expiry, and quota when that switch is off.
  if (!trustedInternal) {
    if (!resolvedApiKey && resolvedSettings.requireApiKey) {
      log.warn("AUTH", "Missing API key (requireApiKey=true)");
      return { error: keyLimitResponse(HTTP_STATUS.UNAUTHORIZED, "authentication_error", "missing_api_key", "Missing API key", null, corsHeaders) };
    }
    if (resolvedApiKey) {
      apiKeyInfo = await validateKey(resolvedApiKey);
      if (!apiKeyInfo && resolvedSettings.requireApiKey) {
        log.warn("AUTH", "Invalid API key (requireApiKey=true)");
        return { error: keyLimitResponse(HTTP_STATUS.UNAUTHORIZED, "authentication_error", "invalid_api_key", "Invalid API key", null, corsHeaders) };
      }
      if (apiKeyInfo) {
        const limitDenied = await checkKeyLimits(apiKeyInfo);
        if (limitDenied) return { error: attachHeaders(limitDenied, corsHeaders) };
      }
    }
  }

  if (kind && !isKindAllowed(apiKeyInfo, kind)) {
    const label = kindLabel || `${kind} requests`;
    log.warn("AUTH", `${label} not allowed for API key`);
    return { error: keyLimitResponse(HTTP_STATUS.FORBIDDEN, "permission_error", "kind_not_allowed", `${label} are not allowed for this API key`, null, corsHeaders) };
  }

  return { apiKey: resolvedApiKey, apiKeyInfo, settings: resolvedSettings, trustedInternal };
}

/** Return a 401/429 Response when an API key is expired or over its limit, else null. */
export async function checkKeyLimits(record, now = new Date()) {
  if (!record) return null;
  const name = record.name || record.id;
  if (isKeyExpired(record, now)) {
    log.warn("AUTH", `key-limits: key "${name}" expired at ${record.expiresAt}`);
    return keyLimitResponse(HTTP_STATUS.UNAUTHORIZED, "authentication_error", "key_expired",
      `API key "${name}" expired at ${record.expiresAt}.`);
  }
  if (!record.limit) return null;
  const status = keyLimitStatus(record, await getApiKeyPeriodUsage(record.key, record.limit.reset, now), now);
  if (!status.blocked) return null;
  const { type, value, reset } = record.limit;
  const period = reset === "never" ? "total" : reset;
  const used = formatLimitAmount(type, status.used);
  log.warn("AUTH", `key-limits: key "${name}" used ${used} of its ${period} limit ${formatLimitAmount(type, value)}`);
  const tail = status.resetsAt ? ` Resets at ${status.resetsAt}.` : " Raise the limit in the dashboard to continue.";
  const retryAfterSec = status.resetsAt ? Math.max(1, Math.ceil((new Date(status.resetsAt) - now) / 1000)) : null;
  return keyLimitResponse(HTTP_STATUS.RATE_LIMITED, "rate_limit_error", "quota_exceeded",
    `API key "${name}" reached its ${period} limit of ${formatLimitAmount(type, value)} (${used} used).${tail}`, retryAfterSec);
}

/**
 * Extract API key from request headers
 */
export function extractApiKey(request) {
  // Check Authorization header first
  const authHeader = request.headers.get("Authorization");
  if (authHeader?.startsWith("Bearer ")) {
    const token = authHeader.slice(7).trim();
    if (token) return token;
  }

  // Check Anthropic x-api-key header
  const xApiKey = request.headers.get("x-api-key");
  if (xApiKey) {
    return xApiKey;
  }

  // Check Gemini x-goog-api-key header
  const googleApiKey = request.headers.get("x-goog-api-key");
  if (googleApiKey) {
    return googleApiKey;
  }

  // Check Gemini ?key= query parameter (matches dashboardGuard.js)
  if (request.nextUrl?.searchParams) {
    return request.nextUrl.searchParams.get("key") || null;
  }
  try {
    return request.url ? new URL(request.url).searchParams.get("key") || null : null;
  } catch {
    return null;
  }
}

/**
 * Validate API key and return key info (including allowedProviders)
 * Returns null if invalid, or the key object if valid
 */
export async function isValidApiKey(apiKey) {
  if (!apiKey) return null;
  return await validateApiKey(apiKey);
}

/**
 * Check if a provider is allowed for a given API key info object.
 * null = all allowed (default). [] = none allowed. [x] = only x.
 *
 * For openai-compatible / anthropic-compatible / custom-embedding providers
 * (whose ids embed a UUID suffix), the connection's node prefix is also
 * accepted as a match — the UUID-suffixed id is not user-meaningful and
 * /v1/models lists these under their prefix alias.
 */
const _nodePrefixCache = new Map(); // id -> { prefix, expires }
const NODE_PREFIX_CACHE_TTL_MS = 30000;
async function getNodePrefix(providerId) {
  const cached = _nodePrefixCache.get(providerId);
  if (cached && cached.expires > Date.now()) return cached.prefix;
  try {
    const node = await getProviderNodeById(providerId);
    const prefix = node?.prefix || null;
    _nodePrefixCache.set(providerId, { prefix, expires: Date.now() + NODE_PREFIX_CACHE_TTL_MS });
    return prefix;
  } catch {
    _nodePrefixCache.set(providerId, { prefix: null, expires: Date.now() + NODE_PREFIX_CACHE_TTL_MS });
    return null;
  }
}
export async function isProviderAllowed(apiKeyInfo, providerIdOrAlias) {
  if (!apiKeyInfo) return true;
  const allowed = apiKeyInfo.allowedProviders;
  if (allowed === null || allowed === undefined) return true; // null = all
  if (!Array.isArray(allowed) || allowed.length === 0) return false; // [] = none
  if (allowed.includes(providerIdOrAlias)) return true;
  const alias = getProviderAlias(providerIdOrAlias);
  if (alias !== providerIdOrAlias && allowed.includes(alias)) return true;
  const resolvedId = resolveProviderId(providerIdOrAlias);
  if (resolvedId !== providerIdOrAlias && allowed.includes(resolvedId)) return true;
  if (isOpenAICompatibleProvider(providerIdOrAlias) || isAnthropicCompatibleProvider(providerIdOrAlias) || isCustomEmbeddingProvider(providerIdOrAlias)) {
    const prefix = await getNodePrefix(providerIdOrAlias);
    if (prefix && allowed.includes(prefix)) return true;
  }
  return false;
}

/**
 * Check if a combo name is allowed for a given API key.
 * null = all allowed (default). [] = none allowed. [x] = only x.
 */
export function isComboAllowed(apiKeyInfo, comboName) {
  if (!apiKeyInfo) return true;
  const name = comboName.startsWith("combo/") ? comboName.slice(6) : comboName;
  const allowed = apiKeyInfo.allowedCombos;
  if (allowed === null || allowed === undefined) return true;
  if (!Array.isArray(allowed) || allowed.length === 0) return false;
  return allowed.includes(name);
}

/**
 * Check if a request kind is allowed for a given API key.
 * Kinds: "llm", "embedding", "image", "tts", "stt", "web"
 * null = all allowed (default). [] = none allowed. [x] = only x.
 */
export function isKindAllowed(apiKeyInfo, kind) {
  if (!apiKeyInfo) return true;
  const allowed = apiKeyInfo.allowedKinds;
  if (allowed === null || allowed === undefined) return true; // null = all
  if (!Array.isArray(allowed) || allowed.length === 0) return false; // [] = none
  return allowed.includes(kind);
}

