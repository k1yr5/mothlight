"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { DatabaseSync } = require("node:sqlite");

const {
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
} = require("../src/collectors/sqlite.js");

const RECORD_KEYS = [
  "id",
  "name",
  "path",
  "sizeBytes",
  "walBytes",
  "shmBytes",
  "pageSize",
  "pageCount",
  "freelistCount",
  "tableCount",
  "tables",
  "ok",
  "error",
];

function tempDir(t, prefix = "mothlight-sqlite-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

// Creates (or reopens) a database file, runs optional SQL and closes it again. The SQL runs
// inside one transaction by default so fixtures with many statements stay fast on slow disks;
// pass { transaction: false } for statements that cannot run inside one (journal_mode switches).
function createDb(file, sql, { transaction = true } = {}) {
  const db = new DatabaseSync(file);
  try {
    if (!sql) return file;
    if (!transaction) {
      db.exec(sql);
      return file;
    }
    db.exec("BEGIN");
    try {
      db.exec(sql);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  } finally {
    db.close();
  }
  return file;
}

function openReadOnly(file) {
  return new DatabaseSync(file, { readOnly: true });
}

function snapshotFile(file) {
  const data = fs.readFileSync(file);
  const st = fs.statSync(file);
  return {
    hash: crypto.createHash("sha256").update(data).digest("hex"),
    bytes: data.length,
    mtimeMs: st.mtimeMs,
    size: st.size,
  };
}

function listDir(dir) {
  return fs.readdirSync(dir).sort();
}

function collectAll(files) {
  const result = createSqliteCollector({ files }).collect();
  assert.deepEqual(Object.keys(result), ["dbs"]);
  assert.ok(Array.isArray(result.dbs));
  return result.dbs;
}

function collectOne(file, extraFiles = []) {
  const abs = path.resolve(file);
  const dbs = collectAll([abs, ...extraFiles]);
  const record = dbs.find((d) => d.path === abs);
  assert.ok(record, `expected a record for ${file}`);
  return record;
}

function directPragmas(file) {
  const db = openReadOnly(file);
  try {
    return {
      pageSize: db.prepare("PRAGMA page_size").get().page_size,
      pageCount: db.prepare("PRAGMA page_count").get().page_count,
      freelistCount: db.prepare("PRAGMA freelist_count").get().freelist_count,
    };
  } finally {
    db.close();
  }
}

test("returns an empty dbs list when no files are configured", () => {
  assert.deepEqual(createSqliteCollector().collect(), { dbs: [] });
  assert.deepEqual(createSqliteCollector({}).collect(), { dbs: [] });
  assert.deepEqual(createSqliteCollector({ files: [] }).collect(), { dbs: [] });
  assert.deepEqual(createSqliteCollector({ files: null }).collect(), { dbs: [] });
  assert.deepEqual(createSqliteCollector({ files: [null, 42, "", undefined] }).collect(), { dbs: [] });
  assert.deepEqual(createSqliteCollector({ files: ["   ", "\t", "\r\n"] }).collect(), { dbs: [] });
  assert.deepEqual(createSqliteCollector({ files: 7 }).collect(), { dbs: [] });
  assert.deepEqual(createSqliteCollector(null).collect(), { dbs: [] });
  assert.deepEqual(createSqliteCollector(undefined).collect(), { dbs: [] });
  assert.deepEqual(createSqliteCollector("not options").collect(), { dbs: [] });
  assert.deepEqual(createSqliteCollector({ files: [] }, "ignored").collect(), { dbs: [] });
});

test("ignores blank entries and accepts a single path string", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "solo.sqlite");
  createDb(file, "CREATE TABLE t (a); INSERT INTO t VALUES (1);");

  const dbs = collectAll(["", "   ", file, "\t", file]);
  assert.equal(dbs.length, 1);
  assert.equal(dbs[0].path, file);
  assert.equal(dbs[0].ok, true);
  assert.deepEqual(dbs[0].tables, [{ name: "t", rows: 1, columns: 1 }]);

  // A lone string is treated like a one-element list; padded paths are trimmed.
  const single = createSqliteCollector({ files: `  ${file}  ` }).collect();
  assert.equal(single.dbs.length, 1);
  assert.equal(single.dbs[0].path, file);
  assert.equal(single.dbs[0].ok, true);
});

test("shortError: one line, no directory paths, capped at 200 characters", () => {
  const file = path.join(os.tmpdir(), "mothlight-sqlite-err", "shop.sqlite");
  const dir = path.dirname(file);
  const posixFile = file.split(path.sep).join("/");
  const posixDir = dir.split(path.sep).join("/");

  assert.equal(MAX_ERROR_LENGTH, 200);
  assert.equal(shortError(new Error("file is not a database"), file), "file is not a database");
  assert.equal(
    shortError(new Error(`unable to open ${file}: locked`), file),
    "unable to open shop.sqlite: locked"
  );
  assert.equal(
    shortError(new Error(`cannot read ${posixFile} (busy)`), file),
    "cannot read shop.sqlite (busy)"
  );
  assert.equal(
    shortError(new Error(`failed at ${dir}${path.sep}other.sqlite`), file),
    "failed at other.sqlite"
  );
  assert.equal(
    shortError(new Error(`failed at ${posixDir}/other.sqlite`), file),
    "failed at other.sqlite"
  );
  assert.equal(shortError(new Error("  disk\n I/O   error\tretry  "), file), "disk I/O error retry");
  assert.equal(shortError(new Error("   "), file), "Could not read database");
  assert.equal(shortError(null, file), "Could not read database");
  assert.equal(shortError("plain string", file), "plain string");

  const long = shortError(new Error("x".repeat(500)), file);
  assert.equal(long.length, 200);
  assert.ok(long.endsWith("..."));
  // Truncation at the 197-character boundary never leaves half of a surrogate pair behind.
  const emoji = shortError(new Error("a".repeat(196) + "\u{1F9E1}" + "b".repeat(20)), file);
  assert.equal(emoji, "a".repeat(196) + "...");
  assert.equal(emoji.length, 199);
  const exact = shortError(new Error("a".repeat(197) + "b".repeat(20)), file);
  assert.equal(exact, "a".repeat(197) + "...");
  assert.equal(shortError(new Error(file), file), "shop.sqlite");
});

test("MAX_TABLES matches the 60-table cap advertised in the contract", () => {
  assert.equal(MAX_TABLES, 60);
});

