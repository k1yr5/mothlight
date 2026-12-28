'use strict';

/**
 * System collector (docs/SPEC.md §6 system, §7 system bullet).
 *
 *   const collector = createSystemCollector({ platform, ... });
 *   collector.collect(prev) -> snapshot.system
 *
 * Every dependency is injectable so tests never touch the host OS:
 *   platform    'linux' | 'darwin' | 'win32' | ...     (default process.platform)
 *   cpus        () => os.cpus() shaped array           (default os.cpus)
 *   totalmem    () => bytes                            (default os.totalmem)
 *   freemem     () => bytes                            (default os.freemem)
 *   loadavg     () => [l1, l5, l15]                    (default os.loadavg)
 *   uptime      () => seconds                          (default os.uptime)
 *   hostProc    procfs mount point                     (default '/proc')
 *   thermalDir  thermal zone directory                 (default '/sys/class/thermal')
 *   readFile    (path) => text | null                  (default fs.readFileSync utf8; errors -> null)
 *   readdir     (path) => names[] | null               (default fs.readdirSync; errors -> null)
 *   statfs      (path) => fs.statfsSync shaped object  (default fs.statfsSync)
 *   execFn      (file, args, options) => stdout | null (default execFileSync with 1500 ms timeout; errors -> null)
 *
 * CPU usage comes from deltas of the per-core times between calls; the first
 * call (and any core whose counters did not advance or whose model changed)
 * uses busy/total since boot. `collect(prev)` accepts the previous snapshot
 * (or a cpu times snapshot `{ model, speed, times }` / array of those, or
 * `prev.cpu.times`) and prefers its counters as the delta baseline; the
 * returned cpu carries the raw counters as a non-enumerable `times` array so
 * a plain snapshot round-trip through the caller keeps working. Without a
 * usable prev the collector falls back to its own last observed counters.
 * Never throws: failing readers yield empty sections.
 */

const os = require('node:os');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { parseMeminfo, parseDf, filterDisks, dedupeDisks, parseThermal, zeroMem, round1, clampPct } = require('../parse/system.js');

const DF_TIMEOUT_MS = 1500;
const DF_MAX_BUFFER = 1024 * 1024;
const EXEC_DEFAULTS = {
  timeout: DF_TIMEOUT_MS,
  encoding: 'utf8',
  windowsHide: true,
  stdio: ['ignore', 'pipe', 'ignore'],
  maxBuffer: DF_MAX_BUFFER,
};
// Keep df in the C locale so localized digits, separators or headers can
// never change what parseDf sees.
const DF_ENV = { ...process.env, LC_ALL: 'C', LANG: 'C' };
const THERMAL_DIR = '/sys/class/thermal';
const DRIVE_LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('');
const MEM_TOTAL_TOLERANCE = 0.05;

