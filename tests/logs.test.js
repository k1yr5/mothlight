"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createRing } = require("../src/ring.js");
const { parseLogLine, detectLevel } = require("../src/parse/logline.js");
const { createLogCollector, defaultLogFiles, DEFAULT_LOG_FILES } = require("../src/collectors/logs.js");

/* ------------------------------------------------------------------ helpers */

function withTmpDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mothlight-logs-"));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function syslogYearFor(monthIndex, day) {
  const now = Date.now();
  let year = new Date(now).getUTCFullYear();
  if (Date.UTC(year, monthIndex, day, 4, 12, 3) > now + 86400000) year -= 1;
  return year;
}

/* --------------------------------------------------------------------- ring */

test("ring: keeps newest items oldest -> newest", () => {
  const ring = createRing(3);
  assert.equal(ring.size(), 0);
  assert.deepEqual(ring.toArray(), []);
  ring.push("a");
  ring.push("b");
  assert.equal(ring.size(), 2);
  ring.push("c");
  ring.push("d");
  assert.equal(ring.size(), 3);
  assert.deepEqual(ring.toArray(), ["b", "c", "d"]);
});

test("ring: toArray returns a copy and filter returns a plain array", () => {
  const ring = createRing(4);
  for (const n of [1, 2, 3, 4]) ring.push(n);
  const snap = ring.toArray();
  snap.push(99);
  snap[0] = -1;
  assert.deepEqual(ring.toArray(), [1, 2, 3, 4]);

  const evens = ring.filter((n) => n % 2 === 0);
  assert.ok(Array.isArray(evens));
  assert.deepEqual(evens, [2, 4]);
  assert.equal(ring.size(), 4);
});

test("ring: clear empties the buffer and capacity is reusable", () => {
  const ring = createRing(2);
  ring.push({ id: 1 });
  ring.push({ id: 2 });
  ring.clear();
  assert.equal(ring.size(), 0);
  assert.deepEqual(ring.toArray(), []);
  assert.deepEqual(ring.filter(() => true), []);
  ring.push({ id: 3 });
  assert.deepEqual(ring.toArray(), [{ id: 3 }]);
});

test("ring: invalid capacity falls back to 1 and items keep their order", () => {
  const ring = createRing(0);
  ring.push("x");
  ring.push("y");
  assert.deepEqual(ring.toArray(), ["y"]);
  const r2 = createRing();
  r2.push(1);
  r2.push(2);
  assert.deepEqual(r2.toArray(), [2]);
});

/* ------------------------------------------------------------ detectLevel */

test("detectLevel: error keywords", () => {
  for (const text of [
    "connection refused",
    "Request timeout after 30s",
    "FATAL: database is locked",
    "Traceback (most recent call last):",
    "stack trace follows",
    "Unhandled exception in worker",
    "kernel panic - not syncing",
    "worker panicked at src/main.rs",
    "upstream failed",
    "ERROR something broke",
    "err: broken pipe",
    "crit: disk gone",
    "segfault at 0x0",
  ]) {
    assert.equal(detectLevel(text), "error", text);
  }
});

test("parseLogLine: JSON with impossible calendar date yields null at", () => {
  assert.equal(parseLogLine('{"time":"2026-02-30T04:12:03Z","msg":"x"}').at, null);
  assert.equal(parseLogLine('{"time":"2026-12-28T25:12:03Z","msg":"x"}').at, null);
  assert.equal(parseLogLine('{"time":"2024-02-29T04:12:03Z","msg":"leap day"}').at, "2024-02-29T04:12:03.000Z");
  assert.equal(parseLogLine('{"time":"2026-02-29T04:12:03Z","msg":"not leap"}').at, null);
});

test("detectLevel: warn / debug / info / plain", () => {
  assert.equal(detectLevel("WARNING: disk almost full"), "warn");
  assert.equal(detectLevel("warn slow consumer"), "warn");
  assert.equal(detectLevel("deprecated option --old"), "warn");
  assert.equal(detectLevel("debug: cache miss"), "debug");
  assert.equal(detectLevel("TRACE entering handler"), "debug");
  assert.equal(detectLevel("verbose mode enabled"), "debug");
  assert.equal(detectLevel("INFO server started"), "info");
  assert.equal(detectLevel("notice: config reloaded"), "info");
  assert.equal(detectLevel("all systems nominal"), "plain");
  assert.equal(detectLevel(""), "plain");
  assert.equal(detectLevel(null), "plain");
  assert.equal(detectLevel(undefined), "plain");
});

test("detectLevel: word boundaries and negations", () => {
  assert.equal(detectLevel("terrorist"), "plain");
  assert.equal(detectLevel("warned about the weather"), "plain");
  assert.equal(detectLevel("debugging the parser"), "plain");
  assert.equal(detectLevel("no errors found"), "plain");
  assert.equal(detectLevel("0 warnings, 0 failures"), "plain");
  assert.equal(detectLevel("zero problems reported"), "plain");
  assert.equal(detectLevel("no errors but one warning"), "warn");
  assert.equal(detectLevel("no warnings, but fatal crash"), "error");
});

test("detectLevel: inflected error words are recognised and negations still win", () => {
  for (const text of [
    "two failures detected",
    "the upstream request fails",
    "worker failing to flush",
    "two exceptions occurred",
    "stack tracebacks attached",
    "3 timeouts in upstream",
    "segfaults in worker process",
  ]) {
    assert.equal(detectLevel(text), "error", text);
  }
  assert.equal(detectLevel("failover completed"), "plain");
  assert.equal(detectLevel("failsafe engaged"), "plain");
  assert.equal(detectLevel("no failures detected"), "plain");
  assert.equal(detectLevel("no exceptions were thrown"), "plain");
  assert.equal(detectLevel("0 timeouts, zero exceptions"), "plain");
  assert.equal(detectLevel("no exceptions but one failure"), "error");
});

test("detectLevel: structured zero counts do not raise the level", () => {
  assert.equal(detectLevel("requests=120 errors=0 latency_ms=14"), "plain");
  assert.equal(detectLevel("report: errors: 0, warnings: 0, failures=0"), "plain");
  assert.equal(detectLevel("error_count=0 warnings_count=0"), "plain");
  assert.equal(detectLevel("failures: none, problems: 0"), "plain");
  assert.equal(detectLevel("errors: 0, warnings: 3"), "warn");
  assert.equal(detectLevel("errors=0 timeouts=2"), "error");
  assert.equal(detectLevel("errors: 1"), "error");
  assert.equal(detectLevel("error rate 0.5%"), "error");
  assert.equal(detectLevel("errors=00"), "error");
  assert.equal(detectLevel("error=0", "warn"), "warn");
});

test("detectLevel: debug wins over info unless the line opens with an info token", () => {
  assert.equal(detectLevel("debug: info cache warmed"), "debug");
  assert.equal(detectLevel("DEBUG sending info payload"), "debug");
  assert.equal(detectLevel("sending info with trace enabled"), "debug");
  assert.equal(detectLevel("[trace] request info loaded"), "debug");
  assert.equal(detectLevel("INFO verbose logging enabled"), "info");
  assert.equal(detectLevel("notice: debug endpoint disabled"), "info");
  assert.equal(detectLevel("[INFO] debug mode is off"), "info");
  assert.equal(detectLevel("INFO: disk error while flushing"), "error");
  assert.equal(detectLevel("debug: slow warning threshold hit"), "warn");
  assert.equal(detectLevel("verbose: query info"), "debug");
});

test("detectLevel: hint only applies when text has no signal", () => {
  assert.equal(detectLevel("all good", "info"), "info");
  assert.equal(detectLevel("all good", "debug"), "debug");
  assert.equal(detectLevel("all good", "WARN"), "warn");
  assert.equal(detectLevel("all good", "plain"), "plain");
  assert.equal(detectLevel("all good", "not-a-level"), "plain");
  assert.equal(detectLevel("all good", 40), "warn");
  assert.equal(detectLevel("disk error", "debug"), "error");
  assert.equal(detectLevel("slow response", "error"), "error");
  assert.equal(detectLevel("slow response warning", "error"), "warn");
});

/* ------------------------------------------------------- parseLogLine: JSON */

test("parseLogLine: pino style JSON with numeric level and extras", () => {
  const raw = '{"level":50,"time":1766895123123,"pid":4321,"hostname":"kestrel-vps","msg":"upstream failed"}';
  const out = parseLogLine(raw, { sourceId: "file:/srv/app/app.log", sourceName: "app.log" });
  assert.deepEqual(out, {
    at: new Date(1766895123123).toISOString(),
    level: "error",
    text: "upstream failed pid=4321 hostname=kestrel-vps",
  });
});

test("parseLogLine: numeric levels map like bunyan/pino", () => {
  const cases = [
    [10, "debug"], [20, "debug"], [30, "info"], [40, "warn"], [50, "error"], [60, "error"],
    ["30", "info"], ["50", "error"], [3, "error"], [4, "warn"], [6, "info"], [7, "debug"],
  ];
  for (const [level, expected] of cases) {
    const out = parseLogLine(JSON.stringify({ level, msg: "hello" }));
    assert.equal(out.level, expected, `level ${level}`);
  }
});

test("parseLogLine: string level aliases", () => {
  const cases = [
    ["err", "error"], ["error", "error"], ["ERROR", "error"], ["fatal", "error"], ["panic", "error"],
    ["crit", "error"], ["critical", "error"], ["warn", "warn"], ["warning", "warn"], ["WARN", "warn"],
    ["debug", "debug"], ["trace", "debug"], ["info", "info"], ["notice", "info"], ["INFO", "info"],
  ];
  for (const [level, expected] of cases) {
    const out = parseLogLine(JSON.stringify({ level, msg: "hello" }));
    assert.equal(out.level, expected, `level ${level}`);
  }
});

test("parseLogLine: alternate level keys (severity, lvl, levelname, log.level)", () => {
  assert.equal(parseLogLine('{"severity":"CRITICAL","message":"disk gone"}').level, "error");
  assert.equal(parseLogLine('{"lvl":"warning","message":"slow"}').level, "warn");
  assert.equal(parseLogLine('{"levelname":"DEBUG","msg":"cache hit"}').level, "debug");
  assert.equal(parseLogLine('{"levelname":"err","msg":"oops"}').level, "error");
  assert.equal(parseLogLine('{"log.level":"error","message":"refused"}').level, "error");
  assert.equal(parseLogLine('{"level":"notice","message":"hmac"}').level, "info");
});

test("parseLogLine: bunyan JSON appends remaining simple fields", () => {
  const raw = '{"name":"app","hostname":"h","pid":1,"level":40,"msg":"low disk","time":"2026-12-28T04:12:03.123Z","v":0}';
  assert.deepEqual(parseLogLine(raw), {
    at: "2026-12-28T04:12:03.123Z",
    level: "warn",
    text: "low disk name=app hostname=h pid=1 v=0",
  });
});