test("inspects a SQLite database: header fields, PRAGMAs and table details", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "shop.sqlite");
  createDb(
    file,
    `CREATE TABLE orders (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       customer TEXT NOT NULL,
       total_cents INTEGER,
       note TEXT
     );
     INSERT INTO orders (customer, total_cents, note) VALUES
       ('ada', 1299, 'gift wrap'),
       ('grace', 450, NULL),
       ('linus', 7800, 'express');
     CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT);
     INSERT INTO users (email) VALUES ('ada@example.test'), ('grace@example.test');
     CREATE VIEW big_orders AS SELECT * FROM orders WHERE total_cents > 1000;
     ANALYZE;`
  );

  const before = snapshotFile(file);
  const dirBefore = listDir(dir);

  const record = collectOne(file);

  // Every field of the contract is present, in order.
  assert.deepEqual(Object.keys(record), RECORD_KEYS);
  assert.equal(record.id, "db:" + file);
  assert.equal(record.name, "shop.sqlite");
  assert.equal(record.path, file);
  assert.equal(record.ok, true);
  assert.equal(record.error, null);
  assert.equal(record.sizeBytes, fs.statSync(file).size);
  assert.equal(record.walBytes, 0);
  assert.equal(record.shmBytes, 0);
  assert.equal(record.pageSize, 4096);
  assert.equal(record.freelistCount, 0);
  assert.ok(Number.isInteger(record.pageCount) && record.pageCount > 0);
  assert.equal(record.tableCount, 2);
  // sqlite_sequence (from AUTOINCREMENT), sqlite_stat1 (from ANALYZE) and the view are not
  // listed; tables are sorted by name.
  assert.deepEqual(record.tables, [
    { name: "orders", rows: 3, columns: 4 },
    { name: "users", rows: 2, columns: 2 },
  ]);

  // PRAGMA values agree with a direct read of the same fixture; COUNT agrees with SQL.
  assert.deepEqual(
    { pageSize: record.pageSize, pageCount: record.pageCount, freelistCount: record.freelistCount },
    directPragmas(file)
  );
  const direct = openReadOnly(file);
  try {
    const internal = direct
      .prepare("SELECT name FROM sqlite_master WHERE name LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map((row) => row.name);
    assert.deepEqual(internal, ["sqlite_sequence", "sqlite_stat1"]);
    assert.equal(direct.prepare('SELECT COUNT(*) AS n FROM "orders"').get().n, 3);
    assert.equal(direct.prepare('SELECT COUNT(*) AS n FROM "users"').get().n, 2);
    const columns = direct.prepare('PRAGMA table_info("orders")').all().length;
    assert.equal(columns, 4);
  } finally {
    direct.close();
  }

  // Read-only: the file and its directory are untouched by collect().
  assert.deepEqual(snapshotFile(file), before);
  assert.deepEqual(listDir(dir), dirBefore);
  assert.deepEqual(dirBefore, ["shop.sqlite"]);
});

test("reports a non-zero freelist count matching PRAGMA freelist_count", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "freelist.sqlite");
  const db = new DatabaseSync(file);
  try {
    const blob = Buffer.alloc(4096, 7);
    db.exec("BEGIN");
    try {
      db.exec("CREATE TABLE blobs (id INTEGER PRIMARY KEY, data BLOB)");
      const insert = db.prepare("INSERT INTO blobs (data) VALUES (?)");
      for (let i = 0; i < 150; i += 1) insert.run(blob);
      db.exec("DELETE FROM blobs");
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  } finally {
    db.close();
  }

  const expected = directPragmas(file);
  assert.ok(expected.freelistCount > 0, "fixture should have free pages");
  assert.ok(expected.pageCount > expected.freelistCount);

  const record = collectOne(file);
  assert.equal(record.ok, true);
  assert.deepEqual(
    { pageSize: record.pageSize, pageCount: record.pageCount, freelistCount: record.freelistCount },
    expected
  );
  assert.deepEqual(record.tables, [{ name: "blobs", rows: 0, columns: 2 }]);
});

test("reports an empty database file without error", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "empty.sqlite");
  createDb(file);
  const before = snapshotFile(file);
  const dirBefore = listDir(dir);

  const record = collectOne(file);

  assert.deepEqual(Object.keys(record), RECORD_KEYS);
  assert.equal(record.ok, true);
  assert.equal(record.error, null);
  assert.equal(record.sizeBytes, fs.statSync(file).size);
  assert.equal(record.pageSize, 4096);
  assert.equal(record.pageCount, 0);
  assert.equal(record.freelistCount, 0);
  assert.equal(record.tableCount, 0);
  assert.deepEqual(record.tables, []);
  assert.deepEqual(snapshotFile(file), before);
  assert.deepEqual(listDir(dir), dirBefore);
});

test("reports a WAL-mode database with uncheckpointed writes", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "sessions.sqlite");
  const wal = file + "-wal";
  const shm = file + "-shm";
  const writer = new DatabaseSync(file);
  try {
    writer.exec(
      "PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE events (id INTEGER PRIMARY KEY, kind TEXT);"
    );
    assert.equal(writer.prepare("PRAGMA journal_mode").get().journal_mode, "wal");
    const insert = writer.prepare("INSERT INTO events (kind) VALUES (?)");
    for (const kind of ["login", "view", "login", "logout", "purchase"]) insert.run(kind);

    // The writer is still open, so its committed rows sit in the -wal file, not in the main file.
    assert.ok(fs.existsSync(wal), "expected a -wal file while the writer is open");
    assert.ok(fs.existsSync(shm), "expected a -shm file while the writer is open");
    assert.ok(fs.statSync(wal).size > 0, "expected uncheckpointed frames in the -wal file");
    const walSize = fs.statSync(wal).size;
    const shmSize = fs.statSync(shm).size;
    const mainBefore = snapshotFile(file);
    const dirBefore = listDir(dir);
    const walBefore = snapshotFile(wal);

    const record = collectOne(file);

    assert.deepEqual(Object.keys(record), RECORD_KEYS);
    assert.equal(record.ok, true);
    assert.equal(record.error, null);
    assert.equal(record.sizeBytes, mainBefore.size);
    assert.equal(record.walBytes, walSize);
    assert.ok(record.walBytes > 0);
    assert.equal(record.shmBytes, shmSize);
    assert.ok(record.shmBytes > 0);
    assert.deepEqual(record.tables, [{ name: "events", rows: 5, columns: 2 }]);
    assert.equal(record.tableCount, 1);
    // Page count reflects committed rows from the WAL, not just the main file.
    assert.deepEqual(
      { pageSize: record.pageSize, pageCount: record.pageCount, freelistCount: record.freelistCount },
      directPragmas(file)
    );

    // The collector left the main file, the WAL and the directory exactly as they were.
    assert.deepEqual(snapshotFile(file), mainBefore);
    assert.deepEqual(snapshotFile(wal), walBefore);
    assert.deepEqual(listDir(dir), dirBefore);
  } finally {
    writer.close();
  }
});

