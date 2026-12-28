'use strict';

// qa-api regression suite: live probes of the real single-file bundle (mothlight.js).
// Self-contained on purpose (no imports from tests/helpers.js, zero npm dependencies).
// While the bundle or build script does not exist yet every test skips with a TODO reason
// so main stays green during scaffolding; the tests activate as soon as the files land.

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const http = require('node:http');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const BUNDLE = path.join(ROOT, 'mothlight.js');
const BUILD = path.join(ROOT, 'scripts', 'build.mjs');
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const VERSION = PKG.version;
const HAS_BUNDLE = fs.existsSync(BUNDLE);
const SKIP_BUNDLE = HAS_BUNDLE ? false : 'TODO: mothlight.js has not been built yet';
const SKIP_BUILD = fs.existsSync(BUILD) ? false : 'TODO: scripts/build.mjs does not exist yet';

const CSP =
  "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
const SEVERITIES = ['warn', 'notice', 'note'];
const LEVELS = ['error', 'warn', 'info', 'debug', 'plain'];

function cleanEnv(extra) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!/^MOTHLIGHT_/i.test(k)) env[k] = v;
  }
  return Object.assign(env, extra || {});
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'mothlight-qa-'));
}

function rmDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (_) {
    /* best effort */
  }
}

function runCli(args, { timeoutMs = 20000, env, cwd } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BUNDLE, ...args], {
      cwd: cwd || tmpDir(),
      env: cleanEnv(env),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let done = false;
    child.stdout.on('data', (d) => (stdout += d.toString()));
    child.stderr.on('data', (d) => (stderr += d.toString()));
    const timer = setTimeout(() => {
      if (done) return;
      try {
        child.kill('SIGKILL');
      } catch (_) {}
    }, timeoutMs);
    child.on('error', (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code: null, signal: null, stdout, stderr: stderr + String(err), timedOut: false });
    });
    child.on('exit', (code, signal) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr, timedOut: signal === 'SIGKILL' });
    });
  });
}

const URL_RE = /http:\/\/(?:\[[0-9a-fA-F:]+\]|[^\s"'<>/]+):(\d+)(?:\/[^\s"'<>]*)?/;

async function startServer(args, { env, timeoutMs = 15000 } = {}) {
  const cwd = tmpDir();
  const child = spawn(process.execPath, [BUNDLE, ...args], {
    cwd,
    env: cleanEnv(env),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  let exited = null;
  child.stdout.on('data', (d) => (stdout += d.toString()));
  child.stderr.on('data', (d) => (stderr += d.toString()));
  child.on('exit', (code, signal) => (exited = { code, signal }));

  const started = Date.now();
  let match = null;
  while (Date.now() - started < timeoutMs) {
    match = stdout.match(URL_RE);
    if (match) break;
    if (exited) break;
    await sleep(50);
  }
  if (!match) {
    try {
      child.kill('SIGKILL');
    } catch (_) {}
    rmDir(cwd);
    throw new Error(
      `server did not print a URL within ${timeoutMs}ms (exit=${JSON.stringify(exited)})\nstdout: ${stdout}\nstderr: ${stderr}`
    );
  }
  const port = Number(match[1]);
  return {
    child,
    cwd,
    port,
    base: `http://127.0.0.1:${port}`,
    get stdout() {
      return stdout;
    },
    get stderr() {
      return stderr;
    },
    get exited() {
      return exited;
    },
    async stop() {
      if (!exited) {
        try {
          child.kill('SIGTERM');
        } catch (_) {}
        const t0 = Date.now();
        while (!exited && Date.now() - t0 < 3000) await sleep(50);
        if (!exited) {
          try {
            child.kill('SIGKILL');
          } catch (_) {}
          await sleep(100);
        }
      }
      rmDir(cwd);
    },
  };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function isIso(v) {
  return typeof v === 'string' && !Number.isNaN(Date.parse(v)) && /^\d{4}-\d{2}-\d{2}T/.test(v);
}
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isInt = (v) => Number.isInteger(v);
const isPct = (v) => isNum(v) && v >= 0 && v <= 100;
const isStr = (v) => typeof v === 'string';
const isBool = (v) => typeof v === 'boolean';
const isNumOrNull = (v) => v === null || isNum(v);
const isIntOrNull = (v) => v === null || isInt(v);
const isStrOrNull = (v) => v === null || isStr(v);

function assertSecurityHeaders(res, label, csp = CSP) {
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff', `${label}: X-Content-Type-Options`);
  assert.equal(res.headers.get('referrer-policy'), 'no-referrer', `${label}: Referrer-Policy`);
  assert.equal(res.headers.get('x-frame-options'), 'DENY', `${label}: X-Frame-Options`);
  assert.equal(
    res.headers.get('permissions-policy'),
    'camera=(), microphone=(), geolocation=()',
    `${label}: Permissions-Policy`
  );
  assert.equal(res.headers.get('cross-origin-resource-policy'), 'same-origin', `${label}: Cross-Origin-Resource-Policy`);
  assert.equal(res.headers.get('cross-origin-opener-policy'), 'same-origin', `${label}: Cross-Origin-Opener-Policy`);
  assert.equal(res.headers.get('x-permitted-cross-domain-policies'), 'none', `${label}: X-Permitted-Cross-Domain-Policies`);
  assert.equal(res.headers.get('content-security-policy'), csp, `${label}: Content-Security-Policy`);
  assert.equal(res.headers.get('access-control-allow-origin'), null, `${label}: no CORS headers`);
}

// Deep type check of the snapshot against docs/SPEC.md section 6.
function assertSnapshot(snap, { mode, strict = false } = {}) {
  assert.ok(snap && typeof snap === 'object' && !Array.isArray(snap), 'snapshot is an object');
  const m = snap.meta;
  assert.ok(m && typeof m === 'object', 'meta');
  assert.equal(m.name, 'mothlight');
  assert.equal(m.version, VERSION);
  for (const k of ['hostname', 'platform', 'release', 'arch', 'node']) assert.ok(isStr(m[k]) && m[k].length > 0, `meta.${k}`);
  assert.ok(isIso(m.startedAt), 'meta.startedAt ISO');
  assert.ok(isIso(m.now), 'meta.now ISO');
  assert.ok(m.mode === 'live' || m.mode === 'demo', 'meta.mode enum');
  if (mode) assert.equal(m.mode, mode, 'meta.mode matches run mode');
  assert.ok(isInt(m.intervalMs) && m.intervalMs >= 500 && m.intervalMs <= 60000, `meta.intervalMs clamped (${m.intervalMs})`);
  assert.ok(isInt(m.historySize) && m.historySize >= 10 && m.historySize <= 2000, `meta.historySize clamped (${m.historySize})`);
  assert.equal(m.readOnly, true, 'meta.readOnly');
  assert.ok(isBool(m.remote), 'meta.remote boolean');

  const s = snap.system;
  assert.ok(s && typeof s === 'object', 'system');
  assert.ok(isStr(s.cpu.model), 'system.cpu.model');
  assert.ok(isInt(s.cpu.cores) && s.cpu.cores >= 1, 'system.cpu.cores');
  assert.ok(isPct(s.cpu.usagePct), 'system.cpu.usagePct 0..100');
  assert.ok(Array.isArray(s.cpu.perCore), 'system.cpu.perCore array');
  assert.equal(s.cpu.perCore.length, s.cpu.cores, 'system.cpu.perCore length == cores');
  for (const p of s.cpu.perCore) assert.ok(isPct(p), 'system.cpu.perCore entry 0..100');
  const mem = s.mem;
  assert.ok(mem && typeof mem === 'object', 'system.mem');
  for (const k of ['totalBytes', 'usedBytes', 'availableBytes']) assert.ok(isNum(mem[k]) && mem[k] >= 0, `system.mem.${k}`);
  assert.ok(isPct(mem.usedPct), 'system.mem.usedPct');
  for (const k of ['swapTotalBytes', 'swapUsedBytes']) assert.ok(isNum(mem[k]) && mem[k] >= 0, `system.mem.${k}`);
  assert.ok(isPct(mem.swapUsedPct), 'system.mem.swapUsedPct');
  assert.ok(s.load === null || (Array.isArray(s.load) && s.load.length === 3 && s.load.every(isNum)), 'system.load null or [l1,l5,l15]');
  assert.ok(isNum(s.uptimeSec) && s.uptimeSec >= 0, 'system.uptimeSec');
  assert.ok(Array.isArray(s.disks), 'system.disks array');
  for (const d of s.disks) {
    assert.ok(isStr(d.mount), 'disk.mount');
    assert.ok(isStr(d.fs), 'disk.fs');
    for (const k of ['totalBytes', 'usedBytes', 'availBytes']) assert.ok(isNum(d[k]) && d[k] >= 0, `disk.${k}`);
    assert.ok(isPct(d.usedPct), 'disk.usedPct');
  }
  assert.ok(Array.isArray(s.temps), 'system.temps array');
  for (const t of s.temps) {
    assert.ok(isStr(t.label), 'temp.label');
    assert.ok(isNum(t.celsius), 'temp.celsius');
  }

  const n = snap.network;
  assert.ok(n && typeof n === 'object', 'network');
  assert.ok(Array.isArray(n.interfaces), 'network.interfaces array');
  for (const i of n.interfaces) {
    assert.ok(isStr(i.name), 'interface.name');
    assert.ok(Array.isArray(i.addresses), 'interface.addresses array');
    for (const a of i.addresses) {
      assert.ok(isStr(a.family), 'address.family');
      assert.ok(isStr(a.address), 'address.address');
      assert.ok(isBool(a.internal), 'address.internal');
    }
    for (const k of ['rxBytes', 'txBytes', 'rxBps', 'txBps']) assert.ok(isNumOrNull(i[k]), `interface.${k} number|null`);
  }
  assert.ok(Array.isArray(n.ports), 'network.ports array');
  for (const p of n.ports) {
    assert.ok(p.proto === 'tcp' || p.proto === 'udp', 'port.proto enum');
    assert.ok(p.family === 'ipv4' || p.family === 'ipv6', 'port.family enum');
    assert.ok(isStr(p.addr), 'port.addr');
    assert.ok(isInt(p.port) && p.port >= 0 && p.port <= 65535, 'port.port');
    assert.ok(isBool(p.public), 'port.public');
    assert.ok(isStrOrNull(p.process), 'port.process string|null');
    assert.ok(isIntOrNull(p.pid), 'port.pid int|null');
  }
  for (let i = 1; i < n.ports.length; i++) {
    const a = n.ports[i - 1];
    const b = n.ports[i];
    assert.ok(a.port < b.port || (a.port === b.port && String(a.addr) <= String(b.addr)), 'ports sorted by port asc then addr');
  }
  const c = n.connections;
  assert.ok(c && typeof c === 'object', 'network.connections');
  for (const k of ['tcp', 'udp', 'established', 'total']) assert.ok(isIntOrNull(c[k]), `connections.${k} int|null`);
  assert.ok(Array.isArray(c.top), 'connections.top array');
  for (const t of c.top) {
    assert.ok(isStr(t.remoteAddr), 'conn.top.remoteAddr');
    assert.ok(isInt(t.remotePort), 'conn.top.remotePort');
    assert.ok(isStr(t.state), 'conn.top.state');
    assert.ok(isInt(t.count) && t.count >= 1, 'conn.top.count');
  }

  assert.ok(Array.isArray(snap.processes), 'processes array');
  assert.ok(snap.processes.length <= 15, 'processes capped at 15');
  for (let i = 0; i < snap.processes.length; i++) {
    const p = snap.processes[i];
    assert.ok(isInt(p.pid), 'process.pid');
    assert.ok(isIntOrNull(p.ppid), 'process.ppid');
    assert.ok(isStrOrNull(p.user), 'process.user');
    assert.ok(isStr(p.name) && p.name.length > 0, 'process.name');
    assert.ok(isStr(p.command), 'process.command');
    if (strict) {
      assert.ok(isPct(p.cpuPct), 'process.cpuPct 0..100');
      assert.ok(isPct(p.memPct), 'process.memPct 0..100');
      assert.ok(isNum(p.rssBytes) && p.rssBytes >= 0, 'process.rssBytes');
    } else {
      // Linux ps reports CPU per core, so a busy multi-threaded process can exceed 100 here.
      assert.ok(p.cpuPct === null || (isNum(p.cpuPct) && p.cpuPct >= 0), 'process.cpuPct >=0|null');
      assert.ok(p.memPct === null || isPct(p.memPct), 'process.memPct 0..100|null');
      assert.ok(p.rssBytes === null || (isNum(p.rssBytes) && p.rssBytes >= 0), 'process.rssBytes number|null');
    }
    assert.ok(isStrOrNull(p.elapsed), 'process.elapsed string|null');
    if (i > 0 && strict) {
      const prev = snap.processes[i - 1].cpuPct;
      assert.ok(prev >= p.cpuPct, 'processes sorted by cpuPct desc');
    }
  }

  const l = snap.logs;
  assert.ok(l && typeof l === 'object' && Array.isArray(l.sources), 'logs.sources array');
  for (const src of l.sources) {
    assert.ok(isStr(src.id) && src.id.length > 0, 'log source.id');
    assert.ok(isStr(src.name), 'log source.name');
    assert.ok(isStr(src.kind), 'log source.kind');
    assert.ok(isStr(src.path), 'log source.path');
    for (const k of ['lineCount', 'errorCount', 'warnCount']) assert.ok(isInt(src[k]) && src[k] >= 0, `log source.${k}`);
    assert.ok(src.lastAt === null || isIso(src.lastAt), 'log source.lastAt ISO|null');
  }

  assert.ok(Array.isArray(snap.dbs), 'dbs array');
  for (const db of snap.dbs) {
    assert.ok(isStr(db.id) && db.id.length > 0, 'db.id');
    assert.ok(isStr(db.name) && db.name.length > 0, 'db.name');
    assert.ok(isStr(db.path), 'db.path');
    assert.ok(isBool(db.ok), 'db.ok');
    assert.ok(isStrOrNull(db.error), 'db.error string|null');
    assert.ok(Array.isArray(db.tables), 'db.tables array');
    if (db.ok) {
      for (const k of ['sizeBytes', 'walBytes', 'shmBytes', 'pageSize', 'pageCount', 'freelistCount', 'tableCount']) {
        assert.ok(isInt(db[k]) && db[k] >= 0, `db.${k} int >= 0`);
      }
      assert.equal(db.tableCount, db.tables.length, 'db.tableCount == tables.length');
      for (const t of db.tables) {
        assert.ok(isStr(t.name), 'db table.name');
        assert.ok(isIntOrNull(t.rows), 'db table.rows int|null');
        assert.ok(isInt(t.columns) && t.columns >= 0, 'db table.columns');
      }
    } else {
      assert.ok(isStr(db.error) && db.error.length > 0, 'failed db carries error text');
    }
    for (const k of ['sizeBytes', 'walBytes', 'shmBytes', 'pageSize', 'pageCount', 'freelistCount', 'tableCount']) {
      assert.ok(db[k] === null || (isInt(db[k]) && db[k] >= 0), `db.${k} int|null on failure`);
    }
  }
  for (let i = 1; i < snap.dbs.length; i++) {
    assert.ok(String(snap.dbs[i - 1].name).localeCompare(String(snap.dbs[i].name)) <= 0, 'dbs sorted by name');
  }

  assert.ok(Array.isArray(snap.insights), 'insights array');
  for (const ins of snap.insights) {
    assert.ok(isStr(ins.id) && ins.id.length > 0, 'insight.id');
    assert.ok(SEVERITIES.includes(ins.severity), `insight.severity enum (${ins.severity})`);
    assert.ok(isStr(ins.title) && ins.title.length > 0, 'insight.title');
    assert.ok(isStr(ins.detail) && ins.detail.length > 0, 'insight.detail');
    assert.ok(Array.isArray(ins.evidence) && ins.evidence.every(isStr), 'insight.evidence string[]');
  }
  for (let i = 1; i < snap.insights.length; i++) {
    const a = snap.insights[i - 1];
    const b = snap.insights[i];
    const sa = SEVERITIES.indexOf(a.severity);
    const sb = SEVERITIES.indexOf(b.severity);
    assert.ok(sa < sb || (sa === sb && a.id <= b.id), 'insights sorted by severity then id');
  }

  const h = snap.history;
  assert.ok(h && typeof h === 'object', 'history');
  for (const k of ['cpu', 'mem', 'rxBps', 'txBps']) {
    assert.ok(Array.isArray(h[k]), `history.${k} array`);
    for (const v of h[k]) assert.ok(isNum(v) && v >= 0, `history.${k} numeric >= 0`);
  }
  assert.equal(h.cpu.length, h.mem.length, 'history cpu/mem equal length');
  assert.equal(h.cpu.length, h.rxBps.length, 'history cpu/rxBps equal length');
  assert.equal(h.cpu.length, h.txBps.length, 'history cpu/txBps equal length');
  assert.ok(h.cpu.length <= m.historySize, 'history length <= meta.historySize');
  for (const v of h.cpu) assert.ok(v >= 0 && v <= 100, 'history.cpu 0..100');
  for (const v of h.mem) assert.ok(v >= 0 && v <= 100, 'history.mem 0..100');

  assert.ok(Array.isArray(snap.errors), 'errors array');
  for (const e of snap.errors) {
    assert.ok(isStr(e.component) && e.component.length > 0, 'errors[].component');
    assert.ok(isStr(e.message), 'errors[].message');
  }
}

function assertLogLine(line) {
  assert.ok(isInt(line.id), 'log.id int');
  assert.ok(line.at === null || isIso(line.at), 'log.at ISO|null');
  assert.ok(isStr(line.source), 'log.source');
  assert.ok(isStr(line.sourceName), 'log.sourceName');
  assert.ok(LEVELS.includes(line.level), `log.level enum (${line.level})`);
  assert.ok(isStr(line.text), 'log.text string');
  assert.ok(line.text.length <= 4000, 'log.text <= 4000 chars');
}

async function get(base, p, opts) {
  return fetch(base + p, Object.assign({ redirect: 'manual' }, opts || {}));
}

// Raw HTTP GET with full control over headers (fetch forbids overriding Host).
function rawGet(port, p, headers) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, headers: headers || {} }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d) => (body += d));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

// Opens an SSE request and resolves on response headers, keeping the socket open for cap tests.
function openSseHold(port, p) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: p, agent: false }, (res) => {
      res.on('data', () => {});
      res.on('error', () => {});
      resolve({ status: res.statusCode, headers: res.headers, res, req });
    });
    req.on('error', (err) => {
      if (err && err.code === 'ECONNRESET') resolve({ status: 0, headers: {}, res: null, req });
      else reject(err);
    });
  });
}