test("parseLogLine: extras quoting and skipping complex values", () => {
  const raw = JSON.stringify({
    level: "info",
    msg: "req",
    note: "two words",
    ok: true,
    tries: 3,
    skipped: null,
    nested: { a: 1 },
    list: [1, 2],
  });
  assert.equal(parseLogLine(raw).text, 'req note="two words" ok=true tries=3');
});

test("parseLogLine: JSON without msg uses extras alone", () => {
  const raw = JSON.stringify({ level: "info", event: "startup", port: 4280 });
  assert.deepEqual(parseLogLine(raw), { at: null, level: "info", text: "event=startup port=4280" });
});

test("parseLogLine: JSON time fields in priority order", () => {
  const a = parseLogLine('{"ts":"2026-12-28T04:12:03Z","timestamp":"2020-01-01T00:00:00Z","@timestamp":"2021-01-01T00:00:00Z","msg":"x"}');
  assert.equal(a.at, "2026-12-28T04:12:03.000Z");
  const b = parseLogLine('{"timestamp":"2026-12-28T04:12:03Z","@timestamp":"2021-01-01T00:00:00Z","msg":"x"}');
  assert.equal(b.at, "2026-12-28T04:12:03.000Z");
  const c = parseLogLine('{"@timestamp":"2026-12-28T04:12:03+02:00","message":"x"}');
  assert.equal(c.at, "2026-12-28T02:12:03.000Z");
  const d = parseLogLine('{"time":"2026-12-28 04:12:03","msg":"space separated is UTC"}');
  assert.equal(d.at, "2026-12-28T04:12:03.000Z");
});

test("parseLogLine: JSON timestamps as epoch numbers and strings", () => {
  assert.equal(parseLogLine('{"time":1766895123,"msg":"sec"}').at, new Date(1766895123 * 1000).toISOString());
  assert.equal(parseLogLine('{"time":1766895123123,"msg":"ms"}').at, new Date(1766895123123).toISOString());
  assert.equal(parseLogLine('{"time":"1766895123.5","msg":"sec string"}').at, new Date(1766895123500).toISOString());
  assert.equal(parseLogLine('{"time":1766895123123456789,"msg":"ns"}').at, new Date(1766895123123).toISOString());
  assert.equal(parseLogLine('{"ts":"2026-12-28T04:12:03.123456789Z","msg":"frac"}').at, "2026-12-28T04:12:03.123Z");
});

test("parseLogLine: JSON comma fractions (log4j style) and corrupt time falling through to ts", () => {
  const zulu = parseLogLine('{"time":"2026-12-28T04:12:03,123Z","level":"warn","msg":"comma"}');
  assert.equal(zulu.at, "2026-12-28T04:12:03.123Z");
  const local = parseLogLine('{"timestamp":"2026-12-28 04:12:03,5","msg":"comma local"}');
  assert.equal(local.at, "2026-12-28T04:12:03.500Z");
  const offset = parseLogLine('{"@timestamp":"2026-12-28T06:12:03,250+02:00","msg":"comma offset"}');
  assert.equal(offset.at, "2026-12-28T04:12:03.250Z");
  // An unusable primary key falls through to the next time key that parses.
  const fallback = parseLogLine('{"time":"not-a-date","ts":"2026-12-28T04:12:03Z","msg":"fallback"}');
  assert.deepEqual(fallback, { at: "2026-12-28T04:12:03.000Z", level: "info", text: "fallback" });
  const allBad = parseLogLine('{"time":"nope","ts":{},"@timestamp":"2026-02-30T04:12:03Z","msg":"x"}');
  assert.equal(allBad.at, null);
});

test("parseLogLine: JSON invalid or missing time yields null", () => {
  assert.equal(parseLogLine('{"time":"not-a-date","msg":"x"}').at, null);
  assert.equal(parseLogLine('{"time":{},"msg":"x"}').at, null);
  assert.equal(parseLogLine('{"msg":"x"}').at, null);
  assert.equal(parseLogLine('{"time":null,"msg":"x"}').at, null);
});

test("parseLogLine: JSON without usable level falls back to keywords then info", () => {
  assert.equal(parseLogLine('{"msg":"connection refused"}').level, "error");
  assert.equal(parseLogLine('{"msg":"retrying later, warning issued"}').level, "warn");
  assert.equal(parseLogLine('{"msg":"debug dump attached"}').level, "debug");
  assert.equal(parseLogLine('{"msg":"all systems nominal"}').level, "info");
  assert.equal(parseLogLine('{"level":"banana","msg":"weird"}').level, "info");
  assert.equal(parseLogLine('{"level":"banana","msg":"read timeout"}').level, "error");
  assert.equal(parseLogLine('{"msg":"started"}', { hint: "debug" }).level, "debug");
  assert.equal(parseLogLine('{"level":"info","msg":"fatal crash"}').level, "info");
});

test("parseLogLine: JSON keywords use the composed message and extras", () => {
  const out = parseLogLine('{"msg":"request done","result":"timeout"}');
  assert.equal(out.level, "error");
  assert.equal(out.text, "request done result=timeout");
});

test("parseLogLine: JSON access records take their level from an HTTP status field", () => {
  const at = "2026-12-28T04:12:03.000Z";
  const cases = [
    [200, "info"], [301, "info"], [304, "info"], [399, "info"],
    [400, "warn"], [404, "warn"], [499, "warn"],
    [500, "error"], [502, "error"], [503, "error"], [599, "error"],
    ["502", "error"], ["404", "warn"], ["200", "info"],
  ];
  for (const [status, expected] of cases) {
    const out = parseLogLine(JSON.stringify({ time: at, status, request: "GET /x" }));
    assert.deepEqual(out, { at, level: expected, text: `status=${status} request="GET /x"` }, `status ${status}`);
  }
  // Common aliases for the status field.
  assert.equal(parseLogLine('{"time":"2026-12-28T04:12:03Z","status_code":502,"msg":"handled request"}').level, "error");
  assert.equal(parseLogLine('{"time":"2026-12-28T04:12:03Z","statusCode":404,"msg":"handled request"}').level, "warn");
  assert.equal(parseLogLine('{"time":"2026-12-28T04:12:03Z","response_status":503,"msg":"handled request"}').level, "error");
  assert.equal(parseLogLine('{"time":"2026-12-28T04:12:03Z","http_status":"429","msg":"handled request"}').level, "warn");
});

test("parseLogLine: JSON status level yields to explicit levels and ignores non-status values", () => {
  // An explicit level field always wins, even against a 5xx status.
  assert.equal(parseLogLine('{"level":"info","status":502,"msg":"upstream page"}').level, "info");
  assert.equal(parseLogLine('{"severity":"warning","status":200,"msg":"slow"}').level, "warn");
  // Values that are not HTTP status codes are left to keywords, hint, then info.
  assert.equal(parseLogLine('{"status":"ok","msg":"all good"}').level, "info");
  assert.equal(parseLogLine('{"status":"failed","msg":"sync job"}').level, "error");
  assert.equal(parseLogLine('{"status":42,"msg":"all good"}').level, "info");
  assert.equal(parseLogLine('{"status":9999,"msg":"all good"}').level, "info");
  assert.equal(parseLogLine('{"status":true,"msg":"all good"}').level, "info");
  assert.equal(parseLogLine('{"status":500.5,"msg":"all good"}').level, "info");
  assert.equal(parseLogLine('{"status":[],"msg":"connection refused"}').level, "error");
  assert.equal(parseLogLine('{"status":"500","msg":"no error here"}').level, "error");
  assert.equal(parseLogLine('{"status":"nope","msg":"started"}', { hint: "debug" }).level, "debug");
  // Status beats keywords, the same way access-log status beats keywords in the request line.
  assert.equal(parseLogLine('{"time":"2026-12-28T04:12:03Z","status":502,"msg":"no error logged by app"}').level, "error");
  assert.equal(parseLogLine('{"time":"2026-12-28T04:12:03Z","status":200,"request":"GET /q?q=fatal+error"}').level, "info");
});

test("parseLogLine: JSON unicode and escaped characters survive", () => {
  const raw = JSON.stringify({ level: "info", msg: "привет 世界 🦋 café", note: "naïve" });
  const out = parseLogLine(raw);
  assert.equal(out.text, "привет 世界 🦋 café note=naïve");
});

test("parseLogLine: JSON with log key and level is an app line", () => {
  const out = parseLogLine('{"log":"plain log message","level":"info"}');
  assert.deepEqual(out, { at: null, level: "info", text: "plain log message" });
});

test("parseLogLine: JSON msg object is stringified", () => {
  const out = parseLogLine('{"level":"info","msg":{"a":1,"b":"x"}}');
  assert.equal(out.level, "info");
  assert.equal(out.text, '{"a":1,"b":"x"}');
});

test("parseLogLine: malformed JSON-like text falls through to keyword parsing", () => {
  const out = parseLogLine('{"msg":"broken json", "level":"error"');
  assert.equal(out.at, null);
  assert.equal(out.level, "error");
  assert.equal(out.text, '{"msg":"broken json", "level":"error"');
});

/* --------------------------------------------------- parseLogLine: docker */

test("parseLogLine: docker json-file wrapper is flattened", () => {
  const raw = '{"log":"hello world\\n","stream":"stdout","time":"2026-12-28T04:12:03.123456789Z"}';
  assert.deepEqual(parseLogLine(raw, { sourceId: "file:/var/lib/docker/containers/x/x-json.log", sourceName: "x-json.log" }), {
    at: "2026-12-28T04:12:03.123Z",
    level: "plain",
    text: "hello world",
  });
});

test("parseLogLine: docker wrapper levels come from keywords in the log text", () => {
  const raw = '{"log":"2026/12/28 04:12:03 [error] worker failed\\n","stream":"stderr","time":"2026-12-28T04:12:04Z"}';
  const out = parseLogLine(raw);
  assert.equal(out.level, "error");
  assert.equal(out.text, "2026/12/28 04:12:03 [error] worker failed");
  assert.equal(out.at, "2026-12-28T04:12:04.000Z");

  const warn = parseLogLine('{"log":"warning: slow response\\n","stream":"stdout","time":"2026-12-28T04:12:05Z"}');
  assert.equal(warn.level, "warn");

  const hinted = parseLogLine('{"log":"tick complete\\n","stream":"stdout","time":"2026-12-28T04:12:06Z"}', { hint: "info" });
  assert.equal(hinted.level, "info");
});