test("collecting a cleanly closed WAL-mode file leaves the main file untouched", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "walclean.sqlite");
  createDb(
    file,
    "PRAGMA journal_mode = WAL; CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT); INSERT INTO notes (body) VALUES ('a'), ('b');",
    { transaction: false }
  );
  // Closing the only connection checkpoints and removes -wal / -shm, leaving a WAL-mode header.
  const before = snapshotFile(file);
  const dirBefore = listDir(dir);

  const record = collectOne(file);

  assert.equal(record.ok, true);
  assert.equal(record.error, null);
  assert.deepEqual(record.tables, [{ name: "notes", rows: 2, columns: 2 }]);
  // The sidecar sizes reported are those on disk when collect() started.
  assert.equal(record.walBytes, 0);
  assert.equal(record.shmBytes, 0);
  assert.equal(record.sizeBytes, before.size);

  // The database bytes and mtime are unchanged. SQLite itself may create empty -wal/-shm
  // sidecars when a WAL-mode file is opened read-only in a writable directory; nothing else.
  assert.deepEqual(snapshotFile(file), before);
  const allowedSidecars = new Set([path.basename(file) + "-wal", path.basename(file) + "-shm"]);
  const added = listDir(dir).filter((name) => !dirBefore.includes(name));
  for (const name of added) assert.ok(allowedSidecars.has(name), `unexpected new file: ${name}`);
  assert.ok(!fs.existsSync(file + "-journal"), "a rollback journal must never be created");
  for (const name of dirBefore) assert.ok(listDir(dir).includes(name), `file disappeared: ${name}`);
});

test(
  "reads a cleanly closed WAL database inside a read-only directory without creating sidecars",
  {
    skip:
      process.platform === "win32" ||
      (typeof process.getuid === "function" && process.getuid() === 0)
        ? "needs a non-root POSIX account; root ignores directory permissions"
        : false,
  },
  (t) => {
    const dir = tempDir(t);
    const roDir = path.join(dir, "ro");
    fs.mkdirSync(roDir);
    const file = path.join(roDir, "walclean.sqlite");
    createDb(
      file,
      "PRAGMA journal_mode = WAL; CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT); INSERT INTO notes (body) VALUES ('a'), ('b'), ('c');",
      { transaction: false }
    );
    // Closing the only connection checkpoints and removes -wal / -shm; the header stays WAL-mode.
    assert.deepEqual(listDir(roDir), ["walclean.sqlite"]);
    const before = snapshotFile(file);

    // With the directory unwritable SQLite cannot create -wal / -shm and must fall back to
    // reading the database from its heap-resident WAL index (no sidecars are ever created).
    fs.chmodSync(roDir, 0o555);
    let record;
    let listing;
    try {
      record = collectOne(file);
      listing = listDir(roDir);
    } finally {
      fs.chmodSync(roDir, 0o755);
    }

    assert.equal(record.ok, true);
    assert.equal(record.error, null);
    assert.equal(record.sizeBytes, before.size);
    assert.equal(record.walBytes, 0);
    assert.equal(record.shmBytes, 0);
    assert.deepEqual(record.tables, [{ name: "notes", rows: 3, columns: 2 }]);
    assert.equal(record.tableCount, 1);
    assert.deepEqual(listing, ["walclean.sqlite"]);
    assert.deepEqual(snapshotFile(file), before);
  }
);

test("reports a non-SQLite text file as an error without modifying it", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "notes.txt");
  const content = "This is plain text, not a SQLite database.\n".repeat(120);
  fs.writeFileSync(file, content);
  const before = snapshotFile(file);
  const dirBefore = listDir(dir);

  const record = collectOne(path.join(dir, ".", "notes.txt"));

  assert.deepEqual(Object.keys(record), RECORD_KEYS);
  assert.equal(record.id, "db:" + file);
  assert.equal(record.name, "notes.txt");
  assert.equal(record.path, file);
  assert.equal(record.ok, false);
  assert.match(record.error, /not a database/i);
  assert.ok(record.error.length > 0 && record.error.length <= 200);
  assert.ok(!record.error.includes(dir), "error text should not leak the directory path");
  assert.equal(record.sizeBytes, Buffer.byteLength(content));
  assert.equal(record.walBytes, 0);
  assert.equal(record.shmBytes, 0);
  assert.equal(record.pageSize, null);
  assert.equal(record.pageCount, null);
  assert.equal(record.freelistCount, null);
  assert.equal(record.tableCount, 0);
  assert.deepEqual(record.tables, []);

  assert.equal(fs.readFileSync(file, "utf8"), content);
  assert.deepEqual(snapshotFile(file), before);
  assert.deepEqual(listDir(dir), dirBefore);
});

test("reports a corrupt file as an error with its size and leaves it untouched", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "corrupt.sqlite");
  // A plausible size with a garbage header: SQLite can open the handle but not read the schema.
  fs.writeFileSync(file, Buffer.alloc(8192, 0x41));
  const before = snapshotFile(file);
  const dirBefore = listDir(dir);

  const record = collectOne(file);

  assert.equal(record.ok, false);
  assert.match(record.error, /not a database/i);
  assert.ok(record.error.length <= 200);
  assert.ok(!record.error.includes(dir), "error text should not leak the directory path");
  assert.equal(record.sizeBytes, 8192);
  assert.equal(record.walBytes, 0);
  assert.equal(record.shmBytes, 0);
  assert.equal(record.pageSize, null);
  assert.equal(record.pageCount, null);
  assert.equal(record.freelistCount, null);
  assert.equal(record.tableCount, 0);
  assert.deepEqual(record.tables, []);
  assert.deepEqual(snapshotFile(file), before);
  assert.deepEqual(listDir(dir), dirBefore);
});

