#!/usr/bin/env node

const fs = require("node:fs");
const path = require("node:path");
const { createRequire } = require("node:module");

function syncFile(filePath) {
  const fd = fs.openSync(filePath, "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function syncDirectory(directory) {
  try {
    const fd = fs.openSync(directory, "r");
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // Some filesystems do not allow fsync on directories; the rename is still atomic.
  }
}

function createNodeSqliteAdapter(DatabaseSync) {
  return class NodeSqliteCompat {
    constructor(filePath, options = {}) {
      if (options?.fileMustExist && !fs.existsSync(filePath)) {
        throw new Error(`SQLite database file does not exist: ${filePath}`);
      }
      this.db = new DatabaseSync(filePath, { readOnly: Boolean(options?.readonly) });
    }

    pragma(statement, options) {
      const row = this.db.prepare(`PRAGMA ${statement}`).get();
      if (options?.simple) {
        return row ? Object.values(row)[0] : undefined;
      }
      return row;
    }

    exec(sql) {
      return this.db.exec(sql);
    }

    prepare(sql) {
      return this.db.prepare(sql);
    }

    close() {
      return this.db.close();
    }
  };
}

function loadDatabaseConstructor() {
  const appRoot = process.env.APP_ROOT || process.cwd();
  const requireFromApp = createRequire(path.join(appRoot, "package.json"));
  try {
    const BetterSqlite = requireFromApp("better-sqlite3");
    const probe = new BetterSqlite(":memory:");
    probe.close();
    return BetterSqlite;
  } catch (betterError) {
    try {
      const { DatabaseSync } = require("node:sqlite");
      return createNodeSqliteAdapter(DatabaseSync);
    } catch {
      throw betterError;
    }
  }
}

function validateSqlite(filePath, Database = loadDatabaseConstructor()) {
  if (!fs.existsSync(filePath)) return false;
  let db;
  try {
    db = new Database(filePath, { readonly: true, fileMustExist: true });
    return db.pragma("integrity_check", { simple: true }) === "ok";
  } catch {
    return false;
  } finally {
    try {
      db?.close();
    } catch {
      // The validation result is already determined.
    }
  }
}

function copyMissing(source, target, relative = "") {
  fs.mkdirSync(target, { recursive: true });
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    const sourcePath = path.join(source, entry.name);
    const relativePath = path.join(relative, entry.name);
    if (relativePath === path.join("db", "data.sqlite") || relativePath.startsWith(`db${path.sep}data.sqlite-`)) continue;

    const targetPath = path.join(target, entry.name);
    if (entry.isDirectory() && !entry.isSymbolicLink()) {
      copyMissing(sourcePath, targetPath, relativePath);
    } else if (!fs.existsSync(targetPath)) {
      fs.cpSync(sourcePath, targetPath, {
        recursive: true,
        force: false,
        errorOnExist: false,
        dereference: false,
      });
    }
  }
}