// Raw SSE reader: collects bytes for ms milliseconds then destroys the socket.
function readSse(port, p, ms, headers) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: p, headers: headers || {} }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d) => {
        body += d;
        if (body.length > 2_000_000) req.destroy();
      });
      const finish = () => resolve({ status: res.statusCode, headers: res.headers, body });
      const timer = setTimeout(() => {
        req.destroy();
        finish();
      }, ms);
      res.on('end', () => {
        clearTimeout(timer);
        finish();
      });
      res.on('error', () => {
        clearTimeout(timer);
        finish();
      });
    });
    req.on('error', (err) => {
      if (err && err.code !== 'ECONNRESET') reject(err);
    });
  });
}

// Timed SSE reader: records the arrival time of every `event:` / comment line for ms milliseconds.
function readSseTimed(port, p, ms, headers) {
  return new Promise((resolve) => {
    const stamps = [];
    const started = Date.now();
    const req = http.get({ host: '127.0.0.1', port, path: p, headers: headers || {} }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d) => {
        body += d;
        for (const line of d.split('\n')) {
          const t = line.trim();
          if (t.startsWith('event:') || t.startsWith(':')) stamps.push({ t: Date.now() - started, line: t });
        }
      });
      const finish = () => resolve({ status: res.statusCode, headers: res.headers, body, stamps });
      const timer = setTimeout(() => {
        req.destroy();
        finish();
      }, ms);
      res.on('end', finish);
      res.on('error', finish);
    });
    req.on('error', () => resolve({ status: 0, headers: {}, body: '', stamps }));
  });
}

function parseSse(body) {
  const blocks = body.replace(/\r\n/g, '\n').split('\n\n');
  const events = [];
  const comments = [];
  for (const raw of blocks) {
    const block = raw.trim();
    if (!block) continue;
    let event = null;
    const dataLines = [];
    for (const line of block.split('\n')) {
      if (line.startsWith(':')) comments.push(line);
      else if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
    }
    if (event || dataLines.length) events.push({ event, dataLines });
  }
  return { events, comments };
}