test("reports a database held under an exclusive lock as an error, then recovers", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "busy.sqlite");
  createDb(file, "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO items (name) VALUES ('a'), ('b');");

  const writer = new DatabaseSync(file);
  let dirBefore;
  let locked;
  try {
    writer.exec("BEGIN EXCLUSIVE; INSERT INTO items (name) VALUES ('uncommitted');");
    // The writer's own -journal file is part of the fixture; collect() must not add anything.
    dirBefore = listDir(dir);
    locked = collectOne(file);
    assert.deepEqual(listDir(dir), dirBefore, "the collector adds no files while the writer is open");
  } finally {
    writer.exec("ROLLBACK");
    writer.close();
  }
  const dirAfterClose = listDir(dir);

  assert.equal(locked.ok, false);
  assert.match(locked.error, /locked|busy/i);
  assert.ok(locked.error.length <= 200);
  assert.ok(!locked.error.includes(dir), "error text should not leak the directory path");
  // The file's size is still reported from stat; everything read through SQLite is unavailable.
  assert.equal(locked.sizeBytes, fs.statSync(file).size);
  assert.equal(locked.walBytes, 0);
  assert.equal(locked.shmBytes, 0);
  assert.equal(locked.pageSize, null);
  assert.equal(locked.pageCount, null);
  assert.equal(locked.freelistCount, null);
  assert.equal(locked.tableCount, 0);
  assert.deepEqual(locked.tables, []);

  // Once the lock is gone the same file reads normally and only committed rows are visible.
  const recovered = collectOne(file);
  assert.equal(recovered.ok, true);
  assert.equal(recovered.error, null);
  assert.deepEqual(recovered.tables, [{ name: "items", rows: 2, columns: 2 }]);
  assert.deepEqual(listDir(dir), dirAfterClose);
  assert.deepEqual(dirAfterClose, ["busy.sqlite"]);
});

test("reports a missing path as File not found and never creates it", (t) => {
  const dir = tempDir(t);
  const missing = path.join(dir, "nope.sqlite");

  const record = collectOne(missing);

  assert.deepEqual(record, {
    id: "db:" + missing,
    name: "nope.sqlite",
    path: missing,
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
  });
  assert.equal(fs.existsSync(missing), false);
  assert.equal(fs.existsSync(missing + "-wal"), false);
  assert.equal(fs.existsSync(missing + "-shm"), false);
  assert.equal(fs.existsSync(missing + "-journal"), false);
  assert.deepEqual(listDir(dir), []);
});

test("reports a directory path as File not found without touching it", (t) => {
  const dir = tempDir(t);
  const sub = path.join(dir, "subdir");
  fs.mkdirSync(sub);

  const record = collectOne(sub);

  assert.equal(record.ok, false);
  assert.equal(record.error, "File not found");
  assert.equal(record.name, "subdir");
  assert.equal(record.path, sub);
  assert.equal(record.sizeBytes, 0);
  assert.equal(record.walBytes, 0);
  assert.equal(record.shmBytes, 0);
  assert.equal(record.pageSize, null);
  assert.equal(record.pageCount, null);
  assert.equal(record.freelistCount, null);
  assert.equal(record.tableCount, 0);
  assert.deepEqual(record.tables, []);
  assert.deepEqual(listDir(dir), ["subdir"]);
  assert.deepEqual(listDir(sub), []);
});

test("reports existing -wal and -shm sidecar sizes in bytes", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "sidecars.sqlite");
  createDb(file, "CREATE TABLE t (a); INSERT INTO t VALUES (1);");
  // Sidecar sizes come straight from the files on disk when collect() starts, whether or not
  // the database is currently in WAL mode. SQLite may rebuild the -shm when it sees a
  // non-empty -wal next to a database, so the -wal bytes are what this test pins down.
  const walContent = Buffer.alloc(1234, 1);
  const shmContent = Buffer.alloc(56, 2);
  fs.writeFileSync(file + "-wal", walContent);
  fs.writeFileSync(file + "-shm", shmContent);
  const dirBefore = listDir(dir);
  const mainBefore = snapshotFile(file);

  const record = collectOne(file);

  assert.equal(record.ok, true);
  assert.equal(record.sizeBytes, mainBefore.size);
  assert.equal(record.walBytes, 1234);
  assert.equal(record.shmBytes, 56);
  assert.deepEqual(record.tables, [{ name: "t", rows: 1, columns: 1 }]);
  // The main database file and the -wal bytes are untouched; no file was added or removed.
  assert.deepEqual(snapshotFile(file), mainBefore);
  assert.deepEqual(fs.readFileSync(file + "-wal"), walContent);
  assert.deepEqual(listDir(dir), dirBefore);
});

test("de-duplicates paths and resolves them to absolute paths", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "alpha.sqlite");
  createDb(file, "CREATE TABLE t (a, b); INSERT INTO t VALUES (1, 2);");

  const relative = path.relative(process.cwd(), file);
  const dotted = path.join(dir, ".", "sub", "..", "alpha.sqlite");
  const files = [relative, file, dotted, file, relative];
  if (process.platform === "win32") files.push(file.toUpperCase());

  const dbs = collectAll(files);

  assert.equal(dbs.length, 1);
  assert.equal(dbs[0].path, file);
  assert.ok(path.isAbsolute(dbs[0].path));
  assert.equal(dbs[0].id, "db:" + file);
  assert.equal(dbs[0].ok, true);
  assert.deepEqual(dbs[0].tables, [{ name: "t", rows: 1, columns: 2 }]);
});

test("sorts multiple databases by name", (t) => {
  const dir = tempDir(t);
  const zeta = path.join(dir, "zeta.sqlite");
  const alpha = path.join(dir, "alpha.sqlite");
  const beta = path.join(dir, "Beta.sqlite");
  const missing = path.join(dir, "missing.sqlite");
  createDb(zeta, "CREATE TABLE z1 (a); CREATE TABLE z2 (a, b);");
  createDb(alpha, "CREATE TABLE a1 (a, b, c);");
  createDb(beta);

  const dbs = collectAll([zeta, missing, alpha, beta]);

  // Plain code-unit order, like SQLite's ORDER BY name: "Beta.sqlite" (B) precedes
  // "alpha.sqlite" (a), and a plain `<=` check on names holds for every entry.
  assert.deepEqual(
    dbs.map((d) => d.name),
    ["Beta.sqlite", "alpha.sqlite", "missing.sqlite", "zeta.sqlite"]
  );
  for (let i = 1; i < dbs.length; i += 1) {
    assert.ok(dbs[i - 1].name <= dbs[i].name, "names are in ascending code-unit order");
  }
  // The result does not depend on the order paths were passed in.
  assert.deepEqual(collectAll([alpha, beta, missing, zeta]), dbs);
  const byName = Object.fromEntries(dbs.map((d) => [d.name, d]));
  assert.equal(byName["alpha.sqlite"].tableCount, 1);
  assert.equal(byName["Beta.sqlite"].tableCount, 0);
  assert.equal(byName["missing.sqlite"].ok, false);
  assert.equal(byName["missing.sqlite"].error, "File not found");
  assert.equal(byName["zeta.sqlite"].tableCount, 2);
  assert.deepEqual(byName["zeta.sqlite"].tables, [
    { name: "z1", rows: 0, columns: 1 },
    { name: "z2", rows: 0, columns: 2 },
  ]);
});

