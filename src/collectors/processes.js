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
 * Never throws: any failure (missing ps, timeout, unreadable output) yields [].
 */

const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { parsePs, parseWindowsProcesses } = require('../parse/processes.js');

const TOP_N = 15;
const WINDOWS_TIMEOUT_MS = 2500;
const UNIX_TIMEOUT_MS = 2000;
const MAX_BUFFER = 4 * 1024 * 1024;

const WINDOWS_COMMAND =
  'Get-Process | Sort-Object CPU -Descending | Select-Object -First 15 Id,ProcessName,CPU,WorkingSet64 | ConvertTo-Json -Compress';
const WINDOWS_ARGS = ['-NoProfile', '-Command', WINDOWS_COMMAND];
const UNIX_ARGS = ['-eo', 'pid,ppid,user,pcpu,pmem,rss,etime,args', '-r'];

function defaultExec(file, args, options) {
  return execFileSync(file, args, options);
}

function createProcessCollector(opts = {}) {
  const platform = opts.platform || process.platform;
  const exec = typeof opts.exec === 'function' ? opts.exec : defaultExec;
  const totalmem = opts.totalmem !== undefined ? opts.totalmem : os.totalmem;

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

  function collectWindows() {
    const stdout = exec('powershell', WINDOWS_ARGS.slice(), {
      timeout: WINDOWS_TIMEOUT_MS,
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: MAX_BUFFER,
    });
    const list = parseWindowsProcesses(stdout);
    const totalBytes = resolveTotalBytes();
    if (!(totalBytes > 0)) return list.slice(0, TOP_N);
    // Get-Process has no percentage columns; memory share of physical RAM is
    // derived here when the total is known. PowerShell already ordered the
    // rows by CPU time and capped them, so keep that order.
    return list.slice(0, TOP_N).map((p) => {
      const pct = (p.rssBytes / totalBytes) * 100;
      return { ...p, memPct: Math.round(pct * 100) / 100 };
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
  UNIX_ARGS,
  UNIX_TIMEOUT_MS,
};
