// HTTP + SSE contract tests for src/server.js (docs/SPEC.md §5, §6, §8).
// Run with: node --test tests/server.test.js

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const os = require("node:os");
const {
  PKG,
  CSP,
  SECURITY_HEADERS,
  LEVELS,
  DEMO_SKIP,
  startServer,
  withServer,
  httpGet,
  rawRequest,
  openRaw,
  openSse,
  waitFor,
  hasInsight,
  assertInsightShape,
  assertInsightsOrder,
  assertLineShape,
  assertSnapshotShape,
} = require("./helpers.js");

const DEMO = { timeout: 30000, skip: DEMO_SKIP };
// While src/demo.js is missing, createMothlight({ demo: true }) falls back to the real
// collectors on every tick (slow on Windows, worse when suites run in parallel), so the
// runtime-only tests get a generous ceiling. They finish in well under a second in demo mode.
const BASE = { timeout: 60000 };
const SECRET = "s3cret-token";

function assertSecurityHeaders(headers, label, { csp = CSP } = {}) {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    assert.equal(headers.get(name), name === "content-security-policy" ? csp : value, `${label}: ${name} header`);
  }
}

// Same check for rawRequest() results, whose headers are a plain lowercase object.
function assertRawSecurityHeaders(headers, label, { csp = CSP } = {}) {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    assert.equal(headers[name], name === "content-security-policy" ? csp : value, `${label}: ${name} header`);
  }
}

function tokenPageCsp(html) {
  const match = html.match(/<style>([\s\S]*?)<\/style>/);
  assert.ok(match, "token page carries its inline style block");
  const hash = crypto.createHash("sha256").update(match[1], "utf8").digest("base64");
  return CSP.replace("style-src 'self'", `style-src 'self' 'sha256-${hash}'`);
}

function assertNoCors(headers, label) {
  assert.equal(headers.get("access-control-allow-origin"), null, `${label}: no CORS allow-origin header`);
  assert.equal(headers.get("access-control-allow-credentials"), null, `${label}: no CORS allow-credentials header`);
}

function idsOf(lines) {
  return lines.map((l) => l.id);
}

function assertIncreasingIds(ids, label) {
  for (let i = 1; i < ids.length; i++) {
    assert.ok(ids[i] > ids[i - 1], `${label}: ids strictly increasing (${ids[i - 1]} -> ${ids[i]})`);
  }
}

// ---------------------------------------------------------------------------
// healthz
// ---------------------------------------------------------------------------

test("GET /api/healthz returns the service identity as JSON", BASE, async () => {
  await withServer({}, async ({ base }) => {
    const r = await httpGet(base + "/api/healthz");
    assert.equal(r.status, 200);
    assert.match(r.headers.get("content-type"), /^application\/json/);
    assert.deepEqual(r.json, { ok: true, name: "mothlight", version: PKG.version });
    assert.equal(r.json.ok, true);
    assert.equal(r.json.name, "mothlight");
    assert.equal(r.json.version, PKG.version);
    assertSecurityHeaders(r.headers, "/api/healthz");
  });
});

// ---------------------------------------------------------------------------
// snapshot shape (demo mode)
// ---------------------------------------------------------------------------

test("GET /api/snapshot has meta/system/network/processes/logs/dbs/insights/history with SPEC types (demo)", DEMO, async () => {
  await withServer({}, async ({ base }) => {
    const r = await httpGet(base + "/api/snapshot");
    assert.equal(r.status, 200);
    assert.match(r.headers.get("content-type"), /^application\/json/);
    assert.equal(r.headers.get("cache-control"), "no-store");
    assertSecurityHeaders(r.headers, "/api/snapshot");
    assertSnapshotShape(r.json, { demo: true, token: false, intervalMs: 200, history: 30 });
    assert.deepEqual(r.json.errors, [], "demo runtime reports no component errors");
    assert.equal(r.json.meta.mode, "demo");
    assert.equal(r.json.meta.hostname, "kestrel-vps");
    assert.ok(r.json.history.cpu.length >= 1, "at least one history sample after start()");
    // demo host must never leak the real machine identity
    assert.equal(r.json.meta.platform, "linux");
  });
});

// ---------------------------------------------------------------------------
// /api/logs filters
// ---------------------------------------------------------------------------

test("GET /api/logs supports limit/level/source/q filters over newest-last lines", DEMO, async () => {
  await withServer({ intervalMs: 150 }, async ({ base }) => {
    // Wait until the demo has produced a healthy mix of lines, including errors and several sources.
    await waitFor(
      async () => {
        const r = await httpGet(base + "/api/logs?limit=2000");
        if (!r.json || !Array.isArray(r.json.lines)) return false;
        const lines = r.json.lines;
        return lines.length >= 25 && lines.some((l) => l.level === "error") && new Set(lines.map((l) => l.source)).size >= 2;
      },
      { timeoutMs: 6000, label: "demo log lines with errors from several sources" }
    );

    // The runtime keeps ticking while we query, so every request is checked against a full
    // listing fetched right after it: new lines only ever append, so the lines with id <= the
    // newest id of a filtered response are exactly the set that response was computed from.
    async function checkFilter(params, label) {
      const qs = new URLSearchParams(params).toString();
      const filtered = await httpGet(base + "/api/logs" + (qs ? "?" + qs : ""));
      assert.equal(filtered.status, 200, `${label}: status`);
      assert.match(filtered.headers.get("content-type"), /^application\/json/, `${label}: content-type`);
      assert.ok(filtered.json && Array.isArray(filtered.json.lines), `${label}: lines is an array`);
      assert.equal(typeof filtered.json.total, "number", `${label}: total is a number`);
      const { lines, total } = filtered.json;
      for (const line of lines) assertLineShape(line);
      assertIncreasingIds(idsOf(lines), label);
      if (lines.length === 0) {
        assert.equal(total, 0, `${label}: no lines means total is 0`);
        return { lines, total };
      }
      const after = await httpGet(base + "/api/logs?limit=2000");
      assert.equal(after.status, 200);
      assert.ok(after.json.lines.length < 2000, "log buffer holds fewer than 2000 lines during this test");
      const newest = lines[lines.length - 1].id;
      const truth = after.json.lines.filter((l) => l.id <= newest);
      const limit = params.limit !== undefined ? Math.min(2000, Math.max(1, Math.trunc(Number(params.limit)))) : 300;
      const matched = truth.filter(
        (l) =>
          (params.level === undefined || l.level === params.level) &&
          (params.source === undefined || l.source === params.source) &&
          (params.q === undefined || l.text.toLowerCase().includes(String(params.q).toLowerCase()))
      );
      assert.equal(total, matched.length, `${label}: total counts every matching line`);
      assert.deepEqual(idsOf(lines), idsOf(matched.slice(-limit)), `${label}: returns the newest matching lines`);
      return { lines, total };
    }

    // limit=2000 returns every buffered line, newest-last
    const everything = await checkFilter({ limit: "2000" }, "limit=2000");
    const all = everything.lines;
    assert.equal(everything.total, all.length, "limit=2000 returns every buffered line");
    assert.ok(all.length >= 25, "demo produced a backlog to filter");

    // default limit is 300
    const def = await checkFilter({}, "default limit");
    assert.ok(def.lines.length <= 300, "default limit is at most 300");
    if (def.total > 300) assert.equal(def.lines.length, 300, "default limit returns 300 lines when more exist");
    else assert.equal(def.lines.length, def.total, "default limit returns every line when fewer than 300 exist");

    // limit
    const lim = await checkFilter({ limit: "10" }, "limit=10");
    assert.equal(lim.lines.length, Math.min(10, lim.total), "limit=10 returns at most 10 lines");

    // limit=1 returns the single newest line
    const lim1 = await httpGet(base + "/api/logs?limit=1");
    assert.equal(lim1.status, 200);
    assert.equal(lim1.json.lines.length, 1, "limit=1 returns exactly one line");
    assert.ok(lim1.json.total >= 1);
    const afterLim1 = await httpGet(base + "/api/logs?limit=2000");
    const newestAtLim1 = lim1.json.lines[0].id;
    const tailAfter = afterLim1.json.lines[afterLim1.json.lines.length - 1].id;
    assert.ok(afterLim1.json.lines.some((l) => l.id === newestAtLim1), "limit=1 returns a buffered line");
    assert.ok(tailAfter >= newestAtLim1, "no older line is newer than the limit=1 line");
    assert.equal(lim1.json.total, afterLim1.json.lines.filter((l) => l.id <= newestAtLim1).length, "limit=1 total counts all buffered lines");

    // limit is capped at 2000
    const capped = await checkFilter({ limit: "99999" }, "limit=99999");
    assert.ok(capped.lines.length <= 2000, "limit max is 2000");

    // level: exact match, every level value is accepted
    let sawError = false;
    let sawInfo = false;
    for (const level of LEVELS) {
      const r = await checkFilter({ limit: "2000", level }, `level=${level}`);
      for (const line of r.lines) assert.equal(line.level, level);
      if (level === "error" && r.total >= 1) sawError = true;
      if (level === "info" && r.total >= 1) sawInfo = true;
    }
    assert.ok(sawError, "demo produced error lines to filter");
    assert.ok(sawInfo, "demo produced info lines to filter");

    // source: exact match on source id
    const sources = [...new Set(all.map((l) => l.source))];
    assert.ok(sources.length >= 2, "demo lines come from at least two sources");
    for (const source of sources) {
      const r = await checkFilter({ limit: "2000", source }, `source=${source}`);
      for (const line of r.lines) assert.equal(line.source, source);
    }
    const noSource = await checkFilter({ source: "no-such-source" }, "source=no-such-source");
    assert.deepEqual(noSource.lines, []);
    assert.equal(noSource.total, 0);

    // q: case-insensitive substring on text
    const sample = all.find((l) => /[a-z]{5,}/i.test(l.text)) || all[all.length - 1];
    const word = (sample.text.match(/[a-z]{5,}/i) || [sample.text.slice(0, 4) || "x"])[0];
    const needle = word.toUpperCase();
    const qr = await checkFilter({ limit: "2000", q: needle }, "q=uppercase needle");
    assert.ok(qr.total >= 1, "the chosen needle matches at least one line");
    for (const line of qr.lines) assert.ok(line.text.toLowerCase().includes(word.toLowerCase()), "q matches text case-insensitively");

    const noQ = await checkFilter({ q: "zzz-no-such-log-entry-zzz" }, "q=no match");
    assert.deepEqual(noQ.lines, []);
    assert.equal(noQ.total, 0);

    // combined filters + limit apply together
    const errLine = all.find((l) => l.level === "error");
    assert.ok(errLine, "demo produced an error line for the combined filter");
    const errWord = (errLine.text.match(/[a-z0-9]{4,}/i) || [errLine.text.slice(0, 3) || "e"])[0];
    const combo = await checkFilter({ level: "error", source: errLine.source, q: errWord, limit: "2" }, "combined filters");
    assert.ok(combo.lines.length <= 2, "combined filters honour limit=2");
    for (const line of combo.lines) {
      assert.equal(line.level, "error");
      assert.equal(line.source, errLine.source);
      assert.ok(line.text.toLowerCase().includes(errWord.toLowerCase()));
    }
  });
});

// ---------------------------------------------------------------------------
// /api/insights
// ---------------------------------------------------------------------------

test("GET /api/insights returns { insights } in severity/id order, matching the snapshot", DEMO, async () => {
  await withServer({}, async ({ base }) => {
    let before;
    let r;
    let after;
    await waitFor(
      async () => {
        before = (await httpGet(base + "/api/snapshot")).json;
        r = await httpGet(base + "/api/insights");
        after = (await httpGet(base + "/api/snapshot")).json;
        const served = r.json && Array.isArray(r.json.insights) ? r.json.insights : [];
        const ids = [...before.insights, ...served, ...after.insights];
        return hasInsight(ids, "disk-high") && hasInsight(ids, "port-open") && hasInsight(ids, "sqlite-wal");
      },
      { timeoutMs: 5000, intervalMs: 120, label: "demo insights disk-high, port-open, sqlite-wal" }
    );
    assert.equal(r.status, 200);
    assert.match(r.headers.get("content-type"), /^application\/json/);
    assert.ok(r.json && typeof r.json === "object" && !Array.isArray(r.json), "body is an object");
    assert.ok(Array.isArray(r.json.insights), "body.insights is an array");
    for (const ins of r.json.insights) assertInsightShape(ins);
    assertInsightsOrder(r.json.insights);

    const known = new Set([...before.insights, ...after.insights].map((i) => i.id));
    for (const ins of r.json.insights) {
      assert.ok(known.has(ins.id), `insight ${ins.id} appears in the neighbouring snapshots`);
    }
    // /api/insights mirrors snapshot.insights exactly when no tick happened around it
    if (before.insights.map((i) => i.id).join("|") === after.insights.map((i) => i.id).join("|")) {
      assert.deepEqual(r.json.insights, before.insights, "/api/insights equals snapshot.insights");
    }
  });
});

// ---------------------------------------------------------------------------
// 404s
// ---------------------------------------------------------------------------

test("unknown /api/* routes return 404 JSON; unknown static paths return 404 text/plain", BASE, async () => {
  await withServer({}, async ({ base }) => {
    for (const path of ["/api/nope", "/api/", "/api/snapshot/extra", "/api/v1/healthz"]) {
      const r = await httpGet(base + path);
      assert.equal(r.status, 404, `${path} status`);
      assert.match(r.headers.get("content-type"), /^application\/json/, `${path} content-type`);
      assert.ok(r.json && typeof r.json === "object", `${path} JSON body`);
      assert.equal(typeof r.json.error, "string");
      assert.ok(r.json.error.length > 0, `${path} has an error message`);
      assertSecurityHeaders(r.headers, path);
      assertNoCors(r.headers, path);
    }

    for (const path of ["/nope.txt", "/assets/unknown.js", "/assets/", "/src/server.js", "/package.json", "/index.htm"]) {
      const r = await httpGet(base + path);
      assert.equal(r.status, 404, `${path} status`);
      assert.match(r.headers.get("content-type"), /^text\/plain/, `${path} content-type`);
      assert.ok(!r.text.trim().startsWith("{"), `${path} is not JSON`);
      assert.ok(!r.text.includes(SECRET), `${path} does not leak config`);
      assertSecurityHeaders(r.headers, path);
      assertNoCors(r.headers, path);
    }
  });
});

// ---------------------------------------------------------------------------
// security headers + CSP
// ---------------------------------------------------------------------------

test("every response carries the exact security headers and CSP", BASE, async () => {
  await withServer({}, async ({ base }) => {
    const checks = [
      ["/", 200],
      ["/api/healthz", 200],
      ["/api/snapshot", 200],
      ["/api/logs", 200],
      ["/api/insights", 200],
      ["/api/nope", 404],
      ["/nope.txt", 404],
      ["/assets/app.css", 200],
      ["/assets/app.js", 200],
      ["/assets/icon.svg", 200],
    ];
    for (const [path, status] of checks) {
      const r = await httpGet(base + path);
      assert.equal(r.status, status, `${path} status`);
      assert.equal(r.headers.get("content-security-policy"), CSP, `${path} CSP is exact`);
      assert.equal(r.headers.get("x-content-type-options"), "nosniff", `${path} nosniff`);
      assert.equal(r.headers.get("referrer-policy"), "no-referrer", `${path} referrer-policy`);
      assert.equal(r.headers.get("x-frame-options"), "DENY", `${path} frame options`);
      assert.equal(r.headers.get("permissions-policy"), "camera=(), microphone=(), geolocation=()", `${path} permissions-policy`);
      assert.equal(r.headers.get("cross-origin-resource-policy"), "same-origin", `${path} cross-origin-resource-policy`);
      assert.equal(r.headers.get("cross-origin-opener-policy"), "same-origin", `${path} cross-origin-opener-policy`);
      assert.equal(r.headers.get("x-permitted-cross-domain-policies"), "none", `${path} x-permitted-cross-domain-policies`);
      assertNoCors(r.headers, path);
    }
  });
});

// ---------------------------------------------------------------------------
// static assets
// ---------------------------------------------------------------------------

