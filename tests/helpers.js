// Shared helpers for the mothlight server, integration and bundle tests.
// See docs/SPEC.md §5, §6, §8. Zero dependencies: node:test + node:assert/strict only.

"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));

const CSP =
  "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

const SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
  "cross-origin-resource-policy": "same-origin",
  "cross-origin-opener-policy": "same-origin",
  "x-permitted-cross-domain-policies": "none",
  "content-security-policy": CSP,
};

const SEVERITIES = ["warn", "notice", "note"];
const LEVELS = ["error", "warn", "info", "debug", "plain"];

// The demo runtime needs src/demo.js. Until that module is on the branch, tests that depend on
// it skip instead of failing the whole suite.
const DEMO_SKIP = fs.existsSync(path.join(ROOT, "src", "demo.js"))
  ? false
  : "src/demo.js is not on this branch yet";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Start an in-process mothlight runtime on an ephemeral loopback port.
// Resolves with { base, port, info, app, close() }.
async function startServer(configOverrides = {}) {
  const { createMothlight } = require("../src/server.js");
  const app = createMothlight({
    demo: true,
    port: 0,
    host: "127.0.0.1",
    intervalMs: 200,
    history: 30,
    token: null,
    ...configOverrides,
  });
  const info = await app.start();
  return {
    base: `http://127.0.0.1:${info.port}`,
    port: info.port,
    info,
    app,
    close: async () => {
      await app.stop();
    },
  };
}

// Start a server, run fn(server), always close the server afterwards.
async function withServer(configOverrides, fn) {
  const srv = await startServer(configOverrides);
  try {
    return await fn(srv);
  } finally {
    await srv.close();
  }
}

// fetch wrapper: no auto-redirect (so 303 + Location can be asserted), text + parsed JSON.
async function httpGet(url, options = {}) {
  const res = await fetch(url, { redirect: "manual", ...options });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // not JSON
  }
  return { status: res.status, headers: res.headers, text, json };
}

// Raw node:http request (fetch hides/normalises some headers such as Connection).
function rawRequest(url, { method = "GET", headers = {}, timeoutMs = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          text: Buffer.concat(chunks).toString("utf8"),
        });
      });
      res.on("error", reject);
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`raw request timed out after ${timeoutMs} ms`)));
    req.on("error", reject);
    req.end();
  });
}

// Open a streaming GET with node:http and resolve as soon as response headers arrive.
function openRaw(url, { headers = {}, timeoutMs = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: "GET", headers }, (res) => {
      resolve({
        status: res.statusCode,
        headers: res.headers,
        destroy() {
          res.destroy();
          req.destroy();
        },
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error("raw stream timed out")));
    req.on("error", (err) => {
      if (err && err.code === "ECONNRESET") return;
      reject(err);
    });
    req.end();
  });
}

// Poll `check` until it returns something truthy; throws a labelled error on timeout.
async function waitFor(check, { timeoutMs = 5000, intervalMs = 25, label = "condition" } = {}) {
  const started = Date.now();
  let lastError = null;
  for (;;) {
    try {
      const value = await check();
      if (value) return value;
      lastError = null;
    } catch (err) {
      lastError = err;
    }
    if (Date.now() - started >= timeoutMs) {
      throw new Error(
        `timed out after ${timeoutMs} ms waiting for ${label}${lastError ? ` (last error: ${lastError.message})` : ""}`
      );
    }
    await sleep(intervalMs);
  }
}

function parseSseFrame(frame) {
  let event = "message";
  const data = [];
  for (const line of frame.split("\n")) {
    if (!line || line.startsWith(":")) continue;
    const i = line.indexOf(":");
    const field = i < 0 ? line : line.slice(0, i);
    let value = i < 0 ? "" : line.slice(i + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") event = value;
    else if (field === "data") data.push(value);
  }
  if (!data.length) return null;
  const raw = data.join("\n");
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = undefined;
  }
  return { event, data: parsed, raw };
}