function writeMarker(markerPath) {
  const temporaryPath = `${markerPath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(temporaryPath, "migrated\n", { mode: 0o600 });
  syncFile(temporaryPath);
  fs.renameSync(temporaryPath, markerPath);
  syncDirectory(path.dirname(markerPath));
}

function cleanStagingDirectories(dataDir) {
  for (const entry of fs.readdirSync(dataDir, { withFileTypes: true })) {
    if (entry.isDirectory() && entry.name.startsWith(".legacy-migration-")) {
      fs.rmSync(path.join(dataDir, entry.name), { recursive: true, force: true });
    }
  }
}

// true = owner alive, false = owner gone, null = cannot tell.
// `ownerPid` is null when the lock dir exists without a readable owner.json, i.e.
// a crash between mkdir and the write — no liveness signal, so age decides there.
function lockOwnerPid(lockPath) {
  try {
    const owner = JSON.parse(fs.readFileSync(path.join(lockPath, "owner.json"), "utf8"));
    return Number.isInteger(owner.pid) && owner.pid > 0 ? owner.pid : null;
  } catch {
    return null;
  }
}

function isLockOwnerAlive(lockPath) {
  const pid = lockOwnerPid(lockPath);
  if (!pid) return null;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "ESRCH" ? false : null;
  }
}

function acquireMigrationLock(dataDir, { staleMs = 6 * 60 * 60 * 1000 } = {}) {
  const lockPath = path.join(dataDir, ".legacy-migration.lock");
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const tryCreate = () => {
    fs.mkdirSync(lockPath);
    fs.writeFileSync(path.join(lockPath, "owner.json"), JSON.stringify({ pid: process.pid, token, startedAt: new Date().toISOString() }));
    return true;
  };

  try {
    tryCreate();
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    let stale = false;
    try {
      stale = Date.now() - fs.statSync(lockPath).mtimeMs > staleMs;
    } catch {
      stale = false;
    }
    if (!stale && isLockOwnerAlive(lockPath) === false) {
      // Owner is gone (OOM-kill / force stop): reclaim now, no stale wait.
      stale = true;
    }
    if (!stale && lockOwnerPid(lockPath) === null) {
      // Crashed between mkdir and writing owner.json: no pid to probe, so fall
      // back to a short age instead of the full 6h window.
      let ageMs = 0;
      try {
        ageMs = Date.now() - fs.statSync(lockPath).mtimeMs;
      } catch {
        ageMs = 0;
      }
      if (ageMs > 30_000) stale = true;
    }
    if (stale) {
      fs.rmSync(lockPath, { recursive: true, force: true });
      tryCreate();
    } else {
      throw new Error(`Legacy migration is already running for ${dataDir}`);
    }
  }

  return () => {
    try {
      const owner = JSON.parse(fs.readFileSync(path.join(lockPath, "owner.json"), "utf8"));
      if (owner.token !== token) return;
    } catch {
      return;
    }
    fs.rmSync(lockPath, { recursive: true, force: true });
  };
}

function migrateLegacyVolume(options = {}) {
  const dataDir = path.resolve(options.dataDir || process.env.DATA_DIR || "/app/data");
  fs.mkdirSync(dataDir, { recursive: true });
  const release = acquireMigrationLock(dataDir);
  try {
    return migrateLegacyVolumeUnlocked({ ...options, dataDir });
  } finally {
    release();
  }
}

function migrateLegacyVolumeUnlocked({
  dataDir = process.env.DATA_DIR || "/app/data",
  migrationDir = process.env.MIGRATION_DATA_DIR || "/migration-data",
  Database = loadDatabaseConstructor(),
} = {}) {
  const resolvedDataDir = path.resolve(dataDir);
  const resolvedMigrationDir = path.resolve(migrationDir);
  const destinationDb = path.join(resolvedDataDir, "db", "data.sqlite");
  const markerPath = path.join(resolvedDataDir, "db", ".legacy-volume-migrated");

  fs.mkdirSync(path.join(resolvedDataDir, "db"), { recursive: true });
  cleanStagingDirectories(resolvedDataDir);

  const destinationExists = fs.existsSync(destinationDb);
  const markerExists = fs.existsSync(markerPath);
  if (markerExists && destinationExists) {
    if (fs.existsSync(resolvedMigrationDir)) {
      copyMissing(resolvedMigrationDir, resolvedDataDir);
    }
    return { status: "already-migrated", destinationDb };
  }

  const destinationValid = destinationExists && validateSqlite(destinationDb, Database);
  if (markerExists && !destinationValid) {
    fs.rmSync(markerPath, { force: true });
  }
  if (!fs.existsSync(resolvedMigrationDir)) {
    if (destinationExists && !destinationValid) {
      throw new Error(`Canonical database is invalid and no migration source exists: ${destinationDb}`);
    }
    writeMarker(markerPath);
    return { status: "no-migration-source", destinationDb };
  }

  const stagingDir = path.join(resolvedDataDir, `.legacy-migration-${process.pid}-${Date.now()}`);
  fs.cpSync(resolvedMigrationDir, stagingDir, {
    recursive: true,
    force: false,
    errorOnExist: false,
    dereference: false,
  });

  try {
    const stagedDb = path.join(stagingDir, "db", "data.sqlite");
    const stagedDbExists = fs.existsSync(stagedDb);
    if (!destinationValid) {
      for (const suffix of ["-wal", "-shm"]) {
        if (fs.existsSync(`${stagedDb}${suffix}`)) {
          throw new Error(`Migration source contains an active SQLite sidecar (${path.basename(stagedDb + suffix)}); checkpoint it before migration`);
        }
      }
      if (stagedDbExists && !validateSqlite(stagedDb, Database)) {
        throw new Error(`Migration source contains an invalid SQLite database: ${stagedDb}`);
      }
    }

    copyMissing(stagingDir, resolvedDataDir);

    if (destinationValid) {
      writeMarker(markerPath);
      return { status: "preserved-existing-database", destinationDb };
    }
    if (stagedDbExists) {
      if (destinationExists) {
        const backupPath = `${destinationDb}.invalid-${Date.now()}-${process.pid}`;
        fs.renameSync(destinationDb, backupPath);
        for (const suffix of ["-wal", "-shm"]) {
          const sidecar = `${destinationDb}${suffix}`;
          if (fs.existsSync(sidecar)) fs.renameSync(sidecar, `${backupPath}${suffix}`);
        }
      }
      fs.mkdirSync(path.dirname(destinationDb), { recursive: true });
      fs.renameSync(stagedDb, destinationDb);
      syncDirectory(path.dirname(destinationDb));
      if (!validateSqlite(destinationDb, Database)) {
        throw new Error(`Migrated database failed validation: ${destinationDb}`);
      }
      writeMarker(markerPath);
      return { status: "migrated", destinationDb };
    }
    if (destinationExists) {
      throw new Error(`Canonical database is invalid and migration source has no SQLite database: ${destinationDb}`);
    }
    writeMarker(markerPath);
    return { status: "copied-non-sqlite-migration", destinationDb };
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }
}

if (require.main === module) {
  try {
    const result = migrateLegacyVolume();
    console.log(`[migration] ${result.status}`);
  } catch (error) {
    console.error(`[migration] ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = { acquireMigrationLock, copyMissing, loadDatabaseConstructor, migrateLegacyVolume, validateSqlite };
