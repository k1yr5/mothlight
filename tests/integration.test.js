// End-to-end demo run: insights, growing history, live SSE logs and clean shutdown.
// See docs/SPEC.md §5, §6, §7 (demo), §8. Run with: node --test tests/integration.test.js

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const {
  DEMO_SKIP,
  sleep,
  startServer,
  httpGet,
  openSse,
  waitFor,
  hasInsight,
  assertInsightsOrder,
  assertLineShape,
  assertSnapshotShape,
} = require("./helpers.js");

const RUN = { timeout: 20000, skip: DEMO_SKIP };

test("demo run: kestrel-vps snapshot, insights fire, history grows, SSE streams new logs, stop() closes cleanly", RUN, async () => {
  const srv = await startServer({ intervalMs: 200, history: 30 });
  let sse = null;
  try {
    // ---- first tick already happened before start() resolved
    const first = srv.app.snapshot();
    assertSnapshotShape(first, { demo: true, token: false, intervalMs: 200, history: 30 });
    assert.equal(first.meta.mode, "demo");
    assert.equal(first.meta.hostname, "kestrel-vps");
    assert.equal(first.meta.platform, "linux", "demo host is linux-like even on this machine");
    assert.equal(first.meta.remote, false);
    assert.deepEqual(first.errors, [], "demo runtime reports no component errors");
    for (const k of ["cpu", "mem", "rxBps", "txBps"]) {
      assert.ok(first.history[k].length >= 1, `history.${k} already has a sample after the first tick`);
      assert.equal(first.history[k].length, first.history.cpu.length, `history.${k} matches history.cpu length`);
    }

    // three simulated log sources
    const sourceIds = first.logs.sources.map((s) => s.id).sort();
    assert.deepEqual(sourceIds, ["app", "nginx-access", "nginx-error"], "three demo log sources");
    for (const s of first.logs.sources) {
      assert.match(s.path, /^\/var\/log\/nginx\/|\/srv\/app\//, `source ${s.id} uses a demo path`);
    }

    // two simulated SQLite databases, sorted by name
    assert.deepEqual(first.dbs.map((d) => d.name), ["sessions.sqlite", "shop.sqlite"], "dbs sorted by name");
    const shop = first.dbs.find((d) => d.name === "shop.sqlite");
    assert.equal(shop.ok, true);
    assert.equal(shop.path, "/srv/app/data/shop.sqlite");
    assert.equal(shop.error, null);
    const orders = shop.tables.find((t) => t.name === "orders");
    assert.ok(orders, "shop.sqlite has an orders table");
    assert.ok(orders.rows >= 1000000, `orders table has ~1.4M rows (got ${orders.rows})`);
    assert.ok(orders.columns >= 1);
    assert.ok(shop.walBytes >= 32 * 1024 * 1024, `shop.sqlite WAL is >= 32 MiB (got ${shop.walBytes})`);
    assert.ok(shop.walBytes < 128 * 1024 * 1024, `shop.sqlite WAL is around 41 MB (got ${shop.walBytes})`);
    assert.ok(shop.sizeBytes > 0);
    const sessions = first.dbs.find((d) => d.name === "sessions.sqlite");
    assert.equal(sessions.ok, true);
    assert.ok(sessions.walBytes < 32 * 1024 * 1024, "sessions.sqlite is the small database");

    // public postgres listener on 5432
    const pg = first.network.ports.find((p) => p.port === 5432);
    assert.ok(pg, "demo exposes port 5432");
    assert.equal(pg.proto, "tcp");
    assert.equal(pg.public, true);
    assert.equal(pg.process, "postgres");
    assert.ok(pg.pid > 0);

    // a node process around 40–95% CPU, top 15 by cpuPct desc
    const nodeProc = first.processes.find((p) => p.name === "node");
    assert.ok(nodeProc, "demo lists a node process");
    assert.ok(nodeProc.cpuPct >= 35 && nodeProc.cpuPct <= 100, `node process cpuPct is around 40..95 (got ${nodeProc.cpuPct})`);
    assert.ok(nodeProc.rssBytes > 0);

    // demo must never be all-clear
    assert.ok(!first.insights.some((i) => i.id === "all-clear"), "demo never reports all-clear");

    // ---- history grows over ticks
    const len0 = first.history.cpu.length;
    await waitFor(() => srv.app.snapshot().history.cpu.length >= len0 + 2, {
      timeoutMs: 4000,
      label: "history ring growing over ticks",
    });
    const mid = srv.app.snapshot();
    assert.ok(mid.history.cpu.length > len0, "history grows");
    for (const k of ["cpu", "mem", "rxBps", "txBps"]) {
      assert.equal(mid.history[k].length, mid.history.cpu.length, `history.${k} stays the same length as history.cpu`);
    }
    const lenMid = mid.history.cpu.length;
    await waitFor(() => srv.app.snapshot().history.cpu.length > lenMid, {
      timeoutMs: 4000,
      label: "history ring growing on a later tick",
    });
    const now = srv.app.snapshot();
    const lenNow = now.history.cpu.length;
    assert.ok(lenNow > lenMid, "history keeps growing tick after tick");
    assert.ok(lenNow <= 30, "history is capped at config.history (30)");
    assert.ok(now.history.cpu.some((v) => v > 0), "cpu history has non-zero samples");
    assert.ok(now.history.mem.some((v) => v > 0), "mem history has non-zero samples");
    assert.ok(now.history.rxBps.some((v) => v > 0), "rxBps history has non-zero samples");
    assert.ok(now.history.txBps.some((v) => v > 0), "txBps history has non-zero samples");
    assert.ok(now.meta.now > first.meta.now, "meta.now advances between ticks");
    assert.equal(now.meta.startedAt, first.meta.startedAt, "meta.startedAt is stable");

    // ---- insights after ~1 s of ticks
    const required = ["disk-high", "port-open", "sqlite-wal", "log-errors"];
    await waitFor(
      () => {
        const insights = srv.app.snapshot().insights;
        return required.every((rule) => hasInsight(insights, rule));
      },
      { timeoutMs: 6000, label: `demo insights (${required.join(", ")})` }
    );
    const snap = srv.app.snapshot();
    const insights = snap.insights;
    for (const rule of required) assert.ok(hasInsight(insights, rule), `insight ${rule} present`);
    assertInsightsOrder(insights);
    assert.ok(!insights.some((i) => i.id === "all-clear"), "all-clear never fires in demo");
    assert.ok(!insights.some((i) => i.id === "recent-boot"), "justStarted suppressed recent-boot on the first tick (and demo uptime is long)");

    const portInsights = insights.filter((i) => i.id === "port-open" || i.id.startsWith("port-open") || i.id.startsWith("port-open:"));
    const pgInsight = portInsights.find((i) => (i.evidence.join(" ") + " " + i.detail + " " + i.title).includes("5432"));
    assert.ok(pgInsight, "a port-open insight covers port 5432");
    const pgText = [pgInsight.title, pgInsight.detail, ...pgInsight.evidence].join(" ");
    assert.match(pgText, /postgres/, "port-open evidence names the process");
    assert.equal(pgInsight.severity, "notice", "port-open on a non-web port is a notice");

    const diskInsight = insights.find((i) => i.id === "disk-high" || i.id.startsWith("disk-high"));
    assert.ok(diskInsight, "disk-high insight present");
    assert.ok(diskInsight.evidence.length >= 1, "disk-high carries evidence");
    const diskText = [diskInsight.title, diskInsight.detail, ...diskInsight.evidence].join(" ");
    assert.match(diskText, /\/var/, "disk-high points at /var");
    assert.ok(diskInsight.severity === "notice" || diskInsight.severity === "warn");

    const walInsight = insights.find((i) => i.id === "sqlite-wal" || i.id.startsWith("sqlite-wal"));
    assert.ok(walInsight, "sqlite-wal insight present");
    const walText = [walInsight.title, walInsight.detail, ...walInsight.evidence].join(" ");
    assert.match(walText, /shop/i, "sqlite-wal names shop.sqlite");
    assert.equal(walInsight.severity, "notice", "41 MB WAL is a notice (>= 32 MiB, < 256 MiB)");

    // history recorded by the HTTP API agrees with the in-process snapshot shape
    const snapHttp = await httpGet(srv.base + "/api/snapshot");
    assert.equal(snapHttp.status, 200);
    assertSnapshotShape(snapHttp.json, { demo: true, intervalMs: 200, history: 30 });
    assert.deepEqual(snapHttp.json.errors, []);

    // ---- SSE pushes fresh log batches with increasing ids
    sse = await openSse(srv.base + "/api/stream");
    assert.equal(sse.status, 200);
    assert.match(sse.headers.get("content-type"), /^text\/event-stream/);
    const firstLogs = await waitFor(() => sse.events.find((e) => e.event === "logs"), {
      timeoutMs: 3000,
      label: "SSE initial logs frame",
    });
    assert.ok(Array.isArray(firstLogs.data.lines));
    assert.ok(firstLogs.data.lines.length >= 1, "initial logs frame carries the backlog");
    assert.ok(firstLogs.data.lines.length <= 400, "initial logs frame is capped at 400 lines");
    for (const line of firstLogs.data.lines) assertLineShape(line);
    await waitFor(() => sse.events.find((e) => e.event === "snapshot"), {
      timeoutMs: 3000,
      label: "SSE snapshot frame",
    });

    await waitFor(
      () => {
        const logsN = sse.events.filter((e) => e.event === "logs").length;
        const snapsN = sse.events.filter((e) => e.event === "snapshot").length;
        return logsN >= 4 && snapsN >= logsN;
      },
      { timeoutMs: 5000, label: "several live SSE logs batches, each followed by its snapshot" }
    );
    // Frames arrive in pairs: the initial logs backlog then snapshot, and on every tick the new
    // log lines before the snapshot that includes them. Demo emits 2..6 lines per tick, so no
    // tick is skipped and no empty live logs frame is sent.
    assert.ok(sse.events.length % 2 === 0, "SSE frames arrive in logs/snapshot pairs");
    assert.deepEqual(
      sse.events.map((e) => e.event),
      Array.from({ length: sse.events.length / 2 }, () => ["logs", "snapshot"]).flat(),
      "SSE frames alternate logs, snapshot"
    );
    const logEvents = sse.events.filter((e) => e.event === "logs");
    const backlogIds = firstLogs.data.lines.map((l) => l.id);
    for (let i = 1; i < backlogIds.length; i++) {
      assert.ok(backlogIds[i] > backlogIds[i - 1], "backlog ids increase");
    }
    const liveEvents = logEvents.slice(1);
    assert.ok(liveEvents.length >= 3, `receives new logs tick after tick (got ${liveEvents.length} live batches)`);
    let lastId = backlogIds[backlogIds.length - 1];
    let totalLive = 0;
    for (const ev of liveEvents) {
      const lines = ev.data && ev.data.lines;
      assert.ok(Array.isArray(lines), "live logs frame has data.lines");
      assert.ok(lines.length >= 1 && lines.length <= 400, "live logs frame has 1..400 lines");
      for (const line of lines) {
        assertLineShape(line);
        assert.ok(line.id > lastId, `live log id ${line.id} is greater than previous ${lastId}`);
        lastId = line.id;
        totalLive += 1;
      }
    }
    assert.ok(totalLive >= 3, `new log lines arrived over time (got ${totalLive})`);

    // The HTTP log API sees the same lines, newest-last.
    const logsHttp = await httpGet(srv.base + "/api/logs?limit=2000");
    assert.equal(logsHttp.status, 200);
    const httpIds = logsHttp.json.lines.map((l) => l.id);
    assert.ok(httpIds.length >= backlogIds.length + totalLive, "buffered lines include backlog plus live lines");
    // A tick may add newer lines while this request is in flight, so compare with >= and make
    // sure the last line seen over SSE is present rather than insisting it is still the newest.
    const lastIdx = httpIds.lastIndexOf(lastId);
    assert.ok(lastIdx >= 0, "/api/logs includes the last line delivered over SSE");
    assert.ok(httpIds[httpIds.length - 1] >= lastId, "/api/logs newest line is at least as new as the last SSE line");
    for (let i = 1; i < httpIds.length; i++) assert.ok(httpIds[i] > httpIds[i - 1], "/api/logs ids increase");

    // Several snapshots arrive over SSE and their history grows.
    const snaps = sse.events.filter((e) => e.event === "snapshot").map((e) => e.data);
    assert.ok(snaps.length >= 2, "more than one snapshot arrived over SSE");
    const lastSnap = snaps[snaps.length - 1];
    assertSnapshotShape(lastSnap, { demo: true, intervalMs: 200, history: 30 });
    assert.ok(lastSnap.history.cpu.length > snaps[0].history.cpu.length, "SSE history grows between snapshots");
    assert.ok(snaps.every((s) => s.meta.mode === "demo" && s.meta.hostname === "kestrel-vps"));

    // ---- stop() closes the SSE client and the listener cleanly
    let stopResolved = false;
    const stopping = srv.close().then(() => {
      stopResolved = true;
    });
    await waitFor(() => sse.ended, { timeoutMs: 3000, label: "open SSE stream to end when stop() is called" });
    await stopping;
    assert.equal(stopResolved, true, "stop() resolved");
    assert.equal(srv.app.server.listening, false, "HTTP server is no longer listening");

    // stop() clears the sampling timer too: no further ticks land after shutdown.
    await sleep(50);
    const frozen = srv.app.snapshot();
    await sleep(650);
    const later = srv.app.snapshot();
    assert.equal(later.meta.now, frozen.meta.now, "no tick runs after stop()");
    assert.equal(later.history.cpu.length, frozen.history.cpu.length, "history stops growing after stop()");
    assert.deepEqual(later.history, frozen.history, "history samples are frozen after stop()");

    await waitFor(
      async () => {
        try {
          await fetch(srv.base + "/api/healthz");
          return false;
        } catch {
          return true;
        }
      },
      { timeoutMs: 3000, label: "connections refused after stop()" }
    );
  } finally {
    if (sse) sse.close();
    await srv.close();
  }
});

test("live run: real collectors answer HTTP with a SPEC-shaped snapshot without demo overrides", { timeout: 60000 }, async () => {
  const srv = await startServer({ demo: false, intervalMs: 60000, history: 10, logs: [], dbs: [] });
  try {
    const health = await httpGet(srv.base + "/api/healthz");
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);

    const r = await httpGet(srv.base + "/api/snapshot");
    assert.equal(r.status, 200);
    assert.match(r.headers.get("content-type"), /^application\/json/);
    const snap = r.json;
    assertSnapshotShape(snap, { demo: false, token: false, intervalMs: 60000, history: 10 });
    assert.equal(snap.meta.mode, "live");
    assert.equal(snap.meta.hostname, os.hostname(), "live mode reports the real hostname");
    assert.equal(snap.meta.platform, process.platform, "live mode reports the real platform");
    assert.equal(snap.meta.remote, false);
    assert.equal(snap.meta.readOnly, true);
    assert.equal(snap.history.cpu.length, 1, "one history sample after start() at a 60 s interval");
    assert.ok(snap.insights.every((i) => i.id !== "all-clear") || snap.insights.length === 1, "all-clear only fires on its own");

    // The demo host leaks nowhere into live mode.
    assert.ok(!JSON.stringify(snap.dbs).includes("/srv/app/data"), "live mode has no simulated databases");
    const logs = await httpGet(srv.base + "/api/logs");
    assert.equal(logs.status, 200);
    assert.ok(Array.isArray(logs.json.lines), "live /api/logs returns a lines array");
  } finally {
    await srv.close();
  }
  assert.equal(srv.app.server.listening, false, "stop() closes the live listener");
});