function defaultReadFile(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function defaultReaddir(dir) {
  try {
    return fs.readdirSync(dir);
  } catch {
    return null;
  }
}

function defaultStatfs(target) {
  return fs.statfsSync(target);
}

function defaultExecFn(file, args, options) {
  // The wrapper itself guarantees the 1500 ms timeout and text decoding even
  // when called without options; explicit defined options win.
  const merged = { ...EXEC_DEFAULTS };
  if (options && typeof options === 'object') {
    for (const key of Object.keys(options)) {
      if (options[key] !== undefined) merged[key] = options[key];
    }
  }
  try {
    return execFileSync(file, Array.isArray(args) ? args : [], merged);
  } catch (err) {
    // df exits non-zero when any single mount is unreadable (for example a
    // FUSE or network mount returning EACCES) yet still prints every readable
    // row to stdout. Keep that output; timeouts, signals and spawn failures
    // (status null) still yield null so the caller falls back to statfs.
    if (err && typeof err.status === 'number' && err.status !== 0 && err.signal == null && err.stdout) {
      const out = typeof err.stdout === 'string' ? err.stdout : Buffer.from(err.stdout).toString('utf8');
      if (out.trim()) return out;
    }
    return null;
  }
}

function attempt(fn, fallback) {
  try {
    const value = fn();
    return value === undefined || value === null ? fallback : value;
  } catch {
    return fallback;
  }
}

function toNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (typeof value === 'bigint') return Number(value);
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function emptyCpu() {
  return { model: null, cores: 0, usagePct: 0, perCore: [] };
}

function emptySystem() {
  return { cpu: emptyCpu(), mem: zeroMem(), load: null, uptimeSec: 0, disks: [], temps: [] };
}

/** Sum os.cpus()-style times into { idle, total }. iowait counts as idle. */
// Linux already includes guest/guest_nice inside user/nice; counting the
// guest fields again would inflate both `total` and `busy`.
const GUEST_TIME_KEYS = new Set(['guest', 'guestNice', 'guest_nice']);

function timesTotals(times) {
  let idle = 0;
  let total = 0;
  if (!times || typeof times !== 'object') return { idle, total };
  for (const key of Object.keys(times)) {
    if (GUEST_TIME_KEYS.has(key)) continue;
    const n = Number(times[key]);
    if (!Number.isFinite(n) || n <= 0) continue;
    total += n;
    if (key === 'idle' || key === 'iowait') idle += n;
  }
  return { idle, total };
}

const TIME_KEYS = ['user', 'nice', 'sys', 'system', 'idle', 'iowait', 'irq', 'softirq', 'steal', 'guest', 'guestNice'];

/** Normalise one os.cpus()-shaped entry to { model, speed, times }. */
function cpuEntrySnapshot(item) {
  const core = item && typeof item === 'object' ? item : {};
  let times = {};
  if (core.times && typeof core.times === 'object') {
    times = { ...core.times };
  } else if (TIME_KEYS.some((key) => key in core)) {
    // A bare times object ({ user, idle, ... }) without the wrapper.
    for (const key of TIME_KEYS) {
      if (key in core) times[key] = core[key];
    }
  }
  return {
    model: core.model === undefined ? null : core.model,
    speed: core.speed === undefined ? null : core.speed,
    times,
  };
}

/**
 * Pull a per-core times baseline out of a previous snapshot. Accepts:
 *   { cpu: { times: [{ model, speed, times }, ...] } }   (our own snapshot)
 *   [{ model, speed, times }, ...]                       (raw cpus() shape)
 *   { model, speed, times: { user, idle, ... } }         (single core)
 *   { times: [...] } / { times: { ... } }
 * Returns [{ model, speed, times }] or null when nothing usable is present.
 */
function prevCpuSnapshot(prev) {
  if (!prev || typeof prev !== 'object') return null;
  let list = null;
  if (Array.isArray(prev)) list = prev;
  else if (prev.cpu && typeof prev.cpu === 'object' && prev.cpu.times !== undefined) list = prev.cpu.times;
  else if (prev.times !== undefined) list = prev.times;

  if (Array.isArray(list)) {
    if (list.length === 0) return null;
    return list.map(cpuEntrySnapshot);
  }
  if (list && typeof list === 'object') {
    // Single-core times object: the wrapper may be `{ model, speed, times }`
    // or a snapshot's `{ cpu: { model, speed, times } }`.
    const owner = prev.cpu && typeof prev.cpu === 'object' && !Array.isArray(prev.cpu) ? prev.cpu : prev;
    const model = prev.model !== undefined ? prev.model : owner.model;
    const speed = prev.speed !== undefined ? prev.speed : owner.speed;
    return [
      {
        model: model === undefined ? null : model,
        speed: speed === undefined ? null : speed,
        times: { ...list },
      },
    ];
  }
  if (!Array.isArray(prev) && !prev.cpu && TIME_KEYS.some((key) => key in prev)) {
    return [cpuEntrySnapshot(prev)];
  }
  return null;
}

/** Convert a statfsSync() result into a snapshot disk entry, or null. */
function diskFromStatfs(mount, fsName, st) {
  if (!st || typeof st !== 'object') return null;
  const bsize = toNumber(st.bsize);
  const blocks = toNumber(st.blocks);
  if (!(bsize > 0) || !(blocks > 0)) return null;
  const bfree = Math.min(Math.max(toNumber(st.bfree), 0), blocks);
  const bavail = st.bavail === undefined ? bfree : Math.min(Math.max(toNumber(st.bavail), 0), blocks);
  const totalBytes = Math.round(bsize * blocks);
  const usedBytes = Math.round(Math.min(Math.max((blocks - bfree) * bsize, 0), totalBytes));
  const availBytes = Math.round(Math.min(bavail * bsize, totalBytes));
  const denom = usedBytes + availBytes;
  const usedPct = denom > 0 ? clampPct((usedBytes / denom) * 100) : 0;
  return { mount, fs: fsName, totalBytes, usedBytes, availBytes, usedPct };
}

function createSystemCollector(opts = {}) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const platform = o.platform || process.platform;
  const cpusFn = typeof o.cpus === 'function' ? o.cpus : os.cpus;
  const totalmem = o.totalmem !== undefined ? o.totalmem : os.totalmem;
  const freemem = o.freemem !== undefined ? o.freemem : os.freemem;
  const loadavgFn = typeof o.loadavg === 'function' ? o.loadavg : os.loadavg;
  const uptimeFn = o.uptime !== undefined ? o.uptime : os.uptime;
  const readFile = typeof o.readFile === 'function' ? o.readFile : defaultReadFile;
  const readdir = typeof o.readdir === 'function' ? o.readdir : defaultReaddir;
  const statfs = typeof o.statfs === 'function' ? o.statfs : defaultStatfs;
  // An execFn that is explicitly provided but not callable (e.g. an Error in tests or a
  // disabled dependency) means "df is unavailable" — never fall back to running the real binary.
  const execFn =
    o.execFn === undefined
      ? defaultExecFn
      : typeof o.execFn === 'function'
        ? o.execFn
        : () => {
            throw new Error('execFn unavailable');
          };
  const procBase = String(o.hostProc === undefined || o.hostProc === null ? '/proc' : o.hostProc).replace(/[\\/]+$/, '');
  const thermalDir =
    String(o.thermalDir === undefined || o.thermalDir === null || o.thermalDir === '' ? THERMAL_DIR : o.thermalDir).replace(/[\\/]+$/, '') ||
    THERMAL_DIR;

  // Last observed per-core times: [{ model, speed, times }].
  let lastCpus = null;

  function readText(file) {
    try {
      const value = readFile(file);
      return value === undefined || value === null ? null : value;
    } catch {
      return null;
    }
  }

  // ---------- CPU ----------
  function collectCpu(prevArg) {
    const raw = attempt(() => cpusFn(), null);
    if (!Array.isArray(raw) || raw.length === 0) return emptyCpu();
    const current = raw.map(cpuEntrySnapshot);

    // An explicit prev with matching core count wins; otherwise the last
    // observed counters serve as the baseline (and a core-count change
    // restarts from since-boot, as before).
    const fromPrev = prevCpuSnapshot(prevArg);
    let prev = null;
    if (Array.isArray(fromPrev) && fromPrev.length === current.length) prev = fromPrev;
    else if (Array.isArray(lastCpus) && lastCpus.length === current.length) prev = lastCpus;
    const perCore = [];
    let sumBusy = 0;
    let sumTotal = 0;

    for (let i = 0; i < current.length; i += 1) {
      const now = current[i];
      const nowTotals = timesTotals(now.times);
      // A baseline entry without a model (bare times object) cannot prove a
      // mismatch; a named model that differs restarts the core from since-boot.
      const prev0 = prev && prev[i];
      const comparable = prev0 && (prev0.model === null || prev0.model === undefined || prev0.model === now.model);
      const before = comparable ? prev0 : null;
      let busy;
      let total;
      if (before) {
        const old = timesTotals(before.times);
        total = nowTotals.total - old.total;
        busy = total - (nowTotals.idle - old.idle);
        if (!(total > 0)) {
          // Counters did not advance (or went backwards): since boot.
          total = nowTotals.total;
          busy = nowTotals.total - nowTotals.idle;
        }
      } else {
        total = nowTotals.total;
        busy = nowTotals.total - nowTotals.idle;
      }
      if (!(total > 0)) {
        total = 0;
        busy = 0;
      } else {
        busy = Math.min(Math.max(busy, 0), total);
      }
      sumBusy += busy;
      sumTotal += total;
      perCore.push(total > 0 ? clampPct((busy / total) * 100) : 0);
    }

    const snapshot = current.map((c) => ({ model: c.model, speed: c.speed, times: { ...c.times } }));
    lastCpus = snapshot;

    const cpu = {
      model: current[0].model,
      cores: current.length,
      usagePct: sumTotal > 0 ? clampPct((sumBusy / sumTotal) * 100) : 0,
      perCore,
    };
    // Raw counters for the next collect(prev) call. Non-enumerable so the §6
    // shape, deepEquals and JSON serialization are unaffected.
    Object.defineProperty(cpu, 'times', {
      value: snapshot,
      enumerable: false,
      configurable: true,
      writable: true,
    });
    return cpu;
  }

  // ---------- memory ----------
  function collectMem() {
    let totalBytes = Math.max(0, Math.round(toNumber(attempt(() => (typeof totalmem === 'function' ? totalmem() : totalmem), 0))));
    let availableBytes = Math.max(0, Math.round(toNumber(attempt(() => (typeof freemem === 'function' ? freemem() : freemem), 0))));
    let swapTotalBytes = 0;
    let swapUsedBytes = 0;
    let swapUsedPct = 0;

    if (platform === 'linux') {
      const info = parseMeminfo(readText(`${procBase}/meminfo`));
      swapTotalBytes = info.swapTotalBytes;
      swapUsedBytes = info.swapUsedBytes;
      swapUsedPct = info.swapUsedPct;
      const sameTotal = totalBytes > 0 && Math.abs(info.totalBytes - totalBytes) <= totalBytes * MEM_TOTAL_TOLERANCE;
      if (info.totalBytes > 0 && (totalBytes <= 0 || sameTotal)) {
        // Trust the kernel's own numbers (MemAvailable is more accurate than
        // os.freemem) when they describe this machine.
        totalBytes = info.totalBytes;
        availableBytes = info.availableBytes;
      }
    }

    availableBytes = Math.min(availableBytes, totalBytes);
    const usedBytes = Math.max(0, totalBytes - availableBytes);
    const usedPct = totalBytes > 0 ? clampPct((usedBytes / totalBytes) * 100) : 0;
    if (swapTotalBytes > 0) {
      swapTotalBytes = Math.max(0, Math.round(swapTotalBytes));
      swapUsedBytes = Math.min(Math.max(0, Math.round(swapUsedBytes)), swapTotalBytes);
      swapUsedPct = clampPct((swapUsedBytes / swapTotalBytes) * 100);
    } else {
      swapTotalBytes = 0;
      swapUsedBytes = 0;
      swapUsedPct = 0;
    }

    return {
      totalBytes,
      usedBytes,
      availableBytes,
      usedPct,
      swapTotalBytes,
      swapUsedBytes,
      swapUsedPct,
    };
  }

  // ---------- load / uptime ----------
  function collectLoad() {
    const raw = attempt(() => loadavgFn(), null);
    if (!Array.isArray(raw) || raw.length < 3) return null;
    const head = raw.slice(0, 3);
    if (head.some((v) => typeof v === 'bigint' || v === null || v === undefined || v === '' || !Number.isFinite(Number(v)))) {
      return null;
    }
    const vals = head.map((v) => Number(v));
    if (platform === 'win32' && vals.every((n) => n === 0)) return null;
    return vals;
  }

  function collectUptime() {
    const raw = Number(attempt(() => (typeof uptimeFn === 'function' ? uptimeFn() : uptimeFn), 0));
    if (!Number.isFinite(raw) || raw <= 0) return 0;
    return Math.floor(raw);
  }

  // ---------- disks ----------
  function collectWindowsDisks() {
    const disks = [];
    for (const letter of DRIVE_LETTERS) {
      const mount = `${letter}:\\`;
      const st = attempt(() => statfs(mount), null);
      const disk = diskFromStatfs(mount, 'local', st);
      if (disk) disks.push(disk);
    }
    return disks;
  }

  function collectUnixDisks() {
    const stdout = attempt(
      () =>
        execFn('df', ['-kP'], {
          timeout: DF_TIMEOUT_MS,
          encoding: 'utf8',
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'ignore'],
          maxBuffer: DF_MAX_BUFFER,
          env: DF_ENV,
        }),
      null
    );
    let parsed = [];
    if (stdout !== null && stdout !== undefined && stdout !== '') {
      // parseDf is a faithful parser; drop autofs placeholders, devfs,
      // optical media and 100%-full read-only snap/mounted-image loop devices
      // so they never show up as full disks, then collapse repeated rows for
      // the same filesystem (container file bind mounts).
      parsed = attempt(() => dedupeDisks(filterDisks(parseDf(stdout))), []);
    }
    if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    const root = attempt(() => diskFromStatfs('/', 'statfs', statfs('/')), null);
    return root ? [root] : [];
  }

  function collectDisks() {
    if (platform === 'win32') return collectWindowsDisks();
    return collectUnixDisks();
  }

  // ---------- temperatures ----------
  function collectTemps() {
    if (platform !== 'linux') return [];
    const names = attempt(() => readdir(thermalDir), null);
    if (!Array.isArray(names)) return [];
    // thermal_zone2 comes before thermal_zone10.
    const zoneNumber = (name) => {
      const m = /^thermal_zone(\d+)$/.exec(name);
      return m ? Number(m[1]) : Number.MAX_SAFE_INTEGER;
    };
    const zones = names
      .filter((name) => typeof name === 'string' && name.startsWith('thermal_zone'))
      .slice()
      .sort((a, b) => zoneNumber(a) - zoneNumber(b) || (a < b ? -1 : a > b ? 1 : 0));
    const temps = [];
    for (const label of zones) {
      const raw = readText(`${thermalDir}/${label}/temp`);
      if (raw === null || raw === undefined) continue;
      const celsius = parseThermal(raw);
      if (celsius === null) continue;
      temps.push({ label, celsius: round1(celsius) });
    }
    return temps;
  }

  function collect(prev) {
    try {
      return {
        cpu: attempt(() => collectCpu(prev), emptyCpu()),
        mem: attempt(collectMem, zeroMem()),
        load: attempt(collectLoad, null),
        uptimeSec: attempt(collectUptime, 0),
        disks: attempt(collectDisks, []),
        temps: attempt(collectTemps, []),
      };
    } catch {
      return emptySystem();
    }
  }

  return { collect };
}

module.exports = { createSystemCollector, defaultExecFn };