test("GET / serves the HTML shell and /assets/* return 200 with the right content types", BASE, async () => {
  await withServer({}, async ({ base }) => {
    const page = await httpGet(base + "/");
    assert.equal(page.status, 200);
    assert.equal(page.headers.get("content-type"), "text/html; charset=utf-8");
    assert.match(page.text, /<!doctype html>|<html/i);
    assert.equal(page.headers.get("cache-control"), "no-cache");
    assertNoCors(page.headers, "/");

    const assets = [
      ["/assets/app.css", /^text\/css; charset=utf-8$/],
      ["/assets/app.js", /^(text|application)\/javascript; charset=utf-8$/],
      ["/assets/icon.svg", /^image\/svg\+xml(; charset=utf-8)?$/],
      ["/assets/nunito.woff2", /^font\/woff2$/],
    ];
    for (const [path, contentType] of assets) {
      const r = await httpGet(base + path);
      assert.equal(r.status, 200, `${path} status`);
      assert.match(r.headers.get("content-type"), contentType, `${path} content-type`);
      assert.equal(r.headers.get("cache-control"), "no-cache", `${path} cache-control`);
      assert.equal(typeof r.text, "string", `${path} body is text`);
      if (path === "/assets/icon.svg") assert.match(r.text, /<svg[\s>]/i, "icon is an SVG document");
      if (path === "/assets/nunito.woff2") assert.ok(r.text.startsWith("wOF2"), "font is a real WOFF2 file");
      assertSecurityHeaders(r.headers, path);
      assertNoCors(r.headers, path);
    }

    // Bodies are served verbatim from the generated UI bundle, not placeholders. Raw requests
    // are used so fetch cannot strip a leading BOM from the served bytes.
    const bundle = require("../src/ui/bundle.js");
    assert.ok(bundle.html.length > 0 && bundle.css.length > 0 && bundle.js.length > 0 && bundle.icon.length > 0, "UI bundle assets are non-empty");
    for (const [path, prop] of [["/", "html"], ["/assets/app.css", "css"], ["/assets/app.js", "js"], ["/assets/icon.svg", "icon"]]) {
      const r = await rawRequest(base + path);
      assert.equal(r.status, 200, `${path} status`);
      assert.equal(r.text, bundle[prop], `${path} serves bundle.${prop} verbatim`);
    }

    // no directory listing / file serving beyond the bundled assets
    const dir = await httpGet(base + "/assets");
    assert.equal(dir.status, 404);
    assert.match(dir.headers.get("content-type"), /^text\/plain/);
  });
});

// ---------------------------------------------------------------------------
// SSE (no token)
// ---------------------------------------------------------------------------

test("GET /api/stream sends SSE headers (text/event-stream, no-store, keep-alive, X-Accel-Buffering: no)", BASE, async () => {
  await withServer({}, async ({ base }) => {
    const stream = await openRaw(base + "/api/stream");
    try {
      assert.equal(stream.status, 200);
      assert.match(stream.headers["content-type"], /^text\/event-stream/, "content-type");
      assert.match(stream.headers["cache-control"], /no-store/, "cache-control no-store");
      assert.equal(stream.headers["connection"], "keep-alive", "Connection: keep-alive");
      assert.equal(stream.headers["x-accel-buffering"], "no", "X-Accel-Buffering: no");
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
        assert.equal(stream.headers[name], value, `SSE ${name} header`);
      }
      assert.equal(stream.headers["access-control-allow-origin"], undefined, "no CORS header on SSE");
    } finally {
      stream.destroy();
    }
  });
});

test("GET /api/stream caps the initial logs frame at the newest 400 buffered lines", DEMO, async () => {
  // One tick per call with a long interval: no background tick can alter the buffer while we
  // compare the SSE backlog with /api/logs.
  await withServer({ intervalMs: 60000 }, async ({ base, app }) => {
    for (let i = 0; i < 240; i++) await app.tickNow();
    const logs = await httpGet(base + "/api/logs?limit=2000");
    assert.equal(logs.status, 200);
    assert.ok(logs.json.lines.length > 400, `need more than 400 buffered lines (got ${logs.json.lines.length})`);
    assert.ok(logs.json.lines.length < 2000, "buffer still holds every line produced by the test");

    const sse = await openSse(base + "/api/stream");
    try {
      const logsEv = await waitFor(() => sse.events.find((e) => e.event === "logs"), {
        timeoutMs: 3000,
        label: "capped initial logs frame",
      });
      assert.equal(logsEv.data.lines.length, 400, "initial logs frame carries exactly 400 lines");
      assert.deepEqual(idsOf(logsEv.data.lines), idsOf(logs.json.lines.slice(-400)), "initial frame is the newest 400 buffered lines");
      const snapEv = await waitFor(() => sse.events.find((e) => e.event === "snapshot"), {
        timeoutMs: 3000,
        label: "snapshot after capped initial logs frame",
      });
      assert.equal(snapEv.data.meta.intervalMs, 60000);
      assert.equal(snapEv.data.history.cpu.length, 30, "240 manual ticks fill the 30-sample history");
    } finally {
      sse.close();
    }
  });
});

test("GET /api/stream with fetch delivers event: logs then event: snapshot within 3 s", DEMO, async () => {
  await withServer({}, async ({ base }) => {
    const sse = await openSse(base + "/api/stream");
    try {
      assert.equal(sse.status, 200);
      assert.match(sse.headers.get("content-type"), /^text\/event-stream/);
      const logsEv = await waitFor(() => sse.events.find((e) => e.event === "logs"), {
        timeoutMs: 3000,
        label: "first SSE logs event",
      });
      const snapEv = await waitFor(() => sse.events.find((e) => e.event === "snapshot"), {
        timeoutMs: 3000,
        label: "first SSE snapshot event",
      });
      assert.equal(sse.events[0].event, "logs", "logs event arrives first");
      assert.equal(sse.events[1].event, "snapshot", "snapshot event arrives second");

      assert.ok(logsEv.data && Array.isArray(logsEv.data.lines), "logs event data.lines is an array");
      assert.ok(logsEv.data.lines.length >= 1, "initial logs frame carries buffered lines");
      assert.ok(logsEv.data.lines.length <= 400, "initial logs frame carries at most 400 lines");
      for (const line of logsEv.data.lines) assertLineShape(line);
      assertIncreasingIds(idsOf(logsEv.data.lines), "initial logs frame");

      assertSnapshotShape(snapEv.data, { demo: true, intervalMs: 200, history: 30 });

      // Event payloads are single-line JSON in data: and frames are separated by blank lines.
      assert.ok(sse.raw.includes("event: logs\ndata: "), "raw stream has event: logs with data: line");
      assert.ok(sse.raw.includes("event: snapshot\ndata: "), "raw stream has event: snapshot with data: line");
      const frames = sse.raw.split("\n\n").filter((f) => f.startsWith("event: "));
      assert.ok(frames.length >= 2);
      for (const frame of frames) {
        const dataLines = frame.split("\n").filter((l) => l.startsWith("data:"));
        assert.equal(dataLines.length, 1, "each event payload is a single data: line");
        assert.doesNotThrow(() => JSON.parse(dataLines[0].slice(5).trim()), "data: line is valid JSON");
      }

      // The next tick pushes another snapshot over the same connection.
      await waitFor(() => sse.events.filter((e) => e.event === "snapshot").length >= 2, {
        timeoutMs: 3000,
        label: "second SSE snapshot event",
      });
      const snaps = sse.events.filter((e) => e.event === "snapshot").map((e) => e.data);
      assert.ok(snaps[1].history.cpu.length > snaps[0].history.cpu.length, "later SSE snapshot has more history samples");
    } finally {
      sse.close();
    }
  });
});

test("GET /api/stream sends a lone `: ping` keepalive comment on a ~15 s cadence without disturbing events", { timeout: 30000, skip: DEMO_SKIP }, async () => {
  // A 4 s sampling interval keeps tick traffic rare, so the 15 s heartbeat is unambiguous.
  const srv = await startServer({ intervalMs: 4000 });
  const connectedAt = Date.now();
  const sse = await openSse(srv.base + "/api/stream");
  try {
    await waitFor(() => sse.events.some((e) => e.event === "snapshot"), { timeoutMs: 3000, label: "initial SSE snapshot" });
    assert.equal(sse.raw.includes(": ping"), false, "no heartbeat comment is sent on connect");
    await waitFor(() => sse.raw.includes(": ping\n\n"), { timeoutMs: 18000, intervalMs: 50, label: "heartbeat comment `: ping`" });
    const elapsed = Date.now() - connectedAt;
    assert.ok(elapsed >= 13000, `heartbeat waits for the 15 s interval (arrived after ${elapsed} ms)`);
    assert.ok(elapsed <= 18000, `heartbeat arrives on the 15 s cadence (arrived after ${elapsed} ms)`);
    // The comment is its own frame, carries no data: line, and never breaks the JSON payloads.
    const pingFrame = sse.raw.split("\n\n").find((f) => f.trim() === ": ping");
    assert.ok(pingFrame, "`: ping` is a standalone SSE frame");
    assert.equal(sse.raw.includes(": ping\ndata:"), false, "heartbeat comment carries no data line");
    for (const ev of sse.events) {
      assert.ok(ev.event === "logs" || ev.event === "snapshot", `only logs/snapshot events after the heartbeat frame (got ${ev.event})`);
      assert.notEqual(ev.data, undefined, `${ev.event} payload is still valid JSON`);
    }
    const before = sse.events.filter((e) => e.event === "snapshot").length;
    assert.ok(before >= 1, "snapshots kept arriving before the heartbeat");
    await waitFor(() => sse.events.filter((e) => e.event === "snapshot").length > before, {
      timeoutMs: 6000,
      label: "snapshot event after the heartbeat",
    });
    assert.equal(sse.error, null, "stream stays healthy after the heartbeat");
    assertSnapshotShape(sse.events.filter((e) => e.event === "snapshot").pop().data, { demo: true, intervalMs: 4000, history: 30 });
  } finally {
    sse.close();
    await srv.close();
  }
});

// ---------------------------------------------------------------------------
// token mode
// ---------------------------------------------------------------------------

test("token mode: /api/* requires the token via header, bearer, cookie or ?token= (303 + HttpOnly SameSite=Strict cookie)", DEMO, async () => {
  await withServer({ token: SECRET }, async ({ base }) => {
    // missing token
    const bare = await httpGet(base + "/api/snapshot");
    assert.equal(bare.status, 401);
    assert.match(bare.headers.get("content-type"), /^application\/json/);
    assert.deepEqual(bare.json, { error: "A token is required." });
    assertSecurityHeaders(bare.headers, "401 /api/snapshot");
    assert.equal(bare.headers.get("set-cookie"), null, "no cookie is set on a plain 401");

    // wrong tokens of every kind
    const wrongCases = [
      { headers: { "X-Mothlight-Token": "wrong" } },
      { headers: { "X-Mothlight-Token": SECRET + "-extra" } },
      { headers: { "X-Mothlight-Token": SECRET.slice(0, -1) } },
      { headers: { Authorization: "Bearer nope" } },
      { headers: { Authorization: "Bearer " } },
      { headers: { Authorization: "Basic " + SECRET } },
      { headers: { Cookie: "ml_token=wrong" } },
      { headers: { Cookie: "other=" + SECRET } },
      { headers: { "X-Mothlight-Token": "wrong", Cookie: "ml_token=also-wrong" } },
    ];
    for (const opts of wrongCases) {
      const r = await httpGet(base + "/api/snapshot", opts);
      assert.equal(r.status, 401, `401 for ${JSON.stringify(opts.headers)}`);
      assert.deepEqual(r.json, { error: "A token is required." });
      assert.equal(r.headers.get("set-cookie"), null, "no cookie on wrong token");
      assert.ok(!r.text.includes(SECRET), "401 body never echoes the configured token");
    }
    for (const path of ["/api/logs?token=nope", "/api/healthz?token=nope", "/api/insights?token=", "/api/stream?token=nope"]) {
      const r = await httpGet(base + path);
      assert.equal(r.status, 401, `401 for ${path}`);
      assert.deepEqual(r.json, { error: "A token is required." });
      assert.equal(r.headers.get("set-cookie"), null, "no cookie for a wrong query token");
    }

    // X-Mothlight-Token header
    const viaHeader = await httpGet(base + "/api/snapshot", { headers: { "X-Mothlight-Token": SECRET } });
    assert.equal(viaHeader.status, 200);
    assertSnapshotShape(viaHeader.json, { demo: true, token: true, intervalMs: 200, history: 30 });
    assert.equal(viaHeader.json.meta.remote, true);
    assert.equal(viaHeader.json.meta.mode, "demo");
    assert.equal(viaHeader.headers.get("set-cookie"), null);

    // Authorization: Bearer
    const viaBearer = await httpGet(base + "/api/snapshot", { headers: { Authorization: `Bearer ${SECRET}` } });
    assert.equal(viaBearer.status, 200);
    assert.equal(viaBearer.json.meta.remote, true);
    assertSnapshotShape(viaBearer.json, { demo: true, token: true });

    // healthz and logs also require the token
    const health = await httpGet(base + "/api/healthz", { headers: { "X-Mothlight-Token": SECRET } });
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);

    // ?token= → 303 redirect to the same URL without the query + cookie
    const viaQuery = await httpGet(base + "/api/snapshot?token=" + SECRET);
    assert.equal(viaQuery.status, 303);
    assert.equal(viaQuery.headers.get("location"), "/api/snapshot");
    assert.equal(viaQuery.text, "", "303 has an empty body");
    const setCookie = viaQuery.headers.get("set-cookie");
    assert.ok(setCookie, "303 sets a cookie");
    assert.match(setCookie, /^ml_token=s3cret-token;/, "cookie name is ml_token with the token value");
    assert.match(setCookie, /HttpOnly/i, "cookie is HttpOnly");
    assert.match(setCookie, /SameSite=Strict/i, "cookie is SameSite=Strict");
    assert.match(setCookie, /Path=\//, "cookie path is /");
    assert.match(setCookie, /Max-Age=2592000/, "cookie lasts 30 days");
    assert.ok(!/;\s*Secure/i.test(setCookie), "cookie is not marked Secure on plain http loopback");
    assertSecurityHeaders(viaQuery.headers, "303 token redirect");
    const cookiePair = setCookie.split(";")[0];

    // the cookie alone is accepted
    const viaCookie = await httpGet(base + "/api/snapshot", { headers: { Cookie: cookiePair } });
    assert.equal(viaCookie.status, 200);
    assertSnapshotShape(viaCookie.json, { demo: true, token: true });

    // query token + other params: redirect keeps the other params, drops only token
    const withParams = await httpGet(base + "/api/logs?level=error&token=" + SECRET + "&limit=5");
    assert.equal(withParams.status, 303);
    const loc = new URL(withParams.headers.get("location"), base);
    assert.equal(loc.pathname, "/api/logs");
    assert.equal(loc.searchParams.get("token"), null, "redirect target has no token");
    assert.equal(loc.searchParams.get("level"), "error");
    assert.equal(loc.searchParams.get("limit"), "5");
    assert.equal(loc.search, "?level=error&limit=5");

    // static assets and unknown API routes also sit behind the token
    const asset = await httpGet(base + "/assets/app.js");
    assert.equal(asset.status, 401);
    assert.match(asset.headers.get("content-type"), /^text\/html/);
    assert.ok(!asset.text.includes(SECRET), "token page never contains the token");

    const notFound = await httpGet(base + "/api/does-not-exist", { headers: { "X-Mothlight-Token": SECRET } });
    assert.equal(notFound.status, 404);
    assert.ok(notFound.json && typeof notFound.json.error === "string");
    assert.ok(!notFound.text.includes(SECRET), "404 body never reveals config");
    const notFoundPlain = await httpGet(base + "/does-not-exist", { headers: { "X-Mothlight-Token": SECRET } });
    assert.equal(notFoundPlain.status, 404);
    assert.match(notFoundPlain.headers.get("content-type"), /^text\/plain/);
    assert.ok(!notFoundPlain.text.includes(SECRET), "plain 404 never reveals config");

    // SSE works with header/cookie auth
    const sse = await openSse(base + "/api/stream", { headers: { Cookie: cookiePair } });
    try {
      assert.equal(sse.status, 200);
      assert.match(sse.headers.get("content-type"), /^text\/event-stream/);
      const snapEv = await waitFor(() => sse.events.find((e) => e.event === "snapshot"), {
        timeoutMs: 3000,
        label: "token-mode SSE snapshot",
      });
      assert.equal(snapEv.data.meta.remote, true);
    } finally {
      sse.close();
    }
    const sseBare = await httpGet(base + "/api/stream");
    assert.equal(sseBare.status, 401);
    assert.deepEqual(sseBare.json, { error: "A token is required." });
  });
});

test("token mode: browser flow – / shows a token form, ?token= sets the cookie and redirects to /", DEMO, async () => {
  await withServer({ token: SECRET }, async ({ base }) => {
    const root = await httpGet(base + "/");
    assert.equal(root.status, 401);
    assert.match(root.headers.get("content-type"), /^text\/html/);
    assert.match(root.text, /<form[\s>]/i, "token form is present");
    assert.match(root.text, /name="token"/, "token input is present");
    assert.ok(!root.text.includes(SECRET), "token page does not reveal the token");
    assertSecurityHeaders(root.headers, "401 /", { csp: tokenPageCsp(root.text) });

    const wrong = await httpGet(base + "/?token=nope");
    assert.equal(wrong.status, 401);
    assert.match(wrong.text, /<form[\s>]/i, "wrong token re-renders the form");
    assert.ok(!wrong.text.includes(SECRET), "wrong-token page does not reveal the token");
    assert.equal(wrong.headers.get("set-cookie"), null, "wrong token sets no cookie");
    assertSecurityHeaders(wrong.headers, "401 /?token=nope", { csp: tokenPageCsp(wrong.text) });

    const good = await httpGet(base + "/?token=" + SECRET);
    assert.equal(good.status, 303);
    assert.equal(good.headers.get("location"), "/", "redirect strips the token query");
    const setCookie = good.headers.get("set-cookie");
    assert.ok(setCookie && /^ml_token=s3cret-token;/.test(setCookie), "cookie is set on /");
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Strict/i);
    const cookiePair = setCookie.split(";")[0];

    const page = await httpGet(base + "/", { headers: { Cookie: cookiePair } });
    assert.equal(page.status, 200);
    assert.equal(page.headers.get("content-type"), "text/html; charset=utf-8");
    assert.ok(!page.text.includes(SECRET), "served page never embeds the token");

    // other query params survive the redirect
    const extra = await httpGet(base + "/?token=" + SECRET + "&view=logs");
    assert.equal(extra.status, 303);
    assert.equal(extra.headers.get("location"), "/?view=logs");
  });
});

