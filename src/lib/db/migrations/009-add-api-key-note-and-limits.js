// Migration 009: add note, usage limit, and expiry columns to apiKeys plus
// usageHistory(apiKey, timestamp) index for per-key quota checks.
// Idempotent — safe to re-run on existing databases.
export default {
  version: 9,
  name: "add-api-key-note-and-limits",
  up(db) {
    const rows = db.all("PRAGMA table_info(apiKeys)");
    const columns = Array.isArray(rows) ? rows.map((row) => row.name) : [];
    const additions = [
      ["note", "TEXT"],
      ["limitType", "TEXT"],
      ["limitValue", "REAL"],
      ["limitReset", "TEXT"],
      ["expiresAt", "TEXT"],
    ];
    for (const [col, type] of additions) {
      if (!columns.includes(col)) {
        db.exec(`ALTER TABLE apiKeys ADD COLUMN ${col} ${type}`);
      }
    }
    db.exec("CREATE INDEX IF NOT EXISTS idx_uh_key_ts ON usageHistory(apiKey, timestamp)");
  },
};
