"use strict";

// Read-only SQLite inspection for the `dbs` section of the snapshot (docs/SPEC.md §6, §7).
//
// Every path is resolved and de-duplicated, then opened with `node:sqlite` in read-only mode.
// A file that is missing (or is not a regular file) is never created or opened: it is reported
// as ok:false with error "File not found". Any open or read failure is reported per file and
// never thrown, so one unreadable database cannot take down a collection cycle.

const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const MAX_TABLES = 60;
const MAX_ERROR_LENGTH = 200;
// Row counts are the only expensive part of an inspection: SQLite's COUNT(*) walks the whole
// table B-tree. So a tick never repeats every count on a large database: a count is cached per
// database and table and reused for COUNT_TTL_MS; once it is older than that, at most
// COUNT_REFRESH_PER_COLLECT expired counts are redone per database during one collect() call,
// oldest first (round-robin), and the rest keep their last known value until a later tick.
// With 60 tables and a 2 s tick a full pass takes 10 ticks (20 s), so each table is recounted
// roughly every 30-50 s. Tables seen for the first time are always counted immediately.
const COUNT_TTL_MS = 30000;
const COUNT_REFRESH_PER_COLLECT = 6;
// SQLite reserves every case variant of the "sqlite_" prefix, so the internal tables
// (sqlite_sequence, sqlite_stat1, ...) are exactly the names that start with that literal prefix.
// GLOB is used instead of LIKE because in LIKE the "_" is a single-character wildcard and ASCII
// matching is case-insensitive: `name NOT LIKE 'sqlite_%'` would also hide user tables such as
// "SQLiteUsers", "sqliteXlog" or "sqlite3".
const TABLE_LIST_SQL =
  `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB 'sqlite_*' ` +
  `ORDER BY name LIMIT ${MAX_TABLES}`;

// Loaded lazily so requiring this module never fails on a runtime without node:sqlite;
// collect() turns a missing module into a per-file error instead.
let DatabaseSyncCtor = null;
function getDatabaseSync() {
  if (!DatabaseSyncCtor) {
    ({ DatabaseSync: DatabaseSyncCtor } = require("node:sqlite"));
  }
  return DatabaseSyncCtor;
}

// Whether `new DatabaseSync(path, { readOnly: true })` is honoured on this runtime.
// Probed once against an in-memory database: a read-only connection refuses CREATE TABLE.
let readOnlyOptionSupported = null;
function supportsReadOnlyOption() {
  if (readOnlyOptionSupported !== null) return readOnlyOptionSupported;
  const DatabaseSync = getDatabaseSync();
  let probe = null;
  try {
    probe = new DatabaseSync(":memory:", { readOnly: true });
    try {
      probe.exec("CREATE TABLE probe_should_fail (x)");
      // The option was accepted but not enforced.
      readOnlyOptionSupported = false;
    } catch {
      readOnlyOptionSupported = true;
    }
  } catch {
    // The runtime rejected the option itself.
    readOnlyOptionSupported = false;
  } finally {
    if (probe) {
      try {
        probe.close();
      } catch {
        // Nothing useful to do with a failed close of the probe handle.
      }
    }
  }
  return readOnlyOptionSupported;
}

// SQLite URI filename that asks SQLite itself for a read-only connection (mode=ro). The file
// URL encoder escapes spaces, '#', '%' and non-ASCII characters so SQLite decodes the exact
// path back. Only used when the runtime rejects or ignores `{ readOnly: true }`.
function readOnlyUri(file) {
  const url = pathToFileURL(path.resolve(file));
  url.search = "mode=ro";
  return url.href;
}

// SQLite URI filename that opens the file read-only and tells SQLite the file cannot change
// (immutable=1): no locks, no WAL/journal replay and no -shm / -wal sidecars. Only used as a
// fallback for a cleanly closed database when SQLite cannot get the directory write access it
// needs to create the wal-index, and never when a -wal or rollback journal may hold changes.
function immutableUri(file) {
  const url = pathToFileURL(path.resolve(file));
  url.search = "mode=ro&immutable=1";
  return url.href;
}