test("parseLogLine: docker wrapper trims CR/LF at end only", () => {
  const raw = '{"log":"line one\\r\\n\\n","stream":"stdout","time":"2026-12-28T04:12:05.000000000Z"}';
  assert.deepEqual(parseLogLine(raw), {
    at: "2026-12-28T04:12:05.000Z",
    level: "plain",
    text: "line one",
  });
});

test("parseLogLine: docker wrapper with only log and time", () => {
  const out = parseLogLine('{"log":"scheduler tick\\n","time":"2026-12-28T04:12:03Z"}');
  assert.deepEqual(out, { at: "2026-12-28T04:12:03.000Z", level: "plain", text: "scheduler tick" });
});

test("parseLogLine: docker wrapper around structured text keeps status and syslog levels", () => {
  const access = '10.0.0.5 - - [28/Dec/2026:04:12:03 +0000] "GET /x HTTP/1.1" 502 157 "-" "curl/8.5.0"';
  const wrapped = JSON.stringify({ log: `${access}\r\n`, stream: "stdout", time: "2026-12-28T04:12:04.000000000Z" });
  assert.deepEqual(parseLogLine(wrapped), { at: "2026-12-28T04:12:04.000Z", level: "error", text: access });

  const warn = JSON.stringify({ log: `${access.replace("502 157", "404 9")}\n`, stream: "stdout", time: "2026-12-28T04:12:05Z" });
  assert.equal(parseLogLine(warn).level, "warn");
  assert.equal(parseLogLine(warn).at, "2026-12-28T04:12:05.000Z");

  const ok = JSON.stringify({ log: `${access.replace("502 157", "200 512")}\n`, stream: "stdout", time: "2026-12-28T04:12:06Z" });
  assert.equal(parseLogLine(ok).level, "info");

  // No usable wrapper time: the timestamp inside the captured line is used instead.
  const noWrapperTime = JSON.stringify({ log: `${access}\n`, time: "not-a-date" });
  const out = parseLogLine(noWrapperTime);
  assert.equal(out.at, "2026-12-28T04:12:03.000Z");
  assert.equal(out.level, "error");
  assert.equal(out.text, access);

  // A structured timestamp-led line inside the wrapper also supplies the time when needed.
  const tsLine = "2026-12-28T04:12:07.250Z [http] request finished";
  const tsWrapped = JSON.stringify({ log: `${tsLine}\n`, time: "" });
  assert.equal(parseLogLine(tsWrapped).at, "2026-12-28T04:12:07.250Z");
  assert.equal(parseLogLine(tsWrapped).text, tsLine);

  // nginx error lines inside the wrapper keep their bracket level.
  const nginxErr = "2026/12/28 04:12:03 [crit] 1234#0: *5 open() failed";
  const nginxWrapped = JSON.stringify({ log: `${nginxErr}\n`, stream: "stderr", time: "2026-12-28T04:12:08Z" });
  assert.deepEqual(parseLogLine(nginxWrapped), { at: "2026-12-28T04:12:08.000Z", level: "error", text: nginxErr });
});

test("parseLogLine: app JSON with log plus extra fields is not treated as docker", () => {
  const out = parseLogLine('{"log":"hello","time":"2026-12-28T04:12:03Z","app":"worker"}');
  assert.deepEqual(out, { at: "2026-12-28T04:12:03.000Z", level: "info", text: "hello app=worker" });
});

test("parseLogLine: docker wrapper flattens an inner JSON app line", () => {
  const inner = JSON.stringify({ level: "warn", msg: "slow query", ms: 812, sql: "select 1", nested: { a: 1 } });
  const raw = JSON.stringify({ log: `${inner}\r\n`, stream: "stdout", time: "2026-12-28T04:12:03.500000000Z" });
  assert.deepEqual(parseLogLine(raw), {
    at: "2026-12-28T04:12:03.500Z",
    level: "warn",
    text: 'slow query ms=812 sql="select 1"',
  });

  // Wrapper time wins when both carry one; the inner timestamp is used when the wrapper time is unusable.
  const both = JSON.stringify({
    log: JSON.stringify({ time: "2026-12-28T04:00:00Z", level: "info", msg: "inner" }) + "\n",
    stream: "stdout",
    time: "2026-12-28T04:12:04Z",
  });
  assert.equal(parseLogLine(both).at, "2026-12-28T04:12:04.000Z");
  const noWrapperTime = JSON.stringify({
    log: JSON.stringify({ ts: "2026-12-28T04:00:00Z", msg: "inner" }) + "\n",
    time: "not-a-date",
  });
  assert.deepEqual(parseLogLine(noWrapperTime), {
    at: "2026-12-28T04:00:00.000Z",
    level: "info",
    text: "inner",
  });

  // Inner JSON without a level falls back to keywords, then info.
  const kw = JSON.stringify({
    log: JSON.stringify({ msg: "connection refused" }) + "\n",
    stream: "stderr",
    time: "2026-12-28T04:12:05Z",
  });
  assert.equal(parseLogLine(kw).level, "error");
  const plain = JSON.stringify({
    log: JSON.stringify({ msg: "all good" }) + "\n",
    stream: "stdout",
    time: "2026-12-28T04:12:06Z",
  });
  assert.equal(parseLogLine(plain).level, "info");

  // Malformed or non-object inner JSON stays a raw docker log line.
  const broken = JSON.stringify({ log: '{"level":"error", "msg":\n', stream: "stdout", time: "2026-12-28T04:12:07Z" });
  const out = parseLogLine(broken);
  assert.equal(out.text, '{"level":"error", "msg":');
  assert.equal(out.at, "2026-12-28T04:12:07.000Z");
  const arr = JSON.stringify({ log: "[1,2]\n", stream: "stdout", time: "2026-12-28T04:12:08Z" });
  assert.equal(parseLogLine(arr).text, "[1,2]");
  // A wrapper nested inside a wrapper is not unwrapped again.
  const logOnly = JSON.stringify({ log: JSON.stringify({ log: "x\n" }) + "\n", time: "2026-12-28T04:12:09Z" });
  assert.equal(parseLogLine(logOnly).text, '{"log":"x\\n"}');
});

/* ------------------------------------------------------ parseLogLine: nginx */

test("parseLogLine: nginx error line with slashed date is UTC", () => {
  const raw = "2026/12/28 04:12:03 [error] 1234#0: *5 connect() failed (111: Connection refused) while connecting to upstream";
  const out = parseLogLine(raw, { sourceId: "file:/var/log/nginx/error.log", sourceName: "error.log" });
  assert.deepEqual(out, { at: "2026-12-28T04:12:03.000Z", level: "error", text: raw });
});

test("parseLogLine: nginx error bracket levels", () => {
  const cases = [
    ["warn", "warn"], ["crit", "error"], ["alert", "error"], ["emerg", "error"],
    ["notice", "info"], ["info", "info"], ["debug", "debug"],
  ];
  for (const [tag, expected] of cases) {
    const out = parseLogLine(`2026/12/28 04:12:03 [${tag}] 99#0: *1 something happened`);
    assert.equal(out.level, expected, tag);
    assert.equal(out.at, "2026-12-28T04:12:03.000Z");
  }
});

test("parseLogLine: nginx error line with bad date keeps level, at null", () => {
  const out = parseLogLine("2026/13/45 04:12:03 [error] 1234#0: *5 broken");
  assert.equal(out.at, null);
  assert.equal(out.level, "error");
  const out2 = parseLogLine("2026/02/30 04:12:03 [info] 1#0: *1 impossible date");
  assert.equal(out2.at, null);
  assert.equal(out2.level, "info");
});

test("parseLogLine: nginx error line in ISO flavour", () => {
  const out = parseLogLine("2026-12-28T04:12:03+00:00 [error] 1234#0: *1 upstream timed out");
  assert.equal(out.at, "2026-12-28T04:12:03.000Z");
  assert.equal(out.level, "error");
  const out2 = parseLogLine("2026-12-28T06:12:03.250+02:00 [warn] 1234#0: *1 slow upstream");
  assert.equal(out2.at, "2026-12-28T04:12:03.250Z");
  assert.equal(out2.level, "warn");
});

test("parseLogLine: access combined log levels from status", () => {
  const base = '10.0.0.5 - - [28/Dec/2026:04:12:03 +0000] "GET /x HTTP/1.1" ';
  const cases = [
    [200, "info"], [204, "info"], [301, "info"], [304, "info"],
    [400, "warn"], [401, "warn"], [404, "warn"], [499, "warn"],
    [500, "error"], [502, "error"], [503, "error"],
  ];
  for (const [status, expected] of cases) {
    const raw = `${base}${status} 157 "-" "curl/8.5.0"`;
    const out = parseLogLine(raw);
    assert.deepEqual(out, { at: "2026-12-28T04:12:03.000Z", level: expected, text: raw }, `status ${status}`);
  }
});

test("parseLogLine: access log timezone offsets are converted to UTC", () => {
  const plus = parseLogLine('10.0.0.5 - - [28/Dec/2026:06:12:03 +0200] "GET /x HTTP/1.1" 200 12');
  assert.equal(plus.at, "2026-12-28T04:12:03.000Z");
  const minus = parseLogLine('10.0.0.5 - - [28/Dec/2026:04:12:03 -0500] "GET /x HTTP/1.1" 200 12');
  assert.equal(minus.at, "2026-12-28T09:12:03.000Z");
  const noZone = parseLogLine('10.0.0.5 - - [28/Dec/2026:04:12:03] "GET /x HTTP/1.1" 200 12');
  assert.equal(noZone.at, "2026-12-28T04:12:03.000Z");
});

test("parseLogLine: access log with unparseable date still uses status", () => {
  const out = parseLogLine('10.0.0.5 - - [28/Foo/2026:04:12:03 +0000] "GET /x HTTP/1.1" 404 12');
  assert.equal(out.at, null);
  assert.equal(out.level, "warn");
  const out2 = parseLogLine('10.0.0.5 - - [31/Feb/2026:04:12:03 +0000] "POST /y HTTP/2.0" 503 0');
  assert.equal(out2.at, null);
  assert.equal(out2.level, "error");
});

test("parseLogLine: access status wins over keywords in the URL", () => {
  const out = parseLogLine('10.0.0.5 - - [28/Dec/2026:04:12:03 +0000] "GET /search?q=fatal+error HTTP/1.1" 200 512 "-" "Mozilla/5.0"');
  assert.equal(out.level, "info");
  assert.equal(out.at, "2026-12-28T04:12:03.000Z");
});