// Connect to an SSE endpoint with fetch and keep parsing frames in the background.
// Returns { status, headers, events, raw, ended, error, close() }.
async function openSse(url, { headers = {} } = {}) {
  const controller = new AbortController();
  const res = await fetch(url, {
    headers: { Accept: "text/event-stream", ...headers },
    signal: controller.signal,
  });
  const stream = {
    status: res.status,
    headers: res.headers,
    events: [],
    raw: "",
    ended: false,
    error: null,
  };
  if (res.ok && res.body) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    stream.reader = reader;
    (async () => {
      let buf = "";
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          const chunk = decoder.decode(value, { stream: true });
          stream.raw += chunk;
          buf += chunk;
          let idx;
          while ((idx = buf.indexOf("\n\n")) >= 0) {
            const frame = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            const ev = parseSseFrame(frame);
            if (ev) stream.events.push(ev);
          }
        }
      } catch (err) {
        if (!err || err.name !== "AbortError") stream.error = err;
      } finally {
        stream.ended = true;
      }
    })();
  }
  stream.close = () => {
    try {
      controller.abort();
    } catch {
      // already closed
    }
  };
  return stream;
}

// ---------- shape assertions (docs/SPEC.md §6) ----------

function isNum(v) {
  return typeof v === "number" && Number.isFinite(v);
}

function isInt(v) {
  return Number.isInteger(v);
}

function isPct(v) {
  return isNum(v) && v >= 0 && v <= 100;
}

function isBytes(v) {
  return isNum(v) && v >= 0;
}

function isIso(v) {
  return typeof v === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/.test(v) && !Number.isNaN(Date.parse(v));
}

// Insight ids are rule ids; some rules emit one insight per entity (e.g. port-open:5432).
function hasInsight(insights, rule) {
  return insights.some((i) => typeof i.id === "string" && (i.id === rule || new RegExp("^" + rule + "[-:.#/]").test(i.id)));
}

function severityRank(severity) {
  return SEVERITIES.indexOf(severity);
}

function assertInsightShape(ins) {
  assert.ok(ins && typeof ins === "object", "insight is an object");
  assert.equal(typeof ins.id, "string");
  assert.ok(ins.id.length > 0, "insight.id is non-empty");
  assert.ok(SEVERITIES.includes(ins.severity), `insight.severity is warn|notice|note (got ${ins.severity})`);
  assert.equal(typeof ins.title, "string");
  assert.ok(ins.title.length > 0, "insight.title is non-empty");
  assert.equal(typeof ins.detail, "string");
  assert.ok(ins.detail.length > 0, "insight.detail is non-empty");
  assert.ok(Array.isArray(ins.evidence), "insight.evidence is an array");
  for (const ev of ins.evidence) assert.equal(typeof ev, "string", "insight.evidence entries are strings");
}

function assertInsightsOrder(insights) {
  for (let i = 1; i < insights.length; i++) {
    const a = insights[i - 1];
    const b = insights[i];
    const ra = severityRank(a.severity);
    const rb = severityRank(b.severity);
    assert.ok(ra >= 0 && rb >= 0, "known severity");
    assert.ok(ra < rb || (ra === rb && a.id <= b.id), `insights sorted by severity then id (${a.id}/${a.severity} before ${b.id}/${b.severity})`);
  }
}

function assertLineShape(line) {
  assert.ok(line && typeof line === "object", "log line is an object");
  assert.ok(isInt(line.id) && line.id >= 1, `line.id is a positive integer (got ${line.id})`);
  assert.ok(line.at === null || isIso(line.at), `line.at is ISO or null (got ${line.at})`);
  assert.equal(typeof line.source, "string");
  assert.ok(line.source.length > 0, "line.source is non-empty");
  assert.equal(typeof line.sourceName, "string");
  assert.ok(line.sourceName.length > 0, "line.sourceName is non-empty");
  assert.ok(LEVELS.includes(line.level), `line.level is one of ${LEVELS.join("|")} (got ${line.level})`);
  assert.equal(typeof line.text, "string");
  assert.ok(line.text.length <= 4000, `line.text is at most 4000 chars (got ${line.text.length})`);
}