// ---------------------------------------------------------------------------
// ephemeral ports
// ---------------------------------------------------------------------------

test("port 0 picks a distinct ephemeral loopback port and reports it in the URL", BASE, async () => {
  const a = await startServer();
  const b = await startServer();
  try {
    for (const srv of [a, b]) {
      assert.ok(Number.isInteger(srv.port) && srv.port > 0 && srv.port < 65536, `ephemeral port (got ${srv.port})`);
      assert.equal(srv.base, `http://127.0.0.1:${srv.port}`);
      assert.equal(srv.info.url, srv.base);
      assert.equal(srv.info.port, srv.port);
      assert.equal(srv.info.host, "127.0.0.1");
      assert.ok(srv.app.server.listening, "HTTP server is listening");
      const h = await httpGet(srv.base + "/api/healthz");
      assert.equal(h.status, 200);
      assert.equal(h.json.ok, true);
    }
    assert.notEqual(a.port, b.port, "two runtimes on port 0 get different ports");
  } finally {
    await a.close();
    await b.close();
    assert.equal(a.app.server.listening, false);
    assert.equal(b.app.server.listening, false);
  }
});

// ---------------------------------------------------------------------------
// misc contract details
// ---------------------------------------------------------------------------

test("raw HTTP response carries security headers on / too, and HEAD /api/healthz works", BASE, async () => {
  await withServer({}, async ({ base }) => {
    const root = await rawRequest(base + "/");
    assert.equal(root.status, 200);
    assert.match(root.headers["content-type"], /^text\/html; charset=utf-8/);
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
      assert.equal(root.headers[name], value, `raw / ${name}`);
    }
    assert.equal(root.headers["access-control-allow-origin"], undefined);
    assert.match(root.text, /<html/i);

    const head = await rawRequest(base + "/api/healthz", { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(head.text, "");
    assert.match(head.headers["content-type"], /^application\/json/);
  });
});

test("history keeps the newest config.history samples, oldest → newest, aligned across metrics", BASE, async () => {
  const srv = await startServer({ intervalMs: 60000, history: 10 });
  try {
    const seenCpu = [];
    const seenMem = [];
    // start() already took one sample; take 14 more so the 10-sample ring must drop old ones.
    for (let i = 0; i < 14; i++) {
      const snap = await srv.app.tickNow();
      seenCpu.push(Math.round((Number(snap.system.cpu.usagePct) || 0) * 10) / 10);
      seenMem.push(Math.round((Number(snap.system.mem.usedPct) || 0) * 10) / 10);
    }
    const r = await httpGet(srv.base + "/api/snapshot");
    assert.equal(r.status, 200);
    const snap = r.json;
    const h = snap.history;
    assert.equal(snap.meta.historySize, 10);
    for (const k of ["cpu", "mem", "rxBps", "txBps"]) {
      assert.equal(h[k].length, 10, `history.${k} is trimmed to config.history`);
    }
    assert.deepEqual(h.cpu, seenCpu.slice(-10), "cpu history is the newest 10 samples in oldest → newest order");
    assert.deepEqual(h.mem, seenMem.slice(-10), "mem history is the newest 10 samples in oldest → newest order");
    const rx = snap.network.interfaces.reduce((sum, iface) => sum + (Number(iface.rxBps) || 0), 0);
    const tx = snap.network.interfaces.reduce((sum, iface) => sum + (Number(iface.txBps) || 0), 0);
    assert.equal(h.rxBps[h.rxBps.length - 1], Math.round(rx), "newest rxBps sample is the current interface rate sum");
    assert.equal(h.txBps[h.txBps.length - 1], Math.round(tx), "newest txBps sample is the current interface rate sum");
  } finally {
    await srv.close();
  }
});

test("server.stop() is idempotent and closes the listener", BASE, async () => {
  const srv = await startServer();
  await srv.close();
  assert.equal(srv.app.server.listening, false);
  await srv.close();
  await assert.rejects(() => fetch(srv.base + "/api/healthz"));
});

// ---------------------------------------------------------------------------
// /api/logs limit edge cases
// ---------------------------------------------------------------------------

test("GET /api/logs limit edge cases: non-numeric → 400 JSON, zero/negative clamp to 1, decimals truncate, empty uses default", DEMO, async () => {
  await withServer({ intervalMs: 150 }, async ({ base }) => {
    for (const bad of ["abc", "12abc", "Infinity", "null", "1,5"]) {
      const r = await httpGet(base + "/api/logs?limit=" + encodeURIComponent(bad));
      assert.equal(r.status, 400, `limit=${bad} status`);
      assert.match(r.headers.get("content-type"), /^application\/json/, `limit=${bad} content-type`);
      assert.ok(r.json && typeof r.json.error === "string" && r.json.error.length > 0, `limit=${bad} has an error message`);
      assertSecurityHeaders(r.headers, `limit=${bad}`);
      assertNoCors(r.headers, `limit=${bad}`);
    }

    // Clamping: below 1 becomes 1, decimals are truncated toward zero.
    for (const [limit, expected] of [["0", 1], ["-5", 1], ["1", 1], ["2.9", 2], ["3.99", 3], [" 4 ", 4]]) {
      const r = await httpGet(base + "/api/logs?limit=" + encodeURIComponent(limit));
      assert.equal(r.status, 200, `limit=${JSON.stringify(limit)} status`);
      assert.match(r.headers.get("content-type"), /^application\/json/);
      assert.equal(r.headers.get("cache-control"), "no-store");
      assert.ok(r.json && Array.isArray(r.json.lines), `limit=${JSON.stringify(limit)} lines is an array`);
      assert.equal(r.json.lines.length, expected, `limit=${JSON.stringify(limit)} returns ${expected} line(s)`);
      assert.ok(r.json.total >= expected, "total counts every buffered line, not just the limited slice");
      for (const line of r.json.lines) assertLineShape(line);
      assertIncreasingIds(idsOf(r.json.lines), `limit=${JSON.stringify(limit)}`);
      assert.equal(r.json.lines[r.json.lines.length - 1].id, r.json.lines.reduce((m, l) => Math.max(m, l.id), 0), "newest-last");
    }

    // A huge limit is capped at 2000 and never errors.
    const huge = await httpGet(base + "/api/logs?limit=9999999999999999999999");
    assert.equal(huge.status, 200);
    assert.ok(huge.json.lines.length <= 2000, "limit is capped at 2000");
    assert.ok(huge.json.lines.length >= 1, "the demo backlog is returned");

    // An empty limit value behaves like the default limit (300).
    const empty = await httpGet(base + "/api/logs?limit=");
    assert.equal(empty.status, 200);
    assert.equal(empty.json.lines.length, Math.min(300, empty.json.total), "limit= falls back to the default 300");
    assert.equal(typeof empty.json.total, "number");
  });
});

// ---------------------------------------------------------------------------
// methods
// ---------------------------------------------------------------------------

test("non-GET methods on known routes return 405 JSON with Allow: GET, HEAD; unknown paths stay 404 text/plain", BASE, async () => {
  await withServer({}, async ({ base }) => {
    const known = ["/", "/assets/app.css", "/assets/app.js", "/assets/icon.svg", "/api/healthz", "/api/snapshot", "/api/logs", "/api/insights", "/api/stream"];
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
      for (const path of known) {
        const r = await rawRequest(base + path, { method });
        assert.equal(r.status, 405, `${method} ${path}: status 405`);
        assert.match(r.headers["content-type"], /^application\/json/, `${method} ${path}: JSON content-type`);
        assert.equal(r.headers.allow, "GET, HEAD", `${method} ${path}: Allow header`);
        assert.equal(r.headers["cache-control"], "no-store", `${method} ${path}: cache-control`);
        let body = null;
        assert.doesNotThrow(() => {
          body = JSON.parse(r.text);
        }, `${method} ${path}: body is JSON`);
        assert.ok(body && typeof body.error === "string" && body.error.length > 0, `${method} ${path}: { error }`);
        for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
          assert.equal(r.headers[name], value, `${method} ${path}: ${name} header`);
        }
        assert.equal(r.headers["access-control-allow-origin"], undefined, `${method} ${path}: no CORS header`);
      }
    }

    // Unknown /api/* paths are 404 JSON ({ error }, no Allow header) whatever the method (SPEC §8).
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
      for (const path of ["/api/nope", "/api/", "/api/snapshot/extra", "/api/v1/healthz"]) {
        const r = await rawRequest(base + path, { method });
        assert.equal(r.status, 404, `${method} ${path}: status 404`);
        assert.match(r.headers["content-type"], /^application\/json/, `${method} ${path}: JSON content-type`);
        assert.equal(r.headers.allow, undefined, `${method} ${path}: no Allow header for a missing route`);
        assert.equal(r.headers["cache-control"], "no-store", `${method} ${path}: cache-control`);
        let body = null;
        assert.doesNotThrow(() => {
          body = JSON.parse(r.text);
        }, `${method} ${path}: body is JSON`);
        assert.ok(body && typeof body.error === "string" && body.error.length > 0, `${method} ${path}: { error }`);
        for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
          assert.equal(r.headers[name], value, `${method} ${path}: ${name} header`);
        }
        assert.equal(r.headers["access-control-allow-origin"], undefined, `${method} ${path}: no CORS header`);
      }
    }

    // Unknown non-API paths are still a plain 404 whatever the method.
    for (const method of ["POST", "PUT", "DELETE"]) {
      const r = await rawRequest(base + "/nope.txt", { method });
      assert.equal(r.status, 404, `${method} /nope.txt: status 404`);
      assert.match(r.headers["content-type"], /^text\/plain/, `${method} /nope.txt: text/plain`);
      assert.ok(!r.text.trim().startsWith("{"), `${method} /nope.txt: not JSON`);
    }

    // Rejected methods never mutated or broke the runtime.
    const snap = await httpGet(base + "/api/snapshot");
    assert.equal(snap.status, 200);
    assertSnapshotShape(snap.json, { demo: true, intervalMs: 200, history: 30 });
  });
});

test("HEAD returns headers only for /, assets and API routes, including /api/stream", BASE, async () => {
  await withServer({}, async ({ base }) => {
    const cases = [
      ["/", /^text\/html; charset=utf-8$/, "no-cache"],
      ["/assets/app.css", /^text\/css; charset=utf-8$/, "no-cache"],
      ["/assets/app.js", /^(text|application)\/javascript; charset=utf-8$/, "no-cache"],
      ["/assets/icon.svg", /^image\/svg\+xml(; charset=utf-8)?$/, "no-cache"],
      ["/api/healthz", /^application\/json; charset=utf-8$/, "no-store"],
      ["/api/snapshot", /^application\/json; charset=utf-8$/, "no-store"],
      ["/api/logs?limit=5", /^application\/json; charset=utf-8$/, "no-store"],
      ["/api/insights", /^application\/json; charset=utf-8$/, "no-store"],
      ["/api/stream", /^text\/event-stream/, null],
    ];
    for (const [path, contentType, cacheControl] of cases) {
      const r = await rawRequest(base + path, { method: "HEAD" });
      assert.equal(r.status, 200, `HEAD ${path}: status`);
      assert.match(r.headers["content-type"], contentType, `HEAD ${path}: content-type`);
      if (cacheControl) assert.equal(r.headers["cache-control"], cacheControl, `HEAD ${path}: cache-control`);
      assert.equal(r.text, "", `HEAD ${path}: no body`);
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
        assert.equal(r.headers[name], value, `HEAD ${path}: ${name} header`);
      }
    }
    // HEAD on a missing /api route is still a JSON 404 and on a missing asset a 404 without a body.
    const api404 = await rawRequest(base + "/api/nope", { method: "HEAD" });
    assert.equal(api404.status, 404);
    assert.equal(api404.text, "");
    const plain404 = await rawRequest(base + "/nope.txt", { method: "HEAD" });
    assert.equal(plain404.status, 404);
    assert.equal(plain404.text, "");

    // A HEAD on /api/stream must not leave a dangling SSE client behind.
    const health = await httpGet(base + "/api/healthz");
    assert.equal(health.status, 200);
  });
});

// ---------------------------------------------------------------------------
// token mode hardening
// ---------------------------------------------------------------------------

test("token mode: every /api route and asset needs the token; crafted ?token= redirects stay on the local origin", DEMO, async () => {
  const TOKEN = "p@ss w/rd+1=2";
  const enc = encodeURIComponent(TOKEN);
  await withServer({ token: TOKEN }, async ({ base }) => {
    const guarded = ["/api/healthz", "/api/snapshot", "/api/logs", "/api/insights", "/api/stream", "/api/nope", "/assets/app.css", "/assets/app.js", "/assets/icon.svg", "/favicon.ico", "/nope.txt", "/"];
    for (const path of guarded) {
      const r = await httpGet(base + path);
      assert.equal(r.status, 401, `${path} without a token is 401`);
      assert.ok(!r.text.includes(TOKEN), `${path}: 401 body never echoes the raw token`);
      assert.ok(!r.text.includes(enc), `${path}: 401 body never echoes the encoded token`);
      assert.equal(r.headers.get("set-cookie"), null, `${path}: no cookie without a token`);
      assertSecurityHeaders(r.headers, path, path.startsWith("/api/") ? {} : { csp: tokenPageCsp(r.text) });
      assertNoCors(r.headers, path);
      if (path.startsWith("/api/")) {
        assert.match(r.headers.get("content-type"), /^application\/json/, `${path}: API 401 is JSON`);
        assert.deepEqual(r.json, { error: "A token is required." });
      } else {
        assert.match(r.headers.get("content-type"), /^text\/html/, `${path}: browser 401 is the token page`);
        assert.match(r.text, /<form[\s>]/i, `${path}: token page has a form`);
      }
    }

    // A token with reserved characters survives the ?token= → cookie exchange.
    const redir = await httpGet(base + "/api/healthz?token=" + enc);
    assert.equal(redir.status, 303);
    assert.equal(redir.headers.get("location"), "/api/healthz");
    const setCookie = redir.headers.get("set-cookie");
    assert.ok(setCookie, "303 sets a cookie");
    assert.match(setCookie, /^ml_token=[^;]+;/, "cookie is named ml_token");
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Strict/i);
    assert.ok(!setCookie.includes(TOKEN), "cookie header never carries the raw token");
    const pair = setCookie.split(";")[0];
    assert.ok(!pair.includes(TOKEN), "cookie value is percent-encoded, not raw");
    assert.ok(!/\s/.test(pair), "cookie value has no whitespace");
    const viaCookie = await httpGet(base + "/api/healthz", { headers: { Cookie: "first=1; " + pair + "; last=2" } });
    assert.equal(viaCookie.status, 200, "the exchanged cookie authenticates among other cookies");
    assert.equal(viaCookie.json.ok, true);

    // Raw header / bearer with the same reserved characters still work.
    const viaHeader = await httpGet(base + "/api/healthz", { headers: { "X-Mothlight-Token": TOKEN } });
    assert.equal(viaHeader.status, 200, "X-Mothlight-Token accepts a token with reserved characters");
    const viaBearer = await httpGet(base + "/api/healthz", { headers: { Authorization: "Bearer " + TOKEN } });
    assert.equal(viaBearer.status, 200, "Authorization Bearer accepts a token with reserved characters");

    // Crafted paths cannot turn the token-exchange redirect into an off-origin Location.
    const crafted = [
      "/..//evil.example?token=" + enc,
      "/%2e%2e//evil.example?token=" + enc,
      "//evil.example/x?token=" + enc,
      "//evil.example/?token=" + enc,
      "//" + enc + "@evil.example/?token=" + enc,
      "/?token=" + enc + "&view=logs",
      "/assets/app.css?token=" + enc + "&v=1",
    ];
    for (const p of crafted) {
      const r = await rawRequest(base + p);
      assert.equal(r.status, 303, `${p}: status 303`);
      const loc = r.headers.location;
      assert.ok(typeof loc === "string" && loc.startsWith("/") && !loc.startsWith("//"), `${p}: Location is a local absolute path (got ${JSON.stringify(loc)})`);
      assert.ok(!/evil\.example/.test(loc), `${p}: Location does not point at the crafted host (got ${JSON.stringify(loc)})`);
      assert.equal(new URL(loc, base).origin, base, `${p}: Location resolves to the local origin`);
      assert.ok(!loc.includes(enc) && !loc.includes(TOKEN) && !/token=/.test(loc), `${p}: Location does not carry the token`);
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
        assert.equal(r.headers[name], value, `${p}: ${name} header`);
      }
      const setCookieHeader = [].concat(r.headers["set-cookie"] || []).join("\n");
      assert.match(setCookieHeader, /^ml_token=[^;]+;.*HttpOnly.*SameSite=Strict/, `${p}: 303 sets the cookie`);
    }
    const rootRedirect = await rawRequest(base + "/?token=" + enc + "&view=logs");
    assert.equal(rootRedirect.headers.location, "/?view=logs", "non-token query params survive the redirect");
  });
});