test("parseLogLine: access log with a vhost prefix still reads time and status", () => {
  const raw = 'shop.example:443 10.0.0.5 - - [28/Dec/2026:04:12:03 +0000] "GET /x HTTP/1.1" 502 157 "-" "curl/8.5.0"';
  assert.deepEqual(parseLogLine(raw), { at: "2026-12-28T04:12:03.000Z", level: "error", text: raw });
  const ok = parseLogLine('shop.example:443 10.0.0.5 - - [28/Dec/2026:06:12:03 +0200] "GET /y HTTP/1.1" 200 12');
  assert.equal(ok.at, "2026-12-28T04:12:03.000Z");
  assert.equal(ok.level, "info");
  const warn = parseLogLine('shop.example 10.0.0.5 - - [28/Dec/2026:04:12:03 +0000] "GET /z HTTP/1.1" 404 9');
  assert.equal(warn.level, "warn");
  // A syslog line that merely contains bracketed fields and a quoted string is not an access line.
  const sys = parseLogLine('Dec 28 04:12:03 kestrel-vps app[1]: [worker] "job" 502 12');
  assert.equal(sys.level, "plain");
  assert.ok(sys.text.startsWith("Dec 28 04:12:03 kestrel-vps"));
});

test("parseLogLine: access log with escaped quotes in the request still reads time and status", () => {
  const base = '10.0.0.5 - - [28/Dec/2026:04:12:03 +0000] "GET /x\\"y HTTP/1.1" ';
  const cases = [
    [502, "error"], [404, "warn"], [200, "info"],
  ];
  for (const [status, expected] of cases) {
    const raw = `${base}${status} 157 "-" "curl/8.5.0"`;
    const out = parseLogLine(raw);
    assert.deepEqual(out, { at: "2026-12-28T04:12:03.000Z", level: expected, text: raw }, `status ${status}`);
  }
  // A literal backslash at the end of the request target does not swallow the closing quote.
  const trailing = '10.0.0.5 - - [28/Dec/2026:04:12:03 +0000] "GET /a\\\\ HTTP/1.1" 503 0';
  assert.equal(parseLogLine(trailing).level, "error");
  assert.equal(parseLogLine(trailing).at, "2026-12-28T04:12:03.000Z");
});

test("parseLogLine: access log with unicode in request text is preserved", () => {
  const raw = '10.0.0.5 - - [28/Dec/2026:04:12:03 +0000] "GET /caf%C3%A9?q=🦋 HTTP/1.1" 200 512 "-" "curl/8.5.0"';
  const out = parseLogLine(raw);
  assert.equal(out.text, raw);
  assert.equal(out.level, "info");
});

/* ----------------------------------------------------- parseLogLine: syslog */

test("parseLogLine: BSD syslog line uses current UTC year", () => {
  const raw = "Dec 28 04:12:03 kestrel-vps systemd[1]: Started nginx.service";
  const expected = new Date(Date.UTC(syslogYearFor(11, 28), 11, 28, 4, 12, 3)).toISOString();
  assert.deepEqual(parseLogLine(raw), { at: expected, level: "plain", text: raw });
});

test("parseLogLine: syslog keyword levels", () => {
  const year = syslogYearFor(11, 28);
  const expected = new Date(Date.UTC(year, 11, 28, 4, 12, 4)).toISOString();
  const err = parseLogLine("Dec 28 04:12:04 kestrel-vps kernel: [12345.67] EXT4-fs error (device sda1): remounting read-only");
  assert.equal(err.level, "error");
  assert.equal(err.at, expected);
  assert.equal(parseLogLine("Dec 28 04:12:04 kestrel-vps sshd[99]: Failed password for root from 10.0.0.9").level, "error");
  assert.equal(parseLogLine("Dec 28 04:12:04 host app[7]: request fatal: aborting").level, "error");
  assert.equal(parseLogLine("Dec 28 04:12:04 host app[7]: retrying upstream once").level, "plain");
  assert.equal(parseLogLine("Dec 28 04:12:04 host app[7]: warning low memory").level, "warn");
  assert.equal(parseLogLine("Dec 28 04:12:04 host app[7]: debug tick").level, "debug");
  assert.equal(parseLogLine("Dec 28 04:12:04 host cron[12]: session opened for user root").level, "plain");
});

test("parseLogLine: syslog invalid calendar date yields null at", () => {
  const out = parseLogLine("Feb 31 04:12:03 kestrel-vps app[1]: impossible");
  assert.equal(out.at, null);
  assert.equal(out.text, "Feb 31 04:12:03 kestrel-vps app[1]: impossible");
  assert.equal(parseLogLine("Foo 28 04:12:03 host app[1]: bad month").at, null);
});

test("parseLogLine: syslog priority prefix drives the level", () => {
  const err = parseLogLine("<11>Dec 28 04:12:03 kestrel-vps kernel: quiet message");
  assert.equal(err.level, "error");
  assert.equal(parseLogLine("<12>Dec 28 04:12:03 host app[1]: quiet message").level, "warn");
  assert.equal(parseLogLine("<14>Dec 28 04:12:03 host app[1]: quiet message").level, "info");
  assert.equal(parseLogLine("<15>Dec 28 04:12:03 host app[1]: quiet message").level, "debug");
  assert.equal(parseLogLine("<14>Dec 28 04:12:03 host app[1]: disk error detected").level, "error");
  assert.equal(err.text, "<11>Dec 28 04:12:03 kestrel-vps kernel: quiet message");
});

test("parseLogLine: RFC5424 syslog with timestamp and priority", () => {
  const raw = "<34>1 2026-12-28T04:12:03.123456+00:00 kestrel-vps app 1234 ID47 - all good";
  const out = parseLogLine(raw);
  assert.equal(out.at, "2026-12-28T04:12:03.123Z");
  assert.equal(out.level, "error");
  assert.equal(out.text, raw);
  const info = parseLogLine("<14>1 2026-12-28T04:12:03Z host app 123 - - tick complete");
  assert.equal(info.level, "info");
  assert.equal(info.at, "2026-12-28T04:12:03.000Z");
});

test("parseLogLine: Apache error log date and module level", () => {
  const raw = "[Mon Dec 28 04:12:03.123456 2026] [core:error] [pid 1234:tid 140] [client 10.0.0.5:5555] AH00124: Request exceeded the limit";
  assert.deepEqual(parseLogLine(raw), { at: "2026-12-28T04:12:03.123Z", level: "error", text: raw });
  assert.equal(parseLogLine("[Mon Dec 28 04:12:03 2026] [ssl:warn] [pid 1] certificate expires soon").level, "warn");
  assert.equal(parseLogLine("[Mon Dec 28 04:12:03 2026] [mpm_event:notice] [pid 1] AH00489: ready").level, "info");
  assert.equal(parseLogLine("[Mon Dec 28 04:12:03.5 2026] [core:debug] [pid 1] tick").at, "2026-12-28T04:12:03.500Z");
  assert.equal(parseLogLine("[Mon Dec 28 04:12:03 2026] [error] [client 10.0.0.9] file does not exist").level, "error");
  assert.equal(parseLogLine("[Mon Dec 28 04:12:04 2026] [pid 1234] connection refused").at, "2026-12-28T04:12:04.000Z");
  assert.equal(parseLogLine("[Mon Dec 28 04:12:04 2026] [pid 1234] connection refused").level, "error");
  const bad = parseLogLine("[Mon Feb 31 04:12:03 2026] [core:error] [pid 1] impossible date");
  assert.equal(bad.at, null);
  assert.equal(bad.level, "error");
});

/* ---------------------------------------------------- parseLogLine: generic */

test("parseLogLine: generic keyword fallback", () => {
  assert.deepEqual(parseLogLine("connection refused by upstream"), {
    at: null, level: "error", text: "connection refused by upstream",
  });
  assert.equal(parseLogLine("Job for nginx.service failed").level, "error");
  assert.equal(parseLogLine("WARNING: deprecated config key").level, "warn");
  assert.equal(parseLogLine("debug: cache statistics reset").level, "debug");
  assert.equal(parseLogLine("everything is fine").level, "plain");
  assert.equal(parseLogLine("everything is fine", { hint: "info" }).level, "info");
  assert.equal(parseLogLine("it broke: fatal", { hint: "debug" }).level, "error");
});

test("parseLogLine: generic leading timestamp is extracted best effort", () => {
  const out = parseLogLine("2026-12-28T04:12:03.500Z [INFO] tick complete");
  assert.deepEqual(out, { at: "2026-12-28T04:12:03.500Z", level: "info", text: "2026-12-28T04:12:03.500Z [INFO] tick complete" });
  const comma = parseLogLine("2026-12-28 04:12:03,123 WARN [http] slow handler");
  assert.equal(comma.at, "2026-12-28T04:12:03.123Z");
  assert.equal(comma.level, "warn");
  const offset = parseLogLine("2026-12-28T06:12:03+02:00 debug something");
  assert.equal(offset.at, "2026-12-28T04:12:03.000Z");
  assert.equal(offset.level, "debug");
  const garbage = parseLogLine("9999-99-99T99:99:99Z broken stamp");
  assert.equal(garbage.at, null);
});

test("parseLogLine: bracketed leading ISO timestamps are extracted best effort", () => {
  const warn = parseLogLine("[2026-12-28T04:12:03.500Z] WARN slow handler");
  assert.deepEqual(warn, {
    at: "2026-12-28T04:12:03.500Z",
    level: "warn",
    text: "[2026-12-28T04:12:03.500Z] WARN slow handler",
  });
  const offset = parseLogLine("[2026-12-28 06:12:03+02:00] error boom");
  assert.equal(offset.at, "2026-12-28T04:12:03.000Z");
  assert.equal(offset.level, "error");
  const comma = parseLogLine("[ 2026-12-28 04:12:03,123 ] debug tick");
  assert.equal(comma.at, "2026-12-28T04:12:03.123Z");
  assert.equal(comma.level, "debug");
  const plain = parseLogLine("[2026-12-28T04:12:03Z] everything is fine");
  assert.equal(plain.at, "2026-12-28T04:12:03.000Z");
  assert.equal(plain.level, "plain");

  // Unbalanced brackets, non-ISO bracket contents and impossible dates do not produce a time.
  assert.equal(parseLogLine("[2026-12-28T04:12:03Z broken stamp").at, null);
  assert.equal(parseLogLine("[28/Dec/2026:04:12:03 +0000] not an access line").at, null);
  assert.equal(parseLogLine("[2026-02-30T04:12:03Z] WARN impossible").at, null);
  assert.equal(parseLogLine("[2026-02-30T04:12:03Z] WARN impossible").level, "warn");
});