test("caps the table list at 60 tables sorted by name", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "many.sqlite");
  const statements = [];
  for (let i = 0; i < 64; i += 1) {
    const name = "t_" + String(i).padStart(2, "0");
    statements.push(`CREATE TABLE "${name}" (a INTEGER); INSERT INTO "${name}" (a) VALUES (${i});`);
  }
  statements.push(`CREATE TABLE "aaa" (a, b); INSERT INTO "aaa" VALUES (1, 2), (3, 4);`);
  statements.push(`CREATE TABLE "zzz" (a);`);
  createDb(file, statements.join("\n"));

  const direct = openReadOnly(file);
  let totalTables = 0;
  try {
    totalTables = direct.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").get().n;
  } finally {
    direct.close();
  }
  assert.equal(totalTables, 66);

  const record = collectOne(file);

  assert.equal(record.ok, true);
  assert.equal(record.error, null);
  assert.equal(record.tableCount, 60);
  assert.equal(record.tables.length, 60);
  // Sorted first, limited second: "aaa" and t_00..t_58 make the cut; t_59..t_63 and "zzz" do not.
  assert.equal(record.tables[0].name, "aaa");
  assert.deepEqual(record.tables[0], { name: "aaa", rows: 2, columns: 2 });
  assert.equal(record.tables[1].name, "t_00");
  assert.deepEqual(record.tables[1], { name: "t_00", rows: 1, columns: 1 });
  assert.equal(record.tables[59].name, "t_58");
  const names = record.tables.map((tbl) => tbl.name);
  assert.deepEqual(names, [...names].sort());
  assert.equal(new Set(names).size, 60);
  for (const excluded of ["t_59", "t_60", "t_61", "t_62", "t_63", "zzz"]) {
    assert.ok(!names.includes(excluded), `${excluded} should be past the cap`);
  }
});

test("handles table names with double quotes, apostrophes, spaces and keywords", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "quoted.sqlite");
  createDb(
    file,
    `CREATE TABLE "we""ird 'name'" (a, b, c);
     INSERT INTO "we""ird 'name'" VALUES (1, 2, 3), (4, 5, 6);
     CREATE TABLE "odd table name" (only_col);
     INSERT INTO "odd table name" VALUES ('x');
     CREATE TABLE "select" (k TEXT, v INTEGER);
     INSERT INTO "select" VALUES ('a', 1), ('b', 2), ('c', 3), ('d', 4);
     CREATE TABLE "empty one" (p, q);
     CREATE TABLE "Zebra" (z);
     INSERT INTO "Zebra" VALUES ('upper-case sorts before lower-case');
     CREATE VIEW "quoted view" AS SELECT a FROM "we""ird 'name'";
     CREATE TABLE "auto" (id INTEGER PRIMARY KEY AUTOINCREMENT, label TEXT);
     INSERT INTO "auto" (label) VALUES ('first');`
  );
  const before = snapshotFile(file);

  const record = collectOne(file);

  assert.equal(record.ok, true);
  assert.equal(record.error, null);
  assert.equal(record.tableCount, 6);
  // SQLite's ORDER BY name puts "Zebra" (Z) ahead of the lower-case names.
  assert.deepEqual(record.tables, [
    { name: "Zebra", rows: 1, columns: 1 },
    { name: "auto", rows: 1, columns: 2 },
    { name: "empty one", rows: 0, columns: 2 },
    { name: "odd table name", rows: 1, columns: 1 },
    { name: "select", rows: 4, columns: 2 },
    { name: "we\"ird 'name'", rows: 2, columns: 3 },
  ]);
  // Neither the view nor sqlite_sequence is listed.
  const names = record.tables.map((tbl) => tbl.name);
  assert.ok(!names.includes("quoted view"));
  assert.ok(!names.includes("sqlite_sequence"));
  assert.deepEqual(snapshotFile(file), before);
});

test("keeps reporting when one table cannot be counted", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "fts.sqlite");
  createDb(
    file,
    `CREATE TABLE plain (a, b);
     INSERT INTO plain VALUES (1, 2), (3, 4);
     CREATE VIRTUAL TABLE docs USING fts5(body, content='missing_content');`
  );

  const record = collectOne(file);

  assert.equal(record.ok, true);
  assert.equal(record.error, null);
  const byName = Object.fromEntries(record.tables.map((tbl) => [tbl.name, tbl]));
  assert.deepEqual(Object.keys(byName).sort(), ["docs", "docs_config", "docs_data", "docs_docsize", "docs_idx", "plain"]);
  assert.equal(record.tableCount, 6);
  // "docs" points at an external content table that does not exist: COUNT fails, columns still read.
  assert.deepEqual(byName.docs, { name: "docs", rows: null, columns: 1 });
  // The remaining tables, including the FTS shadow tables, are still counted.
  assert.deepEqual(byName.plain, { name: "plain", rows: 2, columns: 2 });
  assert.equal(byName.docs_config.rows, 1);
  assert.equal(byName.docs_data.rows, 2);
  assert.equal(typeof byName.docs_idx.rows, "number");
  assert.equal(typeof byName.docs_docsize.rows, "number");
});

test("re-reads each file on every collect() call", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "live.sqlite");
  createDb(file, "CREATE TABLE first (a); INSERT INTO first VALUES (1);");
  const collector = createSqliteCollector({ files: [file] });

  const first = collector.collect();
  assert.equal(first.dbs[0].ok, true);
  assert.deepEqual(first.dbs[0].tables, [{ name: "first", rows: 1, columns: 1 }]);

  createDb(file, "CREATE TABLE second (x, y); INSERT INTO second VALUES (1, 2), (3, 4), (5, 6);");
  const second = collector.collect();
  assert.equal(second.dbs[0].ok, true);
  assert.deepEqual(second.dbs[0].tables, [
    { name: "first", rows: 1, columns: 1 },
    { name: "second", rows: 3, columns: 2 },
  ]);
  assert.notEqual(first.dbs[0], second.dbs[0], "each collect() returns fresh records");

  // A file that disappears later is reported as missing, not as stale data.
  fs.rmSync(file);
  const third = collector.collect();
  assert.equal(third.dbs[0].ok, false);
  assert.equal(third.dbs[0].error, "File not found");
  assert.equal(third.dbs[0].tableCount, 0);
  assert.deepEqual(third.dbs[0].tables, []);
  assert.equal(fs.existsSync(file), false);
});