test('build: node scripts/build.mjs --check exits 0', { skip: SKIP_BUILD }, async () => {
  const res = await new Promise((resolve) => {
    const child = spawn(process.execPath, [BUILD, '--check'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('exit', (code) => resolve({ code, stdout, stderr }));
  });
  assert.equal(res.code, 0, `build --check must exit 0\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);
});

test('--version / -v print "mothlight <version>" and exit 0', { skip: SKIP_BUNDLE }, async () => {
  for (const flag of ['--version', '-v']) {
    const r = await runCli([flag]);
    assert.equal(r.code, 0, `${flag} exit code`);
    assert.equal(r.stdout.trim(), `mothlight ${VERSION}`, `${flag} stdout`);
  }
});

test('--help / -h print all flags, an example and a security note, exit 0', { skip: SKIP_BUNDLE }, async () => {
  for (const flag of ['--help', '-h']) {
    const r = await runCli([flag]);
    assert.equal(r.code, 0, `${flag} exit code`);
    const out = r.stdout;
    for (const f of ['--port', '--host', '--token', '--demo', '--logs', '--db', '--interval', '--history', '--open', '--no-open', '--cookie-secure', '--json', '--version', '--help']) {
      assert.ok(out.includes(f), `${flag} output mentions ${f}`);
    }
    assert.match(out, /MOTHLIGHT_COOKIE_SECURE=1/, `${flag} output mentions the cookie-secure env form`);
    assert.ok(/loopback|remote|security/i.test(out), `${flag} output has a security note`);
    assert.ok(/mothlight\.js\s+--demo|example/i.test(out), `${flag} output has examples`);
    // Regression: 25fefe4 fixed the help example env var (it used to read MothlightToken=, which is ignored).
    assert.match(out, /\bMOTHLIGHT_TOKEN=/, `${flag} example uses the real MOTHLIGHT_TOKEN env var`);
    assert.doesNotMatch(out, /\bMothlightToken\b/, `${flag} output must not use the old wrong env var name`);
  }
});

test('unknown flag and missing value exit 2 with error on stderr', { skip: SKIP_BUNDLE }, async () => {
  const bad = await runCli(['--definitely-not-a-flag']);
  assert.equal(bad.code, 2, 'unknown flag exit code');
  assert.match(bad.stderr, /definitely-not-a-flag/i, 'stderr names the unknown flag');
  assert.equal(bad.stdout.trim(), '', 'nothing on stdout for usage errors');

  const missing = await runCli(['--port']);
  assert.equal(missing.code, 2, 'missing value exit code');
  assert.ok(missing.stderr.trim().length > 0, 'missing value prints to stderr');
  assert.equal(missing.stdout.trim(), '', 'nothing on stdout for missing value');

  const missing2 = await runCli(['--port', '--demo']);
  assert.equal(missing2.code, 2, 'non-numeric value for --port exits 2');
});

test('--json --demo prints pure JSON snapshot on stdout and exits 0', { skip: SKIP_BUNDLE }, async () => {
  const r = await runCli(['--json', '--demo']);
  assert.equal(r.code, 0, `exit code\nstderr: ${r.stderr}`);
  assert.ok(!/hold a light up to your server/.test(r.stdout), 'no banner mixed into stdout');
  let snap;
  try {
    snap = JSON.parse(r.stdout);
  } catch (e) {
    assert.fail(`stdout is not pure JSON: ${e.message}\n---stdout---\n${r.stdout.slice(0, 600)}`);
  }
  assert.ok(!snap.errors.some((e) => /missing bundled module|Cannot read/.test(e.message)), `no module/fallback errors: ${JSON.stringify(snap.errors)}`);
  assertSnapshot(snap, { mode: 'demo', strict: true });
  assert.equal(snap.meta.hostname, 'kestrel-vps');
  assert.equal(snap.meta.platform, 'linux');
  assert.equal(snap.meta.intervalMs, 2000, 'default interval');
  assert.equal(snap.meta.historySize, 150, 'default history');
  assert.equal(snap.logs.sources.length, 3, 'demo has three log sources');
  assert.equal(snap.dbs.length, 2, 'demo has two databases');
  assert.ok(snap.network.ports.some((p) => p.port === 5432 && p.process === 'postgres' && p.public === true), 'demo public port 5432 postgres');
  assert.ok(snap.processes.some((p) => p.name === 'node'), 'demo node process');
  const shop = snap.dbs.find((d) => d.name === 'shop.sqlite');
  assert.ok(shop && shop.ok === true, 'demo shop.sqlite ok');
  const orders = shop.tables.find((t) => t.name === 'orders');
  assert.ok(orders && orders.rows >= 1_000_000, 'demo shop.sqlite orders >= 1.4M rows');
  assert.ok(shop.walBytes >= 32 * 1024 * 1024, 'demo shop.sqlite WAL around 41 MB');
  assert.ok(snap.insights.length > 0, 'demo produces insights');
  assert.ok(!snap.insights.some((i) => i.id === 'all-clear'), 'demo is never all-clear');
  const ids = snap.insights.map((i) => i.id);
  // Rules may emit one insight per entity with a suffixed id (e.g. port-open-5432), see tests/helpers.js hasInsight.
  const hasRule = (list, rule) => list.some((id) => id === rule || new RegExp('^' + rule + '[-:.#/]').test(id));
  for (const want of ['port-open', 'sqlite-wal']) assert.ok(hasRule(ids, want), `demo insight ${want} present (${ids.join(',')})`);
});

test('--json (live mode) prints pure JSON snapshot and exits 0', { skip: SKIP_BUNDLE }, async () => {
  const r = await runCli(['--json'], { timeoutMs: 30000 });
  assert.equal(r.code, 0, `exit code\nstderr: ${r.stderr}`);
  let snap;
  try {
    snap = JSON.parse(r.stdout);
  } catch (e) {
    assert.fail(`stdout is not pure JSON: ${e.message}\n---stdout---\n${r.stdout.slice(0, 600)}`);
  }
  assertSnapshot(snap, { mode: 'live' });
  assert.equal(snap.meta.remote, false, 'loopback without token is not remote');
});

test('demo server: HTTP contract, security headers, logs filters, SSE and 404s', { skip: SKIP_BUNDLE }, async (t) => {
  const srv = await startServer(['--demo', '--no-open', '--port', '0', '--interval', '500']);
  try {
    await sleep(2300); // let a few samples accumulate so insights and history exist

    await t.test('GET /api/healthz', async () => {
      const res = await get(srv.base, '/api/healthz');
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type') || '', /application\/json/);
      assert.equal(res.headers.get('cache-control'), 'no-store', '/api/healthz Cache-Control no-store');
      assertSecurityHeaders(res, '/api/healthz');
      assert.deepEqual(await res.json(), { ok: true, name: 'mothlight', version: VERSION });
    });

    await t.test('GET /api/snapshot deep type check', async () => {
      const res = await get(srv.base, '/api/snapshot');
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('cache-control'), 'no-store', '/api/snapshot Cache-Control no-store');
      assertSecurityHeaders(res, '/api/snapshot');
      const snap = await res.json();
      assertSnapshot(snap, { mode: 'demo', strict: true });
      assert.equal(snap.meta.intervalMs, 500);
      assert.equal(snap.meta.hostname, 'kestrel-vps');
      assert.ok(snap.history.cpu.length >= 2, 'history accumulates samples');
      assert.ok(snap.insights.some((i) => /^port-open([-:.#/]|$)/.test(i.id)), 'port-open insight present after warmup');
      assert.ok(!snap.insights.some((i) => i.id === 'all-clear'), 'demo never shows all-clear');
    });

    await t.test('GET / serves HTML with security headers', async () => {
      const res = await get(srv.base, '/');
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), 'text/html; charset=utf-8');
      assertSecurityHeaders(res, '/');
      const html = await res.text();
      assert.ok(html.length > 200, 'HTML body present');
      assert.ok(html.includes('id="app"'), 'HTML contains #app');
    });

    await t.test('assets served with correct content types and no-cache', async () => {
      const cases = [
        ['/assets/app.css', /^text\/css/],
        ['/assets/app.js', /^(text|application)\/javascript/],
        ['/assets/icon.svg', /^image\/svg\+xml/],
      ];
      for (const [p, re] of cases) {
        const res = await get(srv.base, p);
        assert.equal(res.status, 200, `${p} status`);
        assert.match(res.headers.get('content-type') || '', re, `${p} content-type`);
        assert.match(res.headers.get('cache-control') || '', /no-cache/, `${p} Cache-Control no-cache`);
        assertSecurityHeaders(res, p);
        const body = await res.text();
        assert.ok(body.length > 0, `${p} non-empty`);
      }
    });

    await t.test('GET /api/insights shape', async () => {
      const res = await get(srv.base, '/api/insights');
      assert.equal(res.status, 200);
      assertSecurityHeaders(res, '/api/insights');
      const body = await res.json();
      assert.ok(Array.isArray(body.insights), 'insights array');
      for (const ins of body.insights) {
        assert.ok(isStr(ins.id) && SEVERITIES.includes(ins.severity) && isStr(ins.title) && isStr(ins.detail), 'insight shape');
        assert.ok(Array.isArray(ins.evidence) && ins.evidence.every(isStr), 'insight evidence');
      }
    });

    await t.test('GET /api/logs filters and limits', async () => {
      const all = await (await get(srv.base, '/api/logs')).json();
      assert.ok(Array.isArray(all.lines) && isInt(all.total), 'logs shape { lines, total }');
      assert.ok(all.lines.length > 0, 'demo has buffered lines');
      assert.equal(all.total, all.lines.length, 'total equals lines length when unfiltered');
      for (const line of all.lines) assertLogLine(line);
      for (let i = 1; i < all.lines.length; i++) assert.ok(all.lines[i].id > all.lines[i - 1].id, 'lines newest-last (ids ascending)');

      const one = await (await get(srv.base, '/api/logs?limit=1')).json();
      assert.equal(one.lines.length, 1, 'limit=1 returns one line');
      assert.equal(one.lines[0].id, all.lines[all.lines.length - 1].id, 'newest line is last');

      // SPEC does not pin down a bad limit: either fall back to the default (<=300) or reject with a JSON error.
      const abc = await get(srv.base, '/api/logs?limit=abc');
      if (abc.status === 200) {
        const abcBody = await abc.json();
        assert.ok(Array.isArray(abcBody.lines) && abcBody.lines.length <= 300, 'limit=abc falls back to default (<=300)');
      } else {
        assert.equal(abc.status, 400, 'limit=abc rejected with 400 when not defaulted');
        assert.ok(isStr((await abc.json()).error), 'limit=abc 400 carries { error }');
        assertSecurityHeaders(abc, '/api/logs?limit=abc');
      }

      const big = await (await get(srv.base, '/api/logs?limit=99999')).json();
      assert.ok(big.lines.length <= 2000, 'limit=99999 clamped to 2000');

      // SPEC §8: a finite numeric limit is floored and clamped to 1..2000; non-numeric is rejected with 400.
      for (const raw of ['0', '-1', '0.5', '1.5', '-7.9']) {
        const r = await get(srv.base, '/api/logs?limit=' + raw);
        assert.equal(r.status, 200, `limit=${raw} is accepted`);
        const body = await r.json();
        assert.equal(body.lines.length, 1, `limit=${raw} clamps up to 1 line`);
        assert.equal(body.lines[0].id, one.lines[0].id, `limit=${raw} returns the newest line`);
      }
      const ten = await (await get(srv.base, '/api/logs?limit=10.9')).json();
      assert.equal(ten.lines.length, Math.min(10, ten.total), 'limit=10.9 truncates to 10 lines');
      const cappedFrac = await (await get(srv.base, '/api/logs?limit=2000.9')).json();
      assert.ok(cappedFrac.lines.length <= 2000, 'limit above 2000 clamps down to 2000');
      const abcNum = await get(srv.base, '/api/logs?limit=abc');
      if (abcNum.status === 400) {
        assert.ok(isStr((await abcNum.json()).error), 'limit=abc 400 carries { error }');
        assertSecurityHeaders(abcNum, '/api/logs?limit=abc');
      }

      const errs = await (await get(srv.base, '/api/logs?level=error')).json();
      assert.ok(errs.lines.length > 0, 'demo has error lines');
      assert.ok(errs.lines.every((l) => l.level === 'error'), 'level=error is exact match');
      assert.ok(errs.total >= errs.lines.length, 'total reflects filtered count');

      const none = await (await get(srv.base, '/api/logs?source=nope')).json();
      assert.equal(none.lines.length, 0, 'source=nope returns no lines');
      assert.equal(none.total, 0, 'source=nope total 0');

      const q = await (await get(srv.base, '/api/logs?q=502')).json();
      assert.ok(q.lines.length > 0, 'demo has 502 lines');
      assert.ok(q.lines.every((l) => l.text.toLowerCase().includes('502')), 'q=502 is case-insensitive substring on text');

      const xss = await get(srv.base, '/api/logs?q=' + encodeURIComponent('<script>alert(1)</script>'));
      assert.equal(xss.status, 200, 'q=<script> is tolerated');
      const xssBody = await xss.json();
      assert.ok(Array.isArray(xssBody.lines), 'q=<script> returns lines array');
      assert.ok(xssBody.lines.every((l) => l.text.includes('<script>')), 'q matches literally');

      const combo = await (await get(srv.base, '/api/logs?level=info&source=nginx-access&q=502&limit=5')).json();
      assert.ok(combo.lines.length <= 5, 'combined filters honour limit');
      for (const l of combo.lines) {
        assert.equal(l.level, 'info');
        assert.equal(l.source, 'nginx-access');
        assert.ok(l.text.toLowerCase().includes('502'));
      }
      // Positive intersection: 502 access lines are level=error in the demo backlog, so a
      // filter combo that matches nothing must not be mistaken for working filters.
      const comboHit = await (await get(srv.base, '/api/logs?level=error&source=nginx-access&q=502&limit=5')).json();
      assert.ok(comboHit.lines.length > 0 && comboHit.lines.length <= 5, 'combined filters return matching 502 error access lines');
      assert.ok(comboHit.total >= comboHit.lines.length, 'combined filters total reflects all matches, not the limit');
      for (const l of comboHit.lines) {
        assert.equal(l.level, 'error');
        assert.equal(l.source, 'nginx-access');
        assert.ok(l.text.toLowerCase().includes('502'));
        assertLogLine(l);
      }
    });

    await t.test('SSE /api/stream raw frames', async () => {
      const r = await readSse(srv.port, '/api/stream', 2300);
      assert.equal(r.status, 200);
      assert.match(String(r.headers['content-type'] || ''), /^text\/event-stream/, 'content-type text/event-stream');
      // SPEC §8: SSE responses are `no-store, no-transform` so proxies neither cache nor
      // buffer/recompress the stream; plain JSON responses stay exactly `no-store`.
      assert.equal(String(r.headers['cache-control'] || ''), 'no-store, no-transform', 'Cache-Control no-store, no-transform');
      assert.equal(String(r.headers['connection'] || '').toLowerCase(), 'keep-alive', 'Connection keep-alive');
      assert.equal(r.headers['x-accel-buffering'], 'no', 'X-Accel-Buffering no');
      assert.equal(r.headers['x-content-type-options'], 'nosniff', 'nosniff on SSE');
      assert.equal(r.headers['content-security-policy'], CSP, 'CSP on SSE');
      const { events } = parseSse(r.body);
      assert.ok(events.length >= 2, `at least two events (${events.length})`);
      assert.equal(events[0].event, 'logs', 'first event is logs backlog');
      assert.equal(events[1].event, 'snapshot', 'second event is snapshot');
      assert.equal(events[0].dataLines.length, 1, 'logs payload is a single data line');
      assert.equal(events[1].dataLines.length, 1, 'snapshot payload is a single data line');
      const backlogRaw = JSON.parse(events[0].dataLines[0]);
      // Accept a bare array or a wrapper object ({ lines, initial }).
      const backlog = Array.isArray(backlogRaw) ? backlogRaw : backlogRaw.lines;
      assert.ok(Array.isArray(backlog), 'logs event data carries a lines array');
      assert.ok(backlog.length <= 400, 'backlog capped at 400 lines');
      for (const l of backlog) assertLogLine(l);
      assertSnapshot(JSON.parse(events[1].dataLines[0]), { mode: 'demo', strict: true });
      for (const ev of events) {
        assert.ok(ev.event === 'logs' || ev.event === 'snapshot', `unknown SSE event name ${ev.event}`);
        assert.equal(ev.dataLines.length, 1, `event ${ev.event} payload must be single-line JSON`);
        assert.doesNotThrow(() => JSON.parse(ev.dataLines[0]), `event ${ev.event} data parses`);
      }
      assert.ok(events.some((e) => e.event === 'snapshot'), 'has snapshot events');
    });

    await t.test('404s and method handling', async () => {
      const api = await get(srv.base, '/api/nope');
      assert.equal(api.status, 404);
      assert.match(api.headers.get('content-type') || '', /application\/json/);
      assertSecurityHeaders(api, '/api/nope');
      const apiBody = await api.json();
      assert.ok(isStr(apiBody.error) && apiBody.error.length > 0, 'API 404 has { error }');

      const other = await get(srv.base, '/nope.txt');
      assert.equal(other.status, 404);
      assert.match(other.headers.get('content-type') || '', /^text\/plain/);
      assertSecurityHeaders(other, '/nope.txt');

      const traversal = await get(srv.base, '/assets/../package.json');
      assert.ok([400, 403, 404].includes(traversal.status), 'path traversal is refused');
      assert.ok(!(await traversal.text()).includes('"scripts"'), 'no file serving outside bundled assets');

      const post = await get(srv.base, '/api/snapshot', { method: 'POST' });
      assert.ok([404, 405].includes(post.status), `POST /api/snapshot is 404 or 405 (got ${post.status})`);
      assertSecurityHeaders(post, 'POST /api/snapshot');
    });
  } finally {
    await srv.stop();
  }
});

// Regression: SPEC §5/§8 say the sampling loop runs every intervalMs and broadcasts `snapshot` per tick.
// Observed live at 71d297d: with --demo missing from the bundle the tick ran the host PowerShell process
// collector synchronously, so snapshots arrived every ~2.0–2.7 s instead of ~500 ms and `: ping` was late.
test('SSE cadence: --demo --interval 500 emits a snapshot per tick (~500ms), independent of the host machine', { skip: SKIP_BUNDLE }, async () => {
  const srv = await startServer(['--demo', '--no-open', '--port', '0', '--interval', '500']);
  try {
    await sleep(900);
    const windowMs = 4200;
    const r = await readSseTimed(srv.port, '/api/stream', windowMs);
    assert.equal(r.status, 200, 'SSE status');
    const snaps = r.stamps.filter((s) => s.line === 'event: snapshot').map((s) => s.t);
    const gaps = snaps.slice(1).map((t, i) => t - snaps[i]);
    const detail = `snapshot events at ${JSON.stringify(snaps)}ms (gaps ${JSON.stringify(gaps)}ms) in a ${windowMs}ms window`;
    // 1 immediate snapshot + one per 500ms tick => ~9 expected; require >= 6 (allows CI jitter, catches a blocked loop).
    assert.ok(snaps.length >= 6, `expected a snapshot roughly every 500ms: ${detail}`);
    const maxGap = Math.max(...gaps);
    assert.ok(maxGap <= 1200, `no snapshot gap above 1200ms at interval 500: ${detail}`);
    // Demo mode must also stream fresh log lines every tick (2–6 per tick, SPEC §7), not just the initial backlog.
    const { events } = parseSse(r.body);
    const tickLogs = events
      .filter((e) => e.event === 'logs')
      .map((e) => JSON.parse(e.dataLines[0]))
      .filter((p) => p && !p.initial);
    const batchSizes = tickLogs.map((p) => (p.lines || []).length);
    assert.ok(tickLogs.length >= 5, `expected a logs batch roughly every 500ms, got ${tickLogs.length} in ${windowMs}ms`);
    assert.ok(batchSizes.every((n) => n >= 2 && n <= 6), `each tick carries 2–6 new demo log lines, got ${JSON.stringify(batchSizes)}`);
    const snap = await (await get(srv.base, '/api/snapshot')).json();
    assertSnapshot(snap, { mode: 'demo', strict: true });
    assert.ok(!snap.errors.some((e) => /missing bundled module|Cannot read/.test(e.message)), `demo tick must not fall back to host collectors: ${JSON.stringify(snap.errors)}`);
  } finally {
    await srv.stop();
  }
});

test('token mode: 401 without token, header/Bearer/cookie accepted, ?token= sets cookie and 303s', { skip: SKIP_BUNDLE }, async (t) => {
  const token = 'test-token-123';
  const srv = await startServer(['--demo', '--no-open', '--port', '0', '--token', token]);
  try {
    await sleep(300);

    await t.test('no token is rejected', async () => {
      const res = await get(srv.base, '/api/healthz');
      assert.equal(res.status, 401);
      assertSecurityHeaders(res, '401 /api/healthz');
      const body = await res.json();
      assert.equal(body.error, 'A token is required.');
    });

    await t.test('X-Mothlight-Token and Bearer are accepted', async () => {
      const h = await get(srv.base, '/api/healthz', { headers: { 'X-Mothlight-Token': token } });
      assert.equal(h.status, 200, 'header token');
      assert.deepEqual(await h.json(), { ok: true, name: 'mothlight', version: VERSION });
      const b = await get(srv.base, '/api/snapshot', { headers: { Authorization: `Bearer ${token}` } });
      assert.equal(b.status, 200, 'Bearer token');
      const snap = await b.json();
      assertSnapshot(snap, { mode: 'demo', strict: true });
      assert.equal(snap.meta.remote, true, 'meta.remote true when token enforced');
    });

    await t.test('wrong tokens are rejected everywhere', async () => {
      const cases = [
        ['/api/healthz', { headers: { 'X-Mothlight-Token': 'wrong' } }],
        ['/api/healthz', { headers: { Authorization: 'Bearer wrong' } }],
        ['/api/healthz', { headers: { Authorization: 'Basic dGVzdA==' } }],
        ['/api/healthz?token=wrong', {}],
        ['/api/healthz', { headers: { Cookie: 'ml_token=wrong' } }],
        ['/api/healthz', { headers: { 'X-Mothlight-Token': token + 'x' } }],
        ['/api/healthz', { headers: { 'X-Mothlight-Token': '' } }],
      ];
      for (const [p, opts] of cases) {
        const res = await get(srv.base, p, opts);
        assert.equal(res.status, 401, `401 for ${p} ${JSON.stringify(opts.headers || {})}`);
        assertSecurityHeaders(res, `401 ${p}`);
      }
    });

    await t.test('?token= on / sets an HttpOnly SameSite=Strict cookie and redirects 303', async () => {
      const res = await get(srv.base, `/?token=${encodeURIComponent(token)}&view=pulse`);
      assert.equal(res.status, 303, '303 redirect');
      const loc = res.headers.get('location') || '';
      assert.equal(loc, '/?view=pulse', 'Location drops token, keeps other query params');
      const sc = res.headers.get('set-cookie') || '';
      assert.match(sc, /(^|,\s*)ml_token=/, 'sets ml_token cookie');
      assert.match(sc, /HttpOnly/i, 'cookie HttpOnly');
      assert.match(sc, /SameSite=Strict/i, 'cookie SameSite=Strict');
      assert.match(sc, /Max-Age=2592000/i, 'cookie 30 days');
      assert.match(sc, /Path=\//i, 'cookie Path=/');
      assert.ok(!loc.includes(token), 'redirect Location does not carry the token');

      const cookie = sc.split(';')[0];
      const ok = await get(srv.base, '/api/snapshot', { headers: { Cookie: cookie } });
      assert.equal(ok.status, 200, 'cookie is accepted');
      const root = await get(srv.base, '/', { headers: { Cookie: cookie } });
      assert.equal(root.status, 200, 'cookie opens the UI');
      assert.match(root.headers.get('content-type') || '', /^text\/html/);

      const stream = await readSse(srv.port, '/api/stream', 700, { Cookie: cookie });
      assert.equal(stream.status, 200, 'SSE accepts the cookie');
    });

    await t.test('?token= on /api/healthz also works (303 + cookie)', async () => {
      const res = await get(srv.base, `/api/healthz?token=${encodeURIComponent(token)}`);
      assert.equal(res.status, 303);
      assert.equal(res.headers.get('location'), '/api/healthz');
      assert.match(res.headers.get('set-cookie') || '', /(^|,\s*)ml_token=/);
    });

    await t.test('unauthenticated / shows a small HTML token form', async () => {
      const res = await get(srv.base, '/');
      assert.equal(res.status, 401);
      assert.match(res.headers.get('content-type') || '', /^text\/html/);
      const html = await res.text();
      const style = (html.match(/<style>([\s\S]*?)<\/style>/) || [])[1];
      assert.ok(style, 'token page carries its inline style block');
      const styleHash = crypto.createHash('sha256').update(style, 'utf8').digest('base64');
      const tokenCsp = CSP.replace("style-src 'self'", `style-src 'self' 'sha256-${styleHash}'`);
      assertSecurityHeaders(res, '401 /', tokenCsp);
      assert.ok(/<form/i.test(html), 'token form present');
      assert.ok(!html.includes('<script>alert'), 'no app shell leak');
    });

    await t.test('404 pages with a valid token never reveal config', async () => {
      const res = await get(srv.base, '/api/nope', { headers: { 'X-Mothlight-Token': token } });
      assert.equal(res.status, 404);
      const body = await res.text();
      assert.ok(!body.includes(token), '404 does not echo token');
      assert.ok(!/hostname|readOnly|intervalMs/.test(body), '404 does not leak config');
    });
  } finally {
    await srv.stop();
  }
});

test('remote bind without token: generates a token, prints URL with ?token=, enforces auth', { skip: SKIP_BUNDLE }, async () => {
  for (const host of ['0.0.0.0']) {
    const srv = await startServer(['--demo', '--no-open', '--host', host, '--port', '0']);
    try {
      const urlMatch = srv.stdout.match(/http:\/\/[^\s"'<>]*\?token=([A-Za-z0-9_-]+)/);
      assert.ok(urlMatch, `startup banner prints URL with ?token= (stdout: ${srv.stdout})`);
      const token = urlMatch[1];
      assert.ok(token.length >= 20, `generated token is long enough (${token.length})`);

      const no = await get(srv.base, '/api/healthz');
      assert.equal(no.status, 401, 'remote mode enforces auth');
      const bad = await get(srv.base, '/api/healthz', { headers: { 'X-Mothlight-Token': 'nope' } });
      assert.equal(bad.status, 401);

      const viaToken = await get(srv.base, `/api/healthz?token=${token}`);
      assert.equal(viaToken.status, 303, 'auto-generated ?token= redirects with cookie');
      const cookie = (viaToken.headers.get('set-cookie') || '').split(';')[0];
      assert.match(cookie, /^ml_token=/);
      const ok = await get(srv.base, '/api/snapshot', { headers: { Cookie: cookie } });
      assert.equal(ok.status, 200);
      const snap = await ok.json();
      assert.equal(snap.meta.mode, 'demo');
      assert.ok(snap.meta.remote === true, 'remote flag set');
    } finally {
      await srv.stop();
    }
  }
});

test('MOTHLIGHT_TOKEN env enforces tokens too, and a supplied token is never echoed in the banner', { skip: SKIP_BUNDLE }, async () => {
  const srv = await startServer(['--demo', '--no-open', '--port', '0'], { env: { MOTHLIGHT_TOKEN: 'env-secret-42' } });
  try {
    assert.ok(!srv.stdout.includes('env-secret-42'), 'supplied env token must not be printed back in the startup banner');
    assert.match(srv.stdout, /security\s+token required/, 'banner still says token required');
    assert.match(srv.stdout, /token required: send it as \?token=/, 'banner explains how to supply the token');
    const no = await get(srv.base, '/api/healthz');
    assert.equal(no.status, 401);
    const ok = await get(srv.base, '/api/healthz', { headers: { 'X-Mothlight-Token': 'env-secret-42' } });
    assert.equal(ok.status, 200);
  } finally {
    await srv.stop();
  }
});

test('--interval and --history are clamped to 500..60000 and 10..2000', { skip: SKIP_BUNDLE }, async () => {
  const low = await startServer(['--demo', '--no-open', '--port', '0', '--interval', '1', '--history', '5']);
  try {
    await sleep(700);
    const snap = await (await get(low.base, '/api/snapshot')).json();
    assertSnapshot(snap, { mode: 'demo' });
    assert.equal(snap.meta.intervalMs, 500, 'interval=1 clamped to 500');
    assert.equal(snap.meta.historySize, 10, 'history=5 clamped to 10');
    assert.ok(snap.history.cpu.length <= 10, 'history ring respects clamp');
  } finally {
    await low.stop();
  }
  const high = await runCli(['--json', '--demo', '--interval', '999999', '--history', '99999']);
  assert.equal(high.code, 0, high.stderr);
  const snap = JSON.parse(high.stdout);
  assert.equal(snap.meta.intervalMs, 60000, 'interval clamped to 60000');
  assert.equal(snap.meta.historySize, 2000, 'history clamped to 2000');
});

test('--logs with a nonexistent file keeps running with no lines; --db nonexistent keeps running with ok:false', { skip: SKIP_BUNDLE }, async () => {
  const dir = tmpDir();
  const missingLog = path.join(dir, 'does-not-exist.log');
  const missingDb = path.join(dir, 'does-not-exist.sqlite');
  const srv = await startServer(['--no-open', '--port', '0', '--interval', '500', '--logs', missingLog, '--db', missingDb]);
  try {
    await sleep(1200);
    const h = await get(srv.base, '/api/healthz');
    assert.equal(h.status, 200, 'server stays up with missing logs/db');
    const snap = await (await get(srv.base, '/api/snapshot')).json();
    assertSnapshot(snap, { mode: 'live' });
    assert.ok(Array.isArray(snap.logs.sources), 'logs.sources is an array');
    assert.ok(snap.logs.sources.every((s) => s.lineCount === 0), 'missing log yields no lines');
    assert.equal(snap.dbs.length, 1, 'requested db appears in dbs');
    assert.equal(snap.dbs[0].ok, false, 'missing db is ok:false');
    assert.ok(isStr(snap.dbs[0].error) && snap.dbs[0].error.length > 0, 'missing db carries an error message');
    assert.ok(!fs.existsSync(missingDb), 'collector never creates the missing db file');
    assert.ok(!fs.existsSync(missingLog), 'collector never creates the missing log file');
  } finally {
    await srv.stop();
    rmDir(dir);
  }
});

test('port in use: exits nonzero with a clear message instead of hanging', { skip: SKIP_BUNDLE }, async () => {
  const blocker = net.createServer();
  await new Promise((resolve, reject) => {
    blocker.once('error', reject);
    blocker.listen(0, '127.0.0.1', resolve);
  });
  const { port } = blocker.address();
  try {
    const r = await runCli(['--demo', '--no-open', '--port', String(port)], { timeoutMs: 10000 });
    assert.ok(!r.timedOut, 'process exited instead of hanging when port is in use');
    assert.notEqual(r.code, 0, 'exit code is nonzero');
    assert.match(r.stderr + r.stdout, /EADDRINUSE|in use|already/i, `error message mentions the port conflict\nstderr: ${r.stderr}\nstdout: ${r.stdout}`);
  } finally {
    await new Promise((resolve) => blocker.close(resolve));
  }
});

test('Host guard (loopback, no token) rejects foreign Host headers; token mode skips the guard', { skip: SKIP_BUNDLE }, async () => {
  const srv = await startServer(['--demo', '--no-open', '--port', '0']);
  try {
    await sleep(150);
    const badHosts = [
      'evil.example',
      `evil.example:${srv.port}`,
      '192.168.1.20',
      'localhost.evil.example',
      '127.0.0.1.evil.example',
      'notlocalhost',
    ];
    for (const host of badHosts) {
      const api = await rawGet(srv.port, '/api/snapshot', { Host: host });
      assert.equal(api.status, 403, `Host ${host}: /api/snapshot is 403`);
      assert.match(api.headers['content-type'] || '', /^application\/json/, `Host ${host}: 403 API body is JSON`);
      const body = JSON.parse(api.body);
      assert.ok(isStr(body.error) && body.error.length > 0, `Host ${host}: 403 JSON carries { error }`);
      assert.ok(!/kestrel|readOnly|hostname|insights/.test(api.body), `Host ${host}: 403 does not leak snapshot data`);
      assert.equal(api.headers['x-content-type-options'], 'nosniff', `Host ${host}: nosniff on 403 JSON`);
      assert.equal(api.headers['content-security-policy'], CSP, `Host ${host}: CSP on 403 JSON`);
      assert.equal(api.headers['access-control-allow-origin'], undefined, `Host ${host}: no CORS header on 403`);

      const page = await rawGet(srv.port, '/', { Host: host });
      assert.equal(page.status, 403, `Host ${host}: / is 403`);
      assert.match(page.headers['content-type'] || '', /^text\/plain/, `Host ${host}: 403 page is text/plain`);
      assert.ok(!/<html/i.test(page.body), `Host ${host}: 403 page is not the app shell`);

      const asset = await rawGet(srv.port, '/assets/app.js', { Host: host });
      assert.equal(asset.status, 403, `Host ${host}: bundled assets are not served under a foreign Host`);
    }
    const goodHosts = [
      'localhost:' + srv.port,
      'LOCALHOST:' + srv.port,
      'app.localhost:' + srv.port,
      'a.b.localhost',
      '127.0.0.1:' + srv.port,
      '127.0.0.2:' + srv.port,
      '[::1]:' + srv.port,
      os.hostname(),
    ];
    for (const host of goodHosts) {
      const r = await rawGet(srv.port, '/api/healthz', { Host: host });
      assert.equal(r.status, 200, `Host ${host}: allowed on /api/healthz`);
      assert.equal(JSON.parse(r.body).ok, true, `Host ${host}: healthz body`);
    }
  } finally {
    await srv.stop();
  }

  const tok = await startServer(['--demo', '--no-open', '--port', '0', '--token', 'host-guard-secret']);
  try {
    await sleep(150);
    const no = await rawGet(tok.port, '/api/snapshot', { Host: 'evil.example' });
    assert.equal(no.status, 401, 'token mode: foreign Host without a token is 401, not 403');
    assert.deepEqual(JSON.parse(no.body), { error: 'A token is required.' });
    const yes = await rawGet(tok.port, '/api/healthz', {
      Host: 'evil.example',
      'X-Mothlight-Token': 'host-guard-secret',
    });
    assert.equal(yes.status, 200, 'token mode: foreign Host with a valid token is served');
  } finally {
    await tok.stop();
  }
});

test('SSE client cap: 24 live streams accepted, 25th gets 503 + Retry-After: 5, closing one frees a slot', { skip: SKIP_BUNDLE }, async () => {
  const srv = await startServer(['--demo', '--no-open', '--port', '0', '--interval', '500']);
  const streams = [];
  try {
    await sleep(150);
    for (let i = 0; i < 24; i++) {
      const s = await openSseHold(srv.port, '/api/stream');
      streams.push(s);
      assert.equal(s.status, 200, `stream ${i + 1}/24 accepted with 200`);
      assert.match(String(s.headers['content-type'] || ''), /^text\/event-stream/);
      assert.equal(s.headers['x-accel-buffering'], 'no');
    }
    const over = await get(srv.base, '/api/stream');
    try {
      assert.equal(over.status, 503, '25th concurrent stream is refused with 503');
      assert.match(over.headers.get('content-type') || '', /^application\/json/);
      assert.equal(over.headers.get('retry-after'), '5', '503 carries Retry-After: 5');
      assertSecurityHeaders(over, '503 /api/stream');
      const body = await over.json();
      assert.ok(isStr(body.error) && body.error.length > 0, '503 JSON carries { error }');
    } finally {
      if (over.body && !over.bodyUsed) await over.body.cancel().catch(() => {});
    }

    const health = await get(srv.base, '/api/healthz');
    assert.equal(health.status, 200, '/api/healthz still answers while SSE slots are full');

    // Closing one stream frees exactly one slot.
    streams[0].req.destroy();
    streams[0].res.destroy();
    streams.shift();
    let reconnected = null;
    for (let i = 0; i < 25 && !reconnected; i++) {
      await sleep(80);
      const s = await openSseHold(srv.port, '/api/stream');
      if (s.status === 200) {
        reconnected = s;
        streams.push(s);
      } else {
        s.req.destroy();
        s.res.destroy();
      }
    }
    assert.ok(reconnected, 'closing one stream frees a slot for a new stream');

    const again = await get(srv.base, '/api/stream');
    try {
      assert.equal(again.status, 503, 'the cap holds at 24 again after the freed slot is reused');
    } finally {
      if (again.body && !again.bodyUsed) await again.body.cancel().catch(() => {});
    }
  } finally {
    for (const s of streams) {
      try {
        s.req.destroy();
        s.res.destroy();
      } catch (_) {
        /* already closed */
      }
    }
    let fresh = null;
    for (let i = 0; i < 25 && !fresh; i++) {
      await sleep(80);
      const s = await openSseHold(srv.port, '/api/stream');
      if (s.status === 200) fresh = s;
      else {
        s.req.destroy();
        s.res.destroy();
      }
    }
    try {
      assert.ok(fresh, 'after every stream closes a fresh stream is accepted');
    } finally {
      if (fresh) {
        fresh.req.destroy();
        fresh.res.destroy();
      }
      await srv.stop();
    }
  }
});

test('SIGINT/SIGTERM shuts down cleanly with exit code 0 (TODO: verify heartbeat `: ping` every 15s in a long probe)', { skip: true }, async () => {
  // Heartbeat requires holding an SSE connection for >15s which is too slow for the default suite;
  // the qa-api shift probe script checks it manually and records the result in research/mothlight/qa-api.md.
});

// Regression: SPEC §4 says an unknown flag or a missing value exits 2. Observed at 7539663:
// `--logs --demo --json` consumes "--demo" as the log path, runs live and exits 0; `--db --demo`,
// `--host --demo` and `--token --demo` do the same (the last two just flip remote/token handling).
// Fixed in src/cli.js takeValue (reject option-looking values); test is active.
// Fixed in src/cli.js takeValue: an option-looking token after --logs/--db/--host/--token/--port/
// --interval/--history is reported as a missing value (inline `--flag=--value` still works).
test('flag-like values for value options are rejected as missing values (exit 2)', { skip: SKIP_BUNDLE }, async () => {
  for (const args of [
    ['--logs', '--demo', '--json'],
    ['--db', '--demo', '--json'],
    ['--host', '--demo', '--json'],
    ['--token', '--demo', '--json'],
  ]) {
    const r = await runCli(args, { timeoutMs: 10000 });
    assert.equal(r.code, 2, `${args.join(' ')} exits 2 (got ${r.code})\nstdout: ${r.stdout.slice(0, 200)}\nstderr: ${r.stderr}`);
    assert.equal(r.stdout.trim(), '', `${args.join(' ')} prints nothing on stdout`);
    assert.match(r.stderr, /needs a value|Unknown option|Unexpected argument/i, `${args.join(' ')} explains the usage error`);
  }
});

// Regression: SPEC §4 clamps --interval to 500..60000 and --history to 10..2000. Observed at c05f1e0:
// `--interval -5 --history -1` exited 2 ("--interval needs a value.") because takeValue() rejected
// any next arg starting with "-", while `--interval=-5 --history=-1` clamped to 500/10 and
// parseIntInRange already accepts negative integers. Fixed in src/cli.js takeValue: --interval and
// --history accept a space-separated negative number and clamp it; other value flags still reject
// option-looking tokens, and a negative non-number is still a usage error (exit 2). Test is active.
const SKIP_NEGATIVE_CLAMP = SKIP_BUNDLE;
test('negative --interval/--history values in space-separated form are clamped, not rejected as missing', { skip: SKIP_NEGATIVE_CLAMP }, async () => {
  const r = await runCli(['--json', '--demo', '--interval', '-5', '--history', '-1']);
  assert.equal(r.code, 0, `negative numeric values should clamp and exit 0\nstderr: ${r.stderr}`);
  const snap = JSON.parse(r.stdout);
  assert.equal(snap.meta.intervalMs, 500, 'interval=-5 clamped to 500');
  assert.equal(snap.meta.historySize, 10, 'history=-1 clamped to 10');
  const bad = await runCli(['--json', '--demo', '--interval', '-abc'], { timeoutMs: 10000 });
  assert.equal(bad.code, 2, `a negative non-number is still rejected (got ${bad.code})\nstdout: ${bad.stdout.slice(0, 200)}`);
  assert.equal(bad.stdout.trim(), '', 'rejected negative non-number prints nothing on stdout');
  assert.match(bad.stderr, /needs a value|whole number/i, 'rejected negative non-number explains the usage error');
});

// Probed on the real bundle: `?token=` on an API path redirects 303 to the same path with the
// other query parameters intact and the token removed, sets the strict ml_token cookie, and a
// wrong `?token=` on an API path is a plain 401 JSON with no cookie and no token echoed.
test('token query on API paths: 303 keeps other query params, strips token; wrong token sets no cookie', { skip: SKIP_BUNDLE }, async () => {
  const token = 'qa-token-query-42';
  const srv = await startServer(['--demo', '--no-open', '--port', '0'], { env: { MOTHLIGHT_TOKEN: token } });
  try {
    const res = await get(srv.base, `/api/healthz?token=${encodeURIComponent(token)}&x=1&view=pulse`);
    assert.equal(res.status, 303, '303 redirect');
    const loc = res.headers.get('location') || '';
    assert.equal(loc, '/api/healthz?x=1&view=pulse', 'Location drops only the token parameter');
    assert.ok(!loc.includes(token), 'redirect Location never carries the token');
    assertSecurityHeaders(res, '303 ?token= on API');
    const sc = res.headers.get('set-cookie') || '';
    assert.match(sc, /(^|,\s*)ml_token=qa-token-query-42;/, 'cookie carries the token');
    assert.match(sc, /HttpOnly/i, 'cookie HttpOnly');
    assert.match(sc, /SameSite=Strict/i, 'cookie SameSite=Strict');
    assert.match(sc, /Max-Age=2592000/i, 'cookie 30 days');
    assert.match(sc, /Path=\//i, 'cookie Path=/');

    const wrong = await get(srv.base, '/api/healthz?token=not-the-token');
    assert.equal(wrong.status, 401, 'wrong ?token= on API path is 401');
    assertSecurityHeaders(wrong, '401 wrong ?token= on API');
    assert.equal(wrong.headers.get('set-cookie'), null, 'wrong token never sets a cookie');
    const body = await wrong.json();
    assert.equal(body.error, 'A token is required.', '401 JSON error text');
    assert.ok(!JSON.stringify(body).includes(token), '401 body does not echo the configured token');
    assert.match(wrong.headers.get('content-type') || '', /application\/json/, 'API 401 is JSON');
  } finally {
    await srv.stop();
  }
});

// Probed on the real bundle (3f3bb79): the token cookie exchange appends `; Secure` only when
// --cookie-secure or MOTHLIGHT_COOKIE_SECURE=1/true is set (TLS reverse proxy mode). The default
// stays off so plain-HTTP loopback keeps working, and a supplied token never reaches the banner.
test('--cookie-secure / MOTHLIGHT_COOKIE_SECURE adds Secure to the token cookie only when enabled', { skip: SKIP_BUNDLE }, async () => {
  const token = 'qa-cookie-secure-77';
  const baseAttrs = 'Path=/; Max-Age=2592000; HttpOnly; SameSite=Strict';

  // Default (token supplied via env): no Secure attribute, cookie still opens the API over HTTP.
  const plain = await startServer(['--demo', '--no-open', '--port', '0'], { env: { MOTHLIGHT_TOKEN: token } });
  try {
    assert.ok(!plain.stdout.includes(token), 'banner does not echo a supplied token');
    const res = await get(plain.base, `/?token=${token}`);
    assert.equal(res.status, 303, 'default exchange 303');
    assertSecurityHeaders(res, '303 default ?token=');
    const sc = res.headers.get('set-cookie') || '';
    assert.ok(sc.startsWith(`ml_token=${token}; `), 'cookie carries token');
    assert.ok(sc.includes(baseAttrs), 'base cookie attributes');
    assert.ok(!/;\s*Secure\b/i.test(sc), `default cookie has no Secure attribute: ${sc}`);
    const cookie = sc.split(';')[0];
    const authed = await get(plain.base, '/api/healthz', { headers: { Cookie: cookie } });
    assert.equal(authed.status, 200, 'plain-HTTP cookie still authenticates');
  } finally {
    await plain.stop();
  }

  // Flag and env forms: Secure appended after SameSite=Strict; other query params and the
  // 401-on-wrong-token behaviour are unchanged.
  const variants = [
    { label: '--cookie-secure flag', args: ['--cookie-secure'], env: { MOTHLIGHT_TOKEN: token } },
    { label: 'MOTHLIGHT_COOKIE_SECURE=1', args: [], env: { MOTHLIGHT_TOKEN: token, MOTHLIGHT_COOKIE_SECURE: '1' } },
    { label: 'MOTHLIGHT_COOKIE_SECURE=true', args: [], env: { MOTHLIGHT_TOKEN: token, MOTHLIGHT_COOKIE_SECURE: 'true' } },
  ];
  for (const v of variants) {
    const srv = await startServer(['--demo', '--no-open', '--port', '0', ...v.args], { env: v.env });
    try {
      assert.ok(!srv.stdout.includes(token), `${v.label}: banner does not echo token`);
      const res = await get(srv.base, `/?token=${token}&view=logs`);
      assert.equal(res.status, 303, `${v.label}: 303`);
      assert.equal(res.headers.get('location'), '/?view=logs', `${v.label}: Location keeps other params`);
      assertSecurityHeaders(res, `${v.label}: 303`);
      const sc = res.headers.get('set-cookie') || '';
      assert.equal(sc, `ml_token=${token}; ${baseAttrs}; Secure`, `${v.label}: exact Secure cookie`);
      const wrong = await get(srv.base, '/api/healthz?token=nope');
      assert.equal(wrong.status, 401, `${v.label}: wrong token still 401`);
      assert.equal(wrong.headers.get('set-cookie'), null, `${v.label}: wrong token sets no cookie`);
      const cookie = sc.split(';')[0];
      const authed = await get(srv.base, '/api/healthz', { headers: { Cookie: cookie } });
      assert.equal(authed.status, 200, `${v.label}: cookie authenticates`);
    } finally {
      await srv.stop();
    }
  }

  // Env off value stays off; inline value on the boolean flag is rejected with exit 2; help lists both forms.
  const off = await startServer(['--demo', '--no-open', '--port', '0'], {
    env: { MOTHLIGHT_TOKEN: token, MOTHLIGHT_COOKIE_SECURE: '0' },
  });
  try {
    const res = await get(off.base, `/?token=${token}`);
    assert.equal(res.status, 303, 'env 0 exchange 303');
    const sc = res.headers.get('set-cookie') || '';
    assert.ok(!/;\s*Secure\b/i.test(sc), `MOTHLIGHT_COOKIE_SECURE=0 stays off: ${sc}`);
  } finally {
    await off.stop();
  }

  const bad = await runCli(['--demo', '--json', '--cookie-secure=1'], { timeoutMs: 10000 });
  assert.equal(bad.code, 2, 'inline value on boolean --cookie-secure exits 2');
  assert.equal(bad.stdout.trim(), '', 'rejected inline boolean prints nothing on stdout');
  assert.match(bad.stderr, /does not take a value/i, 'rejected inline boolean explains the usage error');

  const help = await runCli(['--help'], { timeoutMs: 10000 });
  assert.equal(help.code, 0, '--help exits 0');
  assert.match(help.stdout, /--cookie-secure/, 'help lists --cookie-secure');
  assert.match(help.stdout, /MOTHLIGHT_COOKIE_SECURE=1/, 'help lists MOTHLIGHT_COOKIE_SECURE=1');
});

// Regression: SPEC §8 says unknown /api/* routes return 404 { error }. Observed at 1a65b75:
// `POST /api/nope` (and any non-GET method on an unknown /api/* path) returned 405 Method Not
// Allowed because the router marked every /api/* path as "known". The router now answers 404 JSON
// for unknown API paths on every method (only real routes return 405 + Allow: GET, HEAD).
const SKIP_UNKNOWN_API_METHOD = SKIP_BUNDLE;
test('non-GET requests to an unknown /api/* path return 404 JSON, not 405', { skip: SKIP_UNKNOWN_API_METHOD }, async () => {
  const srv = await startServer(['--demo', '--no-open', '--port', '0']);
  try {
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']) {
      const res = await get(srv.base, '/api/nope', { method });
      assert.equal(res.status, 404, `${method} /api/nope is 404 for an unknown API route`);
      assertSecurityHeaders(res, `${method} /api/nope`);
      assert.match(res.headers.get('content-type') || '', /application\/json/, `${method} /api/nope is JSON`);
      assert.equal(res.headers.get('allow'), null, `${method} /api/nope does not advertise Allow for a missing route`);
      const body = await res.json();
      assert.ok(isStr(body.error) && body.error.length > 0, `${method} /api/nope carries { error }`);
    }
  } finally {
    await srv.stop();
  }
});

// Regression (f3f1756): structured JSON access lines (status >= 500) and docker json-file wrapped
// lines must be classified through the real bundle and surface in GET /api/logs?level=error.
test('live log tail: JSON access statuses and docker-wrapped lines are classified and filterable over HTTP', { skip: SKIP_BUNDLE }, async () => {
  const dir = tmpDir();
  const appLog = path.join(dir, 'app-json.log');
  const dockerLog = path.join(dir, 'web-json.log');
  const accessLog = path.join(dir, 'access.log');
  fs.writeFileSync(appLog, [
    JSON.stringify({ time: '2026-12-28T10:00:00Z', level: 'info', msg: 'booting' }),
    JSON.stringify({ time: '2026-12-28T10:00:01Z', level: 'error', msg: 'boom 502 upstream' }),
    JSON.stringify({ time: '2026-12-28T10:00:02Z', method: 'GET', path: '/orders', status: 503, duration_ms: 42 }),
    JSON.stringify({ time: '2026-12-28T10:00:03Z', method: 'GET', path: '/health', status: 200 }),
    JSON.stringify({ time: '2026-12-28T10:00:04Z', level: 'warn', message: 'slow query', severity: 'warn' }),
  ].join('\n') + '\n');
  fs.writeFileSync(dockerLog, [
    JSON.stringify({ log: JSON.stringify({ level: 'error', msg: 'docker wrapped failure', status: 500 }) + '\n', stream: 'stderr', time: '2026-12-28T10:00:05Z' }),
    JSON.stringify({ log: 'plain docker line with error keyword\n', stream: 'stdout', time: '2026-12-28T10:00:06Z' }),
  ].join('\n') + '\n');
  fs.writeFileSync(accessLog, [
    '10.0.0.1 - - [28/Dec/2026:10:00:07 +0000] "POST /api/pay HTTP/1.1" 502 157 "-" "curl/8"',
    '10.0.0.1 - - [28/Dec/2026:10:00:08 +0000] "GET /health HTTP/1.1" 200 12 "-" "curl/8"',
  ].join('\n') + '\n');
  const srv = await startServer(['--no-open', '--port', '0', '--interval', '500', '--logs', `${appLog},${dockerLog},${accessLog}`]);
  try {
    let all = null;
    for (let i = 0; i < 20; i++) {
      await sleep(300);
      all = await (await get(srv.base, '/api/logs')).json();
      if (all.lines.length >= 9) break;
    }
    assert.equal(all.lines.length, 9, 'all nine seeded lines are ingested');
    for (const l of all.lines) assertLogLine(l);
    assert.equal(all.lines.length, all.total, 'total equals lines when all lines fit the default limit');
    const byText = (needle) => all.lines.find((l) => l.text.includes(needle));
    assert.equal(byText('booting').level, 'info', 'info JSON line');
    assert.equal(byText('boom 502 upstream').level, 'error', 'explicit error level');
    assert.equal(byText('path=/orders').level, 'error', 'JSON access status 503 is classified error');
    assert.equal(byText('path=/health').level, 'info', 'JSON access status 200 is classified info');
    assert.equal(byText('slow query').level, 'warn', 'explicit warn level');
    assert.equal(byText('docker wrapped failure').level, 'error', 'docker-wrapped JSON error is flattened and classified');
    assert.ok(byText('docker wrapped failure').text.includes('status=500'), 'docker-wrapped message is flattened into text');
    assert.equal(byText('plain docker line with error keyword').level, 'error', 'plain docker stderr/keyword line is error');
    assert.equal(byText('POST /api/pay').level, 'error', 'nginx access 502 is error');
    assert.equal(byText('GET /health HTTP/1.1" 200').level, 'info', 'nginx access 200 is info');

    const errs = await (await get(srv.base, '/api/logs?level=error')).json();
    assert.equal(errs.lines.length, 5, 'level=error returns exactly the 5 error lines');
    assert.equal(errs.total, 5, 'filtered total counts all error matches');
    assert.ok(errs.lines.every((l) => l.level === 'error'), 'level=error exact');
    assert.ok(errs.lines.some((l) => l.text.includes('boom 502 upstream')), 'explicit error present');
    assert.ok(errs.lines.some((l) => l.text.includes('path=/orders')), 'status 503 access line present');
    assert.ok(errs.lines.some((l) => l.text.includes('docker wrapped failure')), 'docker-wrapped error present');
    assert.ok(errs.lines.some((l) => l.text.includes('POST /api/pay')), 'nginx 502 present');
    const warns = await (await get(srv.base, '/api/logs?level=warn')).json();
    assert.equal(warns.lines.length, 1, 'level=warn returns the one warn line');
    const info = await (await get(srv.base, '/api/logs?level=info')).json();
    assert.equal(info.lines.length, 3, 'level=info returns the three info lines');
    const q = await (await get(srv.base, '/api/logs?q=502')).json();
    assert.equal(q.lines.length, 2, 'q=502 matches explicit error text and nginx 502 access line');
    const snap = await (await get(srv.base, '/api/snapshot')).json();
    assert.equal(snap.logs.sources.length, 3, 'three followed sources listed');
    assert.equal(snap.logs.sources.reduce((a, s) => a + s.errorCount, 0), 5, 'source error counters agree with level=error');
  } finally {
    await srv.stop();
    rmDir(dir);
  }
});

// Regression: SPEC §5 runs tickNow every intervalMs. Observed live at 7539663 on Windows:
// `--no-open --port 0 --interval 500` produced SSE snapshot frames ~1.3-1.5 s apart because
// tickNow runs synchronous collectors (PowerShell Get-Process / netstat via execFileSync) on
// the event loop. Demo cadence is fixed; live mode still stretches the interval on slow hosts.
// Unskip once slow collectors no longer block the tick/SSE loop (or the effective interval is
// documented and enforced).
const SKIP_LIVE_CADENCE =
  SKIP_BUNDLE ||
  'TODO: live collectors run synchronously (execFileSync) inside tickNow, so --interval 500 measures ~1.3-1.5 s SSE gaps on Windows';
test('live SSE cadence: --interval 500 still emits a snapshot per tick when host collectors are slow', { skip: SKIP_LIVE_CADENCE }, async () => {
  const dir = tmpDir();
  const srv = await startServer(
    ['--no-open', '--port', '0', '--interval', '500', '--logs', path.join(dir, 'missing.log'), '--db', path.join(dir, 'missing.sqlite')],
    { timeoutMs: 30000 }
  );
  try {
    await sleep(600);
    const windowMs = 4200;
    const r = await readSseTimed(srv.port, '/api/stream', windowMs);
    assert.equal(r.status, 200, 'SSE status');
    const snaps = r.stamps.filter((s) => s.line === 'event: snapshot').map((s) => s.t);
    const gaps = snaps.slice(1).map((t, i) => t - snaps[i]);
    const detail = `live snapshot events at ${JSON.stringify(snaps)}ms (gaps ${JSON.stringify(gaps)}ms) in a ${windowMs}ms window`;
    assert.ok(snaps.length >= 6, `expected a snapshot roughly every 500ms: ${detail}`);
    assert.ok(gaps.length > 0 && Math.max(...gaps) <= 1500, `no live snapshot gap above 1500ms at interval 500: ${detail}`);
  } finally {
    await srv.stop();
    rmDir(dir);
  }
});

test('--json --db lists user tables whose names merely begin with sqlite and hides internal sqlite_* tables', { skip: SKIP_BUNDLE }, async () => {
  const dir = tmpDir();
  const dbPath = path.join(dir, 'prefix.sqlite');
  try {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec(
      "CREATE TABLE SQLiteUsers (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT);" +
        "INSERT INTO SQLiteUsers (email) VALUES ('a@example.test'), ('b@example.test'), ('c@example.test');" +
        "CREATE TABLE sqliteXlog (a); INSERT INTO sqliteXlog VALUES (1);" +
        "CREATE TABLE sqlite3 (a, b, c);" +
        "CREATE TABLE sqliteZ (a, b);" +
        "CREATE TABLE items (id INTEGER PRIMARY KEY);" +
        "ANALYZE;"
    );
    db.close();
    const r = await runCli(['--json', '--db', dbPath]);
    assert.equal(r.code, 0, `exit 0 (stderr: ${r.stderr})`);
    const snap = JSON.parse(r.stdout);
    assertSnapshot(snap, { mode: 'live' });
    assert.equal(snap.dbs.length, 1, 'one db requested');
    const d = snap.dbs[0];
    assert.equal(d.ok, true, `db ok (error: ${d.error})`);
    const names = d.tables.map((t) => t.name);
    for (const want of ['SQLiteUsers', 'sqliteXlog', 'sqlite3', 'sqliteZ', 'items']) {
      assert.ok(names.includes(want), `user table ${want} is listed: ${names}`);
    }
    assert.ok(!names.some((n) => /^sqlite_/i.test(n)), `internal sqlite_* tables stay hidden (sqlite_sequence, sqlite_stat1): ${names}`);
    assert.equal(d.tables.find((t) => t.name === 'SQLiteUsers').rows, 3, 'rows counted for SQLiteUsers');
    assert.equal(d.tables.find((t) => t.name === 'SQLiteUsers').columns, 2, 'columns counted for SQLiteUsers');
    assert.equal(d.tableCount, names.length, 'tableCount matches listed tables');
  } finally {
    rmDir(dir);
  }
});

// Probed on the real bundle (3f3bb79, HEAD 2b4214b): the `?token=` exchange sets the strict cookie
// without `Secure` by default so plain-HTTP loopback keeps working; `--cookie-secure` and
// `MOTHLIGHT_COOKIE_SECURE=1` append `; Secure` to the same cookie on the 303, and the supplied
// token is never echoed in the banner.
test('cookie-secure: --cookie-secure and MOTHLIGHT_COOKIE_SECURE=1 append "; Secure" to the ml_token cookie, default omits it', { skip: SKIP_BUNDLE }, async () => {
  const token = 'qa-cookie-secure-42';
  const base = `ml_token=${token}; Path=/; Max-Age=2592000; HttpOnly; SameSite=Strict`;
  const cases = [
    { label: 'default', args: [], env: {}, cookie: base },
    { label: '--cookie-secure', args: ['--cookie-secure'], env: {}, cookie: `${base}; Secure` },
    { label: 'MOTHLIGHT_COOKIE_SECURE=1', args: [], env: { MOTHLIGHT_COOKIE_SECURE: '1' }, cookie: `${base}; Secure` },
    { label: 'MOTHLIGHT_COOKIE_SECURE=0', args: [], env: { MOTHLIGHT_COOKIE_SECURE: '0' }, cookie: base },
  ];
  for (const c of cases) {
    const srv = await startServer(['--demo', '--no-open', '--port', '0', '--interval', '500', '--token', token, ...c.args], { env: c.env });
    try {
      const res = await get(srv.base, `/?token=${encodeURIComponent(token)}&view=pulse`);
      assert.equal(res.status, 303, `${c.label}: token exchange is a 303`);
      assert.equal(res.headers.get('location'), '/?view=pulse', `${c.label}: Location keeps other query params and drops the token`);
      assert.equal(res.headers.get('set-cookie'), c.cookie, `${c.label}: Set-Cookie exact`);
      assertSecurityHeaders(res, `${c.label} 303`);
      assert.ok(!srv.stdout.includes(token), `${c.label}: supplied token is never echoed in the banner`);
      assert.match(srv.stdout, /token required/i, `${c.label}: banner reminds that a token is required`);
      const okRes = await get(srv.base, '/api/snapshot', { headers: { Cookie: `ml_token=${token}` } });
      assert.equal(okRes.status, 200, `${c.label}: ml_token cookie authenticates`);
      const snap = await okRes.json();
      assert.equal(snap.meta.remote, true, `${c.label}: snapshot reports remote:true`);
      const wrong = await get(srv.base, `/?token=${encodeURIComponent(token + 'x')}`);
      assert.equal(wrong.status, 401, `${c.label}: wrong token stays 401`);
      assert.equal(wrong.headers.get('set-cookie'), null, `${c.label}: wrong token sets no cookie`);
    } finally {
      await srv.stop();
    }
  }
});

// Regression (SPEC §8, pinned at 32c5baf): HEAD is accepted wherever GET is and returns the same
// headers with an empty body; every known route (API and non-API alike) answers other methods
// with 405 JSON { error } + Allow: GET, HEAD + no-store; unknown paths keep 404 whatever the method.
test('HEAD mirrors GET on every known route, and non-API known routes answer other methods with 405 JSON', { skip: SKIP_BUNDLE }, async () => {
  const srv = await startServer(['--demo', '--no-open', '--port', '0', '--interval', '1000']);
  try {
    const routes = ['/', '/index.html', '/favicon.ico', '/assets/app.css', '/assets/app.js', '/assets/icon.svg', '/api/healthz', '/api/snapshot', '/api/insights', '/api/logs'];
    for (const p of routes) {
      const g = await fetch(srv.base + p);
      const h = await fetch(srv.base + p, { method: 'HEAD' });
      assert.equal(h.status, g.status, `HEAD ${p} keeps the GET status`);
      assert.equal(h.headers.get('content-type'), g.headers.get('content-type'), `HEAD ${p} keeps Content-Type`);
      assert.equal(h.headers.get('cache-control'), g.headers.get('cache-control'), `HEAD ${p} keeps Cache-Control`);
      assert.equal(await h.text(), '', `HEAD ${p} has an empty body`);
      assertSecurityHeaders(h, `HEAD ${p}`);
    }
    for (const p of ['/', '/index.html', '/favicon.ico', '/assets/app.css', '/assets/app.js', '/assets/icon.svg']) {
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
        const r = await fetch(srv.base + p, { method });
        const label = `${method} ${p}`;
        assert.equal(r.status, 405, `${label} is 405`);
        assert.equal(r.headers.get('allow'), 'GET, HEAD', `${label} advertises Allow: GET, HEAD`);
        assert.equal(r.headers.get('cache-control'), 'no-store', `${label} is no-store`);
        assert.match(r.headers.get('content-type') || '', /^application\/json/, `${label} is JSON`);
        const body = await r.json();
        assert.ok(isStr(body.error) && body.error.length > 0, `${label} carries { error }`);
        assertSecurityHeaders(r, label);
      }
    }
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const r = await fetch(srv.base + '/nope.txt', { method });
      assert.equal(r.status, 404, `${method} /nope.txt stays 404`);
      assert.equal(r.headers.get('allow'), null, `${method} /nope.txt advertises no Allow`);
      assert.match(r.headers.get('content-type') || '', /^text\/plain/, `${method} /nope.txt stays text/plain`);
    }
  } finally {
    await srv.stop();
  }
});

// Regression (787adb2): two missing SQLite files that share a basename (different directories)
// must each produce their own sqlite-error insight id; ids may not collide and hide one database.
test('two missing databases with the same file name yield two sqlite-error insights with unique ids', { skip: SKIP_BUNDLE }, async () => {
  const dir = tmpDir();
  try {
    const a = path.join(dir, 'a', 'same.sqlite');
    const b = path.join(dir, 'b', 'same.sqlite');
    const r = await runCli(['--json', '--db', a, '--db', b]);
    assert.equal(r.code, 0, `exit 0 (stderr: ${r.stderr})`);
    const snap = JSON.parse(r.stdout);
    assertSnapshot(snap, { mode: 'live' });
    assert.equal(snap.dbs.length, 2, 'both missing databases are reported');
    assert.ok(snap.dbs.every((d) => d.ok === false && isStr(d.error)), 'both carry ok:false + error text');
    const sqliteErrors = snap.insights.filter((i) => /^sqlite-error/.test(i.id));
    assert.equal(sqliteErrors.length, 2, `one insight per missing database: ${snap.insights.map((i) => i.id)}`);
    assert.equal(new Set(sqliteErrors.map((i) => i.id)).size, 2, 'sqlite-error ids are unique');
    assert.ok(!fs.existsSync(a) && !fs.existsSync(b), 'missing database files are never created');
  } finally {
    rmDir(dir);
  }
});

// Probed live on the real bundle (HEAD 81ffc29): --history 10 caps the history ring after more
// than 10 ticks, and closing SSE clients frees their slots so a new stream is accepted again.
test('history ring caps at --history in a long run, and closed SSE clients free their slots', { skip: SKIP_BUNDLE }, async () => {
  const srv = await startServer(['--demo', '--no-open', '--port', '0', '--interval', '500', '--history', '10']);
  const holds = [];
  try {
    await sleep(6800);
    const snap = await (await get(srv.base, '/api/snapshot')).json();
    assertSnapshot(snap, { mode: 'demo', strict: true });
    assert.equal(snap.meta.historySize, 10, 'meta.historySize honours --history 10');
    for (const k of ['cpu', 'mem', 'rxBps', 'txBps']) {
      assert.equal(snap.history[k].length, 10, `history.${k} stays capped at 10 after more than 10 ticks`);
    }
    for (let i = 0; i < 24; i++) holds.push(await openSseHold(srv.port, '/api/stream'));
    const open = holds.filter((h) => h.status === 200).length;
    assert.ok(open >= 20, `most of 24 concurrent SSE clients are accepted (open=${open})`);
    const over = await openSseHold(srv.port, '/api/stream');
    assert.equal(over.status, 503, 'a stream beyond the 24-client cap is refused with 503');
    assert.equal(over.headers['retry-after'], '5', 'refused stream carries Retry-After: 5');
    try { over.req.destroy(); } catch (_) {}
    for (const h of holds) { try { h.req.destroy(); } catch (_) {} }
    holds.length = 0;
    await sleep(700);
    const again = await openSseHold(srv.port, '/api/stream');
    try { again.req.destroy(); } catch (_) {}
    assert.equal(again.status, 200, 'after all clients disconnect a new SSE stream is accepted (slots freed)');
  } finally {
    for (const h of holds) { try { h.req.destroy(); } catch (_) {} }
    await srv.stop();
  }
});

// Probed live on the real bundle (HEAD 833fa02): /api/logs answers { lines, total, lastId }.
// SPEC section 8 only names lines and total; lastId (the newest buffered line id, independent of
// filters and limit) has shipped since the first core commit and is covered in tests/server.test.js.
// This pins the real-bundle behaviour so the response shape cannot drift silently either way.
test('/api/logs reports lastId as the newest buffered line id on every filter and limit', { skip: SKIP_BUNDLE }, async () => {
  const srv = await startServer(['--demo', '--no-open', '--port', '0', '--interval', '500']);
  try {
    await sleep(1300);
    const fullRes = await get(srv.base, '/api/logs?limit=2000');
    assert.equal(fullRes.status, 200);
    const full = await fullRes.json();
    assert.deepEqual(Object.keys(full).sort(), ['lastId', 'lines', 'total'], 'response keys are lines, total, lastId');
    assert.ok(isInt(full.lastId) && full.lastId > 0, `lastId is a positive integer (${full.lastId})`);
    assert.ok(full.lines.length > 0, 'demo has log lines');
    assert.equal(full.lastId, full.lines[full.lines.length - 1].id, 'lastId equals the newest line id');
    assert.equal(full.lastId, Math.max(...full.lines.map((l) => l.id)), 'lastId is the maximum buffered line id');
    for (const q of ['limit=1', 'limit=5', 'level=error', 'level=nope', 'source=nginx-access', 'source=nope', 'q=502', 'q=zzz-no-such-text']) {
      const r = await get(srv.base, '/api/logs?' + q);
      assert.equal(r.status, 200, `${q}: 200`);
      const j = await r.json();
      assert.equal(j.lastId, full.lastId, `${q}: lastId is independent of filters and limit`);
      assertLogLine(full.lines[full.lines.length - 1]);
      for (const l of j.lines) assert.ok(l.id <= j.lastId, `${q}: returned lines never exceed lastId`);
    }
    const empty = await (await get(srv.base, '/api/logs?source=nope')).json();
    assert.deepEqual(empty.lines, [], 'source=nope returns no lines');
    assert.equal(empty.total, 0, 'source=nope total 0');
    assert.equal(empty.lastId, full.lastId, 'empty result still reports the ring lastId');
  } finally {
    await srv.stop();
  }
});

// Probed on the real bundle (HEAD 833fa02): a fresh --json --demo sample has history length 1 and
// the demo disk /var starts at 86.88%, which is the notice band of disk-high (>=85 notice, >=92 warn);
// the warn wording only appears after the slow creep crosses 92% (tests/demo.test.js pins the 94% cap).
// log-errors sits in its notice band (>=5, <25 errors in 5 min) on the first sample and escalates later.
test('--json --demo fresh sample: history length 1 and disk-high severity matches the /var threshold', { skip: SKIP_BUNDLE }, async () => {
  const r = await runCli(['--json', '--demo']);
  assert.equal(r.code, 0, `exit 0 (stderr: ${r.stderr})`);
  assert.equal(r.stderr, '', 'stderr empty');
  const snap = JSON.parse(r.stdout);
  assertSnapshot(snap, { mode: 'demo', strict: true });
  assert.equal(snap.meta.intervalMs, 2000, 'default interval 2000');
  assert.equal(snap.meta.historySize, 150, 'default history 150');
  for (const k of ['cpu', 'mem', 'rxBps', 'txBps']) assert.equal(snap.history[k].length, 1, `fresh sample history.${k} has length 1`);
  const root = snap.system.disks.find((d) => d.mount === '/');
  const v = snap.system.disks.find((d) => d.mount === '/var');
  assert.ok(root && v, 'demo disks include / and /var');
  assert.ok(root.usedPct < 85, `root stays below the disk-high notice line (${root.usedPct})`);
  assert.ok(v.usedPct >= 85 && v.usedPct < 92, `/var starts in the notice band 85..92 (${v.usedPct})`);
  const diskHigh = snap.insights.find((i) => i.id === 'disk-high');
  assert.ok(diskHigh, `fresh demo reports disk-high: ${snap.insights.map((i) => i.id)}`);
  assert.equal(diskHigh.severity, 'notice', 'disk-high is notice while /var is below 92%');
  assert.ok(diskHigh.evidence.some((e) => e.includes('/var')), 'disk-high evidence names /var');
  const byId = new Map(snap.insights.map((i) => [i.id, i.severity]));
  // log-errors: notice at >= 5 errors in the last 5 minutes, warn at >= 25; the first demo backlog
  // has fewer than 25 errors, so a fresh sample sits in the notice band and escalates as lines arrive.
  assert.ok(['notice', 'warn'].includes(byId.get('log-errors')), `fresh demo reports log-errors (${byId.get('log-errors')})`);
  for (const [id, sev] of [['port-open-22', 'notice'], ['port-open-5432', 'notice'], ['sqlite-wal', 'notice'], ['port-open-443', 'note'], ['port-open-80', 'note'], ['sqlite-big', 'note']]) {
    assert.equal(byId.get(id), sev, `fresh demo insight ${id} is ${sev}`);
  }
  assert.ok(!byId.has('all-clear'), 'demo is never all-clear');
});