test("parseLogLine: leading logfmt timestamps and level fields", () => {
  const raw = 'ts=2026-12-28T04:12:03.250Z level=error msg="upstream refused" status=502';
  assert.deepEqual(parseLogLine(raw), { at: "2026-12-28T04:12:03.250Z", level: "error", text: raw });

  const quoted = parseLogLine('time="2026-12-28 04:12:03" lvl=warn msg="slow query"');
  assert.equal(quoted.at, "2026-12-28T04:12:03.000Z");
  assert.equal(quoted.level, "warn");

  const epoch = parseLogLine("ts=1798431123 msg=hello");
  assert.equal(epoch.at, "2026-12-28T04:12:03.000Z");
  assert.equal(epoch.level, "plain");

  const explicit = parseLogLine('ts=2026-12-28T04:12:03Z level=info msg="error budget fine"');
  assert.equal(explicit.level, "info");
  const keyword = parseLogLine('@timestamp=2026-12-28T04:12:03Z msg="connection refused"');
  assert.equal(keyword.level, "error");
  const hint = parseLogLine('timestamp=2026-12-28T04:12:03.123456+00:00 msg="tick"', { hint: "debug" });
  assert.equal(hint.at, "2026-12-28T04:12:03.123Z");
  assert.equal(hint.level, "debug");
  const numericLevel = parseLogLine("ts=1798431123 level=50 msg=boom");
  assert.equal(numericLevel.level, "error");
  const escaped = parseLogLine('ts="2026-12-28T04:12:03Z" msg="say \\"hi\\" now"');
  assert.equal(escaped.at, "2026-12-28T04:12:03.000Z");
  assert.equal(escaped.text, 'ts="2026-12-28T04:12:03Z" msg="say \\"hi\\" now"');

  // Without a usable leading timestamp the line is not logfmt and keyword/hint rules apply.
  const noTime = parseLogLine("level=warn msg=slow");
  assert.equal(noTime.at, null);
  assert.equal(noTime.level, "warn");
  const badTime = parseLogLine("ts=not-a-date level=error msg=x");
  assert.equal(badTime.at, null);
  assert.equal(badTime.level, "error");
  const notLeading = parseLogLine("INFO ts=2026-12-28T04:12:03Z msg=hello");
  assert.equal(notLeading.at, null);
  assert.equal(notLeading.level, "info");
});

test("parseLogLine: strips trailing CR/LF and handles empty or non-string input", () => {
  assert.deepEqual(parseLogLine("plain line\r\n"), { at: null, level: "plain", text: "plain line" });
  assert.deepEqual(parseLogLine("plain line\n\n"), { at: null, level: "plain", text: "plain line" });
  assert.deepEqual(parseLogLine(""), { at: null, level: "plain", text: "" });
  assert.deepEqual(parseLogLine(null), { at: null, level: "plain", text: "" });
  assert.deepEqual(parseLogLine(undefined), { at: null, level: "plain", text: "" });
  assert.equal(parseLogLine(12345).text, "12345");
});

test("parseLogLine: output always has at, level, text", () => {
  const out = parseLogLine("hello");
  assert.deepEqual(Object.keys(out), ["at", "level", "text"]);
  assert.ok(["error", "warn", "info", "debug", "plain"].includes(out.level));
  assert.ok(out.at === null || typeof out.at === "string");
});

/* ------------------------------------------------ parseLogLine: truncation */

test("parseLogLine: text is truncated to 4000 chars", () => {
  const out = parseLogLine("e".repeat(5000));
  assert.equal(out.text.length, 4000);
  assert.equal(out.text, "e".repeat(4000));
  const json = parseLogLine(JSON.stringify({ level: "info", msg: "y".repeat(4100) }));
  assert.equal(json.text.length, 4000);
  const exact = parseLogLine("z".repeat(4000));
  assert.equal(exact.text.length, 4000);
});

test("parseLogLine: truncation does not split a surrogate pair", () => {
  const split = parseLogLine("x" + "😀".repeat(2200));
  assert.equal(split.text.length, 3999);
  assert.equal(split.text, "x" + "😀".repeat(1999));
  assert.ok(!/[\uD800-\uDBFF]$/.test(split.text));

  const aligned = parseLogLine("😀".repeat(2500));
  assert.equal(aligned.text.length, 4000);
  assert.equal(aligned.text, "😀".repeat(2000));
});

test("parseLogLine: trailing CR/LF stripped before truncation", () => {
  const out = parseLogLine("a".repeat(3998) + "\r\n");
  assert.equal(out.text.length, 3998);
  assert.equal(out.text, "a".repeat(3998));
});

/* ---------------------------------------------------------------- collector */

test("collector: initial read reports source fields and emits tail lines", () => {
  withTmpDir((dir) => {
    const file = path.join(dir, "app.log");
    fs.writeFileSync(file, [
      '{"time":"2026-12-28T04:00:00.000Z","level":"info","msg":"started","port":4280}',
      '{"time":"2026-12-28T04:00:01.000Z","level":"warn","msg":"slow query","ms":812}',
      '{"time":"2026-12-28T04:00:02.000Z","level":"error","msg":"boom"}',
      "",
    ].join("\n"));

    const col = createLogCollector({ files: [file] });
    const r = col.collect();
    assert.equal(r.sources.length, 1);
    const src = r.sources[0];
    assert.deepEqual(src, {
      id: `file:${file}`,
      name: "app.log",
      kind: "file",
      path: file,
      lineCount: 3,
      errorCount: 1,
      warnCount: 1,
      lastAt: "2026-12-28T04:00:02.000Z",
    });
    assert.equal(r.newLines.length, 3);
    assert.deepEqual(r.newLines.map((l) => l.id), [1, 2, 3]);
    assert.deepEqual(r.newLines[0], {
      id: 1,
      at: "2026-12-28T04:00:00.000Z",
      source: `file:${file}`,
      sourceName: "app.log",
      level: "info",
      text: "started port=4280",
    });
    assert.deepEqual(r.newLines.map((l) => l.level), ["info", "warn", "error"]);
    assert.equal(r.newLines[1].text, "slow query ms=812");
    assert.equal(r.newLines[2].text, "boom");

    const r2 = col.collect();
    assert.deepEqual(r2.newLines, []);
    assert.deepEqual(r2.sources[0], src);
  });
});

test("collector: appends are emitted incrementally and partial lines wait for newline", () => {
  withTmpDir((dir) => {
    const file = path.join(dir, "access.log");
    fs.writeFileSync(file, "");
    const col = createLogCollector({ files: [file] });

    let r = col.collect();
    assert.deepEqual(r.newLines, []);
    assert.equal(r.sources[0].lineCount, 0);

    fs.appendFileSync(file, '10.0.0.5 - - [28/Dec/2026:04:12:03 +0000] "GET /x HTTP/1.1" 200 12\r\n');
    r = col.collect();
    assert.equal(r.newLines.length, 1);
    assert.equal(r.newLines[0].id, 1);
    assert.equal(r.newLines[0].level, "info");
    assert.equal(r.newLines[0].at, "2026-12-28T04:12:03.000Z");
    assert.ok(!r.newLines[0].text.endsWith("\r"));

    // Partial line: nothing yet.
    fs.appendFileSync(file, '10.0.0.5 - - [28/Dec/2026:04:12:04 +0000] "GET /y HTTP/1.1" 50');
    r = col.collect();
    assert.deepEqual(r.newLines, []);
    assert.equal(r.sources[0].lineCount, 1);

    // Complete it and add one more line in the same write.
    fs.appendFileSync(file, '2 34\n10.0.0.5 - - [28/Dec/2026:04:12:05 +0000] "GET /z HTTP/1.1" 404 9\n');
    r = col.collect();
    assert.equal(r.newLines.length, 2);
    assert.deepEqual(r.newLines.map((l) => l.id), [2, 3]);
    assert.deepEqual(r.newLines.map((l) => l.level), ["error", "warn"]);
    assert.ok(r.newLines[0].text.includes('"GET /y HTTP/1.1" 502 34'));
    assert.equal(r.sources[0].lineCount, 3);
    assert.equal(r.sources[0].errorCount, 1);
    assert.equal(r.sources[0].warnCount, 1);
    assert.equal(r.sources[0].lastAt, "2026-12-28T04:12:05.000Z");

    // Blank lines are skipped and do not burn ids.
    fs.appendFileSync(file, "\n   \n\n");
    r = col.collect();
    assert.deepEqual(r.newLines, []);
    assert.equal(r.sources[0].lineCount, 3);

    fs.appendFileSync(file, "syslog style plain line\n");
    r = col.collect();
    assert.equal(r.newLines.length, 1);
    assert.equal(r.newLines[0].id, 4);
    assert.equal(r.newLines[0].level, "plain");
    assert.equal(r.newLines[0].at, null);
    // lastAt keeps the newest known timestamp when a later line has none.
    assert.equal(r.sources[0].lastAt, "2026-12-28T04:12:05.000Z");
  });
});

test("collector: pending partial line keeps multi-byte UTF-8 intact across writes", () => {
  withTmpDir((dir) => {
    const file = path.join(dir, "unicode.log");
    fs.writeFileSync(file, "");
    const col = createLogCollector({ files: [file] });
    col.collect();

    const full = Buffer.from("héllo wörld 🦋\n", "utf8");
    // Cut in the middle of the two-byte sequence for "é".
    fs.appendFileSync(file, full.subarray(0, 2));
    let r = col.collect();
    assert.deepEqual(r.newLines, []);
    fs.appendFileSync(file, full.subarray(2));
    r = col.collect();
    assert.equal(r.newLines.length, 1);
    assert.equal(r.newLines[0].text, "héllo wörld 🦋");
    assert.ok(!r.newLines[0].text.includes("\uFFFD"));
  });
});

test("collector: initial read keeps last tailBytes, dropping the partial first line", () => {
  withTmpDir((dir) => {
    const file = path.join(dir, "big.log");
    const lines = [];
    for (let i = 0; i < 60; i++) lines.push(`line-${String(i).padStart(2, "0")} payload-${"x".repeat(20)}`);
    const content = lines.join("\n") + "\n";
    fs.writeFileSync(file, content);

    const tailBytes = 300;
    const col = createLogCollector({ files: [file], tailBytes, maxInitialLines: 200 });
    const r = col.collect();

    // Work out what the tail window should produce.
    const buf = Buffer.from(content, "utf8");
    const window = buf.subarray(buf.length - tailBytes);
    const firstNl = window.indexOf(0x0a);
    const expected = window.subarray(firstNl + 1).toString("utf8").split("\n").filter((l) => l.length > 0);
    assert.ok(expected.length > 0 && expected.length < lines.length);
    assert.deepEqual(r.newLines.map((l) => l.text), expected);
    assert.equal(r.newLines[0].text, lines[lines.length - expected.length]);
    assert.equal(r.newLines[r.newLines.length - 1].text, lines[lines.length - 1]);
    assert.equal(r.sources[0].lineCount, expected.length);
    assert.deepEqual(r.newLines.map((l) => l.id), expected.map((_, i) => i + 1));

    // Later appends continue from the end of the file.
    fs.appendFileSync(file, "line-60 fresh\n");
    const r2 = col.collect();
    assert.equal(r2.newLines.length, 1);
    assert.equal(r2.newLines[0].text, "line-60 fresh");
    assert.equal(r2.newLines[0].id, expected.length + 1);
  });
});

