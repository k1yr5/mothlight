// Deterministic observation rules for mothlight. Pure, no I/O, no external calls. See docs/SPEC.md §7.
// evaluate(input) -> sorted insight objects { id, severity, title, detail, evidence[] }.

"use strict";

const SEVERITY_ORDER = Object.freeze({ warn: 0, notice: 1, note: 2 });
const MIB = 1024 * 1024;
const GIB = 1024 * MIB;
const TIB = 1024 * GIB;

const THRESHOLDS = Object.freeze({
  diskNoticePct: 85,
  diskWarnPct: 92,
  memNoticePct: 88,
  memWarnPct: 95,
  swapNoticePct: 60,
  loadNoticeFactor: 1,
  loadWarnFactor: 2,
  cpuNoticePct: 90,
  procNoticePct: 95,
  logErrorsNotice: 5,
  logErrorsWarn: 25,
  sqliteWalNoticeBytes: 32 * MIB,
  sqliteWalWarnBytes: 256 * MIB,
  sqliteBigTableRows: 1000000,
  recentBootSec: 600,
  maxPortInsights: 8,
});

function finiteNum(v) {
  if (v === null || v === undefined || typeof v === "boolean" || typeof v === "symbol") return null;
  if (typeof v === "string" && v.trim() === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function num(v) {
  const n = finiteNum(v);
  return n === null ? 0 : n;
}

function pidOf(proc) {
  if (!proc || typeof proc !== "object") return null;
  return finiteNum(proc.pid);
}

function cleanText(v) {
  if (typeof v === "string") return v.trim();
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return "";
}

function baseName(file) {
  const s = String(file == null ? "" : file).replace(/[\\/]+$/, "");
  const i = Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\"));
  return i >= 0 ? s.slice(i + 1) : s;
}

// Display label for a database: an explicit name wins, then the file's base name, then "database".
function dbLabel(db) {
  const name = cleanText(db && db.name);
  if (name) return name;
  return baseName(cleanText(db && db.path)) || "database";
}

function diskMount(disk, fallback) {
  return cleanText(disk && disk.mount) || fallback;
}

function addrPort(listener, port) {
  let addr = cleanText(listener.addr) || (listener.family === "ipv6" ? "::" : "0.0.0.0");
  if (addr.includes(":") && !(addr.startsWith("[") && addr.endsWith("]"))) addr = `[${addr}]`;
  return `${addr}:${port}`;
}

function fmtPct(n) {
  const v = Math.round(num(n) * 10) / 10;
  return (Number.isInteger(v) ? String(v) : v.toFixed(1)) + "%";
}

function fmtBytes(bytes) {
  const n = num(bytes);
  if (Math.round(n) < 1024) return `${Math.round(n)} B`;
  // A size that would round up to 1024 of a unit steps up to the next unit instead
  // (1048575 bytes is "1.0 MiB", not "1024 KiB"; 256 MiB - 1 byte stays "256 MiB").
  if (n < MIB) {
    if (n >= 1023.5 * 1024) return "1.0 MiB";
    return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KiB`;
  }
  if (n < GIB) {
    if (n >= 1023.5 * MIB) return "1.0 GiB";
    return `${(n / MIB).toFixed(n < 100 * MIB ? 1 : 0)} MiB`;
  }
  if (n < TIB) {
    if (n >= 1023.5 * GIB) return "1.0 TiB";
    return `${(n / GIB).toFixed(n < 10 * GIB ? 1 : 0)} GiB`;
  }
  return `${(n / TIB).toFixed(1)} TiB`;
}

function fmtRows(n) {
  return Math.round(num(n)).toLocaleString("en-US");
}

function fmtDuration(sec) {
  const raw = Math.max(0, num(sec));
  const s = Math.round(raw);
  if (s < 1) return raw > 0 ? "less than a second" : "0 seconds";
  if (s < 60) return `${s} second${s === 1 ? "" : "s"}`;
  if (s < 3600) {
    const m = Math.round(s / 60);
    if (m >= 60) return "1 hour";
    return `${m} minute${m === 1 ? "" : "s"}`;
  }
  if (s < 86400) {
    const totalMin = Math.round(s / 60);
    const h = Math.floor(totalMin / 60);
    const m = totalMin % 60;
    if (h >= 24) return "1 day";
    return `${h} hour${h === 1 ? "" : "s"}${m ? ` ${m} minute${m === 1 ? "" : "s"}` : ""}`;
  }
  const totalHours = Math.round(s / 3600);
  const d = Math.floor(totalHours / 24);
  const h = totalHours % 24;
  return `${d} day${d === 1 ? "" : "s"}${h ? ` ${h} hour${h === 1 ? "" : "s"}` : ""}`;
}

function nameOfProcess(p) {
  if (!p || typeof p !== "object") return "unknown";
  const raw = cleanText(p.name) || cleanText(p.command);
  return raw.split(/\s+/)[0] || "unknown";
}

function slaveText(proc, withPid) {
  const name = nameOfProcess(proc);
  const pid = pidOf(proc);
  if (name === "unknown") return withPid && pid !== null ? `an unknown process (pid ${pid})` : "an unknown process";
  return withPid && pid !== null ? `${name} (pid ${pid})` : name;
}

function evaluate(input) {
  const src = input && typeof input === "object" ? input : {};
  const system = (src.system && typeof src.system === "object" && src.system) || {};
  const network = (src.network && typeof src.network === "object" && src.network) || {};
  const processes = Array.isArray(src.processes) ? src.processes.filter((p) => p && typeof p === "object") : [];
  const logs = (src.logs && typeof src.logs === "object" && src.logs) || {};
  const dbs = Array.isArray(src.dbs) ? src.dbs.filter((d) => d && typeof d === "object") : [];
  const logStats = (src.logStats && typeof src.logStats === "object" && src.logStats) || {};
  const mode = src.mode === "demo" ? "demo" : "live";
  const justStarted = Boolean(src.justStarted);

  const out = [];
  const T = THRESHOLDS;

  // ---- system ----
  const cpu = (system.cpu && typeof system.cpu === "object" && system.cpu) || {};
  const mem = (system.mem && typeof system.mem === "object" && system.mem) || {};
  const disks = Array.isArray(system.disks) ? system.disks.filter((d) => d && typeof d === "object") : [];
  const cores = num(cpu.cores);

  // disk-high: one insight for the worst disk, evidence lists every disk over the notice line.
  const highDisks = disks
    .filter((d) => d && num(d.usedPct) >= T.diskNoticePct)
    .sort((a, b) => num(b.usedPct) - num(a.usedPct));
  if (highDisks.length) {
    const worst = highDisks[0];
    const pct = num(worst.usedPct);
    const severity = pct >= T.diskWarnPct ? "warn" : "notice";
    out.push({
      id: "disk-high",
      severity,
      title: `Disk ${diskMount(worst, "?")} is ${fmtPct(pct)} full`,
      detail: `Only ${fmtBytes(worst.availBytes)} is free on ${diskMount(worst, "that disk")} (${fmtBytes(worst.totalBytes)} total). Clear old logs or move data before it fills up${severity === "warn" ? " — writes can start failing soon" : ""}.`,
      evidence: highDisks.map(
        (d) => `${diskMount(d, "?")} — ${fmtPct(d.usedPct)} used, ${fmtBytes(d.availBytes)} free of ${fmtBytes(d.totalBytes)}`
      ),
    });
  }

  // mem-high
  const memPct = num(mem.usedPct);
  const memReported = finiteNum(mem.usedPct) !== null;
  if (memPct >= T.memNoticePct) {
    const severity = memPct >= T.memWarnPct ? "warn" : "notice";
    const topMem = processes
      .slice()
      .sort((a, b) => num(b && b.memPct) - num(a && a.memPct) || num(b && b.rssBytes) - num(a && a.rssBytes))
      .slice(0, 3)
      .filter((p) => p && (num(p.memPct) > 0 || num(p.rssBytes) > 0));
    out.push({
      id: "mem-high",
      severity,
      title: severity === "warn" ? "Memory is almost full" : "Memory is getting full",
      detail: `${fmtBytes(mem.usedBytes)} of ${fmtBytes(mem.totalBytes)} is in use (${fmtPct(memPct)}).${severity === "warn" ? " The host may start swapping or killing processes." : ""}`,
      evidence: [
        `used ${fmtBytes(mem.usedBytes)} · available ${fmtBytes(mem.availableBytes)} · total ${fmtBytes(mem.totalBytes)}`,
        ...topMem.map((p) => `${slaveText(p, true)} — ${fmtPct(p.memPct || 0)} memory, ${fmtBytes(p.rssBytes || 0)} RSS`),
      ],
    });
  }

  // swap-high
  if (num(mem.swapTotalBytes) > 0 && num(mem.swapUsedPct) >= T.swapNoticePct) {
    out.push({
      id: "swap-high",
      severity: "notice",
      title: "Swap is being used heavily",
      detail: `${fmtBytes(mem.swapUsedBytes)} of ${fmtBytes(mem.swapTotalBytes)} swap is in use (${fmtPct(mem.swapUsedPct)}). Memory pressure is pushing pages to disk, which slows everything down.`,
      evidence: [`swap used ${fmtBytes(mem.swapUsedBytes)} of ${fmtBytes(mem.swapTotalBytes)}`],
    });
  }

  // load-high
  const load = Array.isArray(system.load) ? system.load : null;
  if (load && cores > 0 && num(load[0]) > cores) {
    const l1 = num(load[0]);
    const l5 = finiteNum(load[1]);
    const l15 = finiteNum(load[2]);
    const avg = (v) => (v === null ? "not reported" : v.toFixed(2));
    const severity = l1 > cores * T.loadWarnFactor ? "warn" : "notice";
    out.push({
      id: "load-high",
      severity,
      title: `Load average is high for ${cores} core${cores === 1 ? "" : "s"}`,
      detail: `The 1-minute load average is ${l1.toFixed(2)} with ${cores} core${cores === 1 ? "" : "s"} available. More work is waiting to run than the CPU can finish at once.`,
      evidence: [`load 1m ${l1.toFixed(2)} · 5m ${avg(l5)} · 15m ${avg(l15)} · cores ${cores}`],
    });
  }

  // cpu-high
  const usageReported = finiteNum(cpu.usagePct) !== null;
  const usagePct = num(cpu.usagePct);
  const coreText = cores > 0 ? `${cores} core${cores === 1 ? "" : "s"}` : null;
  const usageText = usageReported ? fmtPct(usagePct) : "not reported";
  const byCpu = processes.slice().sort((a, b) => num(b && b.cpuPct) - num(a && a.cpuPct));
  const topProc = byCpu[0] && num(byCpu[0].cpuPct) >= T.procNoticePct ? byCpu[0] : null;
  if (usagePct >= T.cpuNoticePct || topProc) {
    // A process whose CPU share was not measured reads "not reported", not "0% CPU".
    const evidence = byCpu.slice(0, 3).map((p) => {
      const share = finiteNum(p.cpuPct) === null ? "CPU share not reported" : `${fmtPct(p.cpuPct)} CPU`;
      return `${slaveText(p, true)} — ${share}`;
    });
    let title = "CPU is busy";
    let detail;
    if (topProc) {
      const topName = nameOfProcess(topProc);
      title = topName === "unknown" ? `A process is taking ${fmtPct(topProc.cpuPct)} CPU` : `${topName} is taking ${fmtPct(topProc.cpuPct)} CPU`;
      // Never invent an overall CPU figure or core count the snapshot did not carry.
      const scope = coreText ? `overall CPU ${usageText} across ${coreText}` : `overall CPU ${usageText}`;
      detail = `One process is taking most of a core (${scope}). If it stays there, check whether it is expected work or a loop.`;
    } else {
      detail = `Overall CPU use is ${fmtPct(usagePct)}${coreText ? ` across ${coreText}` : " (core count not reported)"}.`;
    }
    out.push({ id: "cpu-high", severity: "notice", title, detail, evidence });
  }

  // port-open: one insight per public port (non-web ports are a notice, 80/443 are a calm note).
  const ports = Array.isArray(network.ports) ? network.ports.filter((p) => p && typeof p === "object") : [];
  const publicPorts = ports.filter((p) => p.public === true);
  if (publicPorts.length) {
    const groups = new Map();
    for (const p of publicPorts) {
      const port = num(p.port);
      // Real listeners only: whole port numbers in the TCP/UDP range.
      if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
      if (!groups.has(port)) groups.set(port, []);
      groups.get(port).push(p);
    }
    const list = [...groups.entries()].map(([port, listeners]) => ({ port, listeners }));
    const isWeb = (port) => port === 80 || port === 443;
    list.sort((a, b) => {
      const aw = isWeb(a.port) ? 1 : 0;
      const bw = isWeb(b.port) ? 1 : 0;
      return aw - bw || a.port - b.port;
    });
    for (const { port, listeners } of list.slice(0, T.maxPortInsights)) {
      const first = listeners[0];
      const owner = listeners.find((l) => cleanText(l.process)) || first;
      const proc = cleanText(owner.process) || null;
      const pid = pidOf(owner);
      const where = [...new Set(listeners.map((l) => addrPort(l, port)))].join(", ");
      const who = proc
        ? `${proc}${pid !== null ? ` (pid ${pid})` : ""}`
        : pid !== null
          ? `an unknown process (pid ${pid})`
          : "an unknown process";
      const web = isWeb(port);
      const seen = new Set();
      const evidence = [];
      for (const l of listeners) {
        const pname = cleanText(l.process) || "an unknown process";
        const lpid = pidOf(l);
        const line = `${addrPort(l, port)} — ${pname}${lpid !== null ? ` (pid ${lpid})` : ""}`;
        if (seen.has(line)) continue;
        seen.add(line);
        evidence.push(line);
      }
      out.push({
        id: `port-open-${port}`,
        severity: web ? "note" : "notice",
        title: web ? `Web port ${port} is open to the network` : `Port ${port} is reachable from other machines`,
        detail: web
          ? `${port} is a normal port for a web server and is listening on ${where} (${who}). Make sure it is meant to be public.`
          : `${who} is listening on ${where} and accepts connections from other machines. If only this server needs it, bind it to 127.0.0.1 or put it behind a firewall.`,
        evidence,
      });
    }
  }

  // log-errors
  const errors5m = num(logStats.errors5m);
  if (errors5m >= T.logErrorsNotice) {
    const severity = errors5m >= T.logErrorsWarn ? "warn" : "notice";
    const top = typeof logStats.topErrorSource === "string" ? logStats.topErrorSource.trim() : "";
    const prev = num(logStats.errorsPrev5m);
    const evidence = [`error lines in the last 5 minutes: ${errors5m}`];
    if (prev > 0) evidence.push(`error lines in the 5 minutes before: ${prev}`);
    if (top) evidence.push(`top source: ${top}`);
    out.push({
      id: "log-errors",
      severity,
      title: severity === "warn" ? "Error lines are piling up in the logs" : "Error lines are appearing in the logs",
      detail: `${errors5m} error line${errors5m === 1 ? "" : "s"} in the last 5 minutes${top ? `, most of them from ${top}` : ""}. Open the Logs view and filter by Error to read them${prev > 0 ? ` (the 5 minutes before had ${prev})` : ""}.`,
      evidence,
    });
  }

  // sqlite-wal
  const walDbs = dbs
    .filter((d) => d && num(d.walBytes) >= T.sqliteWalNoticeBytes)
    .sort((a, b) => num(b.walBytes) - num(a.walBytes));
  if (walDbs.length) {
    const worst = walDbs[0];
    const severity = num(worst.walBytes) >= T.sqliteWalWarnBytes ? "warn" : "notice";
    out.push({
      id: "sqlite-wal",
      severity,
      title: "SQLite write-ahead log is large",
      detail: `${dbLabel(worst)} has a ${fmtBytes(worst.walBytes)} write-ahead log next to a ${fmtBytes(worst.sizeBytes)} database file. Long-running readers can stop SQLite from checkpointing; it is usually harmless, but worth a look.`,
      evidence: walDbs.map((d) => `${dbLabel(d)} — WAL ${fmtBytes(d.walBytes)}, database ${fmtBytes(d.sizeBytes)}`),
    });
  }

  // sqlite-big (tables with a million rows or more)
  const bigTables = [];
  for (const db of dbs) {
    if (!db || db.ok === false || !Array.isArray(db.tables)) continue;
    for (const t of db.tables) {
      if (t && num(t.rows) >= T.sqliteBigTableRows) {
        bigTables.push({ db: dbLabel(db), table: cleanText(t.name) || "?", rows: num(t.rows) });
      }
    }
  }
  if (bigTables.length) {
    bigTables.sort((a, b) => b.rows - a.rows);
    const top = bigTables[0];
    out.push({
      id: "sqlite-big",
      severity: "note",
      title: "Tables with a million rows or more",
      detail: `${top.db}.${top.table} holds ${fmtRows(top.rows)} rows. Large tables are fine — just remember that counts and backups take longer as they grow.`,
      evidence: bigTables.slice(0, 5).map((t) => `${t.db}.${t.table} — ${fmtRows(t.rows)} rows`),
    });
  }

  // sqlite-error: one insight per unreadable database. Two files can share a label (for example
  // /srv/a/shop.sqlite and /srv/b/shop.sqlite), so later ones get a -2, -3 ... suffix to keep every id unique.
  const errorIds = new Set();
  for (const db of dbs) {
    if (db.ok === false) {
      const pathText = cleanText(db.path);
      const name = dbLabel(db);
      const errorText = cleanText(db.error).replace(/[.!?\s]+$/, "");
      let id = `sqlite-error-${name}`;
      for (let n = 2; errorIds.has(id); n++) id = `sqlite-error-${name}-${n}`;
      errorIds.add(id);
      out.push({
        id,
        severity: "notice",
        title: `Could not read ${name}`,
        detail: `mothlight could not open ${pathText || name} read-only${errorText ? `: ${errorText}` : ""}. Check the path and file permissions.`,
        evidence: [pathText || name],
      });
    }
  }

  // recent-boot
  const uptimeSec = num(system.uptimeSec);
  if (!justStarted && uptimeSec > 0 && uptimeSec < T.recentBootSec) {
    out.push({
      id: "recent-boot",
      severity: "note",
      title: "Host rebooted a short while ago",
      detail: `This host has been up for ${fmtDuration(uptimeSec)}. If that is a surprise, check the boot logs.`,
      evidence: [`uptime ${fmtDuration(uptimeSec)}`],
    });
  }

  // no-logs (never in demo mode: the demo always has simulated sources)
  const sources = Array.isArray(logs.sources) ? logs.sources : [];
  if (mode !== "demo" && sources.length === 0) {
    out.push({
      id: "no-logs",
      severity: "note",
      title: "No logs are being watched",
      detail: "Start mothlight with --logs <file> to follow a log file; new lines will appear in the Logs view as the file grows.",
      evidence: [],
    });
  }

  // all-clear: only when nothing else fired.
  if (out.length === 0) {
    const measured = disks.filter((d) => finiteNum(d.usedPct) !== null);
    const worstDisk = measured.slice().sort((a, b) => num(b.usedPct) - num(a.usedPct))[0];
    const diskPart = worstDisk ? `disk ${fmtPct(worstDisk.usedPct)} on ${diskMount(worstDisk, "/")}` : "disk usage not measured";
    // Never report a missing CPU or memory reading as 0%.
    const cpuPart = usageReported ? `CPU at ${fmtPct(usagePct)}` : "CPU usage not reported";
    const memPart = memReported ? `memory at ${fmtPct(memPct)}` : "memory usage not reported";
    out.push({
      id: "all-clear",
      severity: "note",
      title: "All quiet",
      detail: `Nothing crosses a threshold right now: ${cpuPart}, ${memPart}, ${diskPart}.`,
      evidence: [],
    });
  }

  // warn -> notice -> note, then id (code-unit order, so the result is the same on every host)
  const order = (i) => (Object.prototype.hasOwnProperty.call(SEVERITY_ORDER, i.severity) ? SEVERITY_ORDER[i.severity] : 9);
  out.sort((a, b) => order(a) - order(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return out;
}

module.exports = { evaluate, SEVERITY_ORDER, THRESHOLDS, _format: { fmtPct, fmtBytes, fmtRows, fmtDuration } };