// ---------------------------------------------------------------------------
// DNS-rebinding guard (token-less loopback mode) and token-mode behaviour
// ---------------------------------------------------------------------------

test("DNS-rebinding guard: token-less mode rejects foreign Host headers with 403 (JSON for /api/*, text otherwise) and accepts loopback names", BASE, async () => {
  await withServer({}, async ({ base, port }) => {
    const badHosts = [
      "evil.example",
      "evil.example:" + port,
      "192.168.1.20:" + port,
      "localhost.evil.example",
      "127.0.0.1.evil.example",
      "notlocalhost",
    ];
    for (const host of badHosts) {
      const api = await rawRequest(base + "/api/snapshot", { headers: { Host: host } });
      assert.equal(api.status, 403, `Host ${host}: /api/snapshot is 403`);
      assert.match(api.headers["content-type"], /^application\/json/, `Host ${host}: 403 API body is JSON`);
      let body = null;
      try {
        body = JSON.parse(api.text);
      } catch {
        body = null;
      }
      assert.ok(body && typeof body.error === "string", `Host ${host}: 403 JSON carries { error }`);
      assert.ok(!/kestrel|readOnly|hostname|insights/.test(api.text), `Host ${host}: 403 body does not leak snapshot data`);
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
        assert.equal(api.headers[name], value, `Host ${host}: ${name} on 403 JSON`);
      }
      assert.equal(api.headers["access-control-allow-origin"], undefined, `Host ${host}: no CORS header on 403`);

      const page = await rawRequest(base + "/", { headers: { Host: host } });
      assert.equal(page.status, 403, `Host ${host}: / is 403`);
      assert.match(page.headers["content-type"], /^text\/plain/, `Host ${host}: 403 page is text/plain`);
      assert.ok(!/<html/i.test(page.text), `Host ${host}: 403 page is not the app shell`);
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
        assert.equal(page.headers[name], value, `Host ${host}: ${name} on 403 text`);
      }

      const asset = await rawRequest(base + "/assets/app.js", { headers: { Host: host } });
      assert.equal(asset.status, 403, `Host ${host}: bundled assets are not served under a foreign Host`);

      // The host check runs before routing: even unknown routes and streams are refused.
      const unknownApi = await rawRequest(base + "/api/does-not-exist", { headers: { Host: host } });
      assert.equal(unknownApi.status, 403, `Host ${host}: unknown /api path under a foreign Host is 403, not 404`);
      assert.match(unknownApi.headers["content-type"], /^application\/json/);
      const stream = await rawRequest(base + "/api/stream", { headers: { Host: host } });
      assert.equal(stream.status, 403, `Host ${host}: /api/stream under a foreign Host is 403`);
      assert.match(stream.headers["content-type"], /^application\/json/);
    }

    const goodHosts = [
      "localhost:" + port,
      "LOCALHOST:" + port,
      "app.localhost:" + port,
      "a.b.localhost",
      "127.0.0.1:" + port,
      "127.0.0.2:" + port,
      "[::1]:" + port,
      os.hostname(),
      os.hostname() + ":" + port,
    ];
    for (const host of goodHosts) {
      const r = await rawRequest(base + "/api/healthz", { headers: { Host: host } });
      assert.equal(r.status, 200, `Host ${host}: allowed on /api/healthz`);
      assert.deepEqual(JSON.parse(r.text), { ok: true, name: "mothlight", version: PKG.version });
      const shell = await rawRequest(base + "/", { headers: { Host: host } });
      assert.equal(shell.status, 200, `Host ${host}: allowed on /`);
      assert.match(shell.headers["content-type"], /^text\/html/);
    }
  });
});

test("DNS-rebinding guard is off in token mode: a foreign Host is gated by the token alone (401 without, 200 with)", DEMO, async () => {
  await withServer({ token: SECRET }, async ({ base }) => {
    const noToken = await rawRequest(base + "/api/snapshot", { headers: { Host: "evil.example" } });
    assert.equal(noToken.status, 401, "foreign Host without a token is 401, not 403");
    assert.deepEqual(JSON.parse(noToken.text), { error: "A token is required." });

    const withHeader = await rawRequest(base + "/api/snapshot", {
      headers: { Host: "evil.example", "X-Mothlight-Token": SECRET },
    });
    assert.equal(withHeader.status, 200, "foreign Host with a valid token header is served");
    assert.equal(JSON.parse(withHeader.text).meta.hostname, "kestrel-vps");

    const withBearer = await rawRequest(base + "/api/snapshot", {
      headers: { Host: "evil.example:1234", Authorization: "Bearer " + SECRET },
    });
    assert.equal(withBearer.status, 200, "foreign Host with a valid bearer token is served");

    const rootNoToken = await rawRequest(base + "/", { headers: { Host: "evil.example" } });
    assert.equal(rootNoToken.status, 401, "foreign Host on / without a token gets the token page (401)");
    assert.match(rootNoToken.headers["content-type"], /^text\/html/);

    const rootWithCookie = await rawRequest(base + "/", {
      headers: { Host: "evil.example", Cookie: "ml_token=" + encodeURIComponent(SECRET) },
    });
    assert.equal(rootWithCookie.status, 200, "foreign Host on / with a valid cookie is served");
  });
});

// ---------------------------------------------------------------------------
// Resource limits: SSE client cap and HTTP server timeouts
// ---------------------------------------------------------------------------

test("resource limits: 24 live SSE streams are accepted, the 25th gets 503 JSON + Retry-After: 5, and a freed slot is reusable", BASE, async () => {
  await withServer({ intervalMs: 1000 }, async ({ base, app }) => {
    assert.equal(app.server.maxConnections, 256, "server.maxConnections is 256");
    assert.equal(app.server.headersTimeout, 20000, "server.headersTimeout is 20 s");
    assert.equal(app.server.requestTimeout, 30000, "server.requestTimeout is 30 s");

    const streams = [];
    try {
      for (let i = 0; i < 24; i++) {
        const s = await openRaw(base + "/api/stream");
        streams.push(s);
        assert.equal(s.status, 200, `stream ${i + 1}/24 accepted with 200`);
        assert.match(String(s.headers["content-type"]), /^text\/event-stream/);
        assert.equal(s.headers["x-accel-buffering"], "no");
      }

      const over = await rawRequest(base + "/api/stream");
      assert.equal(over.status, 503, "25th concurrent stream is refused with 503");
      assert.match(over.headers["content-type"], /^application\/json/, "503 body is JSON");
      assert.equal(over.headers["retry-after"], "5", "503 carries Retry-After: 5");
      const body = JSON.parse(over.text);
      assert.ok(body && typeof body.error === "string" && body.error.length > 0, "503 JSON carries { error }");
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
        assert.equal(over.headers[name], value, `503: ${name} header`);
      }

      // Non-stream routes keep working while the live-stream slots are full.
      const health = await rawRequest(base + "/api/healthz");
      assert.equal(health.status, 200, "/api/healthz still answers while SSE slots are full");

      // Closing one stream frees exactly one slot.
      streams[0].destroy();
      streams.shift();
      let reuse = null;
      await waitFor(
        async () => {
          const s = await openRaw(base + "/api/stream");
          if (s.status === 200) {
            reuse = s;
            return true;
          }
          s.destroy();
          return false;
        },
        { timeoutMs: 5000, intervalMs: 50, label: "a freed SSE slot to become reusable" }
      );
      streams.push(reuse);
      assert.match(String(reuse.headers["content-type"]), /^text\/event-stream/);

      const again = await rawRequest(base + "/api/stream");
      assert.equal(again.status, 503, "the cap still holds at 24 after a slot is reused");
    } finally {
      for (const s of streams) s.destroy();
    }

    // Once every stream is gone, new connections are accepted again.
    let after = null;
    try {
      await waitFor(
        async () => {
          const s = await openRaw(base + "/api/stream");
          if (s.status === 200) {
            after = s;
            return true;
          }
          s.destroy();
          return false;
        },
        { timeoutMs: 5000, intervalMs: 50, label: "SSE slots to free up after all clients disconnect" }
      );
      assert.equal(after.status, 200, "streams are accepted again after all clients disconnect");
    } finally {
      if (after) after.destroy();
    }
  });
});

// ---------------------------------------------------------------------------
// concurrency and stream resilience
// ---------------------------------------------------------------------------

test("concurrent clients during live ticks always get complete, well-formed responses", { timeout: 30000, skip: DEMO_SKIP }, async () => {
  await withServer({ intervalMs: 100, history: 30 }, async ({ base, app }) => {
    for (let round = 0; round < 3; round++) {
      const jobs = [];
      for (let i = 0; i < 8; i++) {
        jobs.push(httpGet(base + "/api/snapshot").then((r) => ({ kind: "snapshot", r })));
        jobs.push(httpGet(base + "/api/logs?limit=50").then((r) => ({ kind: "logs", r })));
        jobs.push(httpGet(base + "/api/insights").then((r) => ({ kind: "insights", r })));
        jobs.push(httpGet(base + "/api/healthz").then((r) => ({ kind: "healthz", r })));
      }
      const results = await Promise.all(jobs);
      for (const { kind, r } of results) {
        assert.equal(r.status, 200, `round ${round} ${kind}: status`);
        assert.match(r.headers.get("content-type"), /^application\/json/, `round ${round} ${kind}: JSON content-type`);
        assert.ok(r.json && typeof r.json === "object", `round ${round} ${kind}: complete JSON body`);
        assertSecurityHeaders(r.headers, `round ${round} ${kind}`);
        if (kind === "snapshot") {
          assertSnapshotShape(r.json, { demo: true, intervalMs: 100, history: 30 });
          assert.deepEqual(r.json.errors, [], `round ${round}: no component errors under load`);
        } else if (kind === "logs") {
          assert.ok(Array.isArray(r.json.lines), `round ${round} logs: lines array`);
          assert.ok(r.json.lines.length <= 50, `round ${round} logs: limit honoured`);
          assert.ok(r.json.total >= r.json.lines.length, `round ${round} logs: total covers the returned lines`);
          for (const line of r.json.lines) assertLineShape(line);
          assertIncreasingIds(idsOf(r.json.lines), `round ${round} logs`);
        } else if (kind === "insights") {
          assert.ok(Array.isArray(r.json.insights), `round ${round} insights: insights array`);
          for (const ins of r.json.insights) assertInsightShape(ins);
          assertInsightsOrder(r.json.insights);
        } else {
          assert.deepEqual(r.json, { ok: true, name: "mothlight", version: PKG.version });
        }
      }
    }
    // The sampling loop kept ticking throughout and the runtime is still healthy afterwards.
    const lenNow = app.snapshot().history.cpu.length;
    await waitFor(() => app.snapshot().history.cpu.length > lenNow, {
      timeoutMs: 3000,
      label: "history still growing after concurrent client load",
    });
    const health = await httpGet(base + "/api/healthz");
    assert.equal(health.status, 200);
  });
});

test("SSE: every connected client gets broadcasts; an abruptly aborted client never disturbs the others", DEMO, async () => {
  await withServer({ intervalMs: 150 }, async ({ base }) => {
    const a = await openSse(base + "/api/stream");
    const b = await openSse(base + "/api/stream");
    let c = null;
    try {
      for (const [label, s] of [["a", a], ["b", b]]) {
        assert.equal(s.status, 200, `${label}: status`);
        await waitFor(() => s.events.some((e) => e.event === "logs") && s.events.some((e) => e.event === "snapshot"), {
          timeoutMs: 3000,
          label: `${label}: initial logs + snapshot frames`,
        });
      }
      // Both streams are fed by the same ticks.
      await waitFor(
        () => a.events.filter((e) => e.event === "snapshot").length >= 2 && b.events.filter((e) => e.event === "snapshot").length >= 2,
        { timeoutMs: 4000, label: "broadcast snapshots reaching both streams" }
      );

      // Abort the first client mid-stream.
      a.close();
      await waitFor(() => a.ended, { timeoutMs: 3000, label: "aborted stream to end" });

      const bSnapsBefore = b.events.filter((e) => e.event === "snapshot").length;
      await waitFor(() => b.events.filter((e) => e.event === "snapshot").length >= bSnapsBefore + 2, {
        timeoutMs: 4000,
        label: "remaining stream to keep receiving snapshots after the other client aborted",
      });
      assert.equal(b.ended, false, "remaining stream stays open");
      assert.equal(b.error, null, "remaining stream has no read error");

      // Log ids keep increasing across the remaining client's live batches.
      const logsB = b.events.filter((e) => e.event === "logs");
      const backlog = logsB[0].data.lines;
      let lastId = backlog.length ? backlog[backlog.length - 1].id : 0;
      for (const ev of logsB.slice(1)) {
        assert.ok(Array.isArray(ev.data.lines) && ev.data.lines.length >= 1, "live batch carries new lines");
        for (const line of ev.data.lines) {
          assertLineShape(line);
          assert.ok(line.id > lastId, `log id ${line.id} increases past ${lastId}`);
          lastId = line.id;
        }
      }
      const lastSnap = b.events.filter((e) => e.event === "snapshot").pop().data;
      assertSnapshotShape(lastSnap, { demo: true, intervalMs: 150, history: 30 });

      // A replacement client can still connect and is served the backlog and a snapshot.
      c = await openSse(base + "/api/stream");
      assert.equal(c.status, 200, "new stream accepted after an abort");
      const cLogs = await waitFor(() => c.events.find((e) => e.event === "logs"), { timeoutMs: 3000, label: "replacement client logs frame" });
      assert.ok(cLogs.data.lines.length >= 1, "replacement client receives the buffered backlog");
      await waitFor(() => c.events.some((e) => e.event === "snapshot"), { timeoutMs: 3000, label: "replacement client snapshot frame" });
      assert.equal(b.ended, false, "original remaining stream is still healthy after a new client joined");
    } finally {
      a.close();
      b.close();
      if (c) c.close();
    }
  });
});

// ---------------------------------------------------------------------------
// query, alias and runtime contract edge cases
// ---------------------------------------------------------------------------

test("GET /api/logs: q is a literal substring (regex metacharacters never act as a pattern), + decodes to a space", DEMO, async () => {
  await withServer({}, async ({ base }) => {
    const all = await httpGet(base + "/api/logs?limit=2000");
    assert.equal(all.status, 200);
    assert.ok(all.json.lines.length >= 10, "demo buffered a useful number of lines");

    // Regex metacharacters must be matched literally. If any of these were compiled as a
    // pattern they would match nearly every line in the buffer.
    for (const needle of [".*", ".+", "[a-z]+", "\\d+", "^GET", "200$", "(?:)", "a|b"]) {
      const r = await httpGet(base + "/api/logs?limit=2000&q=" + encodeURIComponent(needle));
      assert.equal(r.status, 200, `q=${needle}: status`);
      assert.ok(Array.isArray(r.json.lines), `q=${needle}: lines array`);
      assert.equal(r.json.total, r.json.lines.length, `q=${needle}: total equals returned lines when under the limit`);
      for (const line of r.json.lines) {
        assertLineShape(line);
        assert.ok(
          line.text.toLowerCase().includes(needle.toLowerCase()),
          `q=${needle}: matched line contains the literal needle (${JSON.stringify(line.text.slice(0, 80))})`
        );
      }
      if (needle === ".*" || needle === "^GET" || needle === "200$") {
        assert.equal(r.json.lines.length, 0, `q=${needle}: no demo line contains it literally, so nothing matches`);
      }
    }

    // "+" in a query string is a space: "products+200" finds the app log line "GET /api/products 200".
    const plus = await httpGet(base + "/api/logs?limit=2000&q=products+200");
    assert.equal(plus.status, 200);
    assert.ok(plus.json.lines.length >= 1, "q=products+200 matches at least the seeded app line");
    for (const line of plus.json.lines) {
      assert.ok(line.text.toLowerCase().includes("products 200"), "q=products+200 matched the spaced phrase");
    }
    const pct = await httpGet(base + "/api/logs?limit=2000&q=products%20200");
    assert.ok(pct.json.lines.length >= 1, "percent-encoded space behaves the same as +");

    // Case-insensitive match across sources.
    const lower = await httpGet(base + "/api/logs?limit=2000&q=PRODUCTS");
    const upper = await httpGet(base + "/api/logs?limit=2000&q=products");
    assert.ok(lower.json.lines.length >= 1);
    assert.ok(upper.json.lines.length >= lower.json.lines.length, "the buffer only grows between requests");
    for (const line of lower.json.lines) assert.ok(line.text.toLowerCase().includes("products"));
  });
});

