'use strict';

/**
 * Network collector (docs/SPEC.md §6 network, §7 network bullet).
 *
 *   const collector = createNetworkCollector({ platform, readFile, exec, interfaces, now });
 *   collector.collect(prev) -> snapshot.network
 *     { interfaces: [{ name, addresses: [{ family, address, internal }],
 *                      rxBytes, txBytes, rxBps, txBps }],
 *       ports: [{ proto, family, addr, port, public, process, pid }],
 *       connections: { tcp, udp, established, total,
 *                      top: [{ remoteAddr, remotePort, state, count }] } }
 *
 * Dependencies are injectable so tests never touch the host OS:
 *   platform    process.platform by default
 *   readFile    (path, encoding) -> string            (default fs.readFileSync)
 *   exec        (file, args, options) -> stdout       (default child_process.execFileSync)
 *   interfaces  () -> os.networkInterfaces() shape    (default os.networkInterfaces)
 *   now         () -> epoch milliseconds              (default Date.now)
 *   readdir     (path) -> names[]                     (default fs.readdirSync; used for /proc/<pid>/fd)
 *   readlink    (path) -> target                      (default fs.readlinkSync)
 *   procDir     procfs mount point                    (default '/proc')
 *
 * Traffic totals come from /proc/net/dev on Linux and are merged per interface
 * name with os.networkInterfaces(). Rates are delta bytes / delta wall seconds
 * against the previous sample (taken from prev.at + prev.totalByIface when the
 * caller supplies them, otherwise from the collector's own last sample); the
 * first sample reports null rates.
 *
 * Sockets: Linux runs `ss -H -tulpn` (falling back to `netstat -an` when ss is
 * missing or prints nothing, and then to the /proc/net/{tcp,tcp6,udp,udp6}
 * tables when netstat is missing or sees no inet sockets) plus
 * `ss -H -tn state established` for connections; other unix platforms use
 * `netstat -an`; Windows uses `netstat -ano`. In the /proc/net fallback the
 * listener's socket inode is matched against /proc/<pid>/fd/* readlink
 * targets ("socket:[123]") and the process name read from /proc/<pid>/comm,
 * so listeners keep their process/pid even without ss or netstat.
 *
 * Nothing here throws: a failing command or unreadable file yields empty
 * arrays, null byte counts and null connection counts.
 */

const os = require('node:os');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const {
  parseSs,
  parseSsConnections,
  parseNetstat,
  parseProcNetDev,
  parseProcNetSockets,
  parseSocketInode,
  finalizePorts,
  summarizeConnections,
  emptyConnections,
} = require('../parse/sockets.js');

const SS_ARGS = ['-H', '-tulpn'];
const SS_ESTABLISHED_ARGS = ['-H', '-tn', 'state', 'established'];
const NETSTAT_UNIX_ARGS = ['-an'];
const NETSTAT_WINDOWS_ARGS = ['-ano'];
const SS_TIMEOUT_MS = 1500;
const NETSTAT_TIMEOUT_MS = 2000;
const MAX_BUFFER = 4 * 1024 * 1024;
const PROC_DIR = '/proc';
const PROC_NET_FILES = ['tcp', 'tcp6', 'udp', 'udp6'];

function defaultExec(file, args, options) {
  return execFileSync(file, args, options);
}

function defaultReadFile(file, encoding) {
  return fs.readFileSync(file, encoding);
}

function defaultReaddir(dir) {
  return fs.readdirSync(dir);
}

function defaultReadlink(path) {
  return fs.readlinkSync(path);
}

function execOptions(timeout) {
  return {
    timeout,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
    maxBuffer: MAX_BUFFER,
  };
}

function toText(value) {
  if (typeof value === 'string') return value;
  if (Buffer.isBuffer(value)) return value.toString('utf8');
  if (value == null) return '';
  return String(value);
}

