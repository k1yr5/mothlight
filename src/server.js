// mothlight runtime: sampling loop + HTTP/SSE server + token gate. See docs/SPEC.md §5, §6, §8.

"use strict";

const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { VERSION } = require("./cli.js");

const NAME = "mothlight";
const MAX_LOG_BUFFER = 2000;
const MAX_LOG_TEXT = 4000;
const LOG_LEVELS = new Set(["error", "warn", "info", "debug", "plain"]);
const MAX_LINES_PER_TICK = 400;
const MAX_SSE_CLIENTS = 24;
const MAX_CONNECTIONS = 256;
const MAX_ERRORS = 10;
const HEARTBEAT_MS = 15000;
const COOKIE_NAME = "ml_token";
const COOKIE_MAX_AGE = 30 * 24 * 60 * 60;

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Cross-Origin-Opener-Policy": "same-origin",
  "X-Permitted-Cross-Domain-Policies": "none",
  "Content-Security-Policy":
    "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};

// The 401 token page is the one response with an inline style block. Allow exactly that block
// by its sha256 hash on the token-page response only; every other response keeps the strict CSP.
const TOKEN_PAGE_STYLE =
  'body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0E1116;color:#ECE6DA;font:16px/1.5 ui-sans-serif,system-ui,"Segoe UI",Roboto,Arial,sans-serif}main{max-width:420px;padding:32px;background:#151A21;border:1px solid #232B36;border-radius:12px}h1{font:600 1.7rem/1.2 "Iowan Old Style",Palatino,Georgia,serif;margin:0 0 8px}p{color:#98A1AE;margin:0 0 16px}input{width:100%;box-sizing:border-box;padding:11px 12px;border-radius:8px;border:1px solid #2E3846;background:#0E1116;color:#ECE6DA;font:inherit;min-height:44px}button{margin-top:12px;width:100%;padding:11px 16px;border:0;border-radius:8px;background:#F2B13C;color:#1B1405;font-weight:700;font-size:1rem;min-height:44px;cursor:pointer}.err{color:#E2725B}';
const TOKEN_PAGE_CSP = SECURITY_HEADERS["Content-Security-Policy"].replace(
  "style-src 'self'",
  `style-src 'self' 'sha256-${crypto.createHash("sha256").update(TOKEN_PAGE_STYLE, "utf8").digest("base64")}'`
);

const POSIX_DEFAULT_LOGS = [
  "/var/log/syslog",
  "/var/log/messages",
  "/var/log/auth.log",
  "/var/log/nginx/error.log",
  "/var/log/nginx/access.log",
];

function defaultUi() {
  return {
    html: '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>mothlight</title></head><body><main><h1>mothlight</h1><p>The web UI has not been built yet. Run <code>npm run build</code> in the repository, or copy the released <code>mothlight.js</code>.</p><p>The API is available at <a href="/api/snapshot">/api/snapshot</a>.</p></main></body></html>',
    css: "",
    js: "",
    icon: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><circle cx="16" cy="16" r="6" fill="#F2B13C"/></svg>',
  };
}

function allowedLoopbackHosts(bindHost) {
  const set = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
  set.add(String(bindHost || "").toLowerCase());
  try {
    set.add(os.hostname().toLowerCase());
  } catch {
    // ignore
  }
  return set;
}

// Strip the port from a Host header value: "127.0.0.1:4280" -> "127.0.0.1", "[::1]:4280" -> "[::1]".
function hostHeaderName(value) {
  const v = String(value || "").trim().toLowerCase();
  if (!v) return "";
  if (v.startsWith("[")) {
    const end = v.indexOf("]");
    return end > 0 ? v.slice(0, end + 1) : v;
  }
  const colon = v.lastIndexOf(":");
  if (colon > 0 && v.indexOf(":") === colon) return v.slice(0, colon);
  return v;
}

function loadUi() {
  try {
    const b = require("./ui/bundle.js");
    const base = defaultUi();
    return {
      html: typeof b.html === "string" && b.html ? b.html : base.html,
      css: typeof b.css === "string" ? b.css : "",
      js: typeof b.js === "string" ? b.js : "",
      icon: typeof b.icon === "string" && b.icon ? b.icon : base.icon,
      font: typeof b.font === "string" ? b.font : "",
    };
  } catch {
    return defaultUi();
  }
}