test("collector: tail window without any newline emits nothing", () => {
  withTmpDir((dir) => {
    const file = path.join(dir, "oneline.log");
    fs.writeFileSync(file, "a".repeat(2000));
    const col = createLogCollector({ files: [file], tailBytes: 100 });
    const r = col.collect();
    assert.deepEqual(r.newLines, []);
    assert.equal(r.sources[0].lineCount, 0);
    // The unterminated line is still incomplete: a newline finishes only what follows the window.
    fs.appendFileSync(file, "tail\n");
    const r2 = col.collect();
    assert.equal(r2.newLines.length, 1);
    assert.equal(r2.newLines[0].text, "tail");
  });
});

test("collector: tail window aligned to a line start keeps its first complete line", () => {
  withTmpDir((dir) => {
    const file = path.join(dir, "aligned.log");
    // 12 bytes: "aaa\n" + "bbb\n" + "ccc\n". A 8-byte tail starts exactly at "bbb".
    fs.writeFileSync(file, "aaa\nbbb\nccc\n");
    const col = createLogCollector({ files: [file], tailBytes: 8 });
    const r = col.collect();
    assert.deepEqual(r.newLines.map((l) => l.text), ["bbb", "ccc"]);
    assert.equal(r.sources[0].lineCount, 2);

    // One byte further in: the window starts inside "bbb", so the partial first line is dropped.
    const file2 = path.join(dir, "midline.log");
    fs.writeFileSync(file2, "aaa\nbbb\nccc\n");
    const r2 = createLogCollector({ files: [file2], tailBytes: 7 }).collect();
    assert.deepEqual(r2.newLines.map((l) => l.text), ["ccc"]);
  });
});

test("collector: tail window aligned after a CRLF newline keeps the line, split CRLF still drops cleanly", () => {
  withTmpDir((dir) => {
    // 15 bytes: "aaa\r\n" + "bbb\r\n" + "ccc\r\n".
    const aligned = path.join(dir, "crlf-aligned.log");
    fs.writeFileSync(aligned, "aaa\r\nbbb\r\nccc\r\n");
    const r = collectOnce(aligned, 10); // starts at "bbb\r\n"
    assert.deepEqual(r.newLines.map((l) => l.text), ["bbb", "ccc"]);
    assert.ok(r.newLines.every((l) => !l.text.includes("\r")));

    // Window starts on the LF of the first CRLF pair: prev byte is CR, so the partial line is dropped.
    const split = path.join(dir, "crlf-split.log");
    fs.writeFileSync(split, "aaa\r\nbbb\r\nccc\r\n");
    const r2 = collectOnce(split, 11); // window is "\nbbb\r\nccc\r\n"
    assert.deepEqual(r2.newLines.map((l) => l.text), ["bbb", "ccc"]);
    assert.ok(r2.newLines.every((l) => !l.text.includes("\r")));
  });
});

test("collector: rotation onto a larger file also respects the tail-window line boundary", () => {
  withTmpDir((dir) => {
    const file = path.join(dir, "app.log");
    fs.writeFileSync(file, "seed\n");
    const col = createLogCollector({ files: [file], tailBytes: 8 });
    col.collect();

    fs.renameSync(file, `${file}.1`);
    fs.writeFileSync(file, "aaa\nbbb\nccc\n");
    const r = col.collect();
    assert.deepEqual(r.newLines.map((l) => l.text), ["bbb", "ccc"]);
    assert.deepEqual(r.newLines.map((l) => l.id), [2, 3]);
  });
});

function collectOnce(file, tailBytes) {
  return createLogCollector({ files: [file], tailBytes }).collect();
}

