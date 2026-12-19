import { randomUUID } from "node:crypto";
import { getAdapter } from "../driver.js";
import { limitPeriodBounds } from "../../../shared/utils/keyLimits.js";

function limitFromColumns(row) {
  if (!row.limitType || !(row.limitValue > 0)) return null;
  return { type: row.limitType, value: row.limitValue, reset: row.limitReset || "never" };
}

function limitToColumns(limit) {
  return limit ? [limit.type, limit.value, limit.reset] : [null, null, null];
}

// Parse a JSON TEXT column with null=all / []=none semantics.
// DB NULL → null (all allowed). DB "[]" → [] (none). DB "[x]" → [x].
function parsePermList(raw) {
  if (raw === null || raw === undefined) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

// Serialize back: null → null (DB NULL), [] → "[]", [x] → "[x]"
function serializePermList(val) {
  if (val === null || val === undefined) return null;
  return JSON.stringify(Array.isArray(val) ? val : []);
}

function rowToKey(row) {
  if (!row) return null;
  return {
    id: row.id,
    key: row.key,
    name: row.name,
    note: row.note || null,
    machineId: row.machineId,
    isActive: row.isActive === 1 || row.isActive === true,
    createdAt: row.createdAt,
    allowedProviders: parsePermList(row.allowedProviders),
    allowedCombos: parsePermList(row.allowedCombos),
    allowedKinds: parsePermList(row.allowedKinds),
    limit: limitFromColumns(row),
    expiresAt: row.expiresAt || null,
  };
}

export async function getApiKeys() {
  const db = await getAdapter();
  const rows = db.all(`SELECT * FROM apiKeys ORDER BY createdAt ASC`);
  return rows.map(rowToKey);
}

export async function getApiKeyById(id) {
  const db = await getAdapter();
  const row = db.get(`SELECT * FROM apiKeys WHERE id = ?`, [id]);
  return rowToKey(row);
}

export async function createApiKey(name, machineId, limits = {}) {
  if (!machineId) throw new Error("machineId is required");
  const [db, { generateApiKeyWithMachine }] = await Promise.all([
    getAdapter(),
    import("@/shared/utils/apiKey"),
  ]);
  const result = generateApiKeyWithMachine(machineId);
  const apiKey = {
    id: randomUUID(),
    name,
    note: limits.note || null,
    key: result.key,
    machineId,
    isActive: true,
    createdAt: new Date().toISOString(),
    allowedProviders: null,
    allowedCombos: null,
    allowedKinds: null,
    limit: limits.limit || null,
    expiresAt: limits.expiresAt || null,
  };
  db.run(
    `INSERT INTO apiKeys(id, key, name, note, machineId, isActive, createdAt, allowedProviders, allowedCombos, allowedKinds, limitType, limitValue, limitReset, expiresAt) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      apiKey.id, apiKey.key, apiKey.name, apiKey.note, apiKey.machineId, 1, apiKey.createdAt,
      null, null, null,
      ...limitToColumns(apiKey.limit), apiKey.expiresAt,
    ]
  );
  return apiKey;
}

export async function updateApiKey(id, data) {
  const db = await getAdapter();
  let result = null;
  db.transaction(() => {
    const row = db.get(`SELECT * FROM apiKeys WHERE id = ?`, [id]);
    if (!row) return;
    const current = rowToKey(row);
    // Merge: only override fields explicitly present in data
    const merged = { ...current };
    if (data.isActive !== undefined) merged.isActive = data.isActive;
    if (data.name !== undefined) merged.name = data.name;
    if ("note" in data) merged.note = data.note || null;
    if ("allowedProviders" in data) merged.allowedProviders = data.allowedProviders;
    if ("allowedCombos" in data) merged.allowedCombos = data.allowedCombos;
    if ("allowedKinds" in data) merged.allowedKinds = data.allowedKinds;
    if ("limit" in data) merged.limit = data.limit || null;
    if ("expiresAt" in data) merged.expiresAt = data.expiresAt || null;
    db.run(
      `UPDATE apiKeys SET key = ?, name = ?, note = ?, machineId = ?, isActive = ?, allowedProviders = ?, allowedCombos = ?, allowedKinds = ?, limitType = ?, limitValue = ?, limitReset = ?, expiresAt = ? WHERE id = ?`,
      [
        merged.key,
        merged.name,
        merged.note || null,
        merged.machineId,
        merged.isActive ? 1 : 0,
        serializePermList(merged.allowedProviders),
        serializePermList(merged.allowedCombos),
        serializePermList(merged.allowedKinds),
        ...limitToColumns(merged.limit),
        merged.expiresAt || null,
        id,
      ]
    );
    result = merged;
  });
  return result;
}

export async function deleteApiKey(id) {
  const db = await getAdapter();
  const res = db.run(`DELETE FROM apiKeys WHERE id = ?`, [id]);
  return (res?.changes ?? 0) > 0;
}

export async function validateApiKey(key) {
  const db = await getAdapter();
  const row = db.get(`SELECT * FROM apiKeys WHERE key = ?`, [key]);
  if (!row || (row.isActive !== 1 && row.isActive !== true)) return null;
  return rowToKey(row);
}

/** Spend of `key` in its limit's current reset period: { cost, tokens }. */
export async function getApiKeyPeriodUsage(key, reset, now = new Date()) {
  const db = await getAdapter();
  const { start } = limitPeriodBounds(reset, now);
  const row = db.get(
    `SELECT COALESCE(SUM(cost), 0) AS cost, COALESCE(SUM(promptTokens + completionTokens), 0) AS tokens
     FROM usageHistory WHERE apiKey = ?${start ? " AND timestamp >= ?" : ""}`,
    start ? [key, start.toISOString()] : [key]
  );
  return { cost: row?.cost || 0, tokens: row?.tokens || 0 };
}