// Interface addresses mirror the shape os.networkInterfaces() returns (and the
// demo snapshot): family is "IPv4" | "IPv6". Port objects keep the lowercase
// "ipv4" | "ipv6" enum that SPEC §6 requires for sockets.
function normalizeFamily(family) {
  if (family === 6 || family === '6') return 'IPv6';
  const s = String(family == null ? '' : family).toLowerCase();
  if (s === 'ipv6' || s === '6') return 'IPv6';
  return 'IPv4';
}

function normalizeAddresses(list) {
  const out = [];
  if (!Array.isArray(list)) return out;
  for (const a of list) {
    if (!a || typeof a !== 'object') continue;
    out.push({
      family: normalizeFamily(a.family),
      address: String(a.address == null ? '' : a.address),
      internal: Boolean(a.internal),
    });
  }
  return out;
}

function sanitizeConnections(summary) {
  if (!summary || typeof summary !== 'object') return emptyConnections();
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const top = Array.isArray(summary.top)
    ? summary.top
        .filter((t) => t && typeof t === 'object')
        .map((t) => ({
          remoteAddr: String(t.remoteAddr == null ? '' : t.remoteAddr),
          remotePort: Number.isInteger(t.remotePort) ? t.remotePort : null,
          state: t.state == null ? null : String(t.state),
          count: Number.isFinite(t.count) ? t.count : 0,
        }))
    : [];
  return {
    tcp: num(summary.tcp),
    udp: num(summary.udp),
    established: num(summary.established),
    total: num(summary.total),
    top,
  };
}