test("GET /api/logs: empty filter values mean no filter; unknown level or source matches nothing", DEMO, async () => {
  await withServer({}, async ({ base }) => {
    const plain = await httpGet(base + "/api/logs?limit=2000");
    assert.equal(plain.status, 200);
    const empty = await httpGet(base + "/api/logs?limit=2000&level=&source=&q=");
    assert.equal(empty.status, 200);
    assert.ok(empty.json.lines.length >= plain.json.lines.length - 1, "empty level/source/q do not drop lines");
    assert.ok(empty.json.total >= plain.json.lines.length, "empty filters keep the full total");
    const levels = new Set(empty.json.lines.map((l) => l.level));
    assert.ok(levels.size >= 3, `empty level= keeps every level (saw ${[...levels].join(",")})`);

    for (const qs of ["level=fatal", "source=no-such-source", "level=ERROR", "source=NGINX-ACCESS"]) {
      const r = await httpGet(base + "/api/logs?limit=2000&" + qs);
      assert.equal(r.status, 200, `${qs}: status`);
      assert.deepEqual(r.json.lines, [], `${qs}: no lines`);
      assert.equal(r.json.total, 0, `${qs}: total 0 (filters are exact and case-sensitive)`);
    }

    // q is combined with the other filters (AND semantics).
    const combo = await httpGet(base + "/api/logs?limit=2000&level=error&source=nginx-error&q=502");
    assert.equal(combo.status, 200);
    for (const line of combo.json.lines) {
      assertLineShape(line);
      assert.equal(line.level, "error");
      assert.equal(line.source, "nginx-error");
      assert.ok(line.text.includes("502"));
    }
  });
});

test("GET /index.html aliases /, /favicon.ico is 204, and bundled assets ignore query strings", BASE, async () => {
  await withServer({}, async ({ base }) => {
    const root = await httpGet(base + "/");
    const alias = await httpGet(base + "/index.html");
    assert.equal(alias.status, 200);
    assert.equal(alias.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(alias.text, root.text, "/index.html serves the same bundled HTML as /");
    assertSecurityHeaders(alias.headers, "/index.html");
    assertNoCors(alias.headers, "/index.html");

    const rawFavicon = await rawRequest(base + "/favicon.ico");
    assert.equal(rawFavicon.status, 204, "/favicon.ico is 204 No Content");
    assert.equal(rawFavicon.text, "", "/favicon.ico body is empty");
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
      assert.equal(rawFavicon.headers[name], value, `/favicon.ico: ${name} header`);
    }

    for (const [file, type] of [
      ["app.css", /^text\/css/],
      ["app.js", /^text\/javascript/],
      ["icon.svg", /^image\/svg\+xml/],
    ]) {
      const bare = await httpGet(base + "/assets/" + file);
      const versioned = await httpGet(base + "/assets/" + file + "?v=2&cache=bust");
      assert.equal(bare.status, 200);
      assert.equal(versioned.status, 200, `${file}: query string still resolves the bundled asset`);
      assert.match(versioned.headers.get("content-type"), type);
      assert.equal(versioned.headers.get("cache-control"), "no-cache");
      assert.equal(versioned.text, bare.text, `${file}: same body with a cache-busting query`);
      assertSecurityHeaders(versioned.headers, `/assets/${file}?v=2`);
    }

    // Directory listing and traversal-flavoured paths stay closed.
    // (A dot-segment path like /assets/../index.html is normalised by URL parsing to /index.html,
    // which only ever serves the bundled shell — same as the root, never a file from disk.)
    for (const p of ["/assets/", "/assets", "/src/server.js", "/%2e%2e/package.json", "/..%2f..%2fpackage.json"]) {
      const r = await httpGet(base + p);
      assert.ok(r.status === 404 || r.status === 400 || r.status === 301 || r.status === 308, `${p}: not served (got ${r.status})`);
      assert.ok(!r.text.includes("createMothlight"), `${p}: never leaks source files`);
    }
    const dotSegment = await httpGet(base + "/assets/../index.html");
    assert.equal(dotSegment.status, 200);
    assert.equal(dotSegment.text, root.text, "dot segments normalise to the bundled shell, nothing from disk");
  });
});

test("start() resolves with { url, port, host } and createMothlight exposes the SPEC runtime surface", BASE, async () => {
  const srv = await startServer({ history: 12, intervalMs: 250 });
  try {
    assert.equal(typeof srv.app.start, "function");
    assert.equal(typeof srv.app.stop, "function");
    assert.equal(typeof srv.app.snapshot, "function");
    assert.equal(typeof srv.app.tickNow, "function");
    assert.ok(srv.app.server && typeof srv.app.server.address === "function", "exposes the underlying http.Server");
    assert.equal(srv.info.host, "127.0.0.1");
    assert.equal(srv.info.port, srv.port);
    assert.ok(Number.isInteger(srv.port) && srv.port > 0 && srv.port < 65536, `ephemeral port in range (got ${srv.port})`);
    assert.equal(srv.info.url, `http://127.0.0.1:${srv.port}`, "url uses the bound host and actual port");
    const addr = srv.app.server.address();
    assert.equal(addr.port, srv.port, "http.Server is listening on the reported port");
    assert.equal(addr.address, "127.0.0.1", "loopback only");
    const snap = srv.app.snapshot();
    assert.equal(snap.meta.intervalMs, 250);
    assert.equal(snap.meta.historySize, 12);
    assert.equal(snap.meta.readOnly, true);
  } finally {
    await srv.close();
  }
});

test("token mode: arbitrary token strings (spaces, URL/cookie delimiters, unicode) survive query, cookie, header and case-insensitive Bearer auth", DEMO, async () => {
  const ascii = "p@ss w0rd/+=&?%";
  await withServer({ token: ascii }, async ({ base }) => {
    const viaHeader = await httpGet(base + "/api/healthz", { headers: { "X-Mothlight-Token": ascii } });
    assert.equal(viaHeader.status, 200, "exact header token with spaces and punctuation is accepted");

    for (const scheme of ["Bearer", "bearer", "BEARER"]) {
      const r = await httpGet(base + "/api/healthz", { headers: { Authorization: `${scheme} ${ascii}` } });
      assert.equal(r.status, 200, `Authorization scheme ${scheme} is accepted case-insensitively`);
    }

    const query = await httpGet(base + "/api/healthz?token=" + encodeURIComponent(ascii));
    assert.equal(query.status, 303);
    assert.equal(query.headers.get("location"), "/api/healthz");
    const setCookie = query.headers.get("set-cookie");
    const encoded = encodeURIComponent(ascii);
    assert.ok(setCookie.startsWith(`ml_token=${encoded};`), `cookie value is percent-encoded (got ${setCookie})`);
    assert.ok(!setCookie.includes(ascii + ";"), "raw token characters never appear unencoded in Set-Cookie");
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Strict/i);

    const cookie = setCookie.split(";")[0];
    const viaCookie = await httpGet(base + "/api/healthz", { headers: { Cookie: cookie } });
    assert.equal(viaCookie.status, 200, "percent-encoded cookie decodes back to the token");
    const amidOthers = await httpGet(base + "/api/healthz", { headers: { Cookie: `theme=dark; ${cookie}; other=1` } });
    assert.equal(amidOthers.status, 200, "ml_token is found among several cookies");
  });

  const unicode = "tökén-秘密-with spaces";
  await withServer({ token: unicode }, async ({ base }) => {
    const query = await httpGet(base + "/api/healthz?token=" + encodeURIComponent(unicode));
    assert.equal(query.status, 303);
    assert.equal(query.headers.get("location"), "/api/healthz");
    const cookie = query.headers.get("set-cookie").split(";")[0];
    assert.ok(/^ml_token=[\x21-\x7e]+$/.test(cookie), "Set-Cookie value is plain ASCII after encoding");
    const viaCookie = await httpGet(base + "/api/healthz", { headers: { Cookie: cookie } });
    assert.equal(viaCookie.status, 200, "unicode token round-trips through the cookie");
    const wrong = await httpGet(base + "/api/healthz?token=" + encodeURIComponent("tökén"));
    assert.equal(wrong.status, 401, "a prefix of the unicode token is rejected");
  });
});

test("GET /api/logs reports lastId as the newest buffered line id, independent of level/source/q filters and limit", DEMO, async () => {
  await withServer({}, async ({ base }) => {
    const all = await httpGet(base + "/api/logs?limit=2000");
    assert.equal(all.status, 200);
    assert.ok(all.json.lines.length > 0, "demo backlog is buffered");
    const ids = idsOf(all.json.lines);
    assertIncreasingIds(ids, "buffered logs");
    assert.equal(all.json.total, ids.length, "total equals the number of buffered lines when nothing is filtered");
    assert.ok(Number.isInteger(all.json.lastId), "lastId is an integer");
    assert.equal(all.json.lastId, ids[ids.length - 1], "lastId equals the newest buffered line id");

    const previous = all.json.lastId;
    for (const qs of ["level=error&limit=1", "level=warn&limit=1", "source=app&limit=2", "q=zzz-no-such-text", "level=nope"]) {
      const r = await httpGet(base + "/api/logs?" + qs);
      assert.equal(r.status, 200, qs);
      assert.ok(r.json.lastId >= previous, `${qs}: lastId never moves backwards`);
      for (const line of r.json.lines) {
        assert.ok(line.id <= r.json.lastId, `${qs}: no line id exceeds lastId`);
      }
      assert.ok(r.json.total >= r.json.lines.length, `${qs}: total counts matches before limit`);
      if (qs === "q=zzz-no-such-text" || qs === "level=nope") {
        assert.deepEqual(r.json.lines, [], `${qs}: no matches`);
        assert.equal(r.json.total, 0, `${qs}: total is 0`);
        assert.ok(r.json.lastId >= previous, `${qs}: lastId still reports the newest buffered line with an empty result`);
      }
      if (qs === "level=error&limit=1" && r.json.total > 0) {
        assert.equal(r.json.lines.length, 1, "limit=1 returns a single line");
        assert.equal(r.json.lines[0].level, "error");
        assert.equal(r.json.lines[0].id, Math.max(...idsOf(r.json.lines)), "newest matching line is kept (newest-last)");
      }
    }
  });
});

test("runtime: snapshot() before start() returns an empty SPEC-shaped snapshot and cold tickNow() works before listening", BASE, async () => {
  const { createMothlight } = require("../src/server.js");
  const rt = createMothlight({ demo: true, port: 0, host: "127.0.0.1", intervalMs: 200, history: 30, token: "s3cret-token" });
  try {
    assert.equal(rt.server.listening, false, "not listening before start()");
    const cold = rt.snapshot();
    assertSnapshotShape(cold, { demo: true, token: true, intervalMs: 200, history: 30, demoData: false });
    assert.equal(cold.meta.mode, "demo");
    assert.equal(cold.meta.hostname, "kestrel-vps");
    assert.equal(cold.meta.remote, true);
    assert.equal(cold.meta.readOnly, true);
    for (const k of ["cpu", "mem", "rxBps", "txBps"]) assert.deepEqual(cold.history[k], [], `cold history.${k} is empty`);
    assert.deepEqual(cold.processes, []);
    assert.deepEqual(cold.dbs, []);
    assert.deepEqual(cold.insights, []);
    assert.deepEqual(cold.logs.sources, []);
    assert.deepEqual(cold.errors, []);

    // tickNow() can be driven without start(); it samples but never binds the port.
    const ticked = await rt.tickNow();
    assertSnapshotShape(ticked, { demo: true, token: true, intervalMs: 200, history: 30 });
    assert.equal(ticked.history.cpu.length, 1, "tickNow() appends one sample");
    assert.ok(ticked.insights.length >= 1, "a cold demo tick already yields insights");
    assert.equal(rt.server.listening, false, "tickNow() does not start listening");

    // start() takes its own first sample and binds the ephemeral port afterwards.
    const info = await rt.start();
    assert.equal(info.host, "127.0.0.1");
    assert.ok(Number.isInteger(info.port) && info.port > 0 && info.port < 65536, "start() picks the ephemeral port");
    assert.equal(rt.server.listening, true);
    const fresh = rt.snapshot();
    assert.equal(fresh.history.cpu.length, 2, "start() adds a sample after the cold tick");
    assertSnapshotShape(fresh, { demo: true, token: true, intervalMs: 200, history: 30 });
  } finally {
    await rt.stop();
  }
  assert.equal(rt.server.listening, false, "stop() closes the listener");
});

test("runtime: concurrent tickNow() calls collapse into one tick and snapshot() hands out an isolated copy", BASE, async () => {
  const srv = await startServer({ intervalMs: 60000 });
  try {
    const before = srv.app.snapshot();
    const histBefore = before.history.cpu.length;
    assert.equal(histBefore, 1, "start() takes exactly one initial sample");

    const [a, b, c] = await Promise.all([srv.app.tickNow(), srv.app.tickNow(), srv.app.tickNow()]);
    assert.equal(a, b, "concurrent callers share the same tick result");
    assert.equal(b, c, "concurrent callers share the same tick result");
    const after = srv.app.snapshot();
    assert.equal(after.history.cpu.length, histBefore + 1, "three concurrent tickNow() calls append exactly one history sample");
    for (const k of ["cpu", "mem", "rxBps", "txBps"]) {
      assert.equal(after.history[k].length, histBefore + 1, `history.${k} grew by one`);
    }
    assert.ok(Date.parse(after.meta.now) >= Date.parse(before.meta.now), "meta.now advances");

    // Mutating a returned snapshot must never leak back into server state.
    after.meta.hostname = "mutated-host";
    after.history.cpu.push(99);
    after.insights.length = 0;
    after.processes.length = 0;
    after.errors.push({ component: "fake", message: "fake" });
    const fresh = await httpGet(srv.base + "/api/snapshot");
    assert.equal(fresh.status, 200);
    assert.equal(fresh.json.meta.hostname, "kestrel-vps", "meta.hostname is unaffected by mutating a copy");
    assert.equal(fresh.json.history.cpu.length, histBefore + 1, "history is unaffected by mutating a copy");
    assert.ok(fresh.json.insights.length > 0, "insights are unaffected by mutating a copy");
    assert.ok(fresh.json.processes.length > 0, "processes are unaffected by mutating a copy");
    assert.deepEqual(fresh.json.errors, [], "errors are unaffected by mutating a copy");
    assertSnapshotShape(fresh.json, { demo: true });

    await assert.rejects(() => srv.app.start(), /already started/, "a second start() on the same runtime rejects");
    assert.equal((await httpGet(srv.base + "/api/healthz")).status, 200, "the original listener keeps serving after the rejected start()");
  } finally {
    await srv.close();
  }
});

test("runtime: binding a port already in use rejects with EADDRINUSE, leaves the first runtime serving and sets no timers", BASE, async () => {
  const { createMothlight } = require("../src/server.js");
  const first = await startServer({ intervalMs: 60000 });
  const second = createMothlight({ demo: true, port: first.port, host: "127.0.0.1", intervalMs: 60000, history: 30, token: null });
  try {
    await assert.rejects(
      () => second.start(),
      (err) => err && err.code === "EADDRINUSE",
      "second start() on the same port rejects with EADDRINUSE"
    );
    assert.equal(second.server.listening, false, "the failed server is not listening");
    const health = await httpGet(first.base + "/api/healthz");
    assert.equal(health.status, 200, "the first runtime is unaffected");
    assert.equal(health.json.ok, true);
    const snap = await httpGet(first.base + "/api/snapshot");
    assert.equal(snap.status, 200);
    assertSnapshotShape(snap.json, { demo: true });
    // A failed start() must not have armed the sampling loop: the snapshot stays at one sample.
    const samples = snap.json.history.cpu.length;
    await new Promise((resolve) => setTimeout(resolve, 350));
    const later = await httpGet(first.base + "/api/snapshot");
    assert.equal(later.json.history.cpu.length, 1, "the first runtime (intervalMs 60000) took no extra samples");
    assert.ok(samples >= 1);
    // stop() on a runtime whose start() failed resolves cleanly and does not throw.
    await second.stop();
    await second.stop();
  } finally {
    await first.close();
  }
});

// ---------------------------------------------------------------------------
// token gate vs method checks, token-mode SSE exchange
// ---------------------------------------------------------------------------