test("breaks name ties by absolute path so output order is independent of input order", (t) => {
  const dir = tempDir(t);
  const first = path.join(dir, "a", "shared.sqlite");
  const second = path.join(dir, "b", "shared.sqlite");
  fs.mkdirSync(path.dirname(first));
  fs.mkdirSync(path.dirname(second));
  createDb(first, "CREATE TABLE from_a (x); INSERT INTO from_a VALUES (1), (2);");
  createDb(second, "CREATE TABLE from_b (x, y);");

  const forward = collectAll([first, second]);
  const backward = collectAll([second, first]);

  assert.deepEqual(forward.map((d) => d.path), [first, second]);
  assert.deepEqual(backward, forward, "input order must not change the sorted output");
  assert.deepEqual(forward.map((d) => d.id), ["db:" + first, "db:" + second]);
  assert.deepEqual(forward.map((d) => d.tables), [
    [{ name: "from_a", rows: 2, columns: 1 }],
    [{ name: "from_b", rows: 0, columns: 2 }],
  ]);
  for (let i = 1; i < forward.length; i += 1) {
    assert.ok(forward[i - 1].name <= forward[i].name, "names are in ascending code-unit order");
  }
});

test("quotes hostile table names and excludes indexes, triggers and analyzer tables", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "hostile.sqlite");
  // A table name that would terminate the identifier and run extra SQL if it were not quoted.
  const hostile = 'x"); DROP TABLE plain; --\nit\'s "quoted"';
  const ident = (name) => '"' + name.replace(/"/g, '""') + '"';
  createDb(
    file,
    `CREATE TABLE plain (a INTEGER, b TEXT);
     INSERT INTO plain VALUES (1, 'one'), (2, 'two');
     CREATE TABLE ${ident(hostile)} (k INTEGER, v TEXT, extra BLOB);
     INSERT INTO ${ident(hostile)} VALUES (10, 'ten', x'00'), (20, 'twenty', NULL), (30, 'thirty', NULL);
     CREATE INDEX idx_plain_a ON plain (a);
     CREATE TRIGGER trg_plain AFTER INSERT ON plain BEGIN UPDATE plain SET b = b WHERE a = NEW.a; END;
     ANALYZE;`
  );
  const before = snapshotFile(file);
  const dirBefore = listDir(dir);

  const record = collectOne(file);

  assert.equal(record.ok, true);
  assert.equal(record.error, null);
  assert.equal(record.tableCount, 2);
  // "plain" sorts before "x..."; the index, trigger, internal sqlite_stat1 table and trigger
  // side effects are not visible, and the injected DROP TABLE never ran.
  assert.deepEqual(record.tables, [
    { name: "plain", rows: 2, columns: 2 },
    { name: hostile, rows: 3, columns: 3 },
  ]);
  assert.deepEqual(snapshotFile(file), before);
  assert.deepEqual(listDir(dir), dirBefore);
});

test("reads a database whose file carries the OS read-only attribute", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "readonly.sqlite");
  createDb(
    file,
    "CREATE TABLE guard (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO guard (name) VALUES ('a'), ('b'), ('c');"
  );
  fs.chmodSync(file, 0o444);
  try {
    const before = snapshotFile(file);
    const dirBefore = listDir(dir);

    const record = collectOne(file);

    assert.equal(record.ok, true);
    assert.equal(record.error, null);
    assert.equal(record.sizeBytes, before.size);
    assert.deepEqual(record.tables, [{ name: "guard", rows: 3, columns: 2 }]);
    assert.equal(record.tableCount, 1);
    // A read-only database is still readable and stays byte-for-byte identical.
    assert.deepEqual(snapshotFile(file), before);
    assert.deepEqual(listDir(dir), dirBefore);
  } finally {
    fs.chmodSync(file, 0o666);
  }
});

function isSqliteReadOnlyError(err) {
  return Boolean(err) && (err.errcode === 8 || /readonly|read-only/i.test(String(err.message)));
}

test("readOnlyUri builds an encoded file: URI with mode=ro from relative or absolute paths", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "shop #1 100% ü.sqlite");
  fs.writeFileSync(file, "");
  const expected = pathToFileURL(path.resolve(file)).href + "?mode=ro";

  const uri = readOnlyUri(file);
  assert.equal(uri, expected);
  assert.ok(uri.startsWith("file:"));
  assert.ok(uri.endsWith("?mode=ro"));
  assert.ok(!uri.includes(" "), "spaces must be percent-encoded");
  assert.ok(!uri.includes("#"), "'#' must be percent-encoded so it is not read as a fragment");
  assert.ok(/100%25/.test(uri), "a literal '%' must be encoded as %25");
  // Relative paths resolve against the working directory, exactly like path.resolve does.
  assert.equal(readOnlyUri(path.relative(process.cwd(), file)), uri);
});

test("immutableUri adds immutable=1 and reads a cleanly closed WAL database without sidecars", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "wal #1 100%.sqlite");
  const uri = immutableUri(file);
  assert.equal(uri, pathToFileURL(path.resolve(file)).href + "?mode=ro&immutable=1");
  assert.equal(immutableUri(path.relative(process.cwd(), file)), uri);

  createDb(
    file,
    "PRAGMA journal_mode = WAL; CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT); INSERT INTO notes (body) VALUES ('a'), ('b'), ('c');",
    { transaction: false }
  );
  const before = snapshotFile(file);
  const dirBefore = listDir(dir);
  assert.deepEqual(dirBefore, ["wal #1 100%.sqlite"]);

  const db = new DatabaseSync(uri);
  try {
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM notes").get().n, 3);
    assert.throws(() => db.exec("INSERT INTO notes (body) VALUES ('nope')"), isSqliteReadOnlyError);
  } finally {
    db.close();
  }
  assert.deepEqual(listDir(dir), dirBefore);
  assert.deepEqual(snapshotFile(file), before);
});

test("canUseImmutableFallback refuses pending -wal and rollback journal sidecars", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "app.sqlite");
  fs.writeFileSync(file, "db");
  assert.equal(canUseImmutableFallback(file, 0), true);

  const wal = file + "-wal";
  fs.writeFileSync(wal, "frame");
  assert.equal(canUseImmutableFallback(file, fs.statSync(wal).size), false);
  fs.writeFileSync(wal, "");
  assert.equal(canUseImmutableFallback(file, 0), true, "a zero-length -wal holds no frames");
  fs.unlinkSync(wal);

  const journal = file + "-journal";
  fs.writeFileSync(journal, "hot");
  assert.equal(canUseImmutableFallback(file, 0), false);
});