function createNetworkCollector(opts = {}) {
  // Tolerate null / primitive options the same way optional dependency fields
  // are tolerated: fall back to the real host implementations.
  const o = opts && typeof opts === 'object' ? opts : {};
  const platform = o.platform || process.platform;
  const readFile = typeof o.readFile === 'function' ? o.readFile : defaultReadFile;
  const exec = typeof o.exec === 'function' ? o.exec : defaultExec;
  const interfaces = typeof o.interfaces === 'function' ? o.interfaces : os.networkInterfaces;
  const now = typeof o.now === 'function' ? o.now : Date.now;
  const readdir = typeof o.readdir === 'function' ? o.readdir : defaultReaddir;
  const readlink = typeof o.readlink === 'function' ? o.readlink : defaultReadlink;
  const procBase =
    String(o.procDir === undefined || o.procDir === null || o.procDir === '' ? PROC_DIR : o.procDir).replace(/[\\/]+$/, '') ||
    PROC_DIR;

  // Last sample kept in the closure so rates still work when the server only
  // passes back the previous snapshot.network (which has no bookkeeping keys).
  let lastSample = null;

  function execText(file, args, timeout) {
    const out = exec(file, args, execOptions(timeout));
    return toText(out);
  }

  function readProcNetDev() {
    try {
      return parseProcNetDev(toText(readFile(`${procBase}/net/dev`, 'utf8')));
    } catch {
      return null;
    }
  }

  function collectInterfaces(nowMs, prev) {
    let raw = {};
    try {
      raw = interfaces() || {};
    } catch {
      raw = {};
    }

    const dev = platform === 'linux' ? readProcNetDev() : null;
    const base =
      prev && typeof prev === 'object' && Number.isFinite(prev.at) && prev.totalByIface &&
      typeof prev.totalByIface === 'object'
        ? prev
        : lastSample;
    const dt = base && Number.isFinite(base.at) ? (nowMs - base.at) / 1000 : 0;

    const list = [];
    const seen = new Set();
    const rawObj = raw && typeof raw === 'object' ? raw : {};

    const addIface = (name) => {
      if (seen.has(name)) return;
      seen.add(name);
      const stat = dev ? dev[name] : null;
      let rxBytes = stat ? stat.rxBytes : null;
      let txBytes = stat ? stat.txBytes : null;
      if (!Number.isFinite(rxBytes)) rxBytes = null;
      if (!Number.isFinite(txBytes)) txBytes = null;
      let rxBps = null;
      let txBps = null;
      if (base && dt > 0 && rxBytes !== null && txBytes !== null) {
        const prevStat = base.totalByIface && base.totalByIface[name];
        const prx = prevStat ? prevStat.rxBytes : null;
        const ptx = prevStat ? prevStat.txBytes : null;
        if (Number.isFinite(prx) && Number.isFinite(ptx)) {
          rxBps = Math.round(Math.max(0, rxBytes - prx) / dt);
          txBps = Math.round(Math.max(0, txBytes - ptx) / dt);
        }
      }
      list.push({
        name,
        addresses: normalizeAddresses(rawObj[name]),
        rxBytes,
        txBytes,
        rxBps,
        txBps,
      });
    };

    for (const name of Object.keys(rawObj)) addIface(name);
    if (dev) {
      for (const name of Object.keys(dev)) addIface(name);
    }

    const totalByIface = {};
    for (const iface of list) {
      if (iface.rxBytes !== null && iface.txBytes !== null) {
        totalByIface[iface.name] = { rxBytes: iface.rxBytes, txBytes: iface.txBytes };
      }
    }
    return { interfaces: list, totalByIface, statsOk: dev !== null };
  }

  function collectLinuxSockets() {
    let ports = [];
    let connections = emptyConnections();
    let ssOk = false;
    // An empty stdout (some stripped-down ss builds exit 0 without listing
    // anything) is treated like a failure so the netstat and /proc/net
    // fallbacks still get their chance.
    try {
      const text = execText('ss', SS_ARGS.slice(), SS_TIMEOUT_MS);
      if (text.trim() !== '') {
        ports = parseSs(text);
        ssOk = true;
      }
    } catch {
      ssOk = false;
    }
    if (ssOk) {
      try {
        // `ss -H -tn state established` rows carry no state column (the filter
        // implies ESTAB); parseSsConnections fills state "ESTAB".
        const rows = parseSsConnections(execText('ss', SS_ESTABLISHED_ARGS.slice(), SS_TIMEOUT_MS));
        const summary = summarizeConnections(rows);
        // The established query only sees live TCP peers; listener sockets
        // come from -tulpn. Count them together so tcp/udp/total mirror what
        // the netstat path reports: tcp = established + TCP listeners,
        // udp = bound UDP sockets, total = tcp + udp.
        let tcpListeners = 0;
        let udpSockets = 0;
        for (const p of ports) {
          if (p.proto === 'tcp') tcpListeners += 1;
          else if (p.proto === 'udp') udpSockets += 1;
        }
        const tcp = summary.established + tcpListeners;
        connections = sanitizeConnections({
          tcp,
          udp: udpSockets,
          established: summary.established,
          total: tcp + udpSockets,
          top: summary.top,
        });
      } catch {
        connections = emptyConnections();
      }
      return { ports, connections };
    }
    // Fallback: netstat -an (pid/process columns are usually unavailable
    // without privileges; parseNetstat keeps them null when missing). Output
    // that parses to zero TCP and zero UDP rows is treated as "netstat could
    // not see the socket table" and falls through to /proc/net as well.
    try {
      const text = execText('netstat', NETSTAT_UNIX_ARGS.slice(), NETSTAT_TIMEOUT_MS);
      const parsed = parseNetstat(text, { platform: 'linux' });
      if (parsed.connections.tcp === 0 && parsed.connections.udp === 0) {
        return collectProcNetSockets();
      }
      return { ports: parsed.ports, connections: sanitizeConnections(parsed.connections) };
    } catch {
      // Last resort on minimal hosts where neither ss nor netstat is
      // installed: read the kernel socket tables in /proc/net directly.
      return collectProcNetSockets();
    }
  }

  // Map socket inode -> { process, pid } from /proc/<pid>/fd/* readlink
  // targets. Only readable processes are seen (the same limit `ss -p` has
  // without root); every failure is skipped. First pid wins for shared inodes
  // (forked workers inherit the listening socket).
  function collectSocketOwners() {
    const owners = new Map();
    let pids;
    try {
      pids = readdir(procBase);
    } catch {
      return owners;
    }
    if (!Array.isArray(pids)) return owners;
    for (const entry of pids) {
      const name = String(entry);
      if (!/^[1-9]\d*$/.test(name)) continue;
      const pid = Number(name);
      if (!Number.isSafeInteger(pid)) continue;
      let fds;
      try {
        fds = readdir(`${procBase}/${name}/fd`);
      } catch {
        continue;
      }
      if (!Array.isArray(fds)) continue;
      let comm = null;
      let commLoaded = false;
      for (const fd of fds) {
        let inode;
        try {
          inode = parseSocketInode(readlink(`${procBase}/${name}/fd/${fd}`));
        } catch {
          continue;
        }
        if (inode === null || inode === '0' || owners.has(inode)) continue;
        if (!commLoaded) {
          commLoaded = true;
          try {
            comm = toText(readFile(`${procBase}/${name}/comm`, 'utf8')).trim() || null;
          } catch {
            comm = null;
          }
        }
        owners.set(inode, { process: comm, pid });
      }
    }
    return owners;
  }

  function collectProcNetSockets() {
    try {
      const files = {};
      let any = false;
      for (const key of PROC_NET_FILES) {
        try {
          files[key] = toText(readFile(`${procBase}/net/${key}`, 'utf8'));
          any = true;
        } catch {
          files[key] = '';
        }
      }
      if (!any) return { ports: [], connections: emptyConnections() };
      const owners = collectSocketOwners();
      const parsed = parseProcNetSockets(files, { owners });
      return { ports: parsed.ports, connections: sanitizeConnections(parsed.connections) };
    } catch {
      return { ports: [], connections: emptyConnections() };
    }
  }

  function collectNetstatSockets() {
    try {
      const args = platform === 'win32' ? NETSTAT_WINDOWS_ARGS.slice() : NETSTAT_UNIX_ARGS.slice();
      const parsed = parseNetstat(execText('netstat', args, NETSTAT_TIMEOUT_MS), { platform });
      return { ports: parsed.ports, connections: sanitizeConnections(parsed.connections) };
    } catch {
      return { ports: [], connections: emptyConnections() };
    }
  }

  function collect(prev) {
    const result = { interfaces: [], ports: [], connections: emptyConnections() };

    let nowMs;
    try {
      nowMs = Number(now());
    } catch {
      nowMs = NaN;
    }
    if (!Number.isFinite(nowMs)) nowMs = Date.now();

    try {
      const ifaceResult = collectInterfaces(nowMs, prev);
      result.interfaces = ifaceResult.interfaces;
      // A transient /proc/net/dev failure must not clobber the rate baseline:
      // keep the last good sample so the next good read measures over the
      // whole window instead of losing a tick of rates.
      const keepBaseline = platform === 'linux' && !ifaceResult.statsOk && lastSample !== null;
      if (!keepBaseline) lastSample = { at: nowMs, totalByIface: ifaceResult.totalByIface };
    } catch {
      result.interfaces = [];
    }

    try {
      const sockResult = platform === 'linux' ? collectLinuxSockets() : collectNetstatSockets();
      result.ports = finalizePorts(sockResult.ports);
      result.connections = sanitizeConnections(sockResult.connections);
    } catch {
      result.ports = [];
      result.connections = emptyConnections();
    }

    return result;
  }

  return { collect };
}

module.exports = {
  createNetworkCollector,
  SS_ARGS,
  SS_ESTABLISHED_ARGS,
  NETSTAT_UNIX_ARGS,
  NETSTAT_WINDOWS_ARGS,
  SS_TIMEOUT_MS,
  NETSTAT_TIMEOUT_MS,
};