function emptySystem() {
  return {
    cpu: { model: null, cores: 0, usagePct: 0, perCore: [] },
    mem: { totalBytes: 0, usedBytes: 0, availableBytes: 0, usedPct: 0, swapTotalBytes: 0, swapUsedBytes: 0, swapUsedPct: 0 },
    load: null,
    uptimeSec: 0,
    disks: [],
    temps: [],
  };
}

function emptyNetwork() {
  return {
    interfaces: [],
    ports: [],
    connections: { tcp: null, udp: null, established: null, total: null, top: [] },
  };
}

function safeMessage(err) {
  const msg = err && err.message ? String(err.message) : String(err);
  return msg.length > 240 ? msg.slice(0, 240) + "…" : msg;
}

function htmlEscape(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// Cut log text to the SPEC §6 limit without leaving a lone high surrogate at the end.
function capLogText(text) {
  if (text.length <= MAX_LOG_TEXT) return text;
  const cut = text.slice(0, MAX_LOG_TEXT);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

// Collectors already emit SPEC §6 lines; repeat the shape check at ingest so a custom or future
// collector cannot push oversized or malformed lines into the ring, SSE batches or /api/logs.
function normalizeLogLine(line) {
  line.text = capLogText(typeof line.text === "string" ? line.text : line.text == null ? "" : String(line.text));
  if (typeof line.sourceName !== "string") line.sourceName = line.sourceName == null ? "" : String(line.sourceName);
  if (!LOG_LEVELS.has(line.level)) line.level = "plain";
  return line;
}

function tokenPage(errorMessage) {
  const err = errorMessage ? `<p class="err">${htmlEscape(errorMessage)}</p>` : "";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>mothlight — token required</title>
<style>${TOKEN_PAGE_STYLE}</style>
</head><body><main><h1>mothlight</h1><p>This instance is protected by a token. Paste the token from the startup banner or the URL you were given.</p>${err}
<form method="GET" action="/"><label for="token">Token</label><br><input id="token" name="token" type="password" autocomplete="off" autofocus required><button type="submit">Open the watch</button></form>
</main></body></html>`;
}

function constantTimeEquals(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  // Hash both sides to a fixed 32-byte digest first so differing lengths take the same path.
  const ab = crypto.createHash("sha256").update(a, "utf8").digest();
  const bb = crypto.createHash("sha256").update(b, "utf8").digest();
  return crypto.timingSafeEqual(ab, bb);
}

function parseCookies(req) {
  const out = Object.create(null);
  const raw = req.headers.cookie;
  if (!raw) return out;
  for (const part of String(raw).split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    let v = part.slice(i + 1).trim();
    try {
      v = decodeURIComponent(v);
    } catch {
      // keep raw
    }
    if (k) out[k] = v;
  }
  return out;
}

function createMothlight(config = {}) {
  const cfg = {
    port: config.port === undefined ? 4280 : config.port,
    host: config.host || config.bindHost || "127.0.0.1",
    token: config.token || null,
    demo: Boolean(config.demo),
    cookieSecure: Boolean(config.cookieSecure),
    logs: Array.isArray(config.logs) ? config.logs : [],
    dbs: Array.isArray(config.dbs) ? config.dbs : [],
    intervalMs: Math.min(60000, Math.max(100, Number(config.intervalMs) || 2000)),
    history: Math.min(2000, Math.max(10, Number(config.history) || 150)),
  };

  const ui = loadUi();
  const startedAt = new Date().toISOString();
  const realHostname = os.hostname();
  const realMeta = { hostname: realHostname, platform: process.platform, release: os.release(), arch: process.arch };

  const state = {
    tick: 0,
    ticking: null,
    snap: null,
    componentErrors: [],
    logBuffer: [],
    nextLineId: 1,
    errorEvents: [],
    history: { cpu: [], mem: [], rxBps: [], txBps: [] },
    clients: new Set(),
    lastLines: [],
    timer: null,
    heartbeat: null,
    started: false,
  };

  // ---------- components (demo or real, loaded defensively) ----------
  const errors = () => state.componentErrors;
  function recordError(component, err) {
    const message = safeMessage(err);
    if (!state.componentErrors.some((e) => e.component === component && e.message === message)) {
      state.componentErrors.push({ component, message });
      if (state.componentErrors.length > MAX_ERRORS) state.componentErrors.shift();
    }
  }
  function stub(name, fallback) {
    return {
      collect() {
        recordError(name, new Error("collector is not available"));
        return fallback();
      },
    };
  }
  function makeComponent(modulePath, factoryName, arg, label, fallback) {
    try {
      const mod = require(modulePath);
      const factory = mod && mod[factoryName];
      if (typeof factory !== "function") throw new Error("missing export " + factoryName);
      const comp = arg === undefined ? factory() : factory(arg);
      if (!comp || typeof comp.collect !== "function") throw new Error("collector has no collect()");
      return { impl: comp, fallback, label, ok: true };
    } catch (err) {
      recordError(label, err);
      return { impl: null, fallback, label, ok: false };
    }
  }

  function resolveLogFiles() {
    if (cfg.logs.length) return cfg.logs;
    if (process.platform === "win32") return [];
    return POSIX_DEFAULT_LOGS.filter((p) => {
      try {
        return fs.statSync(p).isFile();
      } catch {
        return false;
      }
    });
  }

  let comps;
  let demo = null;
  if (cfg.demo) {
    try {
      const demoMod = require("./demo.js");
      demo = demoMod.createDemo({ intervalMs: cfg.intervalMs });
      comps = {
        system: { impl: demo.system, fallback: emptySystem, label: "system" },
        network: { impl: demo.network, fallback: emptyNetwork, label: "network" },
        processes: { impl: demo.processes, fallback: () => [], label: "processes" },
        logs: { impl: demo.logs, fallback: () => ({ sources: [], newLines: [] }), label: "logs" },
        sqlite: { impl: demo.sqlite, fallback: () => ({ dbs: [] }), label: "sqlite" },
      };
      for (const [key, c] of Object.entries(comps)) {
        if (!c.impl) throw new Error("demo has no " + key + " component");
      }
    } catch (err) {
      recordError("demo", err);
      demo = null;
      comps = null;
    }
  }
  if (!comps) {
    const logFiles = resolveLogFiles();
    comps = {
      system: makeComponent("./collectors/system.js", "createSystemCollector", undefined, "system", emptySystem),
      network: makeComponent("./collectors/network.js", "createNetworkCollector", undefined, "network", emptyNetwork),
      processes: makeComponent("./collectors/processes.js", "createProcessCollector", undefined, "processes", () => []),
      logs: makeComponent("./collectors/logs.js", "createLogCollector", { files: logFiles }, "logs", () => ({ sources: [], newLines: [] })),
      sqlite: makeComponent("./collectors/sqlite.js", "createSqliteCollector", { files: cfg.dbs }, "sqlite", () => ({ dbs: [] })),
    };
  }

  let insightsMod = null;
  try {
    insightsMod = require("./insights.js");
  } catch (err) {
    recordError("insights", err);
  }

  function loadRing() {
    try {
      const { createRing } = require("./ring.js");
      return createRing(MAX_LOG_BUFFER);
    } catch {
      const arr = [];
      return {
        push(item) {
          arr.push(item);
          if (arr.length > MAX_LOG_BUFFER) arr.splice(0, arr.length - MAX_LOG_BUFFER);
        },
        toArray: () => arr.slice(),
        filter: (fn) => arr.filter(fn),
        size: () => arr.length,
        clear: () => {
          arr.length = 0;
        },
      };
    }
  }
  const logRing = loadRing();

  // ---------- aggregation ----------
  const prev = { system: null, network: null };
  let current = {
    system: emptySystem(),
    network: emptyNetwork(),
    processes: [],
    logs: { sources: [] },
    dbs: [],
  };

  async function runComponent(key, call) {
    try {
      return { ok: true, value: await call() };
    } catch (err) {
      recordError(key, err);
      return { ok: false, value: null };
    }
  }

  function logStats(nowMs) {
    const windowMs = 5 * 60 * 1000;
    const events = state.errorEvents;
    while (events.length && events[0].t < nowMs - 2 * windowMs) events.shift();
    let errors5m = 0;
    let errorsPrev5m = 0;
    const bySource = new Map();
    for (const ev of events) {
      if (ev.t >= nowMs - windowMs) {
        errors5m += 1;
        bySource.set(ev.source, (bySource.get(ev.source) || 0) + 1);
      } else if (ev.t >= nowMs - 2 * windowMs) {
        errorsPrev5m += 1;
      }
    }
    let topErrorSource = null;
    let topCount = 0;
    for (const [src, n] of bySource) {
      if (n > topCount) {
        topCount = n;
        topErrorSource = src;
      }
    }
    return { errors5m, errorsPrev5m, topErrorSource };
  }

  async function tickNow() {
    if (state.ticking) return state.ticking;
    state.ticking = (async () => {
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const tickIndex = state.tick;
      state.tick += 1;

      const [sysR, netR, procR, logR, dbR] = await Promise.all([
        runComponent("system", () => comps.system.impl.collect(prev.system)),
        runComponent("network", () => comps.network.impl.collect(prev.network)),
        runComponent("processes", () => comps.processes.impl.collect()),
        runComponent("logs", () => comps.logs.impl.collect()),
        runComponent("sqlite", () => comps.sqlite.impl.collect()),
      ]);

      if (sysR.ok && sysR.value) {
        current.system = sysR.value;
        prev.system = sysR.value;
      }
      if (netR.ok && netR.value) {
        current.network = netR.value;
        prev.network = netR.value;
      }
      if (procR.ok && Array.isArray(procR.value)) current.processes = procR.value;

      let newLines = [];
      if (logR.ok && logR.value) {
        const val = logR.value;
        if (Array.isArray(val.sources)) current.logs = { sources: val.sources };
        if (Array.isArray(val.newLines)) {
          newLines = val.newLines.filter((l) => l && typeof l === "object").map(normalizeLogLine);
          for (const line of newLines) {
            if (!Number.isInteger(line.id)) line.id = state.nextLineId++;
            if (line.id >= state.nextLineId) state.nextLineId = line.id + 1;
            logRing.push(line);
            if (line.level === "error") state.errorEvents.push({ t: nowMs, source: line.source });
          }
        }
      }
      if (dbR.ok && dbR.value && Array.isArray(dbR.value.dbs)) current.dbs = dbR.value.dbs;

      // History samples
      const cpuPct = Number(current.system?.cpu?.usagePct) || 0;
      const memPct = Number(current.system?.mem?.usedPct) || 0;
      let rx = 0;
      let tx = 0;
      for (const iface of current.network?.interfaces || []) {
        rx += Number(iface.rxBps) || 0;
        tx += Number(iface.txBps) || 0;
      }
      const h = state.history;
      h.cpu.push(Math.round(cpuPct * 10) / 10);
      h.mem.push(Math.round(memPct * 10) / 10);
      h.rxBps.push(Math.round(rx));
      h.txBps.push(Math.round(tx));
      for (const arr of Object.values(h)) {
        if (arr.length > cfg.history) arr.splice(0, arr.length - cfg.history);
      }

      // Insights
      let insights = [];
      if (insightsMod && typeof insightsMod.evaluate === "function") {
        try {
          const out = insightsMod.evaluate({
            system: current.system,
            network: current.network,
            processes: current.processes,
            logs: current.logs,
            dbs: current.dbs,
            logStats: logStats(nowMs),
            mode: cfg.demo ? "demo" : "live",
            justStarted: tickIndex === 0,
          });
          if (Array.isArray(out)) insights = out;
        } catch (err) {
          recordError("insights", err);
        }
      }

      const metaBase = demo && demo.meta ? demo.meta : realMeta;
      const snap = {
        meta: {
          name: NAME,
          version: VERSION,
          hostname: metaBase.hostname || realHostname,
          platform: metaBase.platform || process.platform,
          release: metaBase.release || os.release(),
          arch: metaBase.arch || process.arch,
          node: process.version,
          startedAt,
          now: nowIso,
          mode: cfg.demo ? "demo" : "live",
          intervalMs: cfg.intervalMs,
          historySize: cfg.history,
          readOnly: true,
          remote: Boolean(cfg.token),
        },
        system: current.system,
        network: current.network,
        processes: current.processes,
        logs: current.logs,
        dbs: current.dbs,
        insights,
        history: {
          cpu: h.cpu.slice(),
          mem: h.mem.slice(),
          rxBps: h.rxBps.slice(),
          txBps: h.txBps.slice(),
        },
        errors: state.componentErrors.slice(),
      };
      state.snap = snap;
      const broadcastLines = newLines.slice(-MAX_LINES_PER_TICK);
      state.lastLines = broadcastLines;
      if (state.clients.size) {
        if (broadcastLines.length) broadcast("logs", { lines: broadcastLines });
        broadcast("snapshot", snap);
      }
      return snap;
    })();
    try {
      return await state.ticking;
    } finally {
      state.ticking = null;
    }
  }

  function snapshot() {
    if (!state.snap) {
      return {
        meta: {
          name: NAME,
          version: VERSION,
          hostname: (demo && demo.meta && demo.meta.hostname) || realHostname,
          platform: (demo && demo.meta && demo.meta.platform) || process.platform,
          release: os.release(),
          arch: process.arch,
          node: process.version,
          startedAt,
          now: new Date().toISOString(),
          mode: cfg.demo ? "demo" : "live",
          intervalMs: cfg.intervalMs,
          historySize: cfg.history,
          readOnly: true,
          remote: Boolean(cfg.token),
        },
        system: emptySystem(),
        network: emptyNetwork(),
        processes: [],
        logs: { sources: [] },
        dbs: [],
        insights: [],
        history: { cpu: [], mem: [], rxBps: [], txBps: [] },
        errors: state.componentErrors.slice(),
      };
    }
    return JSON.parse(JSON.stringify(state.snap));
  }

  // ---------- SSE ----------
  function sseWrite(res, event, data) {
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch {
      // client went away; the close handler cleans up
    }
  }
  function broadcast(event, data) {
    for (const res of state.clients) {
      if (res.writableEnded || res.destroyed) {
        state.clients.delete(res);
        continue;
      }
      if (res.writableLength > 4 * 1024 * 1024) continue; // slow client: skip this frame
      sseWrite(res, event, data);
    }
  }

  function authenticate(req, url) {
    if (!cfg.token) return { ok: true };
    const cookies = parseCookies(req);
    const header = req.headers["x-mothlight-token"];
    let bearer = null;
    const auth = req.headers.authorization;
    if (typeof auth === "string" && /^Bearer\s+/i.test(auth)) bearer = auth.replace(/^Bearer\s+/i, "").trim();
    const queryToken = url.searchParams.get("token");
    const candidates = [header, bearer, queryToken, cookies[COOKIE_NAME]];
    let matched = false;
    for (const c of candidates) {
      if (typeof c === "string" && constantTimeEquals(c, cfg.token)) matched = true;
    }
    if (matched) {
      return { ok: true, viaQuery: typeof queryToken === "string" && constantTimeEquals(queryToken, cfg.token) };
    }
    return { ok: false, hadQueryToken: queryToken !== null };
  }

  function send(res, status, body, headers = {}) {
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), "utf8");
    res.writeHead(status, { "Content-Length": buf.length, ...headers });
    res.end(buf);
  }
  function sendJson(res, status, obj, headers = {}) {
    send(res, status, JSON.stringify(obj), {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...headers,
    });
  }

  const fontBuf = Buffer.from(ui.font || "", "base64");
  const ASSETS = {
    "/assets/app.css": { type: "text/css; charset=utf-8", get: () => ui.css },
    "/assets/app.js": { type: "text/javascript; charset=utf-8", get: () => ui.js },
    "/assets/icon.svg": { type: "image/svg+xml; charset=utf-8", get: () => ui.icon },
    "/assets/nunito.woff2": { type: "font/woff2", get: () => fontBuf },
  };

  function handleLogs(url, res) {
    const limitRaw = url.searchParams.get("limit");
    let limit = 300;
    if (limitRaw !== null && limitRaw !== "") {
      const n = Number(limitRaw);
      if (!Number.isFinite(n)) return sendJson(res, 400, { error: "limit must be a number." });
      limit = Math.min(2000, Math.max(1, Math.trunc(n)));
    }
    const level = url.searchParams.get("level");
    const source = url.searchParams.get("source");
    const q = url.searchParams.get("q");
    const ql = q ? q.toLowerCase() : null;
    const all = logRing.toArray();
    let lastId = state.nextLineId - 1;
    for (let i = all.length - 1; i >= 0; i--) {
      if (Number.isInteger(all[i].id)) {
        lastId = all[i].id;
        break;
      }
    }
    let lines = all;
    if (level) lines = lines.filter((l) => l.level === level);
    if (source) lines = lines.filter((l) => l.source === source);
    if (ql) lines = lines.filter((l) => typeof l.text === "string" && l.text.toLowerCase().includes(ql));
    const total = lines.length;
    if (lines.length > limit) lines = lines.slice(lines.length - limit);
    return sendJson(res, 200, { lines, total, lastId });
  }

  const allowedHosts = allowedLoopbackHosts(cfg.host);
  function hostAllowed(req) {
    // DNS-rebinding guard: without a token, only answer requests addressed to loopback or this host.
    const name = hostHeaderName(req.headers.host);
    if (!name) return false;
    if (allowedHosts.has(name)) return true;
    if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(name)) return true;
    if (/^[a-z0-9.-]+\.localhost$/.test(name)) return true;
    return false;
  }

  function handleStream(req, res, url) {
    if (state.clients.size >= MAX_SSE_CLIENTS) {
      return sendJson(res, 503, { error: "Too many live connections. Close another mothlight tab and retry." }, { "Retry-After": "5" });
    }
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    if (typeof res.flushHeaders === "function") res.flushHeaders();
    res.write(": connected to mothlight\n\n");
    state.clients.add(res);
    const tail = logRing.toArray().slice(-400);
    sseWrite(res, "logs", { lines: tail, initial: true });
    if (state.snap) sseWrite(res, "snapshot", state.snap);
    const cleanup = () => {
      state.clients.delete(res);
    };
    req.on("close", cleanup);
    req.on("error", cleanup);
    res.on("error", cleanup);
  }

  function handler(req, res) {
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
    let url;
    try {
      url = new URL(req.url || "/", "http://localhost");
    } catch {
      return send(res, 400, "Bad request.", { "Content-Type": "text/plain; charset=utf-8" });
    }
    const method = (req.method || "GET").toUpperCase();
    const pathname = url.pathname;
    const isApi = pathname.startsWith("/api/");

    // DNS-rebinding guard: in token-less loopback mode only accept the hostnames a local
    // browser would use. (With a token configured, the token itself is the gate.)
    if (!cfg.token && !hostAllowed(req)) {
      if (isApi) return sendJson(res, 403, { error: "Host is not allowed." });
      return send(res, 403, "Host is not allowed.", { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
    }

    const auth = authenticate(req, url);
    if (!auth.ok) {
      if (isApi) return sendJson(res, 401, { error: "A token is required." });
      return send(res, 401, tokenPage(auth.hadQueryToken ? "That token is not right." : null), {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Security-Policy": TOKEN_PAGE_CSP,
      });
    }
    if (auth.viaQuery) {
      const clean = new URL(url.toString());
      clean.searchParams.delete("token");
      const safePath = "/" + clean.pathname.replace(/^\/+/, "");
      const location = safePath + (clean.search ? clean.search : "");
      return send(res, 303, "", {
        Location: location,
        "Set-Cookie": `${COOKIE_NAME}=${encodeURIComponent(cfg.token)}; Path=/; Max-Age=${COOKIE_MAX_AGE}; HttpOnly; SameSite=Strict${cfg.cookieSecure ? "; Secure" : ""}`,
        "Cache-Control": "no-store",
      });
    }

    const allowed = method === "GET" || method === "HEAD";
    const knownApi = pathname === "/api/healthz" || pathname === "/api/snapshot" || pathname === "/api/insights" || pathname === "/api/logs" || pathname === "/api/stream";
    // Only real routes answer 405 for other methods; unknown /api/* paths are 404 JSON whatever the method (SPEC §8).
    const known = pathname === "/" || pathname === "/index.html" || knownApi || Object.prototype.hasOwnProperty.call(ASSETS, pathname) || pathname === "/favicon.ico";
    if (!allowed && known) {
      return sendJson(res, 405, { error: "Method not allowed." }, { Allow: "GET, HEAD" });
    }

    if (method === "GET" || method === "HEAD") {
      if (pathname === "/" || pathname === "/index.html") {
        return send(res, 200, ui.html, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-cache",
        });
      }
      if (pathname === "/favicon.ico") return send(res, 204, "");
      const asset = ASSETS[pathname];
      if (asset) {
        return send(res, 200, asset.get(), {
          "Content-Type": asset.type,
          "Cache-Control": "no-cache",
        });
      }
      if (pathname === "/api/healthz") {
        return sendJson(res, 200, { ok: true, name: NAME, version: VERSION });
      }
      if (pathname === "/api/snapshot") {
        return sendJson(res, 200, snapshot());
      }
      if (pathname === "/api/insights") {
        const snap = snapshot();
        return sendJson(res, 200, { insights: snap.insights || [] });
      }
      if (pathname === "/api/logs") {
        return handleLogs(url, res);
      }
      if (pathname === "/api/stream") {
        if (method === "HEAD") return send(res, 200, "", { "Content-Type": "text/event-stream; charset=utf-8" });
        return handleStream(req, res, url);
      }
      if (pathname.startsWith("/api/")) {
        return sendJson(res, 404, { error: "No such API route." });
      }
      return send(res, 404, "Not found.", { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
    }

    if (isApi) return sendJson(res, 404, { error: "No such API route." });
    return send(res, 404, "Not found.", { "Content-Type": "text/plain; charset=utf-8" });
  }

  const server = http.createServer(handler);
  server.maxConnections = MAX_CONNECTIONS;
  server.headersTimeout = 20000;
  server.requestTimeout = 30000;
  let closedResolve;
  const closed = new Promise((resolve) => {
    closedResolve = resolve;
  });

  async function start() {
    if (state.started) throw new Error("mothlight runtime already started");
    // First sample before listening so the banner and the first page load have data.
    await tickNow();
    const info = await new Promise((resolve, reject) => {
      const onError = (err) => {
        server.removeListener("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        server.removeListener("error", onError);
        const addr = server.address();
        resolve({ host: cfg.host, port: typeof addr === "object" && addr ? addr.port : cfg.port });
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(cfg.port, cfg.host);
    });
    state.started = true;
    state.timer = setInterval(() => {
      tickNow().catch((err) => recordError("tick", err));
    }, cfg.intervalMs);
    state.heartbeat = setInterval(() => {
      for (const res of state.clients) {
        if (!res.writableEnded && !res.destroyed) {
          try {
            res.write(": ping\n\n");
          } catch {
            state.clients.delete(res);
          }
        }
      }
    }, HEARTBEAT_MS);
    const snap = state.snap;
    return {
      ...info,
      url: `http://${cfg.host}:${info.port}`,
      logSources: (snap?.logs?.sources || []).map((s) => s.path || s.name).filter(Boolean),
      dbCount: (snap?.dbs || []).length,
    };
  }

  async function stop() {
    if (state.timer) clearInterval(state.timer);
    if (state.heartbeat) clearInterval(state.heartbeat);
    state.timer = null;
    state.heartbeat = null;
    for (const res of state.clients) {
      try {
        res.end();
      } catch {
        // ignore
      }
    }
    state.clients.clear();
    const wasListening = state.started && server.listening;
    state.started = false;
    if (wasListening) {
      await new Promise((resolve) => server.close(() => resolve()));
    }
    closedResolve(0);
  }

  return { server, start, stop, snapshot, tickNow, closed };
}

module.exports = { createMothlight, VERSION, SECURITY_HEADERS };