test("token mode: auth runs before method checks (401 without a token, 405 with one), and ?token= on /api/stream opens SSE via the cookie", DEMO, async () => {
  await withServer({ token: SECRET }, async ({ base }) => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
      for (const path of ["/api/snapshot", "/api/logs", "/api/stream"]) {
        const bare = await rawRequest(base + path, { method });
        assert.equal(bare.status, 401, `${method} ${path} without a token: 401 before any method check`);
        assert.match(bare.headers["content-type"], /^application\/json/, `${method} ${path}: 401 is JSON`);
        assert.deepEqual(JSON.parse(bare.text), { error: "A token is required." });
        assert.equal(bare.headers.allow, undefined, `${method} ${path}: 401 carries no Allow header`);
        assert.equal(bare.headers["set-cookie"], undefined, `${method} ${path}: 401 sets no cookie`);
        for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
          assert.equal(bare.headers[name], value, `${method} ${path}: 401 ${name} header`);
        }

        const wrong = await rawRequest(base + path, { method, headers: { "X-Mothlight-Token": "wrong" } });
        assert.equal(wrong.status, 401, `${method} ${path} with a wrong token: 401`);

        const authed = await rawRequest(base + path, { method, headers: { "X-Mothlight-Token": SECRET } });
        assert.equal(authed.status, 405, `${method} ${path} with a token: 405`);
        assert.match(authed.headers["content-type"], /^application\/json/, `${method} ${path}: 405 is JSON`);
        assert.equal(authed.headers.allow, "GET, HEAD", `${method} ${path}: Allow header`);
        assert.equal(authed.headers["cache-control"], "no-store");
        const body = JSON.parse(authed.text);
        assert.ok(body && typeof body.error === "string" && body.error.length > 0, `${method} ${path}: 405 JSON carries { error }`);
        assert.equal(authed.headers["access-control-allow-origin"], undefined, `${method} ${path}: no CORS header`);
        for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
          assert.equal(authed.headers[name], value, `${method} ${path}: 405 ${name} header`);
        }
      }

      // Unknown API paths authenticate first (401), then answer 404 JSON without Allow once authed.
      const bareNope = await rawRequest(base + "/api/nope", { method });
      assert.equal(bareNope.status, 401, `${method} /api/nope without a token: 401 before routing`);
      assert.deepEqual(JSON.parse(bareNope.text), { error: "A token is required." });
      assert.equal(bareNope.headers.allow, undefined, `${method} /api/nope 401 carries no Allow header`);
      const wrongNope = await rawRequest(base + "/api/nope", { method, headers: { "X-Mothlight-Token": "wrong" } });
      assert.equal(wrongNope.status, 401, `${method} /api/nope with a wrong token: 401`);
      const authedNope = await rawRequest(base + "/api/nope", { method, headers: { "X-Mothlight-Token": SECRET } });
      assert.equal(authedNope.status, 404, `${method} /api/nope with a token: 404 for a missing route`);
      assert.match(authedNope.headers["content-type"], /^application\/json/, `${method} /api/nope: 404 is JSON`);
      assert.equal(authedNope.headers.allow, undefined, `${method} /api/nope: 404 carries no Allow header`);
      assert.equal(authedNope.headers["cache-control"], "no-store", `${method} /api/nope: cache-control`);
      const nopeBody = JSON.parse(authedNope.text);
      assert.ok(nopeBody && typeof nopeBody.error === "string" && nopeBody.error.length > 0, `${method} /api/nope: 404 JSON carries { error }`);
      assert.equal(authedNope.headers["access-control-allow-origin"], undefined, `${method} /api/nope: no CORS header`);
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
        assert.equal(authedNope.headers[name], value, `${method} /api/nope: 404 ${name} header`);
      }

      // The browser shell is gated too: without a token a non-GET gets the 401 token page,
      // with a token the same method gets the 405 JSON used for every known route.
      const rootBare = await rawRequest(base + "/", { method });
      assert.equal(rootBare.status, 401, `${method} / without a token: 401 token page`);
      assert.match(rootBare.headers["content-type"], /^text\/html/, `${method} /: 401 is HTML`);
      assert.match(rootBare.text, /<form[\s>]/i, `${method} /: token page carries its form`);
      assert.equal(rootBare.headers.allow, undefined, `${method} /: 401 carries no Allow header`);
      assert.equal(rootBare.headers["set-cookie"], undefined, `${method} /: 401 sets no cookie`);
      assertRawSecurityHeaders(rootBare.headers, `${method} / 401`, { csp: tokenPageCsp(rootBare.text) });

      const rootAuthed = await rawRequest(base + "/", { method, headers: { "X-Mothlight-Token": SECRET } });
      assert.equal(rootAuthed.status, 405, `${method} / with a token: 405`);
      assert.equal(rootAuthed.headers.allow, "GET, HEAD", `${method} /: Allow header`);
      assert.match(rootAuthed.headers["content-type"], /^application\/json/, `${method} /: 405 is JSON`);
      assertRawSecurityHeaders(rootAuthed.headers, `${method} / 405`);
    }

    // ?token= on the stream endpoint is exchanged for the cookie with a 303 to the clean URL.
    const exchange = await httpGet(base + "/api/stream?token=" + SECRET);
    assert.equal(exchange.status, 303, "stream query token redirects");
    assert.equal(exchange.headers.get("location"), "/api/stream", "redirect drops only the token query");
    assert.equal(exchange.text, "", "303 has an empty body");
    const setCookie = exchange.headers.get("set-cookie");
    assert.ok(setCookie && /^ml_token=s3cret-token;/.test(setCookie), "303 sets the ml_token cookie");
    assert.match(setCookie, /HttpOnly/i, "cookie is HttpOnly");
    assert.match(setCookie, /SameSite=Strict/i, "cookie is SameSite=Strict");
    assert.match(setCookie, /Max-Age=2592000/, "cookie lasts 30 days");
    assertSecurityHeaders(exchange.headers, "303 /api/stream");
    const cookiePair = setCookie.split(";")[0];

    const sse = await openSse(base + "/api/stream", { headers: { Cookie: cookiePair } });
    try {
      assert.equal(sse.status, 200, "exchanged cookie opens the event stream");
      assert.match(sse.headers.get("content-type"), /^text\/event-stream/);
      assert.equal(sse.headers.get("x-accel-buffering"), "no");
      assert.equal(sse.headers.get("access-control-allow-origin"), null, "no CORS header on token-mode SSE");
      const logsEv = await waitFor(() => sse.events.find((e) => e.event === "logs"), {
        timeoutMs: 3000,
        label: "token-cookie SSE logs frame",
      });
      assert.ok(Array.isArray(logsEv.data.lines) && logsEv.data.lines.length >= 1, "SSE logs frame carries the demo backlog");
      const snapEv = await waitFor(() => sse.events.find((e) => e.event === "snapshot"), {
        timeoutMs: 3000,
        label: "token-cookie SSE snapshot frame",
      });
      assert.equal(snapEv.data.meta.remote, true, "SSE snapshot reports remote mode");
      assert.equal(snapEv.data.meta.hostname, "kestrel-vps");
    } finally {
      sse.close();
    }

    // A bare stream connect stays a JSON 401, never an event stream.
    const bareStream = await openRaw(base + "/api/stream");
    try {
      assert.equal(bareStream.status, 401);
      assert.match(bareStream.headers["content-type"], /^application\/json/);
      assert.equal(bareStream.headers["x-accel-buffering"], undefined, "401 is not an SSE response");
    } finally {
      bareStream.destroy();
    }
  });
});

// ---------------------------------------------------------------------------
// component failure isolation (docs/SPEC.md §5)
// ---------------------------------------------------------------------------

test("runtime: a failing component keeps its previous data, records a deduped error (max 10) and never crashes the server", DEMO, async () => {
  const demoMod = require("../src/demo.js");
  const { createMothlight } = require("../src/server.js");
  const realCreateDemo = demoMod.createDemo;
  assert.equal(typeof realCreateDemo, "function", "src/demo.js exports createDemo");

  // Wrap the demo components so network fails with one repeated error and sqlite fails
  // with a new error message on every tick, while system, processes and logs keep working.
  let failing = false;
  let sqliteFailures = 0;
  let networkAttempts = 0;
  demoMod.createDemo = (opts) => {
    const d = realCreateDemo(opts);
    const realNetwork = d.network;
    const realSqlite = d.sqlite;
    d.network = {
      collect(prev) {
        networkAttempts += 1;
        if (failing) throw new Error("network probe exploded");
        return realNetwork.collect(prev);
      },
    };
    d.sqlite = {
      collect() {
        if (failing) {
          sqliteFailures += 1;
          throw new Error(`sqlite boom ${sqliteFailures}`);
        }
        return realSqlite.collect();
      },
    };
    return d;
  };

  let srv = null;
  try {
    srv = await startServer({ intervalMs: 60000, history: 30 });
    const before = srv.app.snapshot();
    assertSnapshotShape(before, { demo: true, intervalMs: 60000, history: 30 });
    assert.deepEqual(before.errors, [], "a healthy demo runtime starts with no component errors");
    assert.ok(before.network.interfaces.length >= 1 && before.dbs.length >= 2);
    const healthyNetwork = JSON.parse(JSON.stringify(before.network));
    const healthyDbs = JSON.parse(JSON.stringify(before.dbs));
    const healthyCpu = before.history.cpu.length;

    // ---- first failing tick: network + sqlite fail, everything else still updates
    failing = true;
    const t1 = await srv.app.tickNow();
    assert.deepEqual(
      t1.errors,
      [
        { component: "network", message: "network probe exploded" },
        { component: "sqlite", message: "sqlite boom 1" },
      ],
      "failing components are reported in snapshot.errors with their message"
    );
    assert.deepEqual(t1.network, healthyNetwork, "network keeps its previous data when its collector throws");
    assert.deepEqual(t1.dbs, healthyDbs, "dbs keep their previous data when the sqlite collector throws");
    assert.ok(Array.isArray(t1.processes) && t1.processes.length >= 1, "other components keep collecting");
    assert.equal(t1.system.cpu.cores, before.system.cpu.cores);
    assert.equal(t1.history.cpu.length, healthyCpu + 1, "history still grows while components fail");
    assertSnapshotShape(t1, { demo: true, intervalMs: 60000, history: 30 });
    assert.ok(t1.insights.length >= 1, "insights are still computed from the retained data while components fail");
    assert.ok(hasInsight(t1.insights, "disk-high"), "disk-high still fires from the live system collector");

    // The HTTP server and SSE stream keep working for the whole outage.
    const http1 = await httpGet(srv.base + "/api/snapshot");
    assert.equal(http1.status, 200, "server still answers while components fail");
    assert.deepEqual(http1.json.errors, t1.errors, "/api/snapshot exposes the component errors");
    assert.deepEqual(http1.json.network, healthyNetwork);
    const health = await httpGet(srv.base + "/api/healthz");
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);
    const sse = await openSse(srv.base + "/api/stream");
    try {
      const ev = await waitFor(() => sse.events.find((e) => e.event === "snapshot"), {
        timeoutMs: 3000,
        label: "SSE snapshot while components are failing",
      });
      assert.deepEqual(ev.data.errors, t1.errors, "SSE snapshot carries the component errors");
    } finally {
      sse.close();
    }

    // ---- the same network error on later ticks is not repeated; new sqlite errors append
    const t2 = await srv.app.tickNow();
    assert.deepEqual(
      t2.errors.map((e) => `${e.component}:${e.message}`),
      ["network:network probe exploded", "sqlite:sqlite boom 1", "sqlite:sqlite boom 2"],
      "identical component errors are deduped, distinct ones are appended"
    );

    // 12 more sqlite failures: 1 network + 14 sqlite = 15 distinct errors, capped at the newest 10.
    for (let i = 3; i <= 14; i++) {
      const t = await srv.app.tickNow();
      assert.deepEqual(t.network, healthyNetwork, `network still keeps its previous data on failing tick ${i}`);
      assert.ok(t.errors.length <= 10, `errors are capped at 10 on failing tick ${i}`);
    }
    const capped = srv.app.snapshot();
    assert.equal(capped.errors.length, 10, "component errors are capped at 10 entries");
    assert.equal(new Set(capped.errors.map((e) => `${e.component}:${e.message}`)).size, 10, "capped errors carry no duplicates");
    assert.ok(capped.errors.every((e) => e.component === "sqlite" || e.message === "network probe exploded"), "only the failing components are listed");
    const boomNums = capped.errors.filter((e) => e.component === "sqlite").map((e) => Number(e.message.replace("sqlite boom ", "")));
    assert.ok(boomNums.length >= 8, "most recent sqlite errors fill the capped list");
    assert.equal(boomNums[boomNums.length - 1], 14, "the newest sqlite error is kept");
    assert.ok(boomNums.every((n) => Number.isInteger(n) && n >= 5 && n <= 14), `only newer sqlite errors survive the cap (got ${boomNums.join(",")})`);
    for (let i = 1; i < boomNums.length; i++) assert.ok(boomNums[i] > boomNums[i - 1], "sqlite errors stay in arrival order");
    assert.ok(!capped.errors.some((e) => e.message === "sqlite boom 1" || e.message === "sqlite boom 4"), "the oldest errors were dropped first");
    assert.deepEqual(capped.network, healthyNetwork, "network data survived every failing tick");
    assert.equal(capped.history.cpu.length, healthyCpu + 14, "history kept appending one sample per tick during the outage");
    assertSnapshotShape(capped, { demo: true, intervalMs: 60000, history: 30 });

    // ---- recovery: components resume collecting, recorded errors stay sticky
    failing = false;
    const recovered = await srv.app.tickNow();
    assert.ok(recovered.network.interfaces.length >= 1, "network data returns once the collector recovers");
    assert.ok(recovered.dbs.length >= 2 && recovered.dbs.every((d) => d.ok === true), "db data returns once the collector recovers");
    assert.ok(recovered.insights.length >= 1, "insights resume after recovery");
    assert.equal(recovered.errors.length, 10, "recorded component errors remain visible after recovery");
    assertSnapshotShape(recovered, { demo: true, intervalMs: 60000, history: 30 });
    const http2 = await httpGet(srv.base + "/api/snapshot");
    assert.equal(http2.status, 200);
    assert.equal(http2.json.dbs.length, 2);
    assert.ok(networkAttempts > 0 && sqliteFailures === 14);
  } finally {
    demoMod.createDemo = realCreateDemo;
    if (srv) await srv.close();
    assert.equal(demoMod.createDemo, realCreateDemo, "the demo factory is restored");
  }
});

// ---------------------------------------------------------------------------
// token mode: mixed credentials; HEAD /api/stream slot accounting
// ---------------------------------------------------------------------------