function openForInspection(DatabaseSync, file, { readOnlyOption = true } = {}) {
  if (readOnlyOption) {
    return new DatabaseSync(file, { readOnly: true });
  }
  // Runtime without a working `readOnly` option: open through a SQLite URI filename with
  // mode=ro, which makes SQLite open the file with SQLITE_OPEN_READONLY. No write-capable
  // handle is ever created, so the fallback also works for files the service user may read
  // but not write. PRAGMA query_only is set as a second layer; if the URI cannot be opened
  // (for example a build without URI filename support) the error propagates and the file is
  // reported as ok:false. There is deliberately no read-write open as a last resort.
  const db = new DatabaseSync(readOnlyUri(file));
  try {
    db.exec("PRAGMA query_only = ON");
  } catch (err) {
    try {
      db.close();
    } catch {
      // Ignore: the original error is the one worth reporting.
    }
    throw err;
  }
  return db;
}

function safeFileSize(file) {
  try {
    const st = fs.statSync(file);
    return st.isFile() ? st.size : 0;
  } catch {
    return 0;
  }
}

// Errors that mean SQLite could not get the write access it wants beside the database file
// (SQLITE_CANTOPEN / SQLITE_READONLY, including extended codes). Locking errors (BUSY, LOCKED),
// corrupt files and non-database files are deliberately not in this set: an immutable open
// would bypass a lock or hide the real error.
function isSidecarBlockedError(err) {
  const raw = err && typeof err.errcode === "number" ? err.errcode : null;
  const primary = raw === null ? null : raw & 0xff;
  if (primary === 14 || primary === 8) return true;
  const message = err && typeof err.message === "string" ? err.message : "";
  return /unable to open database file|readonly|read-only/i.test(message);
}

// An immutable read is only exact when nothing can be pending in a sidecar: no non-empty -wal
// and no rollback journal. A zero-length -wal (left behind by some tools) holds no frames and
// is safe; any data in a -shm file is rebuilt from the database when the -wal is empty.
function canUseImmutableFallback(file, walBytes) {
  return walBytes === 0 && safeFileSize(file + "-journal") === 0;
}

function openImmutableForInspection(DatabaseSync, file) {
  const db = new DatabaseSync(immutableUri(file));
  try {
    db.exec("PRAGMA query_only = ON");
  } catch (err) {
    try {
      db.close();
    } catch {
      // Ignore: the original error is the one worth reporting.
    }
    throw err;
  }
  return db;
}

function quoteIdent(name) {
  return '"' + String(name).replace(/"/g, '""') + '"';
}

function readNumericPragma(db, name) {
  const row = db.prepare(`PRAGMA ${name}`).get();
  if (!row) return null;
  const value = row[name];
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "bigint") return Number(value);
  return null;
}

