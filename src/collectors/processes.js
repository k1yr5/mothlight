'use strict';

/**
 * Process collector (docs/SPEC.md §7, processes bullet).
 *
 *   const collector = createProcessCollector({ platform, exec, totalmem });
 *   collector.collect() -> snapshot.processes (array of process objects)
 *
 * Every dependency is injectable so tests never touch the host OS:
 *   platform  'win32' | 'linux' | 'darwin' | ...   (default process.platform)
 *   exec      (file, args, options) -> stdout      (default child_process.execFileSync)
 *   totalmem  () => bytes | number                 (default os.totalmem)
 *
 * On Windows the PowerShell query is tried first; when it fails or yields no
 * usable rows, `tasklist /NH` is used as a memory-ordered fallback (no CPU or
 * elapsed values are available there, so those stay null).
 *
 * On unix the full `ps -eo ... -r` query is tried first. When that fails for
 * a reason other than a timeout or a missing binary (an unsupported `-r`, or
 * a BusyBox `ps` that lacks the pcpu/pmem columns), the collector retries
 * without `-r`, then with BusyBox's reduced `-o` column set, and finally with
 * the minimal `-o pid,ppid,user,args` set that even stripped BusyBox builds
 * accept (no RSS/elapsed data there). Reduced rows carry cpuPct null and are
 * ordered by rssBytes like the Windows tasklist fallback; minimal rows keep
 * ps order and leave rssBytes 0, memPct null.
 *
 * Never throws: any failure (missing ps, timeout, unreadable output) yields [].
 */

const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { parsePs, parsePsBasic, parsePsMinimal, parseWindowsProcesses, parseTasklist } = require('../parse/processes.js');

const TOP_N = 15;
const WINDOWS_TIMEOUT_MS = 2500;
const TASKLIST_TIMEOUT_MS = 1500;
const UNIX_TIMEOUT_MS = 2000;
const MAX_BUFFER = 4 * 1024 * 1024;

// Windows PowerShell writes redirected stdout in the console's OEM code page
// (CP857 on a Turkish system, CP850 on a German one, CP932 on Japanese, ...)
// while execFileSync decodes the bytes as UTF-8. Without a fix, a process name
// such as "café" arrives as "caf" plus replacement characters. Switching the
// console output encoding to UTF-8 in the same invocation keeps every name
// intact; the try/catch leaves hosts without a console on the plain pipeline.
const WINDOWS_ENCODING_PREFIX = 'try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch {}; ';
const WINDOWS_PIPELINE =
  'Get-Process | Sort-Object CPU -Descending | Select-Object -First 15 Id,ProcessName,CPU,WorkingSet64 | ConvertTo-Json -Compress';
const WINDOWS_COMMAND = WINDOWS_ENCODING_PREFIX + WINDOWS_PIPELINE;
const WINDOWS_ARGS = ['-NoProfile', '-Command', WINDOWS_COMMAND];
const TASKLIST_ARGS = ['/NH'];
const UNIX_FIELDS = 'pid,ppid,user,pcpu,pmem,rss,etime,args';
const UNIX_ARGS = ['-eo', UNIX_FIELDS, '-r'];
// Same full column set without the -r sort flag (ps builds that reject -r).
const UNIX_ARGS_NO_SORT = ['-eo', UNIX_FIELDS];
// BusyBox ps has no pcpu/pmem columns; this reduced set always exists there.
const UNIX_BASIC_FIELDS = 'pid,ppid,user,rss,etime,args';
const UNIX_ARGS_BASIC = ['-o', UNIX_BASIC_FIELDS];
// Last resort for BusyBox builds without the extra rss/etime columns: only
// pid/ppid/user/args, which every ps implementation knows.
const UNIX_MIN_FIELDS = 'pid,ppid,user,args';
const UNIX_ARGS_MIN = ['-o', UNIX_MIN_FIELDS];

function defaultExec(file, args, options) {
  return execFileSync(file, args, options);
}