test("token mode: any valid credential wins over a wrong one, and a wrong ?token= never redirects or sets a cookie", DEMO, async () => {
  await withServer({ token: SECRET }, async ({ base }) => {
    const exchange = await httpGet(base + "/api/healthz?token=" + SECRET);
    assert.equal(exchange.status, 303, "?token= on an API route redirects");
    const cookiePair = exchange.headers.get("set-cookie").split(";")[0];

    // A stale or wrong credential alongside a valid one does not lock the caller out.
    const mixed = [
      ["valid cookie + wrong header", { Cookie: cookiePair, "X-Mothlight-Token": "wrong" }],
      ["valid cookie + wrong bearer", { Cookie: cookiePair, Authorization: "Bearer wrong" }],
      ["valid header + wrong bearer", { "X-Mothlight-Token": SECRET, Authorization: "Bearer wrong" }],
      ["valid bearer + wrong header", { Authorization: `Bearer ${SECRET}`, "X-Mothlight-Token": "wrong" }],
    ];
    for (const [label, headers] of mixed) {
      const r = await httpGet(base + "/api/snapshot", { headers });
      assert.equal(r.status, 200, `${label}: 200`);
      assert.equal(r.json.meta.remote, true, `${label}: meta.remote`);
      assert.equal(r.headers.get("set-cookie"), null, `${label}: no new cookie`);
      assert.equal(r.headers.get("cache-control"), "no-store", `${label}: cache-control`);
      assertSecurityHeaders(r.headers, label);
    }

    // A wrong ?token= beside a valid cookie or header is ignored: no 303, no Location, no cookie.
    for (const [label, headers] of [
      ["cookie", { Cookie: cookiePair }],
      ["header", { "X-Mothlight-Token": SECRET }],
    ]) {
      const r = await httpGet(base + "/api/healthz?token=wrong", { headers });
      assert.equal(r.status, 200, `wrong ?token= with valid ${label}: 200, not a redirect`);
      assert.deepEqual(r.json, { ok: true, name: "mothlight", version: PKG.version });
      assert.equal(r.headers.get("location"), null, `wrong ?token= with valid ${label}: no Location`);
      assert.equal(r.headers.get("set-cookie"), null, `wrong ?token= with valid ${label}: no Set-Cookie`);
    }

    // All-wrong credentials stay rejected; a valid cookie still opens the app page.
    const allWrong = await httpGet(base + "/api/snapshot?token=wrong", { headers: { Cookie: "ml_token=wrong", "X-Mothlight-Token": "wrong" } });
    assert.equal(allWrong.status, 401);
    assert.deepEqual(allWrong.json, { error: "A token is required." });
    assert.equal(allWrong.headers.get("set-cookie"), null, "401 sets no cookie");

    const pageWrong = await httpGet(base + "/?token=wrong", { headers: { Cookie: cookiePair } });
    assert.equal(pageWrong.status, 200, "a valid cookie on / still serves the app when ?token= is wrong");
    assert.equal(pageWrong.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(pageWrong.headers.get("set-cookie"), null, "no new cookie on the ignored query token");
  });
});

test("HEAD /api/stream answers headers only and never consumes one of the 24 SSE client slots", BASE, async () => {
  await withServer({}, async ({ base }) => {
    // More HEADs than the live-client cap: if HEAD were counted as a client, the live stream below would get 503.
    for (let i = 0; i < 30; i++) {
      const r = await rawRequest(base + "/api/stream", { method: "HEAD" });
      assert.equal(r.status, 200, `HEAD #${i + 1} status`);
      assert.match(r.headers["content-type"], /^text\/event-stream/, `HEAD #${i + 1} content-type`);
      assert.equal(r.text, "", `HEAD #${i + 1} has no body`);
      assertRawSecurityHeaders(r.headers, `HEAD #${i + 1}`);
    }
    const sse = await openSse(base + "/api/stream");
    try {
      assert.equal(sse.status, 200, "a live stream still gets a slot after 30 HEAD requests");
      await waitFor(() => sse.events.find((e) => e.event === "snapshot"), { timeoutMs: 3000, label: "live snapshot after HEADs" });
    } finally {
      sse.close();
    }
  });
});

// ---------------------------------------------------------------------------
// per-tick SSE broadcast cap (docs/SPEC.md §5, §8)
// ---------------------------------------------------------------------------

test("SSE: one tick with 500 new log lines broadcasts only the newest 400, while the buffer keeps them all for /api/logs", DEMO, async () => {
  const demoMod = require("../src/demo.js");
  const { createMothlight } = require("../src/server.js");
  const realCreateDemo = demoMod.createDemo;
  assert.equal(typeof realCreateDemo, "function", "src/demo.js exports createDemo");
  const BURST = 500;
  const SPARE = 3;
  let logsCalls = 0;
  let burstReal = 0;

  // Wrap the demo logs component: the first collect (start) is the normal backlog, the second
  // (the manual tick below) adds 500 synthetic lines and the third adds only 3. Synthetic ids
  // are dropped so the runtime numbers the mixed batch itself, exactly as it does live.
  const makeLines = (n, source, sourceName, level, text, hour) =>
    Array.from({ length: n }, (_, k) => {
      const i = k + 1;
      return {
        at: new Date(Date.UTC(2026, 0, 15, hour, 0, 0) + i * 1000).toISOString(),
        source,
        sourceName,
        level,
        text: text(i),
      };
    });
  demoMod.createDemo = (opts) => {
    const d = realCreateDemo(opts);
    const realLogs = d.logs;
    d.logs = {
      collect() {
        logsCalls += 1;
        const out = realLogs.collect();
        if (logsCalls !== 2 && logsCalls !== 3) return out;
        const sources = out && Array.isArray(out.sources) ? out.sources : [];
        const realLines = (out && Array.isArray(out.newLines) ? out.newLines : []).map(({ id, ...rest }) => rest);
        if (logsCalls === 2) {
          burstReal = realLines.length;
          const burst = makeLines(BURST, "burst", "burst.log", "info", (i) => `burst line ${String(i).padStart(3, "0")}`, 3);
          return { sources, newLines: realLines.concat(burst) };
        }
        burstReal = 0;
        const spare = makeLines(SPARE, "spare", "spare.log", "warn", (i) => `spare line ${i}`, 4);
        return { sources, newLines: realLines.slice(0, 1).concat(spare) };
      },
    };
    return d;
  };

  let srv = null;
  let sse = null;
  try {
    // 60 s interval: start() takes tick 0 (backlog), and only the manual ticks below add more.
    srv = await startServer({ intervalMs: 60000, history: 30 });
    assert.equal(logsCalls, 1, "start() ran the demo logs collect exactly once");
    const backlog = srv.app.snapshot();
    const backlogLines = (await httpGet(srv.base + "/api/logs?limit=2000")).json.lines;
    assert.ok(backlogLines.length >= 1 && backlogLines.length <= 400, `demo backlog fits in one initial frame (got ${backlogLines.length})`);
    const backlogLastId = backlogLines[backlogLines.length - 1].id;
    assert.equal(backlogLastId, backlogLines.length, "demo backlog ids are 1..n");
    assert.ok(backlog.logs.sources.length >= 3, "demo backlog reports its three log sources");

    sse = await openSse(srv.base + "/api/stream");
    assert.equal(sse.status, 200);
    await waitFor(() => sse.events.some((e) => e.event === "logs") && sse.events.some((e) => e.event === "snapshot"), {
      timeoutMs: 3000,
      label: "initial logs + snapshot frames before the burst",
    });
    const initialLogs = sse.events.find((e) => e.event === "logs");
    assert.deepEqual(idsOf(initialLogs.data.lines), idsOf(backlogLines), "initial frame carries the whole backlog when it is under 400 lines");
    assert.equal(sse.events.filter((e) => e.event === "logs").length, 1, "no live logs frame before any tick");

    // ---- the 500-line tick
    const t1 = await srv.app.tickNow();
    assert.equal(logsCalls, 2, "manual tick ran the burst collect");
    const realBurst = burstReal;
    assert.ok(realBurst >= 2 && realBurst <= 6, `demo contributed its usual 2..6 lines alongside the burst (got ${realBurst})`);
    const liveEv = await waitFor(() => sse.events.filter((e) => e.event === "logs")[1], {
      timeoutMs: 3000,
      label: "live logs frame for the burst tick",
    });
    const delivered = liveEv.data.lines;
    assert.ok(Array.isArray(delivered), "live frame carries data.lines");
    assert.equal(delivered.length, 400, `a tick with more than 400 new lines broadcasts exactly 400 (got ${delivered.length})`);
    for (const line of delivered) assertLineShape(line);
    const deliveredIds = idsOf(delivered);
    assertIncreasingIds(deliveredIds, "burst frame");
    assert.equal(deliveredIds[0], backlogLastId + realBurst + BURST - 400 + 1, "frame starts at the 101st burst line (the oldest 100 burst lines and the real lines are dropped)");
    assert.equal(deliveredIds[deliveredIds.length - 1], backlogLastId + realBurst + BURST, "frame ends at the newest line");
    assert.deepEqual(
      delivered.map((l) => l.text),
      Array.from({ length: 400 }, (_, i) => `burst line ${String(BURST - 400 + i + 1).padStart(3, "0")}`),
      "the newest 400 lines are broadcast, in order (oldest dropped)"
    );

    // The snapshot frame follows the logs frame, and the HTTP buffer holds every line.
    const snapAfterBurst = await waitFor(() => sse.events.filter((e) => e.event === "snapshot")[1], {
      timeoutMs: 3000,
      label: "snapshot frame after the burst tick",
    });
    assertSnapshotShape(snapAfterBurst.data, { demo: true, intervalMs: 60000, history: 30 });
    const all = await httpGet(srv.base + "/api/logs?limit=2000");
    assert.equal(all.status, 200);
    assert.equal(all.json.lines.length, backlogLines.length + realBurst + BURST, "the log buffer keeps every line of the tick, including all 500 burst lines");
    assert.deepEqual(t1.history.cpu, srv.app.snapshot().history.cpu, "tickNow() returned the snapshot that is now being served");
    for (const line of all.json.lines) assertLineShape(line);
    const allIds = idsOf(all.json.lines);
    assertIncreasingIds(allIds, "buffer after burst");
    assert.deepEqual(allIds.slice(-400), deliveredIds, "the broadcast lines are exactly the newest 400 buffered lines");
    assert.equal(all.json.lastId, backlogLastId + realBurst + BURST, "lastId reflects the newest line of the burst");
    const burstOnly = await httpGet(srv.base + "/api/logs?limit=2000&source=burst");
    assert.equal(burstOnly.json.total, BURST, "all 500 burst lines are queryable by source");
    assert.equal(burstOnly.json.lines.length, BURST, "source=burst returns all 500 lines");

    // SSE frames still alternate: second logs frame came before the second snapshot frame.
    assert.deepEqual(
      sse.events.filter((e) => e.event === "logs" || e.event === "snapshot").map((e) => e.event),
      ["logs", "snapshot", "logs", "snapshot"],
      "burst tick delivers one logs frame followed by one snapshot frame"
    );

    // ---- a small tick afterwards is sent whole (no leftover cap, no padding)
    const afterBurstLastId = backlogLastId + realBurst + BURST;
    const t2 = await srv.app.tickNow();
    assert.equal(logsCalls, 3, "manual tick ran the small collect");
    const smallEv = await waitFor(() => sse.events.filter((e) => e.event === "logs")[2], {
      timeoutMs: 3000,
      label: "live logs frame for the small tick",
    });
    assert.equal(smallEv.data.lines.length, 1 + SPARE, "a tick under the cap broadcasts every new line");
    for (const line of smallEv.data.lines) assertLineShape(line);
    const smallIds = idsOf(smallEv.data.lines);
    assertIncreasingIds(smallIds, "small frame");
    assert.equal(smallIds[0], afterBurstLastId + 1, "ids continue after the burst");
    assert.equal(smallIds[smallIds.length - 1], afterBurstLastId + 1 + SPARE, "small frame ends at the newest id");
    assert.equal(sse.error, null, "stream stayed healthy through the burst");
    assertSnapshotShape(t2, { demo: true, intervalMs: 60000, history: 30 });
  } finally {
    demoMod.createDemo = realCreateDemo;
    if (sse) sse.close();
    if (srv) await srv.close();
    assert.equal(demoMod.createDemo, realCreateDemo, "the demo factory is restored");
  }
});

// ---------------------------------------------------------------------------
// log ring overflow (docs/SPEC.md §8: limit max 2000, initial SSE frame newest 400)
// ---------------------------------------------------------------------------

test("log ring: ticks totalling >2000 lines keep only the newest 2000, evict old sources, and later ticks continue the id sequence", DEMO, async () => {
  const demoMod = require("../src/demo.js");
  const { createMothlight } = require("../src/server.js");
  const realCreateDemo = demoMod.createDemo;
  assert.equal(typeof realCreateDemo, "function", "src/demo.js exports createDemo");
  const FLOOD_TICKS = 5;
  const BURST = 500;
  const SPARE = 1;
  let logsCalls = 0;
  const realCounts = []; // real demo lines contributed per flood tick
  const floodTexts = []; // every synthetic flood text in production order
  const produced = []; // every line text the runtime received, in production order (backlog included)
  let spareRealCount = 0;

  const makeLines = (n, source, sourceName, level, text, hour) =>
    Array.from({ length: n }, (_, k) => {
      const i = k + 1;
      return {
        at: new Date(Date.UTC(2026, 0, 17, hour, 0, 0) + i * 1000).toISOString(),
        source,
        sourceName,
        level,
        text: text(i),
      };
    });

  // Calls 2..6 each add 500 synthetic lines (`flood-N`), call 7 adds a single `after` line.
  demoMod.createDemo = (opts) => {
    const d = realCreateDemo(opts);
    const realLogs = d.logs;
    d.logs = {
      collect() {
        logsCalls += 1;
        const out = realLogs.collect();
        const sources = out && Array.isArray(out.sources) ? out.sources : [];
        const realLines = (out && Array.isArray(out.newLines) ? out.newLines : []).map(({ id, ...rest }) => rest);
        for (const line of realLines) produced.push(line.text);
        if (logsCalls < 2) return out;
        if (logsCalls <= 1 + FLOOD_TICKS) {
          const tick = logsCalls - 1;
          realCounts.push(realLines.length);
          const texts = Array.from({ length: BURST }, (_, i) => `flood ${tick} line ${String(i + 1).padStart(3, "0")}`);
          floodTexts.push(...texts);
          produced.push(...texts);
          const burst = makeLines(BURST, `flood-${tick}`, `flood-${tick}.log`, "info", (i) => texts[i - 1], tick);
          return { sources, newLines: realLines.concat(burst) };
        }
        spareRealCount = realLines.length;
        const after = makeLines(SPARE, "after", "after.log", "warn", (i) => `after line ${i}`, 9);
        produced.push(...after.map((l) => l.text));
        return { sources, newLines: realLines.concat(after) };
      },
    };
    return d;
  };

  let srv = null;
  let sse = null;
  try {
    // 60 s interval: start() takes the backlog tick, every other tick below is manual.
    srv = await startServer({ intervalMs: 60000, history: 30 });
    assert.equal(logsCalls, 1, "start() ran the demo logs collect exactly once");
    const backlogTotal = (await httpGet(srv.base + "/api/logs?limit=2000")).json.total;
    assert.ok(backlogTotal >= 1 && backlogTotal <= 400, `demo backlog is under 400 lines (got ${backlogTotal})`);

    for (let tick = 1; tick <= FLOOD_TICKS; tick++) {
      await srv.app.tickNow();
    }
    assert.equal(logsCalls, 1 + FLOOD_TICKS, "one manual tick per flood burst");
    for (const n of realCounts) assert.ok(n >= 2 && n <= 6, `demo contributed 2..6 real lines per tick (got ${n})`);
    const realTotal = backlogTotal + realCounts.reduce((a, b) => a + b, 0);
    assert.ok(realTotal < BURST, `assumption: backlog + real lines < 500 (got ${realTotal})`);
    const lastId = realTotal + FLOOD_TICKS * BURST;
    assert.equal(floodTexts.length, FLOOD_TICKS * BURST, "2500 synthetic flood lines were produced");

    // ---- the ring holds exactly the newest 2000 lines produced (real demo lines interleaved)
    assert.ok(produced.length > 2000, `more than 2000 lines were produced (got ${produced.length})`);
    assert.equal(produced.length, realTotal + FLOOD_TICKS * BURST, "produced count = backlog + real lines + flood lines");
    const expected = produced.slice(-2000);
    assert.ok(expected[0].startsWith("flood 2 "), `oldest surviving line is a partially retained flood-2 line (got "${expected[0]}")`);
    const dumped = await httpGet(srv.base + "/api/logs?limit=2000");
    assert.equal(dumped.status, 200);
    const lines = dumped.json.lines;
    assert.equal(lines.length, 2000, "buffer is capped at 2000 lines after overflowing it");
    assert.equal(dumped.json.total, 2000, "total reflects the capped buffer, not the cumulative count");
    assert.equal(dumped.json.lastId, lastId, "lastId is the newest line ever produced");
    for (const line of lines) assertLineShape(line);
    const ids = idsOf(lines);
    assertIncreasingIds(ids, "overflowed buffer");
    assert.equal(ids[0], lastId - 1999, "oldest buffered line is exactly 2000 ids behind the newest");
    assert.equal(ids[ids.length - 1], lastId, "newest buffered line is lastId");
    for (let i = 0; i < ids.length; i++) assert.equal(ids[i], ids[0] + i, `ids stay contiguous at index ${i}`);
    assert.deepEqual(lines.map((l) => l.text), expected, "the surviving 2000 lines are the newest 2000 produced, oldest first");

    // ---- default limit trims to the newest 300 of the capped buffer
    const dflt = await httpGet(srv.base + "/api/logs");
    assert.equal(dflt.json.lines.length, 300, "default limit is 300");
    assert.equal(dflt.json.total, 2000, "default response still reports the 2000-line total");
    assert.equal(dflt.json.lastId, lastId, "default response reports the same lastId");
    assert.deepEqual(dflt.json.lines.map((l) => l.text), expected.slice(-300), "default limit returns the newest 300");
    assert.deepEqual(idsOf(dflt.json.lines), ids.slice(-300), "default limit ids are the newest 300 ids");

    // ---- evicted sources are gone; surviving sources are intact or partially intact
    const flood1 = await httpGet(srv.base + "/api/logs?limit=2000&source=flood-1");
    assert.deepEqual(flood1.json.lines, [], "flood-1 lines were evicted");
    assert.equal(flood1.json.total, 0, "flood-1 total is 0");
    assert.equal(flood1.json.lastId, lastId, "lastId does not depend on the filter");
    const flood2 = await httpGet(srv.base + "/api/logs?limit=2000&source=flood-2");
    const expectedFlood2 = expected.filter((t) => t.startsWith("flood 2 "));
    assert.ok(flood2.json.total > 0 && flood2.json.total < BURST, `flood-2 is only partially retained (kept ${flood2.json.total} of ${BURST})`);
    assert.equal(flood2.json.lines.length, flood2.json.total, "source filter honors limit=2000");
    assert.deepEqual(flood2.json.lines.map((l) => l.text), expectedFlood2, "retained flood-2 lines are the newest ones from that tick");
    for (const tick of [4, 5]) {
      const full = await httpGet(srv.base + `/api/logs?limit=2000&source=flood-${tick}`);
      assert.equal(full.json.total, BURST, `flood-${tick} is fully retained`);
      assert.equal(full.json.lines.length, BURST, `flood-${tick} returns all ${BURST} lines`);
      assert.deepEqual(full.json.lines.map((l) => l.text), floodTexts.slice((tick - 1) * BURST, tick * BURST), `flood-${tick} lines are complete and in order`);
      const realUpToTick = backlogTotal + realCounts.slice(0, tick).reduce((a, b) => a + b, 0);
      const firstFloodId = realUpToTick + (tick - 1) * BURST + 1;
      assert.deepEqual(idsOf(full.json.lines), Array.from({ length: BURST }, (_, i) => firstFloodId + i), `flood-${tick} ids are contiguous and follow that tick's real lines`);
    }
    const evictedText = await httpGet(srv.base + "/api/logs?limit=2000&q=" + encodeURIComponent("flood 1 line 001"));
    assert.equal(evictedText.json.total, 0, "q search cannot find an evicted line");
    const keptText = await httpGet(srv.base + "/api/logs?limit=2000&q=" + encodeURIComponent("flood 4 line 250"));
    assert.equal(keptText.json.total, 1, "q still finds a surviving line");
    assert.equal(keptText.json.lines[0].text, "flood 4 line 250");
    const wrongLevel = await httpGet(srv.base + "/api/logs?limit=2000&source=flood-4&level=error");
    assert.equal(wrongLevel.json.total, 0, "level filter excludes surviving info lines");
    const rightLevel = await httpGet(srv.base + "/api/logs?limit=2000&source=flood-4&level=info");
    assert.equal(rightLevel.json.total, BURST, "level filter keeps surviving info lines");

    // ---- a client connecting now gets only the newest 400 buffered lines, then the snapshot
    sse = await openSse(srv.base + "/api/stream");
    assert.equal(sse.status, 200);
    const initialLogs = await waitFor(() => sse.events.find((e) => e.event === "logs"), {
      timeoutMs: 3000,
      label: "initial logs frame after ring overflow",
    });
    assert.equal(initialLogs.data.lines.length, 400, "initial frame is capped at 400 lines even though the buffer holds 2000");
    assert.deepEqual(idsOf(initialLogs.data.lines), ids.slice(-400), "initial frame carries the newest 400 buffered ids");
    assert.deepEqual(initialLogs.data.lines.map((l) => l.text), expected.slice(-400), "initial frame carries the newest 400 buffered texts");
    const initialSnap = await waitFor(() => sse.events.find((e) => e.event === "snapshot"), {
      timeoutMs: 3000,
      label: "snapshot after overflowed backlog",
    });
    assertSnapshotShape(initialSnap.data, { demo: true, intervalMs: 60000, history: 30 });
    assert.deepEqual(
      sse.events.map((e) => e.event),
      ["logs", "snapshot"],
      "only the initial backlog frame and snapshot arrive before any tick"
    );

    // ---- the next small tick is broadcast whole, ids continue, and the cap drops the oldest lines
    const afterTick = await srv.app.tickNow();
    assert.equal(logsCalls, 2 + FLOOD_TICKS, "manual tick ran the small collect");
    const liveLogs = await waitFor(() => sse.events.filter((e) => e.event === "logs")[1], {
      timeoutMs: 3000,
      label: "live logs frame after the overflow",
    });
    const fresh = liveLogs.data.lines;
    assert.equal(fresh.length, spareRealCount + SPARE, "small tick broadcasts all of its new lines");
    for (const line of fresh) assertLineShape(line);
    assert.equal(fresh[fresh.length - 1].text, "after line 1", "the synthetic line is the newest");
    assert.equal(fresh[fresh.length - 1].source, "after", "synthetic line carries its source id");
    assert.equal(fresh[fresh.length - 1].level, "warn", "synthetic line keeps its level");
    const freshIds = idsOf(fresh);
    assertIncreasingIds(freshIds, "small tick frame");
    assert.equal(freshIds[0], lastId + 1, "ids continue right after the previous lastId");
    assert.equal(freshIds[freshIds.length - 1], lastId + fresh.length, "frame ends at the new newest id");
    const freshTexts = fresh.map((l) => l.text);
    await waitFor(() => sse.events.filter((e) => e.event === "snapshot")[1], {
      timeoutMs: 3000,
      label: "snapshot frame after the small tick",
    });
    assertSnapshotShape(afterTick, { demo: true, intervalMs: 60000, history: 30 });

    const newLastId = lastId + fresh.length;
    const afterDump = await httpGet(srv.base + "/api/logs?limit=2000");
    assert.equal(afterDump.json.lines.length, 2000, "buffer stays capped at 2000 after another push");
    assert.equal(afterDump.json.total, 2000, "total stays at 2000");
    assert.equal(afterDump.json.lastId, newLastId, "lastId advanced by the new lines");
    assert.deepEqual(
      afterDump.json.lines.map((l) => l.text),
      expected.slice(fresh.length).concat(freshTexts),
      "the oldest new lines rotated out of the buffer and the fresh lines were appended"
    );
    const afterWarn = await httpGet(srv.base + "/api/logs?limit=2000&source=after&level=warn");
    assert.equal(afterWarn.json.total, 1, "the fresh warn line is queryable by source and level");
    assert.equal(afterWarn.json.lines[0].text, "after line 1");
    assert.equal(afterWarn.json.lines[0].id, newLastId, "the fresh line has the new newest id");
    const flood1Again = await httpGet(srv.base + "/api/logs?limit=2000&source=flood-1");
    assert.equal(flood1Again.json.total, 0, "evicted lines never come back");
    assert.equal(sse.error, null, "stream stayed healthy through the overflow and rollover");
  } finally {
    demoMod.createDemo = realCreateDemo;
    if (sse) sse.close();
    if (srv) await srv.close();
    assert.equal(demoMod.createDemo, realCreateDemo, "the demo factory is restored");
  }
});

// ---------------------------------------------------------------------------
// log-errors 5-minute window (docs/SPEC.md §7 insights: log-errors)
// ---------------------------------------------------------------------------

test("runtime logStats: log-errors follows the 5-minute error window (notice → warn → clears) and reports the 5 minutes before", DEMO, async () => {
  const demoMod = require("../src/demo.js");
  const realCreateDemo = demoMod.createDemo;
  const realDateNow = Date.now;
  assert.equal(typeof realCreateDemo, "function", "src/demo.js exports createDemo");

  const T0 = realDateNow();
  let fakeNow = T0;
  const base = new Date(T0).toISOString();
  const MIN = 60 * 1000;
  const makeLines = (n, source, level) =>
    Array.from({ length: n }, (_, k) => ({
      at: base,
      source,
      sourceName: source === "api" ? "api.log" : "web.log",
      level,
      text: `${level} line ${k + 1} from ${source}`,
    }));
  // One scripted batch per logs.collect() call; the runtime numbers the lines itself.
  const batches = [
    // tick 0 (start): 3 errors (below the notice threshold of 5) plus info/warn noise
    [...makeLines(3, "api", "error"), ...makeLines(2, "api", "info"), ...makeLines(2, "web", "warn")],
    // tick 1 (+1 s): 2 more errors → 5 inside the window → notice
    [...makeLines(2, "api", "error"), ...makeLines(1, "api", "info")],
    // tick 2 (+2 s): no new errors, the 5 stay in the window
    [...makeLines(1, "web", "info")],
    // tick 3 (+5 min 5 s): the first 5 errors slide into the previous 5 minutes; 5 fresh errors → notice with prev 5
    [...makeLines(5, "web", "error"), ...makeLines(2, "web", "info")],
    // tick 4 (+10 min 10 s): the first 5 errors age out entirely; 25 fresh errors + 10 warns → warn, prev 5
    [...makeLines(25, "web", "error"), ...makeLines(10, "web", "warn")],
    // tick 5 (+15 min 20 s): no new errors → the insight clears
    [...makeLines(1, "api", "info")],
  ];
  let calls = 0;
  const sources = [
    { id: "api", name: "api.log", kind: "file", path: "/srv/app/api.log", lineCount: 9, errorCount: 5, warnCount: 0, lastAt: base },
    { id: "web", name: "web.log", kind: "file", path: "/srv/app/web.log", lineCount: 55, errorCount: 30, warnCount: 12, lastAt: base },
    { id: "worker", name: "worker.log", kind: "file", path: "/srv/app/worker.log", lineCount: 0, errorCount: 0, warnCount: 0, lastAt: null },
  ];
  demoMod.createDemo = (opts) => {
    const d = realCreateDemo(opts);
    d.logs = {
      collect() {
        const newLines = batches[Math.min(calls, batches.length - 1)];
        calls += 1;
        return { sources, newLines };
      },
    };
    return d;
  };
  Date.now = () => fakeNow;

  let srv = null;
  try {
    srv = await startServer({ intervalMs: 60000, history: 30 });
    assert.equal(calls, 1, "start() ran the scripted logs collect once");
    const logErrors = (snap) => snap.insights.find((i) => i.id === "log-errors") || null;

    // ---- tick 0: 3 errors are under the threshold of 5 → no insight
    const t0 = srv.app.snapshot();
    assertSnapshotShape(t0, { demo: true, intervalMs: 60000, history: 30 });
    assert.equal(t0.meta.now, new Date(T0).toISOString(), "meta.now follows the tick clock");
    assert.equal(logErrors(t0), null, "3 errors in 5 minutes do not raise log-errors");
    assert.deepEqual(t0.errors, []);

    // ---- tick 1 (+1 s): 3 + 2 = 5 errors → notice, no previous window yet
    fakeNow = T0 + 1000;
    const t1 = await srv.app.tickNow();
    assertSnapshotShape(t1, { demo: true, intervalMs: 60000, history: 30 });
    const i1 = logErrors(t1);
    assert.ok(i1, "5 errors in 5 minutes raise log-errors");
    assert.equal(i1.severity, "notice", "5 errors is a notice");
    assert.equal(i1.title, "Error lines are appearing in the logs");
    assert.ok(i1.evidence.includes("error lines in the last 5 minutes: 5"), `evidence counts only error lines (got ${JSON.stringify(i1.evidence)})`);
    assert.ok(i1.evidence.includes("top source: api"), "top source is the one with most errors in the window");
    assert.ok(!i1.evidence.some((e) => e.includes("before")), "no previous-window evidence while nothing is older than 5 minutes");
    assert.ok(i1.detail.includes("5 error lines in the last 5 minutes, most of them from api"), `detail names count and top source (got ${i1.detail})`);
    assert.ok(!i1.detail.includes("the 5 minutes before"), "detail omits the previous window when it is empty");

    // ---- tick 2 (+2 s): no new errors; window unchanged, warn/info never count
    fakeNow = T0 + 2000;
    const t2 = await srv.app.tickNow();
    const i2 = logErrors(t2);
    assert.ok(i2, "log-errors stays while the errors are inside 5 minutes");
    assert.equal(i2.severity, "notice");
    assert.ok(i2.evidence.includes("error lines in the last 5 minutes: 5"), "info and warn lines are not counted as errors");
    assert.ok(i2.evidence.includes("top source: api"));
    assert.ok(!i2.evidence.some((e) => e.includes("before")));

    // ---- tick 3 (+5 min 5 s): the first 5 errors move to the previous 5 minutes
    fakeNow = T0 + 5 * MIN + 5000;
    const t3 = await srv.app.tickNow();
    assertSnapshotShape(t3, { demo: true, intervalMs: 60000, history: 30 });
    const i3 = logErrors(t3);
    assert.ok(i3, "5 fresh errors keep log-errors up after the first batch aged out");
    assert.equal(i3.severity, "notice");
    assert.ok(i3.evidence.includes("error lines in the last 5 minutes: 5"), "only the fresh errors are in the current window");
    assert.ok(i3.evidence.includes("error lines in the 5 minutes before: 5"), `aged errors are reported as the previous window (got ${JSON.stringify(i3.evidence)})`);
    assert.ok(i3.evidence.includes("top source: web"), "top source follows the fresh errors");
    assert.ok(i3.detail.includes("(the 5 minutes before had 5)"), `detail compares with the previous window (got ${i3.detail})`);
    const apiOverHttp = await httpGet(srv.base + "/api/insights");
    assert.equal(apiOverHttp.status, 200);
    const httpI3 = apiOverHttp.json.insights.find((i) => i.id === "log-errors");
    assert.deepEqual(httpI3, i3, "/api/insights serves the same log-errors insight");

    // ---- tick 4 (+10 min 10 s): first 5 errors are evicted, 25 fresh errors → warn
    fakeNow = T0 + 10 * MIN + 10000;
    const t4 = await srv.app.tickNow();
    assertSnapshotShape(t4, { demo: true, intervalMs: 60000, history: 30 });
    const i4 = logErrors(t4);
    assert.ok(i4, "25 errors in 5 minutes raise log-errors");
    assert.equal(i4.severity, "warn", "25 errors escalates to warn");
    assert.equal(i4.title, "Error lines are piling up in the logs");
    assert.ok(i4.evidence.includes("error lines in the last 5 minutes: 25"), `exactly the 25 error lines are counted, not the 10 warn lines (got ${JSON.stringify(i4.evidence)})`);
    assert.ok(i4.evidence.includes("error lines in the 5 minutes before: 5"), "previous window holds only the tick-3 errors; the first batch was evicted past 10 minutes");
    assert.ok(i4.evidence.includes("top source: web"));
    assert.ok(i4.detail.includes("25 error lines in the last 5 minutes, most of them from web"), `detail names the warned count (got ${i4.detail})`);
    assert.ok(i4.detail.includes("(the 5 minutes before had 5)"), "detail compares with the previous window");

    // ---- tick 5 (+15 min 20 s): a quiet tick ages the errors out → insight disappears
    fakeNow = T0 + 15 * MIN + 20000;
    const t5 = await srv.app.tickNow();
    assertSnapshotShape(t5, { demo: true, intervalMs: 60000, history: 30 });
    assert.equal(logErrors(t5), null, "log-errors clears once 5 minutes pass without errors");
    assert.ok(t5.insights.length >= 1, "other demo insights remain after log-errors clears");
    assert.ok(t5.insights.every((i) => i.id !== "all-clear"), "demo never falls back to all-clear");
    assert.equal(calls, 6, "one scripted logs collect per tick");

    // The log ring itself does not forget: every error line is still queryable.
    const errors = await httpGet(srv.base + "/api/logs?limit=2000&level=error");
    assert.equal(errors.status, 200);
    assert.equal(errors.json.total, 3 + 2 + 5 + 25, "all 35 error lines stay buffered");
    assert.equal(errors.json.lines.length, 35);
    for (const line of errors.json.lines) assertLineShape(line);
  } finally {
    Date.now = realDateNow;
    demoMod.createDemo = realCreateDemo;
    if (srv) await srv.close();
    assert.equal(Date.now, realDateNow, "Date.now is restored");
    assert.equal(demoMod.createDemo, realCreateDemo, "the demo factory is restored");
  }
});

// ---------------------------------------------------------------------------
// token mode: malformed cookies (docs/SPEC.md §8 tokens)
// ---------------------------------------------------------------------------

test("token mode: malformed percent-encoding in cookies never errors (401) and does not mask a valid ml_token", DEMO, async () => {
  await withServer({ token: SECRET }, async ({ base }) => {
    const malformed = [
      "ml_token=%E0%A4%A",
      "ml_token=%",
      "ml_token=%ZZ" + SECRET,
      "ml_token=%E0%A4%A; other=1",
      "bad=%E0%A4%A; ml_token=wrong",
      "novalue; ml_token",
    ];
    for (const cookie of malformed) {
      const r = await httpGet(base + "/api/snapshot", { headers: { Cookie: cookie } });
      assert.equal(r.status, 401, `${cookie}: 401`);
      assert.match(r.headers.get("content-type"), /^application\/json/);
      assert.deepEqual(r.json, { error: "A token is required." });
      assert.equal(r.headers.get("set-cookie"), null, `${cookie}: no cookie`);
      assert.ok(!r.text.includes(SECRET));
      assertSecurityHeaders(r.headers, cookie);
    }

    // Well-formed percent-encoding in the cookie value is still decoded before comparison.
    const encoded = await httpGet(base + "/api/healthz", { headers: { Cookie: "ml_token=%73%33cret-token" } });
    assert.equal(encoded.status, 200, "a percent-encoded valid token authenticates");
    assert.deepEqual(encoded.json, { ok: true, name: "mothlight", version: PKG.version });

    const exchange = await httpGet(base + "/api/healthz?token=" + SECRET);
    assert.equal(exchange.status, 303);
    const pair = exchange.headers.get("set-cookie").split(";")[0];

    // Malformed sibling cookies neither crash the parser nor hide a valid ml_token.
    const mixed = await httpGet(base + "/api/snapshot", { headers: { Cookie: `bad=%E0%A4%A; %=1; ${pair}; worse=%` } });
    assert.equal(mixed.status, 200, "a valid ml_token among malformed cookies authenticates");
    assert.equal(mixed.json.meta.remote, true);
    assert.equal(mixed.json.meta.hostname, "kestrel-vps");
    assertSecurityHeaders(mixed.headers, "malformed siblings /api/snapshot");

    const root = await httpGet(base + "/", { headers: { Cookie: `bad=%E0%A4%A; ${pair}` } });
    assert.equal(root.status, 200, "the app shell is served with a valid cookie beside a malformed one");
    assert.equal(root.headers.get("content-type"), "text/html; charset=utf-8");
  });
});