test("collector: maxInitialLines keeps the newest lines and counts only emitted ones", () => {
  withTmpDir((dir) => {
    const file = path.join(dir, "many.log");
    const lines = [];
    for (let i = 0; i < 50; i++) {
      if (i % 10 === 0) lines.push(`error line ${i}`);
      else if (i % 5 === 0) lines.push(`warning line ${i}`);
      else lines.push(`info line ${i}`);
    }
    fs.writeFileSync(file, lines.join("\n") + "\n");
    const col = createLogCollector({ files: [file], maxInitialLines: 10 });
    const r = col.collect();
    assert.equal(r.newLines.length, 10);
    assert.deepEqual(r.newLines.map((l) => l.text), lines.slice(-10));
    assert.deepEqual(r.newLines.map((l) => l.id), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const src = r.sources[0];
    // Lines 40..49: 40 error, 45 warning -> 1 error, 1 warn, 10 lines total.
    assert.equal(src.lineCount, 10);
    assert.equal(src.errorCount, 1);
    assert.equal(src.warnCount, 1);
    assert.equal(col.collect().newLines.length, 0);
  });
});

test("collector: maxPerTick keeps the newest lines and advances past dropped ones", () => {
  withTmpDir((dir) => {
    const file = path.join(dir, "burst.log");
    fs.writeFileSync(file, "");
    const col = createLogCollector({ files: [file], maxPerTick: 3 });
    col.collect();

    const burst = [];
    for (let i = 0; i < 10; i++) burst.push(`line ${i}${i === 9 ? " error" : ""}`);
    fs.appendFileSync(file, burst.join("\n") + "\n");
    const r = col.collect();
    assert.equal(r.newLines.length, 3);
    assert.deepEqual(r.newLines.map((l) => l.text), ["line 7", "line 8", "line 9 error"]);
    assert.deepEqual(r.newLines.map((l) => l.id), [1, 2, 3]);
    assert.equal(r.sources[0].lineCount, 3);
    assert.equal(r.sources[0].errorCount, 1);

    // Dropped lines are gone for good; the next append starts a new id.
    fs.appendFileSync(file, "line 10\n");
    const r2 = col.collect();
    assert.equal(r2.newLines.length, 1);
    assert.equal(r2.newLines[0].id, 4);
    assert.equal(r2.newLines[0].text, "line 10");
    assert.equal(r2.sources[0].lineCount, 4);
  });
});

test("collector: rotation by rename is detected and the new file is read from the start", () => {
  withTmpDir((dir) => {
    const file = path.join(dir, "app.log");
    fs.writeFileSync(file, "old line one is fairly long so the new file can be bigger later\nold line two\n");
    const col = createLogCollector({ files: [file] });
    let r = col.collect();
    assert.equal(r.newLines.length, 2);
    assert.deepEqual(r.newLines.map((l) => l.id), [1, 2]);

    // Rotate: rename the old file away, create a new one with content.
    fs.renameSync(file, `${file}.1`);
    fs.writeFileSync(file, "fresh line A\nfresh error line B\n");
    r = col.collect();
    assert.equal(r.newLines.length, 2);
    assert.deepEqual(r.newLines.map((l) => l.text), ["fresh line A", "fresh error line B"]);
    assert.deepEqual(r.newLines.map((l) => l.id), [3, 4]);
    assert.deepEqual(r.newLines.map((l) => l.level), ["plain", "error"]);
    assert.equal(r.newLines[0].at, null);
    assert.equal(r.sources[0].lineCount, 4);
    assert.equal(r.sources[0].errorCount, 1);

    // A new file that is larger than the previous offset also counts as rotation.
    fs.renameSync(file, `${file}.2`);
    const big = [];
    for (let i = 0; i < 6; i++) big.push(`rotated bigger line ${i} with padding ${"p".repeat(30)}`);
    fs.writeFileSync(file, big.join("\n") + "\n");
    r = col.collect();
    assert.equal(r.newLines.length, 6);
    assert.deepEqual(r.newLines.map((l) => l.text), big);
    assert.deepEqual(r.newLines.map((l) => l.id), [5, 6, 7, 8, 9, 10]);

    // The renamed file is untouched by the collector.
    r = col.collect();
    assert.deepEqual(r.newLines, []);
  });
});

test("collector: a file that vanishes and returns at the same path is read as a fresh file", () => {
  withTmpDir((dir) => {
    const file = path.join(dir, "app.log");
    fs.writeFileSync(file, "first line\nsecond line\n");
    const col = createLogCollector({ files: [file], tailBytes: 1024 });
    let r = col.collect();
    assert.deepEqual(r.newLines.map((l) => l.text), ["first line", "second line"]);

    // The path disappears for a poll, then the same inode comes back (rename away and back,
    // or a filesystem that recycles inode numbers). The old offset must not be reused.
    fs.renameSync(file, `${file}.away`);
    r = col.collect();
    assert.deepEqual(r.newLines, []);
    assert.equal(r.sources.length, 1);
    assert.equal(r.sources[0].lineCount, 2);
    assert.deepEqual(r.sources[0].lastAt, null);

    fs.appendFileSync(`${file}.away`, "third line appended while away\n");
    fs.renameSync(`${file}.away`, file);
    r = col.collect();
    assert.deepEqual(r.newLines.map((l) => l.text), ["first line", "second line", "third line appended while away"]);
    assert.deepEqual(r.newLines.map((l) => l.id), [3, 4, 5]);
    assert.equal(r.sources[0].lineCount, 5);

    // Normal following resumes from the end of the re-read file.
    fs.appendFileSync(file, "fourth line\n");
    r = col.collect();
    assert.equal(r.newLines.length, 1);
    assert.equal(r.newLines[0].text, "fourth line");
    assert.equal(r.newLines[0].id, 6);
  });
});

test("collector: a missing file that is replaced by a larger same-inode file does not skip into its middle", () => {
  withTmpDir((dir) => {
    const file = path.join(dir, "app.log");
    fs.writeFileSync(file, "a1\n");
    const col = createLogCollector({ files: [file], tailBytes: 1024 });
    assert.deepEqual(col.collect().newLines.map((l) => l.text), ["a1"]);

    fs.renameSync(file, `${file}.bak`);
    assert.deepEqual(col.collect().newLines, []);
    fs.writeFileSync(`${file}.bak`, "new one\nnew two\nnew three\nnew four\n");
    fs.renameSync(`${file}.bak`, file);
    const r = col.collect();
    assert.deepEqual(r.newLines.map((l) => l.text), ["new one", "new two", "new three", "new four"]);
    assert.deepEqual(r.newLines.map((l) => l.id), [2, 3, 4, 5]);
  });
});

test("collector: truncation (size shrank) resets the offset and pending buffer", () => {
  withTmpDir((dir) => {
    const file = path.join(dir, "app.log");
    fs.writeFileSync(file, "first line\nsecond line\npartial-that-will-vanish");
    const col = createLogCollector({ files: [file] });
    let r = col.collect();
    assert.deepEqual(r.newLines.map((l) => l.text), ["first line", "second line"]);

    // Truncate in place with something shorter (copytruncate style).
    fs.writeFileSync(file, "tiny\n");
    r = col.collect();
    assert.deepEqual(r.newLines.map((l) => l.text), ["tiny"]);
    assert.deepEqual(r.newLines.map((l) => l.id), [3]);
    assert.equal(r.sources[0].lineCount, 3);

    // The stale partial buffer must not leak into the next append.
    fs.appendFileSync(file, "after truncate\n");
    r = col.collect();
    assert.deepEqual(r.newLines.map((l) => l.text), ["after truncate"]);
    assert.equal(r.newLines[0].id, 4);
  });
});

test("collector: copytruncate that regrows past the old offset is detected as rotation", () => {
  withTmpDir((dir) => {
    const file = path.join(dir, "app.log");
    fs.writeFileSync(file, "old one\nold two\n");
    const col = createLogCollector({ files: [file] });
    let r = col.collect();
    assert.deepEqual(r.newLines.map((l) => l.text), ["old one", "old two"]);

    // Truncate in place and write more bytes than the old offset before the next poll.
    const fresh = ["new line 1", "new line 2", "new line 3", "new line 4"];
    fs.writeFileSync(file, fresh.join("\n") + "\n");
    assert.ok(fs.statSync(file).size > Buffer.byteLength("old one\nold two\n"));
    r = col.collect();
    assert.deepEqual(r.newLines.map((l) => l.text), fresh);
    assert.deepEqual(r.newLines.map((l) => l.id), [3, 4, 5, 6]);
    assert.equal(r.sources[0].lineCount, 6);
    assert.equal(r.sources[0].path, file);
  });
});

test("collector: copytruncate detection covers files larger than the fingerprint window", () => {
  withTmpDir((dir) => {
    const file = path.join(dir, "big.log");
    const oldLines = Array.from({ length: 10 }, (_, i) => `old line ${i} with some padding text`);
    fs.writeFileSync(file, oldLines.join("\n") + "\n");
    const col = createLogCollector({ files: [file] });
    let r = col.collect();
    assert.equal(r.newLines.length, 10);
    assert.ok(fs.statSync(file).size > 200);

    const fresh = Array.from({ length: 12 }, (_, i) => `fresh ${i} with more padding text than before`);
    fs.writeFileSync(file, fresh.join("\n") + "\n");
    r = col.collect();
    assert.deepEqual(r.newLines.map((l) => l.text), fresh);
    assert.deepEqual(r.newLines.map((l) => l.id), fresh.map((_, i) => 11 + i));
    assert.equal(r.sources[0].lineCount, 22);

    // Normal appends after the rewrite keep working incrementally.
    fs.appendFileSync(file, "tail one\ntail two\n");
    r = col.collect();
    assert.deepEqual(r.newLines.map((l) => l.text), ["tail one", "tail two"]);
    assert.deepEqual(r.newLines.map((l) => l.id), [23, 24]);
  });
});

test("collector: copytruncate drops a stale pending partial line and same-size rewrites re-read", () => {
  withTmpDir((dir) => {
    const file = path.join(dir, "same.log");
    fs.writeFileSync(file, "aaaa\nbbbb\n");
    const col = createLogCollector({ files: [file] });
    let r = col.collect();
    assert.deepEqual(r.newLines.map((l) => l.text), ["aaaa", "bbbb"]);

    // Same inode, same size, different bytes: still a new file.
    fs.writeFileSync(file, "cccc\ndddd\n");
    r = col.collect();
    assert.deepEqual(r.newLines.map((l) => l.text), ["cccc", "dddd"]);
    assert.deepEqual(r.newLines.map((l) => l.id), [3, 4]);
    assert.equal(r.sources[0].lineCount, 4);

    // A partial line from the old file must not be glued onto the rewritten file.
    fs.appendFileSync(file, "eeee\nstale partial");
    r = col.collect();
    assert.deepEqual(r.newLines.map((l) => l.text), ["eeee"]);
    fs.writeFileSync(file, "ffff\ngggg\nhhhh\niiii\n"); // longer than 20 bytes
    r = col.collect();
    assert.deepEqual(r.newLines.map((l) => l.text), ["ffff", "gggg", "hhhh", "iiii"]);
    assert.deepEqual(r.newLines.map((l) => l.id), [6, 7, 8, 9]);

    // A copytruncate onto a large fresh file still obeys the tail window and its line boundary.
    const bulk = Array.from({ length: 3000 }, (_, i) => `bulk line ${String(i).padStart(4, "0")} padding padding`);
    fs.writeFileSync(file, bulk.join("\n") + "\n");
    assert.ok(fs.statSync(file).size > 65536);
    r = col.collect();
    assert.equal(r.newLines.length, 200);
    assert.equal(r.newLines[0].text, "bulk line 2800 padding padding");
    assert.equal(r.newLines[199].text, "bulk line 2999 padding padding");
    assert.ok(r.newLines.every((l) => /^bulk line \d{4} padding padding$/.test(l.text)));
    assert.equal(r.sources[0].lineCount, 9 + 200);
    assert.deepEqual(r.newLines.map((l) => l.id)[0], 10);
    assert.equal(r.newLines[199].id, 209);
  });
});

test("collector: missing files never throw, stay listed, and are picked up when created", () => {
  withTmpDir((dir) => {
    const present = path.join(dir, "present.log");
    const missing = path.join(dir, "missing.log");
    fs.writeFileSync(present, "present line\n");

    const col = createLogCollector({ files: [missing, present] });
    let r = col.collect();
    assert.equal(r.sources.length, 2);
    assert.equal(r.sources[0].id, `file:${missing}`);
    assert.equal(r.sources[0].name, "missing.log");
    assert.equal(r.sources[0].kind, "file");
    assert.equal(r.sources[0].lineCount, 0);
    assert.equal(r.sources[0].errorCount, 0);
    assert.equal(r.sources[0].warnCount, 0);
    assert.equal(r.sources[0].lastAt, null);
    assert.equal(r.newLines.length, 1);
    assert.equal(r.newLines[0].source, `file:${present}`);
    assert.equal(r.newLines[0].id, 1);

    // File appears later: read from the start on the next poll.
    fs.writeFileSync(missing, "late error line\n");
    r = col.collect();
    assert.equal(r.newLines.length, 1);
    assert.equal(r.newLines[0].source, `file:${missing}`);
    assert.equal(r.newLines[0].level, "error");
    assert.equal(r.newLines[0].id, 2);
    assert.equal(r.sources[0].lineCount, 1);
    assert.equal(r.sources[0].errorCount, 1);

    // File disappears: the source stays, nothing is emitted, no throw.
    fs.unlinkSync(missing);
    r = col.collect();
    assert.deepEqual(r.newLines, []);
    assert.equal(r.sources.length, 2);
    assert.equal(r.sources[0].lineCount, 1);

    // File returns (new inode): rotation logic reads it from the start again.
    fs.writeFileSync(missing, "back again\n");
    r = col.collect();
    assert.equal(r.newLines.length, 1);
    assert.equal(r.newLines[0].text, "back again");
    assert.equal(r.newLines[0].id, 3);
    assert.equal(r.sources[0].lineCount, 2);
  });
});

test("collector: directories and unreadable paths are reported as empty sources", () => {
  withTmpDir((dir) => {
    const col = createLogCollector({ files: [dir, path.join(dir, "nope.log")] });
    let r;
    assert.doesNotThrow(() => {
      r = col.collect();
    });
    assert.equal(r.sources.length, 2);
    assert.deepEqual(r.newLines, []);
    assert.equal(r.sources[0].lineCount, 0);
    // A second poll still does not throw.
    assert.doesNotThrow(() => col.collect());
  });
});

test("collector: multiple files share one id sequence and per-tick cap", () => {
  withTmpDir((dir) => {
    const a = path.join(dir, "a.log");
    const b = path.join(dir, "b.log");
    fs.writeFileSync(a, "a1 error\na2\n");
    fs.writeFileSync(b, "b1\nb2 warn\nb3\n");
    const col = createLogCollector({ files: [a, b], maxPerTick: 4 });
    const r = col.collect();
    assert.equal(r.sources.length, 2);
    assert.equal(r.sources[0].name, "a.log");
    assert.equal(r.sources[1].name, "b.log");
    // Newest 4 of [a1, a2, b1, b2, b3]: a2, b1, b2, b3.
    assert.deepEqual(r.newLines.map((l) => l.text), ["a2", "b1", "b2 warn", "b3"]);
    assert.deepEqual(r.newLines.map((l) => l.id), [1, 2, 3, 4]);
    assert.equal(r.newLines[0].source, `file:${a}`);
    assert.equal(r.newLines[1].source, `file:${b}`);
    assert.equal(r.newLines[1].sourceName, "b.log");
    assert.equal(r.sources[0].lineCount, 1);
    assert.equal(r.sources[0].errorCount, 0);
    assert.equal(r.sources[1].lineCount, 3);
    assert.equal(r.sources[1].warnCount, 1);
    assert.equal(col.collect().newLines.length, 0);
  });
});

test("collector: duplicate file entries are collapsed and relative paths resolved", () => {
  withTmpDir((dir) => {
    const file = path.join(dir, "dup.log");
    fs.writeFileSync(file, "only once\n");
    const col = createLogCollector({ files: [file, file, ` ${file} `, ""] });
    const r = col.collect();
    assert.equal(r.sources.length, 1);
    assert.equal(r.sources[0].path, path.resolve(file));
    assert.equal(r.newLines.length, 1);
    assert.equal(r.newLines[0].source, `file:${path.resolve(file)}`);

    const none = createLogCollector();
    assert.deepEqual(none.collect(), { sources: [], newLines: [] });
  });
});

test("collector: rotated new file larger than tailBytes is bounded by the tail window", () => {
  withTmpDir((dir) => {
    const file = path.join(dir, "app.log");
    fs.writeFileSync(file, "seed\n");
    const col = createLogCollector({ files: [file], tailBytes: 120, maxInitialLines: 3 });
    col.collect();

    fs.renameSync(file, `${file}.1`);
    const lines = [];
    for (let i = 0; i < 30; i++) lines.push(`rotated-${String(i).padStart(2, "0")} ${"q".repeat(10)}`);
    fs.writeFileSync(file, lines.join("\n") + "\n");
    const r = col.collect();
    // Rotation reads the new file from the start, but only the tail window of a large file is kept.
    assert.ok(r.newLines.length >= 1 && r.newLines.length <= 12);
    assert.equal(r.newLines[r.newLines.length - 1].text, lines[lines.length - 1]);
    for (const l of r.newLines) assert.ok(lines.includes(l.text), l.text);
  });
});

test("collector: integration of every line format through one file", () => {
  withTmpDir((dir) => {
    const file = path.join(dir, "mixed.log");
    const lines = [
      "2026/12/28 04:12:03 [error] 1234#0: *5 connect() failed while connecting to upstream",
      '10.0.0.5 - - [28/Dec/2026:04:12:03 +0000] "GET /x HTTP/1.1" 502 157 "-" "curl/8.5.0"',
      '10.0.0.5 - - [28/Dec/2026:04:12:04 +0000] "GET /y HTTP/1.1" 404 12 "-" "curl/8.5.0"',
      '{"time":"2026-12-28T04:12:05.000Z","level":"warn","msg":"slow query","ms":812}',
      '{"log":"stack trace follows\\n","stream":"stderr","time":"2026-12-28T04:12:06.000000000Z"}',
      "Dec 28 04:12:07 kestrel-vps sshd[99]: Failed password for root",
      "plain heartbeat",
    ];
    fs.writeFileSync(file, lines.join("\n") + "\n");
    const col = createLogCollector({ files: [file] });
    const r = col.collect();
    assert.deepEqual(r.newLines.map((l) => l.level), ["error", "error", "warn", "warn", "error", "error", "plain"]);
    assert.deepEqual(r.newLines.map((l) => l.id), [1, 2, 3, 4, 5, 6, 7]);
    assert.equal(r.newLines[0].at, "2026-12-28T04:12:03.000Z");
    assert.equal(r.newLines[1].at, "2026-12-28T04:12:03.000Z");
    assert.equal(r.newLines[3].at, "2026-12-28T04:12:05.000Z");
    assert.equal(r.newLines[3].text, "slow query ms=812");
    assert.equal(r.newLines[4].at, "2026-12-28T04:12:06.000Z");
    assert.equal(r.newLines[4].text, "stack trace follows");
    assert.equal(r.newLines[5].at, new Date(Date.UTC(syslogYearFor(11, 28), 11, 28, 4, 12, 7)).toISOString());
    assert.equal(r.newLines[6].at, null);
    const src = r.sources[0];
    assert.equal(src.lineCount, 7);
    assert.equal(src.errorCount, 4);
    assert.equal(src.warnCount, 2);
    assert.equal(src.lastAt, "2026-12-28T04:12:07.000Z");
  });
});

test("collector: lastAt keeps the newest timestamp when lines arrive out of order", () => {
  withTmpDir((dir) => {
    const file = path.join(dir, "order.log");
    fs.writeFileSync(file, "");
    const col = createLogCollector({ files: [file] });
    col.collect();

    fs.appendFileSync(file, "2026-12-28T04:12:05Z newer line\n");
    let r = col.collect();
    assert.equal(r.sources[0].lastAt, "2026-12-28T04:12:05.000Z");

    fs.appendFileSync(file, "2026-12-28T04:12:01Z older line\nplain line without a time\n");
    r = col.collect();
    assert.equal(r.newLines.length, 2);
    assert.equal(r.newLines[0].at, "2026-12-28T04:12:01.000Z");
    assert.equal(r.sources[0].lastAt, "2026-12-28T04:12:05.000Z");

    fs.appendFileSync(file, "2026-12-28T04:12:09Z newest line\n");
    r = col.collect();
    assert.equal(r.sources[0].lastAt, "2026-12-28T04:12:09.000Z");
  });
});

/* ------------------------------------------------------- bounded reads */

test("collector: burst larger than maxReadBytes keeps only the tail of the delta", () => {
  withTmpDir((dir) => {
    const file = path.join(dir, "burst.log");
    fs.writeFileSync(file, "");
    const col = createLogCollector({ files: [file], maxReadBytes: 4096, tailBytes: 512, maxPerTick: 200 });
    assert.deepEqual(col.collect().newLines, []);

    const lines = [];
    for (let i = 0; i < 400; i++) lines.push(`burst-${String(i).padStart(3, "0")} ${"b".repeat(40)}`);
    fs.appendFileSync(file, lines.join("\n") + "\n");
    const r = col.collect();
    // Only the last 512 bytes of the delta are read; the partial first line is dropped.
    assert.ok(r.newLines.length > 0 && r.newLines.length < 15);
    assert.equal(r.newLines.length, r.sources[0].lineCount);
    assert.equal(r.newLines[r.newLines.length - 1].text, lines[399]);
    assert.equal(r.newLines[r.newLines.length - 2].text, lines[398]);
    for (const l of r.newLines) assert.ok(lines.includes(l.text));
    assert.deepEqual(r.newLines.map((l) => l.id), r.newLines.map((_, i) => i + 1));
    assert.equal(r.sources[0].errorCount, 0);

    // The skipped middle is gone for good; later appends continue from the end of the file.
    assert.deepEqual(col.collect().newLines, []);
    fs.appendFileSync(file, "after the burst error\n");
    const r2 = col.collect();
    assert.equal(r2.newLines.length, 1);
    assert.equal(r2.newLines[0].text, "after the burst error");
    assert.equal(r2.newLines[0].level, "error");
    assert.equal(r2.newLines[0].id, r.newLines.length + 1);
    assert.equal(r2.sources[0].lineCount, r.newLines.length + 1);
    assert.equal(r2.sources[0].errorCount, 1);
  });
});

test("collector: default read cap bounds a multi-megabyte burst between polls", () => {
  withTmpDir((dir) => {
    const file = path.join(dir, "storm.log");
    fs.writeFileSync(file, "");
    const col = createLogCollector({ files: [file] });
    col.collect();

    const lines = [];
    for (let i = 0; i < 20000; i++) lines.push(`storm-${String(i).padStart(5, "0")} ${"s".repeat(100)}`);
    const payload = lines.join("\n") + "\n";
    assert.ok(payload.length > 2 * 1024 * 1024);
    fs.appendFileSync(file, payload);

    const started = Date.now();
    const r = col.collect();
    const elapsed = Date.now() - started;
    assert.equal(r.newLines.length, 200);
    assert.deepEqual(r.newLines.map((l) => l.id), Array.from({ length: 200 }, (_, i) => i + 1));
    assert.equal(r.newLines[199].text, lines[lines.length - 1]);
    assert.equal(r.newLines[0].text, lines[lines.length - 200]);
    assert.equal(r.sources[0].lineCount, 200);
    assert.ok(elapsed < 1000, `collect took ${elapsed} ms`);

    assert.deepEqual(col.collect().newLines, []);
    fs.appendFileSync(file, "calm again\n");
    const r2 = col.collect();
    assert.equal(r2.newLines.length, 1);
    assert.equal(r2.newLines[0].text, "calm again");
    assert.equal(r2.newLines[0].id, 201);
  });
});

test("collector: unterminated lines are capped by maxPendingBytes and closed on the next newline", () => {
  withTmpDir((dir) => {
    const file = path.join(dir, "oneline.log");
    fs.writeFileSync(file, "");
    const col = createLogCollector({ files: [file], maxPendingBytes: 32 });
    col.collect();

    // 1 MB without a newline, spread over several polls: nothing is emitted and nothing piles up.
    for (let i = 0; i < 5; i++) {
      fs.appendFileSync(file, "x".repeat(200000));
      const r = col.collect();
      assert.deepEqual(r.newLines, []);
      assert.equal(r.sources[0].lineCount, 0);
    }

    // The head of the over-long line is retained; the rest is discarded up to the newline.
    fs.appendFileSync(file, "TAIL-DROPPED\nnext line\n");
    const r = col.collect();
    assert.equal(r.newLines.length, 2);
    assert.equal(r.newLines[0].text, "x".repeat(32));
    assert.equal(r.newLines[1].text, "next line");
    assert.deepEqual(r.newLines.map((l) => l.id), [1, 2]);

    // A newline arriving in a later write than the overflow still closes the retained head.
    fs.appendFileSync(file, "y".repeat(100));
    assert.deepEqual(col.collect().newLines, []);
    fs.appendFileSync(file, "z".repeat(100));
    assert.deepEqual(col.collect().newLines, []);
    fs.appendFileSync(file, "\nafter\n");
    const r2 = col.collect();
    assert.deepEqual(r2.newLines.map((l) => l.text), ["y".repeat(32), "after"]);
    assert.deepEqual(r2.newLines.map((l) => l.id), [3, 4]);
  });
});

test("collector: the pending cap never cuts a multi-byte character in half", () => {
  withTmpDir((dir) => {
    const file = path.join(dir, "utf8.log");
    fs.writeFileSync(file, "");
    const col = createLogCollector({ files: [file], maxPendingBytes: 6 });
    col.collect();

    // "🦋" is 4 bytes: a plain 6-byte prefix would end inside the second butterfly.
    fs.appendFileSync(file, "🦋🦋🦋🦋");
    assert.deepEqual(col.collect().newLines, []);
    fs.appendFileSync(file, "rest\nnext\n");
    const r = col.collect();
    assert.deepEqual(r.newLines.map((l) => l.text), ["🦋rest", "next"]);
    assert.equal(r.newLines[1].id, 2);
    assert.equal(r.newLines[0].text.includes("\uFFFD"), false);
  });
});

test("collector: maxPendingBytes 0 never buffers partial lines", () => {
  withTmpDir((dir) => {
    const file = path.join(dir, "nopending.log");
    fs.writeFileSync(file, "");
    const col = createLogCollector({ files: [file], maxPendingBytes: 0 });
    col.collect();

    fs.appendFileSync(file, "part");
    assert.deepEqual(col.collect().newLines, []);
    fs.appendFileSync(file, "ial\nfull line\n");
    const r = col.collect();
    assert.deepEqual(r.newLines.map((l) => l.text), ["full line"]);
    assert.equal(r.newLines[0].id, 1);
  });
});

/* ------------------------------------------------------------ defaults */

test("defaultLogFiles: none on win32, existing files only elsewhere", () => {
  assert.deepEqual(defaultLogFiles("win32", () => true), []);
  assert.deepEqual(defaultLogFiles("win32"), []);
  const linux = defaultLogFiles("linux", (p) => p === "/var/log/syslog" || p === "/var/log/nginx/error.log");
  assert.deepEqual(linux, ["/var/log/syslog", "/var/log/nginx/error.log"]);
  assert.deepEqual(defaultLogFiles("linux", () => false), []);
  assert.deepEqual(defaultLogFiles("darwin", () => {
    throw new Error("EACCES");
  }), []);
  assert.deepEqual(DEFAULT_LOG_FILES, [
    "/var/log/syslog",
    "/var/log/messages",
    "/var/log/auth.log",
    "/var/log/nginx/error.log",
    "/var/log/nginx/access.log",
  ]);
});
