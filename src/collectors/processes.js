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
 * Never throws: any failure (missing ps, timeout, unreadable output) yields [].
 */

const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { parsePs, parseWindowsProcesses, parseTasklist } = require('../parse/processes.js');

const TOP_N = 15;
const WINDOWS_TIMEOUT_MS = 2500;
const TASKLIST_TIMEOUT_MS = 1500;
const UNIX_TIMEOUT_MS = 2000;
const MAX_BUFFER = 4 * 1024 * 1024;

const WINDOWS_COMMAND =
  'Get-Process | Sort-Object CPU -Descending | Select-Object -First 15 Id,ProcessName,CPU,WorkingSet64 | ConvertTo-Json -Compress';
const WINDOWS_ARGS = ['-NoProfile', '-Command', WINDOWS_COMMAND];
const TASKLIST_ARGS = ['/NH'];
const UNIX_ARGS = ['-eo', 'pid,ppid,user,pcpu,pmem,rss,etime,args', '-r'];

function defaultExec(file, args, options) {
  return execFileSync(file, args, options);
}

function createProcessCollector(opts = {}) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const platform = options.platform || process.platform;
  const exec = typeof options.exec === 'function' ? options.exec : defaultExec;
  const totalmem = options.totalmem !== undefined ? options.totalmem : os.totalmem;

  function collectUnix() {
    const stdout = exec('ps', UNIX_ARGS.slice(), {
      timeout: UNIX_TIMEOUT_MS,
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: MAX_BUFFER,
    });
    // Already roughly sorted by ps -r; sort explicitly so the contract holds
    // regardless of ps flavour or ps output changes.
    return parsePs(stdout)
      .sort((a, b) => (Number(b.cpuPct) || 0) - (Number(a.cpuPct) || 0))
      .slice(0, TOP_N);
  }

  function resolveTotalBytes() {
    try {
      const value = typeof totalmem === 'function' ? totalmem() : totalmem;
      const bytes = Number(value);
      return Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
    } catch {
      return 0;
    }
  }

  const EXEC_OPTIONS = { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: MAX_BUFFER };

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
    const totalBytes = resolveTotalBytes();
    if (!(totalBytes > 0)) return list;
    // Get-Process has no percentage columns; memory share of physical RAM is
    // derived here when the total is known. Rows without a CPU figure
    // (tasklist fallback) still get memPct. Snapshot percentages are capped at
    // 100 so a report larger than totalmem can never produce an out-of-range
    // value (SPEC §6: percentages are numbers 0..100).
    return list.map((p) => {
      const pct = (p.rssBytes / totalBytes) * 100;
      const bounded = Math.min(100, Math.max(0, pct));
      return { ...p, memPct: Math.round(bounded * 100) / 100 };
    });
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
  WINDOWS_COMMAND,
  WINDOWS_ARGS,
  WINDOWS_TIMEOUT_MS,
  TASKLIST_ARGS,
  TASKLIST_TIMEOUT_MS,
  UNIX_ARGS,
  UNIX_TIMEOUT_MS,
};