function toCount(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "bigint") {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

// Keep error text short and free of machine-specific paths: the database path is replaced by
// its base name, whitespace is collapsed and the result is capped at MAX_ERROR_LENGTH chars.
function shortError(err, file) {
  let message = err && typeof err.message === "string" ? err.message : String(err == null ? "" : err);
  if (file) {
    const base = path.basename(file);
    message = message.split(file).join(base);
    const posix = file.split(path.sep).join("/");
    if (posix !== file) message = message.split(posix).join(base);
    // Also drop any directory prefix that leads to this file, so no machine-specific
    // directory survives in the message (native and posix spellings).
    const dir = path.dirname(file);
    if (dir && dir !== path.dirname(dir)) {
      for (const prefix of new Set([dir + path.sep, dir.split(path.sep).join("/") + "/"])) {
        message = message.split(prefix).join("");
      }
    }
  }
  message = message.replace(/\s+/g, " ").trim();
  if (!message) message = "Could not read database";
  if (message.length > MAX_ERROR_LENGTH) {
    // Trim to fit the ellipsis without cutting a surrogate pair in half.
    let cut = MAX_ERROR_LENGTH - 3;
    const last = message.charCodeAt(cut - 1);
    if (last >= 0xd800 && last <= 0xdbff) cut -= 1;
    message = message.slice(0, cut) + "...";
  }
  return message;
}

function missingRecord(file) {
  return {
    id: "db:" + file,
    name: path.basename(file),
    path: file,
    sizeBytes: 0,
    walBytes: 0,
    shmBytes: 0,
    pageSize: null,
    pageCount: null,
    freelistCount: null,
    tableCount: 0,
    tables: [],
    ok: false,
    error: "File not found",
  };
}

// `count` false reuses the cached row count (cachedRows) and skips the COUNT(*) query; the
// column count comes from the in-memory schema and is cheap enough to read on every tick.
function inspectTable(db, name, { count = true, cachedRows = null } = {}) {
  const quoted = quoteIdent(name);

  let columns = 0;
  try {
    const info = db.prepare(`PRAGMA table_info(${quoted})`).all();
    columns = Array.isArray(info) ? info.length : 0;
  } catch {
    columns = 0;
  }

  let rows = cachedRows;
  if (count) {
    try {
      const row = db.prepare(`SELECT COUNT(*) AS n FROM ${quoted}`).get();
      rows = row ? toCount(row.n) : null;
    } catch {
      rows = null;
    }
  }

  return { name, rows, columns };
}

// state = { counts: Map<path, Map<tableName, { rows, at }>>, now(), ttlMs, refreshBudget }
function readInspection(db, file, state, { sizeBytes, walBytes, shmBytes }) {
  const pageSize = readNumericPragma(db, "page_size");
  const pageCount = readNumericPragma(db, "page_count");
  const freelistCount = readNumericPragma(db, "freelist_count");

  const tableRows = db.prepare(TABLE_LIST_SQL).all();
  const names = [];
  for (const row of Array.isArray(tableRows) ? tableRows : []) {
    const name = row ? row.name : null;
    if (typeof name !== "string") continue;
    if (names.length >= MAX_TABLES) break;
    names.push(name);
  }

  const nowMs = state.now();
  let entry = state.counts.get(file);
  if (!entry) {
    entry = new Map();
    state.counts.set(file, entry);
  }
  // Drop cached counts of tables that no longer exist (renamed or dropped since the last tick).
  const present = new Set(names);
  for (const cachedName of [...entry.keys()]) {
    if (!present.has(cachedName)) entry.delete(cachedName);
  }

  // Expired cached counts, oldest first; only the first `refreshBudget` of them are redone
  // during this call. Tables without a cached count are always counted.
  const expired = [];
  for (const name of names) {
    const cached = entry.get(name);
    if (cached && nowMs - cached.at >= state.ttlMs) expired.push(name);
  }
  expired.sort((a, b) => entry.get(a).at - entry.get(b).at || (a < b ? -1 : a > b ? 1 : 0));
  const refreshNow = new Set(expired.slice(0, state.refreshBudget));

  const tables = [];
  for (const name of names) {
    const cached = entry.get(name);
    const countNow = !cached || refreshNow.has(name);
    const table = inspectTable(db, name, {
      count: countNow,
      cachedRows: cached ? cached.rows : null,
    });
    if (countNow) entry.set(name, { rows: table.rows, at: nowMs });
    tables.push(table);
  }

  return {
    id: "db:" + file,
    name: path.basename(file),
    path: file,
    sizeBytes,
    walBytes,
    shmBytes,
    pageSize,
    pageCount,
    freelistCount,
    tableCount: tables.length,
    tables,
    ok: true,
    error: null,
  };
}

function closeQuietly(db) {
  if (!db) return;
  try {
    db.close();
  } catch {
    // Closing is best-effort; the handle is gone once this function returns either way.
  }
}

function inspectFile(file, state) {
  let stat = null;
  try {
    stat = fs.statSync(file);
  } catch {
    stat = null;
  }
  if (!stat || !stat.isFile()) {
    state.counts.delete(file);
    return missingRecord(file);
  }

  const sizeBytes = stat.size;
  const walBytes = safeFileSize(file + "-wal");
  const shmBytes = safeFileSize(file + "-shm");
  const sizes = { sizeBytes, walBytes, shmBytes };
  const immutableAllowed = canUseImmutableFallback(file, walBytes);

  let db = null;
  try {
    const DatabaseSync = getDatabaseSync();
    try {
      db = openForInspection(DatabaseSync, file, { readOnlyOption: supportsReadOnlyOption() });
      return readInspection(db, file, state, sizes);
    } catch (err) {
      closeQuietly(db);
      db = null;
      // A cleanly closed WAL database in an unwritable directory (or on a read-only mount)
      // fails because SQLite cannot get the directory write access it needs for the -shm
      // wal-index. With no pending -wal or journal, an immutable read is exact and creates no
      // sidecars. Locking, corruption and non-database errors are left alone: immutable would
      // bypass a lock or hide the real error.
      if (!immutableAllowed || !isSidecarBlockedError(err)) throw err;
      state.counts.delete(file);
      db = openImmutableForInspection(DatabaseSync, file);
      return readInspection(db, file, state, sizes);
    }
  } catch (err) {
    // A failed inspection leaves nothing worth reusing: the next collect() starts from fresh reads.
    state.counts.delete(file);
    return {
      id: "db:" + file,
      name: path.basename(file),
      path: file,
      sizeBytes,
      walBytes,
      shmBytes,
      pageSize: null,
      pageCount: null,
      freelistCount: null,
      tableCount: 0,
      tables: [],
      ok: false,
      error: shortError(err, file),
    };
  } finally {
    closeQuietly(db);
  }
}

function normalizeFiles(files) {
  const input = typeof files === "string" ? [files] : Array.isArray(files) ? files : [];
  const seen = new Set();
  const resolved = [];
  const caseInsensitive = process.platform === "win32" || process.platform === "darwin";
  for (const entry of input) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (trimmed.length === 0) continue;
    const abs = path.resolve(trimmed);
    const key = caseInsensitive ? abs.toLowerCase() : abs;
    if (seen.has(key)) continue;
    seen.add(key);
    resolved.push(abs);
  }
  return resolved;
}