function assertSnapshotShape(snap, opts = {}) {
  const { demo = true, token = false, intervalMs = null, history = null, demoData = demo } = opts;
  assert.ok(snap && typeof snap === "object" && !Array.isArray(snap), "snapshot is an object");
  for (const key of ["meta", "system", "network", "processes", "logs", "dbs", "insights", "history", "errors"]) {
    assert.ok(Object.prototype.hasOwnProperty.call(snap, key), `snapshot.${key} is present`);
  }

  // ---- meta
  const m = snap.meta;
  assert.equal(m.name, "mothlight");
  assert.equal(m.version, PKG.version);
  assert.equal(typeof m.hostname, "string");
  assert.ok(m.hostname.length > 0);
  assert.equal(typeof m.platform, "string");
  assert.equal(typeof m.release, "string");
  assert.equal(typeof m.arch, "string");
  assert.equal(typeof m.node, "string");
  assert.ok(isIso(m.startedAt), "meta.startedAt is an ISO-8601 UTC string");
  assert.ok(isIso(m.now), "meta.now is an ISO-8601 UTC string");
  assert.equal(m.mode, demo ? "demo" : "live");
  assert.ok(isInt(m.intervalMs) && m.intervalMs > 0, "meta.intervalMs is a positive integer");
  if (intervalMs !== null) assert.equal(m.intervalMs, intervalMs);
  assert.ok(isInt(m.historySize) && m.historySize > 0, "meta.historySize is a positive integer");
  if (history !== null) assert.equal(m.historySize, history);
  assert.equal(m.readOnly, true);
  assert.equal(typeof m.remote, "boolean");
  assert.equal(m.remote, token, "meta.remote reflects whether a token is enforced");
  if (demo) {
    assert.equal(m.hostname, "kestrel-vps", "demo host is kestrel-vps");
    assert.equal(m.platform, "linux", "demo host is linux-like");
  }

  // ---- system
  const sys = snap.system;
  assert.ok(sys && typeof sys === "object", "system is an object");
  assert.ok(sys.cpu && typeof sys.cpu === "object", "system.cpu is an object");
  assert.ok(sys.cpu.model === null || typeof sys.cpu.model === "string", "system.cpu.model is string|null");
  assert.ok(isInt(sys.cpu.cores) && sys.cpu.cores >= 0, "system.cpu.cores is a non-negative integer");
  assert.ok(isPct(sys.cpu.usagePct), "system.cpu.usagePct is 0..100");
  assert.ok(Array.isArray(sys.cpu.perCore), "system.cpu.perCore is an array");
  for (const pct of sys.cpu.perCore) assert.ok(isPct(pct), "perCore entries are 0..100");
  const mem = sys.mem;
  assert.ok(mem && typeof mem === "object", "system.mem is an object");
  for (const k of ["totalBytes", "usedBytes", "availableBytes"]) {
    assert.ok(isBytes(mem[k]), `system.mem.${k} is a non-negative number`);
  }
  assert.ok(isPct(mem.usedPct), "system.mem.usedPct is 0..100");
  assert.ok(mem.swapTotalBytes === null || isBytes(mem.swapTotalBytes));
  assert.ok(mem.swapUsedBytes === null || isBytes(mem.swapUsedBytes));
  assert.ok(mem.swapUsedPct === null || isPct(mem.swapUsedPct));
  assert.ok(
    sys.load === null || (Array.isArray(sys.load) && sys.load.length === 3 && sys.load.every(isNum)),
    "system.load is [l1, l5, l15] or null"
  );
  if (demoData) assert.ok(Array.isArray(sys.load) && sys.load.length === 3, "demo reports load averages");
  assert.ok(isNum(sys.uptimeSec) && sys.uptimeSec >= 0, "system.uptimeSec is a non-negative number");
  assert.ok(Array.isArray(sys.disks), "system.disks is an array");
  for (const d of sys.disks) {
    assert.equal(typeof d.mount, "string");
    assert.equal(typeof d.fs, "string");
    for (const k of ["totalBytes", "usedBytes", "availBytes"]) assert.ok(isBytes(d[k]), `disk.${k} is a non-negative number`);
    assert.ok(isPct(d.usedPct), "disk.usedPct is 0..100");
  }
  if (demoData) assert.ok(sys.disks.length >= 1, "demo reports at least one disk");
  assert.ok(Array.isArray(sys.temps), "system.temps is an array");
  for (const t of sys.temps) {
    assert.equal(typeof t.label, "string");
    assert.ok(isNum(t.celsius), "temp.celsius is a number");
  }

  // ---- network
  const net = snap.network;
  assert.ok(net && typeof net === "object", "network is an object");
  assert.ok(Array.isArray(net.interfaces), "network.interfaces is an array");
  for (const iface of net.interfaces) {
    assert.equal(typeof iface.name, "string");
    assert.ok(Array.isArray(iface.addresses), "interface.addresses is an array");
    for (const a of iface.addresses) {
      assert.equal(typeof a.family, "string");
      assert.equal(typeof a.address, "string");
      assert.equal(typeof a.internal, "boolean");
    }
    for (const k of ["rxBytes", "txBytes", "rxBps", "txBps"]) {
      assert.ok(iface[k] === null || isBytes(iface[k]), `interface.${k} is number|null`);
    }
  }
  if (demoData) assert.ok(net.interfaces.length >= 1, "demo reports at least one interface");
  assert.ok(Array.isArray(net.ports), "network.ports is an array");
  for (const p of net.ports) {
    assert.ok(p.proto === "tcp" || p.proto === "udp", `port.proto is tcp|udp (got ${p.proto})`);
    assert.ok(p.family === "ipv4" || p.family === "ipv6", `port.family is ipv4|ipv6 (got ${p.family})`);
    assert.equal(typeof p.addr, "string");
    assert.ok(isInt(p.port) && p.port > 0 && p.port < 65536, `port.port is a valid port (got ${p.port})`);
    assert.equal(typeof p.public, "boolean");
    assert.ok(p.process === null || typeof p.process === "string", "port.process is string|null");
    assert.ok(p.pid === null || isNum(p.pid), "port.pid is number|null");
  }
  for (let i = 1; i < net.ports.length; i++) {
    const a = net.ports[i - 1];
    const b = net.ports[i];
    assert.ok(a.port < b.port || (a.port === b.port && a.addr <= b.addr), "ports sorted by port asc then addr");
  }
  if (demoData) assert.ok(net.ports.length >= 1, "demo reports at least one listener");
  const conn = net.connections;
  assert.ok(conn && typeof conn === "object", "network.connections is an object");
  for (const k of ["tcp", "udp", "established", "total"]) {
    assert.ok(conn[k] === null || isBytes(conn[k]), `connections.${k} is number|null`);
  }
  assert.ok(Array.isArray(conn.top), "connections.top is an array");
  for (const c of conn.top) {
    assert.equal(typeof c.remoteAddr, "string");
    assert.ok(isNum(c.remotePort) && c.remotePort >= 0);
    assert.equal(typeof c.state, "string");
    assert.ok(isNum(c.count) && c.count >= 0);
  }

  // ---- processes
  assert.ok(Array.isArray(snap.processes), "processes is an array");
  assert.ok(snap.processes.length <= 15, "processes has at most 15 entries");
  for (const p of snap.processes) {
    assert.ok(isNum(p.pid), "process.pid is a number");
    assert.ok(p.ppid === null || isNum(p.ppid), "process.ppid is number|null");
    assert.ok(p.user === null || typeof p.user === "string", "process.user is string|null");
    assert.equal(typeof p.name, "string");
    assert.equal(typeof p.command, "string");
    assert.ok(p.cpuPct === null || isNum(p.cpuPct), "process.cpuPct is number|null");
    assert.ok(p.memPct === null || isNum(p.memPct), "process.memPct is number|null");
    assert.ok(p.rssBytes === null || isBytes(p.rssBytes), "process.rssBytes is number|null");
    assert.ok(p.elapsed === null || typeof p.elapsed === "string", "process.elapsed is string|null");
  }
  for (let i = 1; i < snap.processes.length; i++) {
    const a = snap.processes[i - 1].cpuPct ?? -1;
    const b = snap.processes[i].cpuPct ?? -1;
    assert.ok(a >= b, "processes sorted by cpuPct desc");
  }
  if (demoData) assert.ok(snap.processes.length >= 1, "demo reports processes");

  // ---- logs.sources
  assert.ok(snap.logs && typeof snap.logs === "object", "logs is an object");
  assert.ok(Array.isArray(snap.logs.sources), "logs.sources is an array");
  for (const s of snap.logs.sources) {
    for (const k of ["id", "name", "kind", "path"]) assert.equal(typeof s[k], "string", `logs.sources[].${k} is a string`);
    assert.ok(s.id.length > 0, "source.id is non-empty");
    for (const k of ["lineCount", "errorCount", "warnCount"]) {
      assert.ok(isInt(s[k]) && s[k] >= 0, `logs.sources[].${k} is a non-negative integer`);
    }
    assert.ok(s.lastAt === null || isIso(s.lastAt), "logs.sources[].lastAt is ISO or null");
  }
  if (demoData) assert.ok(snap.logs.sources.length >= 3, "demo reports three log sources");

  // ---- dbs
  assert.ok(Array.isArray(snap.dbs), "dbs is an array");
  for (const d of snap.dbs) {
    for (const k of ["id", "name", "path"]) assert.equal(typeof d[k], "string", `dbs[].${k} is a string`);
    for (const k of ["sizeBytes", "walBytes", "shmBytes", "pageSize", "pageCount", "freelistCount", "tableCount"]) {
      assert.ok(isBytes(d[k]) || (d.ok === false && (d[k] === null || d[k] === 0)), `dbs[].${k} is a non-negative number`);
    }
    assert.equal(typeof d.ok, "boolean");
    assert.ok(d.error === null || typeof d.error === "string", "dbs[].error is string|null");
    assert.ok(Array.isArray(d.tables), "dbs[].tables is an array");
    for (const tb of d.tables) {
      assert.equal(typeof tb.name, "string");
      assert.ok(tb.rows === null || isBytes(tb.rows), "table.rows is number|null");
      assert.ok(isInt(tb.columns) && tb.columns >= 0, "table.columns is a non-negative integer");
    }
  }
  for (let i = 1; i < snap.dbs.length; i++) {
    assert.ok(snap.dbs[i - 1].name <= snap.dbs[i].name, "dbs sorted by name");
  }
  if (demoData) assert.ok(snap.dbs.length >= 2, "demo reports two SQLite databases");

  // ---- insights
  assert.ok(Array.isArray(snap.insights), "insights is an array");
  for (const ins of snap.insights) assertInsightShape(ins);
  assertInsightsOrder(snap.insights);

  // ---- history
  const h = snap.history;
  assert.ok(h && typeof h === "object", "history is an object");
  for (const k of ["cpu", "mem", "rxBps", "txBps"]) {
    assert.ok(Array.isArray(h[k]), `history.${k} is an array`);
    for (const v of h[k]) assert.ok(isNum(v), `history.${k} entries are numbers`);
  }
  const lens = ["cpu", "mem", "rxBps", "txBps"].map((k) => h[k].length);
  assert.ok(lens.every((n) => n === lens[0]), "history arrays have equal length");
  assert.ok(lens[0] <= m.historySize, "history length does not exceed meta.historySize");
  for (const v of h.cpu) assert.ok(isPct(v), "history.cpu entries are 0..100");
  for (const v of h.mem) assert.ok(isPct(v), "history.mem entries are 0..100");
  for (const v of h.rxBps) assert.ok(v >= 0, "history.rxBps entries are non-negative");
  for (const v of h.txBps) assert.ok(v >= 0, "history.txBps entries are non-negative");

  // ---- errors
  assert.ok(Array.isArray(snap.errors), "errors is an array");
  assert.ok(snap.errors.length <= 10, "errors is capped at 10");
  for (const e of snap.errors) {
    assert.equal(typeof e.component, "string");
    assert.equal(typeof e.message, "string");
  }
}

module.exports = {
  ROOT,
  PKG,
  CSP,
  SECURITY_HEADERS,
  SEVERITIES,
  LEVELS,
  DEMO_SKIP,
  sleep,
  startServer,
  withServer,
  httpGet,
  rawRequest,
  openRaw,
  waitFor,
  openSse,
  parseSseFrame,
  isIso,
  isNum,
  isInt,
  isPct,
  isBytes,
  hasInsight,
  assertInsightShape,
  assertInsightsOrder,
  assertLineShape,
  assertSnapshotShape,
};