function createProcessCollector(opts = {}) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const platform = options.platform || process.platform;
  const exec = typeof options.exec === 'function' ? options.exec : defaultExec;
  const totalmem = options.totalmem !== undefined ? options.totalmem : os.totalmem;

  const EXEC_OPTIONS = { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: MAX_BUFFER };

  function resolveTotalBytes() {
    try {
      const value = typeof totalmem === 'function' ? totalmem() : totalmem;
      const bytes = Number(value);
      return Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
    } catch {
      return 0;
    }
  }

  // Get-Process/tasklist/BusyBox ps have no memory percentage column; derive
  // the share of physical RAM here when the total is known. Rows without a
  // CPU figure still get memPct. Snapshot percentages are capped at 100 so a
  // report larger than totalmem can never produce an out-of-range value
  // (SPEC §6: percentages are numbers 0..100).
  function applyMemPct(list) {
    const totalBytes = resolveTotalBytes();
    if (!(totalBytes > 0)) return list;
    return list.map((p) => {
      const pct = (p.rssBytes / totalBytes) * 100;
      const bounded = Math.min(100, Math.max(0, pct));
      return { ...p, memPct: Math.round(bounded * 100) / 100 };
    });
  }

  function byCpuDesc(a, b) {
    return (Number(b.cpuPct) || 0) - (Number(a.cpuPct) || 0);
  }

  function byRssDesc(a, b) {
    return (Number(b.rssBytes) || 0) - (Number(a.rssBytes) || 0);
  }

  // A ps call that ran out of time is not retried with other flags: that
  // would multiply the tick's stall instead of reporting [] promptly. A
  // missing ps binary (ENOENT) cannot succeed with any column set either, so
  // it also ends the fallback chain after the first attempt.
  function timedOut(error) {
    return Boolean(error && (error.code === 'ETIMEDOUT' || error.killed || error.signal));
  }

  function unrecoverable(error) {
    return timedOut(error) || Boolean(error && error.code === 'ENOENT');
  }

  function collectUnix() {
    const fullTiers = [
      { args: UNIX_ARGS, parse: parsePs },
      { args: UNIX_ARGS_NO_SORT, parse: parsePs },
    ];
    for (const tier of fullTiers) {
      let stdout;
      try {
        stdout = exec('ps', tier.args.slice(), {
          ...EXEC_OPTIONS,
          timeout: UNIX_TIMEOUT_MS,
        });
      } catch (error) {
        if (unrecoverable(error)) throw error;
        continue;
      }
      // Sort explicitly so the contract holds regardless of ps flavour or
      // whether the listing arrived pre-sorted by `-r`.
      const rows = tier.parse(stdout);
      if (rows.length > 0) return rows.sort(byCpuDesc).slice(0, TOP_N);
    }
    // Reduced BusyBox column set: no CPU or memory percentages, so surface
    // the largest resident sets instead (stable sort keeps ps order on ties).
    let stdout;
    try {
      stdout = exec('ps', UNIX_ARGS_BASIC.slice(), {
        ...EXEC_OPTIONS,
        timeout: UNIX_TIMEOUT_MS,
      });
    } catch (error) {
      if (unrecoverable(error)) throw error;
      stdout = undefined;
    }
    if (stdout !== undefined) {
      const rows = parsePsBasic(stdout);
      if (rows.length > 0) return applyMemPct(rows.sort(byRssDesc).slice(0, TOP_N));
    }
    // Minimal BusyBox column set (pid,ppid,user,args): no RSS is reported, so
    // memPct is left null rather than derived from a placeholder zero and the
    // rows keep ps's own (PID) order.
    stdout = exec('ps', UNIX_ARGS_MIN.slice(), {
      ...EXEC_OPTIONS,
      timeout: UNIX_TIMEOUT_MS,
    });
    return parsePsMinimal(stdout).slice(0, TOP_N);
  }

  function runPowerShell() {
    try {
      const stdout = exec('powershell', WINDOWS_ARGS.slice(), {
        ...EXEC_OPTIONS,
        timeout: WINDOWS_TIMEOUT_MS,
      });
      const list = parseWindowsProcesses(stdout);
      // PowerShell already ordered the rows by CPU time and capped them, so
      // keep that order; an empty or unreadable answer falls through.
      if (list.length > 0) return list.slice(0, TOP_N);
    } catch {
      // PowerShell missing, blocked or timed out: try tasklist below.
    }
    return runTasklist();
  }

  function runTasklist() {
    try {
      const stdout = exec('tasklist', TASKLIST_ARGS.slice(), {
        ...EXEC_OPTIONS,
        timeout: TASKLIST_TIMEOUT_MS,
      });
      const rows = parseTasklist(stdout);
      if (rows.length === 0) return [];
      // tasklist has no CPU column; surface the largest resident sets instead.
      // Array#sort is stable, so equal sizes keep tasklist's own order.
      return rows.sort((a, b) => (Number(b.rssBytes) || 0) - (Number(a.rssBytes) || 0)).slice(0, TOP_N);
    } catch {
      return [];
    }
  }

  function collectWindows() {
    const list = runPowerShell();
    if (list.length === 0) return [];
    return applyMemPct(list);
  }

  function collect() {
    try {
      if (platform === 'win32') return collectWindows();
      return collectUnix();
    } catch {
      return [];
    }
  }

  return { collect };
}

module.exports = {
  createProcessCollector,
  TOP_N,
  WINDOWS_ENCODING_PREFIX,
  WINDOWS_PIPELINE,
  WINDOWS_COMMAND,
  WINDOWS_ARGS,
  WINDOWS_TIMEOUT_MS,
  TASKLIST_ARGS,
  TASKLIST_TIMEOUT_MS,
  UNIX_ARGS,
  UNIX_ARGS_NO_SORT,
  UNIX_ARGS_BASIC,
  UNIX_ARGS_MIN,
  UNIX_TIMEOUT_MS,
};