test("fallback read-only open via URI refuses every write and leaves the file untouched", (t) => {
  const dir = tempDir(t);
  // Spaces, '#', '%' and a non-ASCII letter exercise the URI encoding end to end.
  const file = path.join(dir, "shop #1 100% ü.sqlite");
  createDb(
    file,
    `CREATE TABLE orders (id INTEGER PRIMARY KEY AUTOINCREMENT, note TEXT);
     INSERT INTO orders (note) VALUES ('a'), ('b'), ('c');
     CREATE TABLE empty (x, y);`
  );
  const before = snapshotFile(file);
  const dirBefore = listDir(dir);

  // A plain URI open (no options) is read-only by itself: SQLITE_OPEN_READONLY via mode=ro.
  const direct = new DatabaseSync(readOnlyUri(file));
  try {
    assert.equal(direct.prepare("PRAGMA query_only").get().query_only, 0);
    assert.throws(() => direct.exec("INSERT INTO orders (note) VALUES ('nope')"), isSqliteReadOnlyError);
    assert.equal(direct.prepare("SELECT COUNT(*) AS n FROM orders").get().n, 3);
  } finally {
    direct.close();
  }

  // The fallback used when `{ readOnly: true }` is rejected or ignored.
  const db = openForInspection(DatabaseSync, file, { readOnlyOption: false });
  try {
    assert.equal(db.prepare("PRAGMA query_only").get().query_only, 1);
    assert.equal(db.prepare("PRAGMA page_size").get().page_size, 4096);
    assert.ok(db.prepare("PRAGMA page_count").get().page_count > 0);
    assert.equal(db.prepare('PRAGMA table_info("orders")').all().length, 2);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM orders").get().n, 3);
    assert.throws(() => db.exec("INSERT INTO orders (note) VALUES ('should not land')"), isSqliteReadOnlyError);
    assert.throws(() => db.exec("DELETE FROM orders"), isSqliteReadOnlyError);
    assert.throws(() => db.exec("CREATE TABLE sneaky (x)"), isSqliteReadOnlyError);
    assert.throws(() => db.exec("PRAGMA user_version = 7"), isSqliteReadOnlyError);

    // None of the rejected statements took effect.
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM orders").get().n, 3);
    assert.equal(db.prepare("PRAGMA user_version").get().user_version, 0);
    const names = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
      .map((row) => row.name);
    assert.deepEqual(names, ["empty", "orders", "sqlite_sequence"]);
  } finally {
    db.close();
  }

  assert.deepEqual(snapshotFile(file), before);
  assert.deepEqual(listDir(dir), dirBefore);
});

test("fallback read-only open reports an error for a missing file without creating it", (t) => {
  const dir = tempDir(t);
  const missing = path.join(dir, "nope #1.sqlite");

  assert.throws(
    () => openForInspection(DatabaseSync, missing, { readOnlyOption: false }),
    (err) => err instanceof Error && !isSqliteReadOnlyError(err)
  );
  assert.equal(fs.existsSync(missing), false);
  assert.equal(fs.existsSync(readOnlyUri(missing)), false);
  assert.deepEqual(listDir(dir), []);
});

test("lists user tables whose names start with 'sqlite' and excludes only internal sqlite_ tables", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "prefix.sqlite");
  createDb(
    file,
    `CREATE TABLE SQLiteUsers (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT);
     INSERT INTO SQLiteUsers (email) VALUES ('a@example.test'), ('b@example.test');
     CREATE TABLE sqliteXlog (a);
     INSERT INTO sqliteXlog VALUES (1);
     CREATE TABLE sqliteZ (a, b);
     CREATE TABLE sqlite3 (a, b, c);
     ANALYZE;`
  );
  // Confirm the fixture really holds internal tables that must stay hidden.
  const check = openReadOnly(file);
  try {
    const all = check
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
      .map((row) => row.name);
    assert.ok(all.includes("sqlite_sequence"), "AUTOINCREMENT should create sqlite_sequence");
    assert.ok(all.includes("sqlite_stat1"), "ANALYZE should create sqlite_stat1");
  } finally {
    check.close();
  }
  const before = snapshotFile(file);
  const dirBefore = listDir(dir);

  const record = collectOne(file);

  assert.equal(record.ok, true);
  assert.equal(record.error, null);
  // Code-unit order: "SQLiteUsers" sorts before lowercase names; only names with the literal
  // reserved prefix "sqlite_" are internal, so the four user tables are all listed.
  assert.deepEqual(record.tables, [
    { name: "SQLiteUsers", rows: 2, columns: 2 },
    { name: "sqlite3", rows: 0, columns: 3 },
    { name: "sqliteXlog", rows: 1, columns: 1 },
    { name: "sqliteZ", rows: 0, columns: 2 },
  ]);
  assert.equal(record.tableCount, 4);
  assert.deepEqual(snapshotFile(file), before);
  assert.deepEqual(listDir(dir), dirBefore);
});

test("reports a non-default page size and reads a UTF-16 encoded database", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "wide.sqlite");
  const writer = new DatabaseSync(file);
  try {
    writer.exec("PRAGMA page_size = 8192;");
    writer.exec("PRAGMA encoding = 'UTF-16';");
    writer.exec("CREATE TABLE naïve (x, y); INSERT INTO naïve VALUES (1, 2), (3, NULL);");
    assert.equal(writer.prepare("PRAGMA page_size").get().page_size, 8192);
  } finally {
    writer.close();
  }
  const before = snapshotFile(file);
  const dirBefore = listDir(dir);

  const record = collectOne(file);

  assert.equal(record.ok, true);
  assert.equal(record.error, null);
  assert.equal(record.pageSize, 8192);
  assert.deepEqual(
    { pageSize: record.pageSize, pageCount: record.pageCount, freelistCount: record.freelistCount },
    directPragmas(file)
  );
  assert.deepEqual(record.tables, [{ name: "naïve", rows: 2, columns: 2 }]);
  assert.equal(record.tableCount, 1);
  assert.deepEqual(snapshotFile(file), before);
  assert.deepEqual(listDir(dir), dirBefore);
});

