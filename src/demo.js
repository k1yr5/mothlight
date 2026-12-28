// Simulated host for `--demo`: kestrel-vps. See docs/SPEC.md §7 and docs/DEMO.md.
//
// Zero I/O: nothing here reads files, starts processes, opens sockets or touches SQLite.
// Every value comes from a per-(seed, tick, stream) mulberry32 PRNG, so output is
// deterministic for a tick index. Timestamps (`at`, `lastAt`) are anchored to the base
// time captured at createDemo() plus tick * intervalMs.
//
// Clock contract: `tick` starts at 0. Every component's collect() reads the current tick.
// logs.collect() returns the lines for the current tick, then increments `tick`. The
// runtime calls system, network, processes, logs, sqlite in that order, so the
// sqlite.collect() calls right after logs.collect() still belong to the tick logs just
// closed (repeating sqlite.collect() in the same snapshot returns the same tick). The
// first call to any other component, or the next logs.collect(), starts the next tick.
// One snapshot therefore never mixes ticks, and the first snapshot is tick 0.

"use strict";

const KIB = 1024;
const MIB = 1024 * 1024;
const GIB = 1024 * 1024 * 1024;
const DEFAULT_INTERVAL_MS = 2000;
const DEFAULT_SEED = 0x6b657374; // "kest"

const META = Object.freeze({
  hostname: "kestrel-vps",
  platform: "linux",
  release: "6.8.0-51-generic",
  arch: "x64",
});

const CPU_CORES = 4;
const CPU_MODEL = "Intel(R) Xeon(R) E-2288G CPU @ 3.70GHz";
const MEM_TOTAL = 8 * GIB;
const SWAP_TOTAL = 2 * GIB;
const SWAP_USED = Math.round(0.4 * GIB);
const UPTIME_BASE_SEC = 86400 * 9;

// Fixed clock for timestamps embedded in log line text. Keeping text independent of the
// wall clock makes log lines identical across two runs of the same interval and seed.
const TEXT_EPOCH_MS = Date.UTC(2026, 0, 15, 3, 12, 7);

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// ------------------------------------------------------------------ PRNG helpers

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function streamSeed(seed, tick, salt) {
  let h = ((seed >>> 0) ^ Math.imul((tick >>> 0) + 1, 0x9e3779b1)) >>> 0;
  h = (h ^ Math.imul(tick >>> 0, 0x85ebca6b)) >>> 0;
  for (let i = 0; i < salt.length; i++) {
    h = Math.imul(h ^ salt.charCodeAt(i), 0xc2b2ae35) >>> 0;
    h = (h ^ (h >>> 13)) >>> 0;
  }
  h = Math.imul(h ^ (h >>> 16), 0x7feb352d) >>> 0;
  h = Math.imul(h ^ (h >>> 15), 0x846ca68b) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}