// Sorted by name using plain code-unit order, the same order SQLite's `ORDER BY name` gives
// the table list inside each database, so the snapshot validator's `a.name <= b.name` check
// holds on every host regardless of locale. Ties (two directories holding the same file name)
// fall back to the absolute path, which keeps the order total and input-independent.
function compareDbs(a, b) {
  if (a.name < b.name) return -1;
  if (a.name > b.name) return 1;
  if (a.path < b.path) return -1;
  if (a.path > b.path) return 1;
  return 0;
}

/**
 * Create a collector for SQLite database files.
 *
 * Row counts are cached per table for `countTtlMs` (default COUNT_TTL_MS) and refreshed
 * round-robin, at most `countRefreshBudget` (default COUNT_REFRESH_PER_COLLECT) expired
 * counts per database per collect() call. `now` (default Date.now) is injectable for tests.
 *
 * @param {{ files?: string[], now?: () => number, countTtlMs?: number, countRefreshBudget?: number }} [options]
 * @returns {{ collect(): { dbs: object[] } }}
 */
function createSqliteCollector(options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const resolvedFiles = normalizeFiles(opts.files);
  const state = {
    counts: new Map(),
    now: typeof opts.now === "function" ? opts.now : Date.now,
    ttlMs:
      typeof opts.countTtlMs === "number" && Number.isFinite(opts.countTtlMs) && opts.countTtlMs >= 0
        ? opts.countTtlMs
        : COUNT_TTL_MS,
    refreshBudget:
      Number.isInteger(opts.countRefreshBudget) && opts.countRefreshBudget >= 0
        ? opts.countRefreshBudget
        : COUNT_REFRESH_PER_COLLECT,
  };

  return {
    collect() {
      const dbs = resolvedFiles.map((file) => inspectFile(file, state));
      dbs.sort(compareDbs);
      return { dbs };
    },
  };
}

module.exports = {
  createSqliteCollector,
  openForInspection,
  readOnlyUri,
  immutableUri,
  canUseImmutableFallback,
  shortError,
  MAX_TABLES,
  MAX_ERROR_LENGTH,
  COUNT_TTL_MS,
  COUNT_REFRESH_PER_COLLECT,
};