test("caches row counts for COUNT_TTL_MS and refreshes expired counts round-robin within a budget", (t) => {
  assert.equal(COUNT_TTL_MS, 30000);
  assert.ok(Number.isInteger(COUNT_REFRESH_PER_COLLECT) && COUNT_REFRESH_PER_COLLECT >= 1);
  assert.ok(COUNT_REFRESH_PER_COLLECT < 60);

  const dir = tempDir(t);
  const file = path.join(dir, "cached.sqlite");
  // More tables than one collect() may refresh, fewer than the 60-table cap.
  const tableCount = COUNT_REFRESH_PER_COLLECT + 4;
  const names = [];
  const statements = [];
  for (let i = 0; i < tableCount; i += 1) {
    const name = "t_" + String(i).padStart(2, "0");
    names.push(name);
    statements.push(`CREATE TABLE "${name}" (a INTEGER); INSERT INTO "${name}" (a) VALUES (0);`);
  }
  names.sort();
  createDb(file, statements.join("\n"));

  let clock = 1_000_000;
  const collector = createSqliteCollector({ files: [file], now: () => clock });
  const rowsByName = (dbs) => Object.fromEntries(dbs[0].tables.map((tbl) => [tbl.name, tbl.rows]));

  // First collect(): nothing is cached yet, so every table is counted immediately.
  const cold = collector.collect().dbs;
  assert.equal(cold[0].ok, true);
  assert.equal(cold[0].tableCount, tableCount);
  assert.deepEqual(cold[0].tables.map((tbl) => tbl.name), names);
  for (const [name, rows] of Object.entries(rowsByName(cold))) {
    assert.equal(rows, 1, `${name} should be counted on the first collect`);
  }

  // A writer adds a second row to every table between ticks.
  createDb(file, names.map((name) => `INSERT INTO "${name}" (a) VALUES (1);`).join("\n"));

  // Still inside the TTL: cached counts are served without recounting.
  clock += COUNT_TTL_MS - 1;
  const warm = collector.collect().dbs;
  assert.equal(warm[0].ok, true);
  assert.equal(warm[0].sizeBytes, fs.statSync(file).size);
  for (const [name, rows] of Object.entries(rowsByName(warm))) {
    assert.equal(rows, 1, `${name} should still show its cached count before the TTL expires`);
  }

  // TTL expired: this collect() redoes at most COUNT_REFRESH_PER_COLLECT tables, oldest first.
  clock += 1;
  const firstPass = rowsByName(collector.collect().dbs);
  for (const name of names.slice(0, COUNT_REFRESH_PER_COLLECT)) {
    assert.equal(firstPass[name], 2, `${name} should be refreshed in the first pass`);
  }
  for (const name of names.slice(COUNT_REFRESH_PER_COLLECT)) {
    assert.equal(firstPass[name], 1, `${name} should keep its cached count until a later tick`);
  }

  // The next tick picks up where the first pass stopped: the remaining tables are refreshed.
  clock += 2000;
  const secondPass = rowsByName(collector.collect().dbs);
  for (const name of names) {
    assert.equal(secondPass[name], 2, `${name} should be refreshed by the second pass`);
  }

  // Fresh again and inside the TTL, so the next tick changes nothing.
  clock += 2000;
  const settled = rowsByName(collector.collect().dbs);
  for (const name of names) assert.equal(settled[name], 2);
});

test("counts new tables immediately, drops removed ones from the cache, and forgets everything on error", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "changing.sqlite");
  createDb(file, "CREATE TABLE keep (a); INSERT INTO keep VALUES (1);");

  let clock = 5_000_000;
  const collector = createSqliteCollector({ files: [file], now: () => clock });
  const run = () => collector.collect().dbs[0];
  assert.deepEqual(run().tables, [{ name: "keep", rows: 1, columns: 1 }]);

  // Inside the TTL: a table seen for the first time is counted now, the cached table keeps its
  // last value, and the fresh table's new rows are already visible.
  createDb(
    file,
    `INSERT INTO keep VALUES (2);
     CREATE TABLE extra (x, y);
     INSERT INTO extra VALUES (1, 2), (3, 4), (5, 6);`
  );
  clock += 1000;
  assert.deepEqual(run().tables, [
    { name: "extra", rows: 3, columns: 2 },
    { name: "keep", rows: 1, columns: 1 },
  ]);

  // A dropped table disappears immediately; a cached table that is still there stays cached.
  createDb(file, "DROP TABLE keep; INSERT INTO extra VALUES (7, 8);");
  clock += 1000;
  const afterDrop = run();
  assert.equal(afterDrop.tableCount, 1);
  assert.deepEqual(afterDrop.tables, [{ name: "extra", rows: 3, columns: 2 }]);

  // Once `extra`'s cached count expires it is recounted and the new rows show up.
  clock = 5_000_000 + 1000 + COUNT_TTL_MS;
  assert.deepEqual(run().tables, [{ name: "extra", rows: 4, columns: 2 }]);

  // A failed inspection (exclusive lock held by a writer) clears the cache for that file, so
  // the first successful collect afterwards recounts straight away even inside the TTL.
  const writer = new DatabaseSync(file);
  let locked;
  let recovered;
  try {
    writer.exec("INSERT INTO extra VALUES (9, 10), (11, 12); BEGIN EXCLUSIVE; INSERT INTO extra VALUES (13, 14);");
    clock += 100;
    locked = run();
    assert.equal(locked.ok, false);
    assert.match(locked.error, /locked|busy/i);
  } finally {
    writer.exec("ROLLBACK");
    writer.close();
  }
  clock += 100;
  recovered = run();
  assert.equal(recovered.ok, true);
  assert.equal(recovered.error, null);
  assert.deepEqual(recovered.tables, [{ name: "extra", rows: 6, columns: 2 }]);
});

test("collectors keep separate caches and replace invalid cache options with the defaults", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "options.sqlite");
  createDb(file, "CREATE TABLE t (a); INSERT INTO t VALUES (1);");

  let clock = 2_000_000;
  const invalid = createSqliteCollector({
    files: [file],
    now: () => clock,
    countTtlMs: -1,
    countRefreshBudget: 1.5,
  });
  assert.equal(invalid.collect().dbs[0].tables[0].rows, 1);

  createDb(file, "INSERT INTO t VALUES (2);");

  // A second collector never sees the first collector's cache.
  clock += 1000;
  const fresh = createSqliteCollector({ files: [file], now: () => clock });
  assert.equal(fresh.collect().dbs[0].tables[0].rows, 2, "a new collector starts with an empty cache");

  // The rejected TTL (-1) did not apply: the cached count is still 1 just before the default
  // 30 s TTL runs out, and is recounted right after it.
  clock += COUNT_TTL_MS - 1001;
  assert.equal(invalid.collect().dbs[0].tables[0].rows, 1);
  clock += 1;
  assert.equal(invalid.collect().dbs[0].tables[0].rows, 2);
});