function rngFor(seed, tick, salt) {
  return mulberry32(streamSeed(seed, tick, salt));
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function round1(v) {
  return Math.round(v * 10) / 10;
}

function round2(v) {
  return Math.round(v * 100) / 100;
}

function pick(rng, arr) {
  return arr[Math.floor(rng() * arr.length) % arr.length];
}

function pad2(n) {
  return n < 10 ? "0" + n : String(n);
}

function hex(rng, len) {
  const alphabet = "0123456789abcdef";
  let s = "";
  for (let i = 0; i < len; i++) s += alphabet[Math.floor(rng() * 16)];
  return s;
}

function iso(ms) {
  return new Date(ms).toISOString();
}

// ------------------------------------------------------------------ time formatting

function nginxAccessTime(ms) {
  const d = new Date(ms);
  return (
    pad2(d.getUTCDate()) +
    "/" +
    MONTHS[d.getUTCMonth()] +
    "/" +
    d.getUTCFullYear() +
    ":" +
    pad2(d.getUTCHours()) +
    ":" +
    pad2(d.getUTCMinutes()) +
    ":" +
    pad2(d.getUTCSeconds()) +
    " +0000"
  );
}

function nginxErrorTime(ms) {
  const d = new Date(ms);
  return (
    d.getUTCFullYear() +
    "/" +
    pad2(d.getUTCMonth() + 1) +
    "/" +
    pad2(d.getUTCDate()) +
    " " +
    pad2(d.getUTCHours()) +
    ":" +
    pad2(d.getUTCMinutes()) +
    ":" +
    pad2(d.getUTCSeconds())
  );
}

// ------------------------------------------------------------------ demo constants

const PORTS = [
  { proto: "tcp", family: "ipv4", addr: "0.0.0.0", port: 22, public: true, process: "sshd", pid: 812 },
  { proto: "tcp", family: "ipv4", addr: "0.0.0.0", port: 80, public: true, process: "nginx", pid: 1204 },
  { proto: "tcp", family: "ipv6", addr: "[::]", port: 80, public: true, process: "nginx", pid: 1204 },
  { proto: "tcp", family: "ipv4", addr: "0.0.0.0", port: 443, public: true, process: "nginx", pid: 1204 },
  { proto: "tcp", family: "ipv4", addr: "127.0.0.1", port: 3000, public: false, process: "node", pid: 23119 },
  { proto: "tcp", family: "ipv4", addr: "0.0.0.0", port: 5432, public: true, process: "postgres", pid: 1533 },
  { proto: "tcp", family: "ipv4", addr: "127.0.0.1", port: 6379, public: false, process: "redis-server", pid: 1477 },
];

const CLIENT_IPS = [
  "203.0.113.24",
  "198.51.100.7",
  "192.0.2.88",
  "203.0.113.61",
  "198.51.100.42",
  "192.0.2.155",
  "203.0.113.109",
];

const UAS = [
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15",
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
  "curl/8.5.0",
  "Wget/1.21.4",
];

const SOURCE_DEFS = [
  { id: "nginx-access", name: "nginx-access", kind: "file", path: "/var/log/nginx/access.log" },
  { id: "nginx-error", name: "nginx-error", kind: "file", path: "/var/log/nginx/error.log" },
  { id: "app", name: "app", kind: "file", path: "/srv/app/app.log" },
];

const OK_PATHS = [
  { path: "/", bytes: 4821 },
  { path: "/api/products", bytes: 6240 },
  { path: "/api/products?page=2", bytes: 5906 },
  { path: "/api/products?page=3&sort=price", bytes: 6088 },
  { path: "/cart", bytes: 3910 },
  { path: "/healthz", bytes: 15 },
  { path: "/assets/app.7f3a9c2e.js", bytes: 184320 },
  { path: "/assets/app.css", bytes: 24180 },
  { path: "/assets/logo.png", bytes: 8420 },
];

const STATIC_PATHS = ["/assets/app.7f3a9c2e.js", "/assets/app.css", "/assets/logo.png"];
const NOT_FOUND_PATHS = ["/api/products/142", "/api/products/999", "/missing", "/old-checkout"];
const REDIRECT_PATHS = ["/checkout", "/old-cart"];

const UPSTREAM_PATHS = ["/api/products", "/api/products?page=2", "/cart", "/api/checkout"];

const APP_MESSAGES = {
  info: [
    "GET /api/products 200",
    "GET /api/products?page=2 200",
    "GET /healthz 200",
    "GET /cart 200",
    "POST /api/cart/items 204",
    "GET / 200",
    "order 8412 confirmed",
    "cache warmed: 412 products",
    "session refreshed",
  ],
  debug: [
    "cache hit ratio 0.95",
    "pruned 3 expired sessions",
    "request body parsed in 2ms",
    "db pool idle=4 busy=1",
    "compiled template cart in 4ms",
  ],
  warn: [
    "sqlite busy, retrying (1)",
    "sqlite busy, retrying (2)",
    "slow query on orders took 1180ms",
    "session store latency 240ms",
  ],
  error: [
    "upstream timeout after 5000ms",
    "unhandled error in /api/checkout: database is locked",
    "failed to reserve stock for order 8412",
  ],
};

const PROCESS_DEFS = [
  {
    pid: 1533,
    ppid: 1,
    user: "postgres",
    name: "postgres",
    command:
      "/usr/lib/postgresql/16/bin/postgres -D /var/lib/postgresql/16/main -c config_file=/etc/postgresql/16/main/postgresql.conf",
    elapsed: "9-02:14:31",
    cpu: [8, 24],
    mem: [8.2, 10.6],
    rssMiB: [730, 810],
  },
  {
    pid: 1205,
    ppid: 1204,
    user: "www-data",
    name: "nginx",
    command: "nginx: worker process",
    elapsed: "9-02:14:28",
    cpu: [2.5, 7.5],
    mem: [1.2, 2.0],
    rssMiB: [120, 142],
  },
  {
    pid: 1206,
    ppid: 1204,
    user: "www-data",
    name: "nginx",
    command: "nginx: worker process",
    elapsed: "9-02:14:28",
    cpu: [2, 7],
    mem: [1.2, 2.0],
    rssMiB: [118, 140],
  },
  {
    pid: 1204,
    ppid: 1,
    user: "root",
    name: "nginx",
    command: "nginx: master process /usr/sbin/nginx -g daemon on; master_process on;",
    elapsed: "9-02:14:28",
    cpu: [1, 4.5],
    mem: [0.9, 1.4],
    rssMiB: [86, 102],
  },
  {
    pid: 1189,
    ppid: 1,
    user: "root",
    name: "dockerd",
    command: "/usr/bin/dockerd -H fd:// --containerd=/run/containerd/containerd.sock",
    elapsed: "9-02:14:26",
    cpu: [0.8, 3.8],
    mem: [1.2, 2.2],
    rssMiB: [138, 168],
  },
  {
    pid: 1477,
    ppid: 1,
    user: "redis",
    name: "redis-server",
    command: "/usr/bin/redis-server 127.0.0.1:6379",
    elapsed: "9-02:12:03",
    cpu: [0.4, 3.4],
    mem: [0.4, 0.8],
    rssMiB: [44, 56],
  },
  {
    pid: 834,
    ppid: 1,
    user: "root",
    name: "fail2ban-server",
    command: "/usr/bin/python3 /usr/bin/fail2ban-server -xf start",
    elapsed: "9-02:14:27",
    cpu: [0.2, 1.8],
    mem: [0.6, 1.1],
    rssMiB: [66, 82],
  },
  {
    pid: 812,
    ppid: 1,
    user: "root",
    name: "sshd",
    command: "sshd: /usr/sbin/sshd -D [listener] 0 of 10-100 startups",
    elapsed: "9-02:14:29",
    cpu: [0.1, 1.4],
    mem: [0.2, 0.5],
    rssMiB: [16, 22],
  },
  {
    pid: 1,
    ppid: 0,
    user: "root",
    name: "systemd",
    command: "/sbin/init",
    elapsed: "9-02:14:33",
    cpu: [0.1, 0.9],
    mem: [0.3, 0.6],
    rssMiB: [29, 38],
  },
  {
    pid: 756,
    ppid: 1,
    user: "root",
    name: "cron",
    command: "/usr/sbin/cron -f",
    elapsed: "9-02:14:30",
    cpu: [0, 0.4],
    mem: [0.1, 0.3],
    rssMiB: [10, 15],
  },
  {
    pid: 1012,
    ppid: 1,
    user: "root",
    name: "unattended-upgr",
    command: "/usr/bin/python3 /usr/share/unattended-upgrades/unattended-upgrade-shutdown --wait-for-signal",
    elapsed: "9-02:14:05",
    cpu: [0, 0.3],
    mem: [0.4, 0.9],
    rssMiB: [50, 66],
  },
];

// ------------------------------------------------------------------ log text builders

function makeAccessText(atMs, ip, method, path, status, bytes, ua) {
  return (
    ip +
    " - - [" +
    nginxAccessTime(atMs) +
    '] "' +
    method +
    " " +
    path +
    ' HTTP/1.1" ' +
    status +
    " " +
    bytes +
    ' "-" "' +
    ua +
    '"'
  );
}

function makeNginxErrorText(atMs, workerPid, connId, client, method, path) {
  return (
    nginxErrorTime(atMs) +
    " [error] " +
    workerPid +
    "#" +
    workerPid +
    ": *" +
    connId +
    " connect() failed (111: Connection refused) while connecting to upstream, client: " +
    client +
    ', server: shop.example.test, request: "' +
    method +
    " " +
    path +
    ' HTTP/1.1", upstream: "http://127.0.0.1:3000' +
    path +
    '", host: "shop.example.test"'
  );
}

function makeAppText(atMs, level, msg, reqId, ms) {
  return JSON.stringify({ time: iso(atMs), level, msg, reqId, ms });
}

function accessLevel(status) {
  if (status >= 500) return "error";
  if (status >= 400) return "warn";
  return "info";
}

// Tick 0 backlog: 40 lines over the ~4 minutes before the run starts. The scripted list
// holds 21 access lines, 6 error lines in two short bursts of three, and 13 app JSON lines.
const BACKLOG = [
  { dt: -228, type: "access", ip: "203.0.113.24", method: "GET", path: "/", status: 200, bytes: 4821, ua: UAS[0] },
  { dt: -221, type: "access", ip: "198.51.100.7", method: "GET", path: "/api/products", status: 200, bytes: 6240, ua: UAS[1] },
  { dt: -214, type: "access", ip: "203.0.113.61", method: "GET", path: "/assets/app.7f3a9c2e.js", status: 200, bytes: 184320, ua: UAS[2] },
  { dt: -207, type: "app", level: "debug", msg: "cache hit ratio 0.94" },
  { dt: -201, type: "access", ip: "192.0.2.88", method: "GET", path: "/healthz", status: 200, bytes: 15, ua: UAS[4] },
  { dt: -196, type: "access", ip: "198.51.100.42", method: "GET", path: "/api/products?page=2&sort=price", status: 200, bytes: 5980, ua: UAS[2] },
  { dt: -190, type: "app", level: "info", msg: "GET /api/products 200" },
  { dt: -184, type: "access", ip: "203.0.113.24", method: "GET", path: "/api/products/142", status: 404, bytes: 162, ua: UAS[0] },
  { dt: -178, type: "app", level: "warn", msg: "sqlite busy, retrying (1)" },
  { dt: -172, type: "access", ip: "203.0.113.24", method: "GET", path: "/api/products", status: 502, bytes: 157, ua: UAS[0] },
  { dt: -171, type: "nginx-error", workerPid: 1205, client: "203.0.113.24", method: "GET", path: "/api/products" },
  { dt: -170, type: "nginx-error", workerPid: 1206, client: "198.51.100.7", method: "GET", path: "/cart" },
  { dt: -169, type: "nginx-error", workerPid: 1205, client: "203.0.113.61", method: "GET", path: "/api/products" },
  { dt: -168, type: "access", ip: "198.51.100.7", method: "GET", path: "/cart", status: 502, bytes: 157, ua: UAS[3] },
  { dt: -166, type: "app", level: "error", msg: "upstream timeout after 5000ms" },
  { dt: -162, type: "access", ip: "192.0.2.88", method: "GET", path: "/cart", status: 200, bytes: 3910, ua: UAS[2] },
  { dt: -155, type: "access", ip: "203.0.113.61", method: "GET", path: "/assets/app.7f3a9c2e.js", status: 304, bytes: 0, ua: UAS[0] },
  { dt: -148, type: "app", level: "info", msg: "POST /api/cart/items 204" },
  { dt: -141, type: "access", ip: "203.0.113.61", method: "POST", path: "/api/cart/items", status: 204, bytes: 0, ua: UAS[0] },
  { dt: -134, type: "access", ip: "198.51.100.42", method: "GET", path: "/api/products?page=3&sort=price", status: 200, bytes: 6021, ua: UAS[1] },
  { dt: -127, type: "app", level: "debug", msg: "pruned 4 expired sessions" },
  { dt: -121, type: "access", ip: "192.0.2.88", method: "GET", path: "/api/products?page=999", status: 404, bytes: 162, ua: UAS[2] },
  { dt: -114, type: "access", ip: "203.0.113.24", method: "GET", path: "/checkout", status: 301, bytes: 178, ua: UAS[0] },
  { dt: -108, type: "app", level: "info", msg: "GET /healthz 200" },
  { dt: -102, type: "access", ip: "198.51.100.7", method: "GET", path: "/healthz", status: 200, bytes: 15, ua: UAS[4] },
  { dt: -90, type: "app", level: "debug", msg: "cache hit ratio 0.96" },
  { dt: -79, type: "access", ip: "203.0.113.61", method: "GET", path: "/api/products?page=1", status: 200, bytes: 6412, ua: UAS[1] },
  { dt: -75, type: "access", ip: "192.0.2.88", method: "GET", path: "/cart", status: 200, bytes: 3884, ua: UAS[2] },
  { dt: -71, type: "app", level: "warn", msg: "sqlite busy, retrying (1)" },
  { dt: -66, type: "app", level: "warn", msg: "slow query on orders took 1180ms" },
  { dt: -62, type: "nginx-error", workerPid: 1206, client: "203.0.113.61", method: "GET", path: "/api/products?page=2" },
  { dt: -61, type: "nginx-error", workerPid: 1205, client: "203.0.113.61", method: "GET", path: "/api/products?page=2" },
  { dt: -60, type: "nginx-error", workerPid: 1206, client: "198.51.100.42", method: "POST", path: "/api/checkout" },
  { dt: -59, type: "access", ip: "203.0.113.61", method: "GET", path: "/api/products?page=2", status: 502, bytes: 157, ua: UAS[1] },
  { dt: -58, type: "access", ip: "198.51.100.42", method: "POST", path: "/api/checkout", status: 500, bytes: 178, ua: UAS[2] },
  { dt: -54, type: "app", level: "error", msg: "upstream timeout after 5000ms" },
  { dt: -46, type: "app", level: "info", msg: "GET /api/products?page=2 200" },
  { dt: -38, type: "access", ip: "203.0.113.24", method: "GET", path: "/api/products?page=2", status: 200, bytes: 5910, ua: UAS[0] },
  { dt: -24, type: "app", level: "info", msg: "order 8412 confirmed" },
  { dt: -6, type: "access", ip: "198.51.100.7", method: "GET", path: "/healthz", status: 200, bytes: 15, ua: UAS[4] },
];

// ------------------------------------------------------------------ factory

function createDemo(options = {}) {
  const opts = options || {};
  const rawInterval = Number(opts.intervalMs);
  const intervalMs = Number.isFinite(rawInterval) && rawInterval > 0 ? rawInterval : DEFAULT_INTERVAL_MS;
  const rawSeed = opts.seed === undefined ? DEFAULT_SEED : Number(opts.seed);
  const seed = (Number.isFinite(rawSeed) ? rawSeed : DEFAULT_SEED) >>> 0;
  let baseMs = Date.now();
  if (opts.now !== undefined) {
    const rawNow = opts.now instanceof Date ? opts.now.getTime() : Number(opts.now);
    if (Number.isFinite(rawNow)) baseMs = rawNow;
  }

  let tick = 0;
  let closedTick = null; // tick most recently closed by logs.collect(), shared with its sqlite call

  // system/network/processes read the current tick. sqlite.collect() calls that follow
  // logs.collect() share the tick those logs just closed, until another component or the
  // next logs.collect() begins the following snapshot.
  function readTick(component) {
    if (component === "sqlite" && closedTick !== null) return closedTick;
    closedTick = null;
    return tick;
  }

  function readLogsTick() {
    closedTick = null; // a closed tick not consumed by sqlite expires at the next log call
    return tick;
  }

  // ================================================================ system

  function buildSystem(t) {
    const rng = rngFor(seed, t, "system");
    const inBurst = t >= 8 && t <= 12;

    // CPU usage: 18-45% normally; ticks 8-12 burst toward 82%.
    let usagePct;
    if (inBurst) {
      const profile = [58, 74, 82, 79.5, 64];
      const jitter = t === 10 ? 0 : (rng() - 0.5) * 2.4;
      usagePct = round1(clamp(profile[t - 8] + jitter, 52, 82));
    } else {
      const base = 30.5 + 8.5 * Math.sin(t * 0.52 + 0.4) + 3.5 * Math.sin(t * 0.19 + 1.7) + (rng() - 0.5) * 6;
      usagePct = round1(clamp(base, 18, 45));
    }

    const coreRng = rngFor(seed, t, "system-cores");
    const perCore = [];
    const spread = inBurst ? 26 : 18;
    for (let i = 0; i < CPU_CORES; i++) {
      perCore.push(round1(clamp(usagePct + (coreRng() - 0.5) * spread, 2, 99)));
    }

    // Memory: 58-72% of 8 GiB; swap steady at 0.4 of 2 GiB.
    const memRng = rngFor(seed, t, "system-mem");
    const memPct = round2(clamp(65 + 5.2 * Math.sin(t * 0.33 + 0.8) + (memRng() - 0.5) * 3.2, 58, 72));
    const memUsed = Math.round((MEM_TOTAL * memPct) / 100);
    const mem = {
      totalBytes: MEM_TOTAL,
      usedBytes: memUsed,
      availableBytes: MEM_TOTAL - memUsed,
      usedPct: round2((memUsed / MEM_TOTAL) * 100),
      swapTotalBytes: SWAP_TOTAL,
      swapUsedBytes: SWAP_USED,
      swapUsedPct: round1((SWAP_USED / SWAP_TOTAL) * 100),
    };

    // Load average follows CPU and stays inside 0.4-2.1.
    const loadRng = rngFor(seed, t, "system-load");
    const stress = clamp((usagePct - 18) / 64, 0, 1);
    const l1 = clamp(0.45 + stress * 1.15 + 0.55 * (0.5 + 0.5 * Math.sin(t * 0.47 + 0.6)) + (loadRng() - 0.5) * 0.25, 0.4, 2.1);
    const l5 = clamp(0.42 + stress * 0.8 + 0.5 * (0.5 + 0.5 * Math.sin(t * 0.31 + 1.2)) + (loadRng() - 0.5) * 0.16, 0.4, 2.1);
    const l15 = clamp(0.44 + stress * 0.5 + 0.38 * (0.5 + 0.5 * Math.sin(t * 0.17 + 2)) + (loadRng() - 0.5) * 0.1, 0.4, 2.1);
    const load = [round2(l1), round2(l5), round2(l15)];

    const uptimeSec = UPTIME_BASE_SEC + (t * intervalMs) / 1000;

    // Disks: / steady at 14 of 38 GiB, /var starts at 86.88% and creeps
    // +0.02 percentage points per tick, /boot steady at 0.2 of 1 GiB.
    const rootTotal = 38 * GIB;
    const rootUsed = 14 * GIB;
    const varTotal = 96 * GIB;
    const varPct = Math.min(94, 86.875 + 0.02 * t);
    const varUsed = Math.min(Math.round((varTotal * 94) / 100), Math.round((varTotal * varPct) / 100));
    const bootTotal = 1 * GIB;
    const bootUsed = Math.round(0.2 * GIB);
    const disks = [
      {
        mount: "/",
        fs: "ext4",
        totalBytes: rootTotal,
        usedBytes: rootUsed,
        availBytes: rootTotal - rootUsed,
        usedPct: round2((rootUsed / rootTotal) * 100),
      },
      {
        mount: "/var",
        fs: "ext4",
        totalBytes: varTotal,
        usedBytes: varUsed,
        availBytes: varTotal - varUsed,
        usedPct: round2((varUsed / varTotal) * 100),
      },
      {
        mount: "/boot",
        fs: "xfs",
        totalBytes: bootTotal,
        usedBytes: bootUsed,
        availBytes: bootTotal - bootUsed,
        usedPct: round2((bootUsed / bootTotal) * 100),
      },
    ];

    // Core temperatures: 4 cores in 41-55 C, warmer during CPU bursts.
    const tempRng = rngFor(seed, t, "system-temps");
    const temps = [];
    for (let i = 0; i < CPU_CORES; i++) {
      const c = 43 + usagePct * 0.105 + (tempRng() - 0.5) * 5;
      temps.push({ label: "Core " + i, celsius: round1(clamp(c, 41, 55)) });
    }

    return {
      cpu: { model: CPU_MODEL, cores: CPU_CORES, usagePct, perCore },
      mem,
      load,
      uptimeSec,
      disks,
      temps,
    };
  }

  // ================================================================ network

  const ETH_RX_BASE = 14820000000;
  const ETH_TX_BASE = 3410000000;
  const LO_RX_BASE = 84000000;
  const LO_TX_BASE = 81500000;

  function ethRxRate(t) {
    const r = rngFor(seed, t, "net-rx");
    if (t === 16) return Math.round((5.4 + r() * 1.2) * MIB);
    if (t === 17) return Math.round((9.0 + r() * 2.0) * MIB);
    if (t === 18) return Math.round((6.2 + r() * 1.8) * MIB);
    return Math.round((40 + r() * 520 + 330 * (0.5 + 0.5 * Math.sin(t * 0.57 + 0.4))) * KIB);
  }

  function ethTxRate(t) {
    const r = rngFor(seed, t, "net-tx");
    if (t >= 16 && t <= 18) return Math.round((1.6 + r() * 2.2) * MIB);
    const rxK = ethRxRate(t) / KIB;
    return Math.round(clamp(rxK * (0.22 + r() * 0.28), 12, 420) * KIB);
  }

  function loRxRate(t) {
    const r = rngFor(seed, t, "net-lo-rx");
    return Math.round((4 + r() * 12 + 4 * (0.5 + 0.5 * Math.sin(t * 0.6))) * KIB);
  }

  function loTxRate(t) {
    const r = rngFor(seed, t, "net-lo-tx");
    return Math.round(loRxRate(t) * (0.88 + r() * 0.08));
  }

  // Cumulative counters start at the tick-0 baseline. Every later tick adds exactly
  // rate(t) * intervalMs / 1000 bytes, so (bytes[t] - bytes[t-1]) / dt equals the rate
  // reported at tick t for every interface, just like a live counter delta.
  function cumulativeReader(startBytes, rateFn) {
    const totals = [];
    let sum = startBytes;
    return function bytesAt(t) {
      while (totals.length < t) {
        sum += Math.round((rateFn(totals.length + 1) * intervalMs) / 1000);
        totals.push(sum);
      }
      return t === 0 ? startBytes : totals[t - 1];
    };
  }

  const ethRxBytesAt = cumulativeReader(ETH_RX_BASE, ethRxRate);
  const ethTxBytesAt = cumulativeReader(ETH_TX_BASE, ethTxRate);
  const loRxBytesAt = cumulativeReader(LO_RX_BASE, loRxRate);
  const loTxBytesAt = cumulativeReader(LO_TX_BASE, loTxRate);

  const CONNECTION_TOP = [
    { remoteAddr: "203.0.113.24", remotePort: 443, state: "ESTABLISHED", count: 9 },
    { remoteAddr: "198.51.100.7", remotePort: 80, state: "ESTABLISHED", count: 5 },
    { remoteAddr: "203.0.113.61", remotePort: 443, state: "ESTABLISHED", count: 3 },
    { remoteAddr: "192.0.2.88", remotePort: 5432, state: "ESTABLISHED", count: 2 },
    { remoteAddr: "198.51.100.42", remotePort: 80, state: "ESTABLISHED", count: 2 },
  ];

  function buildNetwork(t) {
    const rng = rngFor(seed, t, "network-conns");
    const established = 23 + Math.floor(rng() * 19); // 23..41
    const tcp = Math.min(48, Math.max(26, established + 3 + Math.floor(rng() * 7))); // 26..48
    const udp = 6;

    const eth0 = {
      name: "eth0",
      addresses: [
        { family: "IPv4", address: "10.0.0.24", internal: false },
        { family: "IPv6", address: "fe80::216:3eff:fe47:9a2c", internal: false },
      ],
      rxBytes: ethRxBytesAt(t),
      txBytes: ethTxBytesAt(t),
      rxBps: ethRxRate(t),
      txBps: ethTxRate(t),
    };
    const lo = {
      name: "lo",
      addresses: [
        { family: "IPv4", address: "127.0.0.1", internal: true },
        { family: "IPv6", address: "::1", internal: true },
      ],
      rxBytes: loRxBytesAt(t),
      txBytes: loTxBytesAt(t),
      rxBps: loRxRate(t),
      txBps: loTxRate(t),
    };

    return {
      interfaces: [eth0, lo],
      ports: PORTS.map((p) => ({ ...p })),
      connections: {
        tcp,
        udp,
        established,
        total: tcp + udp,
        top: CONNECTION_TOP.map((c) => ({ ...c })),
      },
    };
  }

  // ================================================================ processes

  function buildProcesses(t) {
    const rows = [];

    // node app server: 38-72% CPU normally, 96% at ticks 9-11.
    const nodeCpuRng = rngFor(seed, t, "proc-node-cpu");
    let nodeCpu;
    if (t >= 9 && t <= 11) nodeCpu = 96;
    else nodeCpu = 38 + nodeCpuRng() * 34;
    const nodeMemRng = rngFor(seed, t, "proc-node-mem");
    const nodeMem = round1(6.2 + nodeMemRng() * 1.6);
    const nodeRss = Math.round((520 + nodeMemRng() * 14) * MIB);
    rows.push({
      pid: 23119,
      ppid: 1,
      user: "app",
      name: "node",
      command: "node /srv/app/server.js",
      cpuPct: round1(nodeCpu),
      memPct: nodeMem,
      rssBytes: nodeRss,
      elapsed: "3-04:12:07",
    });

    for (let i = 0; i < PROCESS_DEFS.length; i++) {
      const def = PROCESS_DEFS[i];
      const r = rngFor(seed, t, "proc-" + i);
      const cpuPct = round1(def.cpu[0] + r() * (def.cpu[1] - def.cpu[0]));
      const memPct = round2(def.mem[0] + r() * (def.mem[1] - def.mem[0]));
      const rssBytes = Math.round((def.rssMiB[0] + r() * (def.rssMiB[1] - def.rssMiB[0])) * MIB);
      rows.push({
        pid: def.pid,
        ppid: def.ppid,
        user: def.user,
        name: def.name,
        command: def.command,
        cpuPct,
        memPct,
        rssBytes,
        elapsed: def.elapsed,
      });
    }

    rows.sort((a, b) => b.cpuPct - a.cpuPct || a.pid - b.pid);
    return rows;
  }

  // ================================================================ logs

  const sourceState = SOURCE_DEFS.map((def) => ({
    def,
    lineCount: 0,
    errorCount: 0,
    warnCount: 0,
    lastAt: null,
  }));
  let nextLineId = 0;

  function sourceIndex(sourceId) {
    for (let i = 0; i < SOURCE_DEFS.length; i++) if (SOURCE_DEFS[i].id === sourceId) return i;
    return 0;
  }

  function commitLines(rawLines) {
    const out = [];
    for (const raw of rawLines) {
      const idx = sourceIndex(raw.sourceId);
      const st = sourceState[idx];
      nextLineId += 1;
      st.lineCount += 1;
      if (raw.level === "error") st.errorCount += 1;
      else if (raw.level === "warn") st.warnCount += 1;
      st.lastAt = raw.at;
      out.push({
        id: nextLineId,
        at: raw.at,
        source: raw.sourceId,
        sourceName: st.def.name,
        level: raw.level,
        text: raw.text,
      });
    }
    return out;
  }

  function snapshotSources() {
    return sourceState.map((st) => ({
      id: st.def.id,
      name: st.def.name,
      kind: st.def.kind,
      path: st.def.path,
      lineCount: st.lineCount,
      errorCount: st.errorCount,
      warnCount: st.warnCount,
      lastAt: st.lastAt,
    }));
  }

  function buildBacklog() {
    const r = rngFor(seed, 0, "logs-backlog");
    const raw = [];
    for (let i = 0; i < BACKLOG.length; i++) {
      const spec = BACKLOG[i];
      const offsetMs = spec.dt * 1000;
      const at = iso(baseMs + offsetMs);
      const textMs = TEXT_EPOCH_MS + offsetMs;
      if (spec.type === "access") {
        raw.push({
          sourceId: "nginx-access",
          at,
          level: accessLevel(spec.status),
          text: makeAccessText(textMs, spec.ip, spec.method, spec.path, spec.status, spec.bytes, spec.ua),
        });
      } else if (spec.type === "nginx-error") {
        raw.push({
          sourceId: "nginx-error",
          at,
          level: "error",
          text: makeNginxErrorText(textMs, spec.workerPid, 4800 + Math.floor(r() * 400), spec.client, spec.method, spec.path),
        });
      } else {
        const ms = 12 + Math.floor(r() * 169);
        const reqId = hex(r, 6);
        raw.push({
          sourceId: "app",
          at,
          level: spec.level,
          text: makeAppText(textMs, spec.level, spec.msg, reqId, ms),
        });
      }
    }
    return raw;
  }

  function pickAccess(r, mode) {
    const ip = pick(r, CLIENT_IPS);
    const ua = pick(r, UAS);
    if (mode === "502") {
      const path = pick(r, UPSTREAM_PATHS);
      return { ip, method: path === "/api/checkout" ? "POST" : "GET", path, status: 502, bytes: 157, ua };
    }
    if (mode === "success") {
      const u = r();
      if (u < 0.68) {
        const route = pick(r, OK_PATHS);
        return { ip, method: "GET", path: route.path, status: 200, bytes: route.bytes, ua };
      }
      if (u < 0.88) return { ip, method: "GET", path: pick(r, STATIC_PATHS), status: 304, bytes: 0, ua };
      return { ip, method: "POST", path: "/api/cart/items", status: 204, bytes: 0, ua };
    }
    const u = r();
    // Mostly healthy traffic: 200/204/304 dominate, 301 and 404 are occasional, and
    // 500/502 stay rare (1.5%) so the bursts at ticks 8-12 and 20-23 stand out.
    if (u < 0.58) {
      const route = pick(r, OK_PATHS);
      return { ip, method: "GET", path: route.path, status: 200, bytes: route.bytes, ua };
    }
    if (u < 0.73) return { ip, method: "GET", path: pick(r, STATIC_PATHS), status: 304, bytes: 0, ua };
    if (u < 0.85) return { ip, method: "POST", path: "/api/cart/items", status: 204, bytes: 0, ua };
    if (u < 0.9) return { ip, method: "GET", path: pick(r, REDIRECT_PATHS), status: 301, bytes: 178, ua };
    if (u < 0.985) return { ip, method: "GET", path: pick(r, NOT_FOUND_PATHS), status: 404, bytes: 162, ua };
    if (r() < 0.5) return { ip, method: "POST", path: "/api/checkout", status: 500, bytes: 178, ua };
    return { ip, method: "GET", path: pick(r, UPSTREAM_PATHS), status: 502, bytes: 157, ua };
  }

  function pickApp(r, forcedLevel) {
    let level = forcedLevel;
    if (!level) {
      // Background app errors are rare (2.5%): error spikes come from the burst ticks, so
      // the 5-minute error count stays in the notice band between bursts instead of
      // hovering at the warn threshold forever.
      const u = r();
      if (u < 0.55) level = "info";
      else if (u < 0.8) level = "debug";
      else if (u < 0.975) level = "warn";
      else level = "error";
    }
    let msg = pick(r, APP_MESSAGES[level]);
    if (forcedLevel === "error" && r() < 0.65) msg = "upstream timeout after 5000ms";
    const reqId = hex(r, 6);
    const ms = 12 + Math.floor(r() * 169); // 12..180
    return { level, msg, reqId, ms };
  }

  function isBurstTick(t) {
    return (t >= 8 && t <= 12) || (t >= 20 && t <= 23);
  }

  // Tick t >= 1: 2-6 new lines timestamped inside this tick's interval.
  function buildTickLines(t) {
    const burst = isBurstTick(t);
    const r = rngFor(seed, t, "logs-tick");
    const specs = [];

    if (burst) {
      const firstWorker = r() < 0.5 ? 1205 : 1206;
      const secondWorker = firstWorker === 1205 ? 1206 : 1205;
      specs.push({
        type: "nginx-error",
        workerPid: firstWorker,
        client: pick(r, CLIENT_IPS),
        method: "GET",
        path: pick(r, UPSTREAM_PATHS),
      });
      specs.push({
        type: "nginx-error",
        workerPid: secondWorker,
        client: pick(r, CLIENT_IPS),
        method: "GET",
        path: pick(r, ["/api/products", "/api/products?page=2", "/cart"]),
      });
      specs.push({ type: "access", ...pickAccess(r, "502") });
      if (t === 9 || t === 10 || t === 11 || t === 21 || t === 22) {
        const app = pickApp(r, "error");
        app.msg = "upstream timeout after 5000ms";
        specs.push({ type: "app", ...app });
      } else {
        specs.push({ type: "app", ...pickApp(r) });
      }
      specs.push({ type: "access", ...pickAccess(r, "success") });
    } else {
      const count = 2 + Math.floor(r() * 5); // 2..6
      specs.push({ type: "access", ...pickAccess(r) });
      specs.push({ type: "app", ...pickApp(r) });
      for (let i = 2; i < count; i++) {
        if (r() < 0.58) specs.push({ type: "access", ...pickAccess(r) });
        else specs.push({ type: "app", ...pickApp(r) });
      }
    }

    const total = specs.length;
    const raw = [];
    for (let i = 0; i < total; i++) {
      const spec = specs[i];
      // Tick t's batch covers the interval that ends at the tick-t snapshot
      // (base + (t-1)*interval, base + t*interval], so lines never sit in the future.
      const within = Math.round(((i + 1) * intervalMs) / (total + 1));
      const offsetMs = (t - 1) * intervalMs + within;
      const at = iso(baseMs + offsetMs);
      const textMs = TEXT_EPOCH_MS + offsetMs;
      if (spec.type === "nginx-error") {
        raw.push({
          sourceId: "nginx-error",
          at,
          level: "error",
          text: makeNginxErrorText(textMs, spec.workerPid, 4800 + ((t * 137 + i * 53) % 900), spec.client, spec.method, spec.path),
        });
      } else if (spec.type === "access") {
        raw.push({
          sourceId: "nginx-access",
          at,
          level: accessLevel(spec.status),
          text: makeAccessText(textMs, spec.ip, spec.method, spec.path, spec.status, spec.bytes, spec.ua),
        });
      } else {
        raw.push({
          sourceId: "app",
          at,
          level: spec.level,
          text: makeAppText(textMs, spec.level, spec.msg, spec.reqId, spec.ms),
        });
      }
    }
    return raw;
  }

  function collectLogs() {
    const t = readLogsTick();
    const raw = t === 0 ? buildBacklog() : buildTickLines(t);
    const newLines = commitLines(raw);
    const sources = snapshotSources();
    tick = t + 1;
    closedTick = t;
    return { sources, newLines };
  }

  // ================================================================ sqlite

  const ordersDeltaCache = [0]; // index t = rows added since tick 0, sum of growth(1..t)
  function ordersDelta(t) {
    while (ordersDeltaCache.length <= t) {
      const i = ordersDeltaCache.length;
      const r = rngFor(seed, i, "sqlite-orders");
      ordersDeltaCache.push(ordersDeltaCache[i - 1] + 3 + Math.floor(r() * 7)); // 3..9 rows/tick
    }
    return ordersDeltaCache[t];
  }

  function buildSqlite(t) {
    const r = rngFor(seed, t, "sqlite-wal");
    // WAL wave: swings across 38-43.8 MiB (39.8-45.9 MB, inside the 38-46 band in either
    // unit) around 41 MiB as checkpoints and writes trade off.
    const walMiB = clamp(40.9 + 2.9 * Math.sin(t * 0.85 + 0.5) + (r() - 0.5) * 0.5, 38, 43.8);
    const walBytes = Math.round(walMiB * MIB);
    const pageSize = 4096;
    const pageCount = 52352 + t; // one 4 KiB page per tick: grows slightly, stays coherent
    const shop = {
      id: "shop.sqlite",
      name: "shop.sqlite",
      path: "/srv/app/data/shop.sqlite",
      sizeBytes: pageCount * pageSize,
      walBytes,
      shmBytes: 32768,
      pageSize,
      pageCount,
      freelistCount: 1180,
      tableCount: 5,
      tables: [
        { name: "orders", rows: 1412640 + ordersDelta(t), columns: 14 },
        { name: "order_items", rows: 3208441, columns: 9 },
        { name: "products", rows: 412, columns: 11 },
        { name: "customers", rows: 48210, columns: 8 },
        { name: "schema_migrations", rows: 31, columns: 2 },
      ],
      ok: true,
      error: null,
    };
    const sessionPages = 487;
    const sessions = {
      id: "sessions.sqlite",
      name: "sessions.sqlite",
      path: "/srv/app/data/sessions.sqlite",
      sizeBytes: sessionPages * 4096,
      walBytes: 12288,
      shmBytes: 32768,
      pageSize: 4096,
      pageCount: sessionPages,
      freelistCount: 2,
      tableCount: 2,
      tables: [
        { name: "sessions", rows: 1204, columns: 4 },
        { name: "remember_tokens", rows: 89, columns: 5 },
      ],
      ok: true,
      error: null,
    };
    return [sessions, shop]; // SPEC §6: sorted by name
  }

  // ================================================================ public surface

  return {
    meta: { ...META },
    system: {
      collect(prev) {
        return buildSystem(readTick("system"));
      },
    },
    network: {
      collect(prev) {
        return buildNetwork(readTick("network"));
      },
    },
    processes: {
      collect() {
        return buildProcesses(readTick("processes"));
      },
    },
    logs: {
      collect: collectLogs,
    },
    sqlite: {
      collect() {
        return { dbs: buildSqlite(readTick("sqlite")) };
      },
    },
  };
}

module.exports = { createDemo };