test("demo run: two runtimes on ephemeral ports are independent and stop() is idempotent", RUN, async () => {
  const a = await startServer({ intervalMs: 150, history: 20 });
  const b = await startServer({ intervalMs: 150, history: 20 });
  try {
    assert.notEqual(a.port, b.port);
    assert.equal(a.app.snapshot().meta.historySize, 20);
    const [ha, hb] = await Promise.all([httpGet(a.base + "/api/healthz"), httpGet(b.base + "/api/healthz")]);
    assert.equal(ha.status, 200);
    assert.equal(hb.status, 200);
    await waitFor(() => a.app.snapshot().history.cpu.length >= 3 && b.app.snapshot().history.cpu.length >= 3, {
      timeoutMs: 4000,
      label: "both demo runtimes ticking",
    });
    assert.ok(a.app.snapshot().history.cpu.length <= 20, "history obeys config.history");
    await a.close();
    assert.equal(a.app.server.listening, false);
    await a.close(); // idempotent
    const stillUp = await httpGet(b.base + "/api/healthz");
    assert.equal(stillUp.status, 200, "the other runtime keeps serving after its neighbour stopped");
  } finally {
    await a.close();
    await b.close();
  }
  assert.equal(b.app.server.listening, false);
});

test("live wiring: config.logs and config.dbs are collected end to end and served by /api/logs, /api/stream and /api/snapshot", { timeout: 60000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mothlight-wiring-"));
  const logFile = path.join(dir, "app.log");
  const dbFile = path.join(dir, "shop.sqlite");
  fs.writeFileSync(
    logFile,
    [
      JSON.stringify({ time: "2026-01-02T03:04:05Z", level: "error", msg: "payment failed for order 1042" }),
      JSON.stringify({ time: "2026-01-02T03:04:06Z", level: "info", msg: "worker restarted" }),
      JSON.stringify({ time: "2026-01-02T03:04:07Z", level: "warn", msg: "slow query took 1.9s" }),
      "",
    ].join("\n")
  );
  const seed = new DatabaseSync(dbFile);
  try {
    seed.exec("CREATE TABLE orders (id INTEGER PRIMARY KEY, total REAL NOT NULL); INSERT INTO orders (total) VALUES (12.5), (40); CREATE TABLE sessions (id TEXT PRIMARY KEY);");
  } finally {
    seed.close();
  }

  let srv = null;
  let sse = null;
  try {
    // One tick only (60 s interval): the first tick reads the initial log tail and the database once.
    srv = await startServer({ demo: false, intervalMs: 60000, history: 10, logs: [logFile], dbs: [dbFile] });

    const r = await httpGet(srv.base + "/api/snapshot");
    assert.equal(r.status, 200);
    const snap = r.json;
    assertSnapshotShape(snap, { demo: false, token: false, intervalMs: 60000, history: 10 });
    assert.equal(snap.meta.mode, "live");
    assert.equal(snap.logs.sources.length, 1, "only the configured log file is followed");
    const source = snap.logs.sources[0];
    assert.equal(source.path, logFile, "log source reports the configured path");
    assert.equal(source.errorCount, 1, "the JSON error line is counted");
    assert.equal(source.warnCount, 1, "the JSON warn line is counted");
    assert.equal(source.lineCount, 3, "all three seeded lines are counted");

    assert.equal(snap.dbs.length, 1, "only the configured database is inspected");
    const db = snap.dbs[0];
    assert.equal(db.path, dbFile);
    assert.equal(db.name, "shop.sqlite");
    assert.equal(db.ok, true, `sqlite opens read-only (error: ${db.error})`);
    assert.equal(db.error, null);
    assert.ok(db.sizeBytes > 0 && db.pageSize > 0 && db.pageCount > 0, "sqlite sizes are real numbers");
    assert.equal(db.tableCount, 2);
    const orders = db.tables.find((t) => t.name === "orders");
    assert.ok(orders, "orders table is listed");
    assert.equal(orders.rows, 2, "row count is read from the database");
    assert.equal(orders.columns, 2, "column count comes from table_info");
    assert.deepEqual(snap.dbs.map((d) => d.name), ["shop.sqlite"]);

    // /api/logs serves the parsed lines newest-last with the SPEC line shape.
    const logs = await httpGet(srv.base + "/api/logs");
    assert.equal(logs.status, 200);
    assert.equal(logs.json.lines.length, 3);
    assert.equal(logs.json.total, 3);
    for (const line of logs.json.lines) assertLineShape(line);
    const ids = logs.json.lines.map((l) => l.id);
    for (let i = 1; i < ids.length; i++) assert.ok(ids[i] > ids[i - 1], "ids increase oldest -> newest");
    const errLine = logs.json.lines.find((l) => l.level === "error");
    assert.ok(errLine, "the error line is parsed as level error");
    assert.ok(errLine.text.includes("payment failed for order 1042"), "the message text is preserved");
    assert.ok(errLine.at === null || /^2026-01-02T03:04:05/.test(errLine.at), "the JSON timestamp is kept");
    assert.equal(errLine.source, source.id, "line.source is the snapshot source id");
    assert.equal(errLine.sourceName, source.name);

    const filtered = await httpGet(srv.base + "/api/logs?level=error&q=payment&source=" + encodeURIComponent(source.id));
    assert.equal(filtered.status, 200);
    assert.equal(filtered.json.lines.length, 1);
    assert.equal(filtered.json.total, 1);
    assert.equal(filtered.json.lines[0].id, errLine.id);

    const warnOnly = await httpGet(srv.base + "/api/logs?level=warn&limit=5");
    assert.equal(warnOnly.json.lines.length, 1);
    assert.equal(warnOnly.json.lines[0].level, "warn");

    // The same wiring feeds SSE: the initial logs frame carries the buffered lines, then a snapshot.
    sse = await openSse(srv.base + "/api/stream");
    try {
      assert.equal(sse.status, 200);
      const logsEv = await waitFor(() => sse.events.find((e) => e.event === "logs"), { timeoutMs: 3000, label: "initial SSE logs" });
      assert.equal(logsEv.data.initial, true);
      assert.equal(logsEv.data.lines.length, 3, "SSE initial logs frame mirrors the buffered live lines");
      for (const line of logsEv.data.lines) assertLineShape(line);
      const snapEv = await waitFor(() => sse.events.find((e) => e.event === "snapshot"), { timeoutMs: 3000, label: "SSE snapshot" });
      assert.equal(snapEv.data.meta.mode, "live");
      assert.equal(snapEv.data.dbs[0].path, dbFile);
    } finally {
      sse.close();
      sse = null;
    }

    // Insights were computed from the wired data (no "no-logs" with a configured source).
    const ins = await httpGet(srv.base + "/api/insights");
    assert.equal(ins.status, 200);
    assertInsightsOrder(ins.json.insights);
    assert.ok(!hasInsight(ins.json.insights, "no-logs"), "no-logs never fires when a log source is configured");
  } finally {
    if (sse) sse.close();
    if (srv) await srv.close();
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Windows may keep a handle briefly; the temp dir is disposable.
    }
  }
});
