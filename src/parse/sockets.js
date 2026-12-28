'use strict';

/**
 * Socket parsers (docs/SPEC.md §6 network, §7 network bullet).
 *
 * Pure functions: text in, structured data out, no OS access.
 *
 *   parseSs(text)                    -> listening ports from `ss -H -tulpn`
 *   parseSsConnections(text)         -> rows from `ss -H -tn state established`
 *   parseNetstat(text, { platform }) -> { ports, connections } from
 *                                       `netstat -ano` (win32) or unix `netstat -an`
 *   parseProcNetDev(text)            -> { [iface]: { rxBytes, txBytes } }
 *   isPublicAddr(addr)               -> boolean
 *   splitAddrPort(str)               -> { addr, port }
 *   finalizePorts(ports)             -> deduped, sorted copy (port asc, addr asc)
 *   summarizeConnections(rows)       -> { tcp, udp, established, total, top }
 *   emptyConnections()               -> all-null summary
 *
 * Port object: { proto: "tcp"|"udp", family: "ipv4"|"ipv6", addr, port,
 *                public, process, pid }
 * Connection summary: { tcp, udp, established, total,
 *                       top: [{ remoteAddr, remotePort, state, count }] }
 */

const TOP_REMOTES = 6;

const TCP_STATES = new Set([
  'ESTABLISHED', 'ESTAB', 'TIME_WAIT', 'CLOSE_WAIT', 'SYN_SENT', 'SYN_RECV',
  'FIN_WAIT1', 'FIN_WAIT2', 'LAST_ACK', 'CLOSING', 'CLOSED', 'LISTEN',
  'LISTENING', 'BOUND', 'IDLE', 'UNKNOWN',
]);
const UDP_STATES = new Set(['UNCONN', 'ESTABLISHED', 'ESTAB', 'CLOSE', 'LISTEN']);

function emptyConnections() {
  return { tcp: null, udp: null, established: null, total: null, top: [] };
}

/**
 * Strip an IPv6 zone index (`%eth0`, `%lo`) and surrounding brackets.
 */
function normalizeAddr(addr) {
  let s = String(addr == null ? '' : addr).trim();
  if (s.startsWith('[')) {
    const close = s.indexOf(']');
    if (close !== -1) s = s.slice(1, close) + s.slice(close + 1);
  }
  const zone = s.indexOf('%');
  if (zone !== -1) s = s.slice(0, zone);
  return s;
}

function isWildcardAddr(addr) {
  const a = normalizeAddr(addr).toLowerCase();
  return (
    a === '' || a === '*' || a === '0.0.0.0' || a === '::' ||
    a === '0:0:0:0:0:0:0:0' || a === '::0' || a === '0.0.0.0.0'
  );
}

/**
 * True when a listening address is reachable from outside the loopback
 * interface. Wildcards (0.0.0.0, *, ::) and every non-loopback address are
 * public; 127.*, ::1, ::ffff:127.* and localhost are not.
 */
function isPublicAddr(addr) {
  const raw = normalizeAddr(addr);
  if (raw === '') return false;
  const a = raw.toLowerCase();
  if (a === 'localhost' || a === 'ip6-localhost' || a === 'ip6-loopback') return false;
  if (isWildcardAddr(a)) return true;
  if (a.startsWith('::ffff:')) {
    const mapped = a.slice(7);
    if (mapped.startsWith('127.') || mapped === '7f00:1') return false;
    return true;
  }
  if (a === '::1' || a === '0:0:0:0:0:0:0:1' || a === '::0.0.0.1') return false;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(a)) return false;
  return true;
}

/**
 * Split "addr:port" into { addr, port }. Handles [v6]:port, bare IPv6,
 * wildcard "*:443", "*:*" (port null), zone ids (%eth0), the unix netstat
 * ":::22" form and the BSD/macOS dotted "127.0.0.1.631" / "*.22" / "*.*" form.
 * port is a number 0..65535 or null when absent / "*".
 */
function splitAddrPort(str) {
  const s = String(str == null ? '' : str).trim();
  if (s === '') return { addr: '', port: null };

  let host = s;
  let portStr = null;

  if (s.startsWith('[')) {
    const close = s.indexOf(']');
    if (close !== -1) {
      host = s.slice(1, close);
      const rest = s.slice(close + 1);
      if (rest.startsWith(':')) portStr = rest.slice(1);
    }
  } else if (s.includes('.') && s.lastIndexOf('.') > s.lastIndexOf(':')) {
    // "addr.port" unix netstat flavour: 127.0.0.1.631, ::1.631,
    // fe80::1%en0.5353, *.22, *.* (port null).
    const dot = s.lastIndexOf('.');
    const tail = s.slice(dot + 1);
    if (tail === '*' || /^\d+$/.test(tail)) {
      host = s.slice(0, dot);
      portStr = tail === '*' ? null : tail;
    }
  } else {
    const first = s.indexOf(':');
    const last = s.lastIndexOf(':');
    if (first === -1) {
      host = s;
    } else if (first === last) {
      host = s.slice(0, first);
      portStr = s.slice(first + 1);
    } else {
      // Several colons: either "[v6]without brackets:port" (netstat ":::80")
      // or a bare IPv6 address. Treat the tail as a port only when the head
      // is a plausible IPv6 prefix containing "::".
      const tail = s.slice(last + 1);
      const head = s.slice(0, last);
      const tailOk = /^\d+$/.test(tail) || tail === '*';
      if (tailOk && head.includes('::') && /^[0-9a-fA-F:.*]+$/.test(head)) {
        host = head;
        portStr = tail === '*' ? null : tail;
      } else {
        host = s;
        portStr = null;
      }
    }
  }

  let port = null;
  if (portStr !== null && /^\d+$/.test(portStr)) {
    const n = Number(portStr);
    if (n >= 0 && n <= 65535) port = n;
  }
  host = normalizeAddr(host);
  return { addr: host, port };
}

function familyOf(protoFamily, addr) {
  if (protoFamily === 'ipv6') return 'ipv6';
  return String(addr || '').includes(':') ? 'ipv6' : 'ipv4';
}

function normalizeProto(netid) {
  const low = String(netid || '').toLowerCase();
  if (low.startsWith('tcp')) return 'tcp';
  if (low.startsWith('udp')) return 'udp';
  return null;
}

/**
 * Parse every data row of `ss -H -tulpn` / `ss -H -tn state established`.
 * Returns raw rows (not filtered to listeners).
 */
function parseSsRows(text) {
  const rows = [];
  if (typeof text !== 'string' || text === '') return rows;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    // Netid State Recv-Q Send-Q Local Peer [Process]
    const m = /^(\S+)\s+(\S+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)(?:\s+(.*))?$/.exec(line);
    if (!m) continue;
    const netid = m[1].toLowerCase();
    const proto = normalizeProto(netid);
    if (!proto) continue; // header ("Netid ...") or non tcp/udp (raw, packet, ...)
    if (!/^(tcp|udp)6?$/.test(netid)) continue;

    // Anything after the peer column is the process field; names could
    // contain spaces, so keep the whole tail.
    const state = m[2].toUpperCase();
    const local = splitAddrPort(m[5]);
    const peer = splitAddrPort(m[6]);
    const procField = m[7] || '';
    let process = null;
    let pid = null;
    const pm = /\(\s*"((?:[^"\\]|\\.)*)"\s*,\s*pid=(\d+)/.exec(procField);
    if (pm) {
      process = pm[1].replace(/\\"/g, '"');
      pid = Number(pm[2]);
      if (!Number.isFinite(pid)) pid = null;
    }
    const family = netid.endsWith('6') || local.addr.includes(':') ? 'ipv6' : 'ipv4';
    rows.push({
      proto,
      family,
      state,
      localAddr: local.addr,
      localPort: local.port,
      remoteAddr: peer.addr,
      remotePort: peer.port,
      process,
      pid,
    });
  }
  return rows;
}

function isListeningState(proto, state) {
  const s = String(state || '').toUpperCase();
  if (proto === 'tcp') return s === 'LISTEN';
  if (proto === 'udp') return s === 'UNCONN' || s === '';
  return false;
}

/**
 * Dedupe by proto+family+addr+port (first wins) and sort by port asc, then
 * addr asc, then proto, then family.
 */
function finalizePorts(ports) {
  const seen = new Set();
  const out = [];
  for (const p of Array.isArray(ports) ? ports : []) {
    if (!p || typeof p !== 'object') continue;
    if (p.proto !== 'tcp' && p.proto !== 'udp') continue;
    if (!Number.isInteger(p.port) || p.port < 0 || p.port > 65535) continue;
    const addr = normalizeAddr(p.addr);
    const family = p.family === 'ipv6' || p.family === 'ipv4' ? p.family : familyOf('', addr);
    const key = `${p.proto}|${family}|${addr}|${p.port}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      proto: p.proto,
      family,
      addr,
      port: p.port,
      public: typeof p.public === 'boolean' ? p.public : isPublicAddr(addr),
      process: p.process == null ? null : String(p.process),
      pid: Number.isInteger(p.pid) ? p.pid : null,
    });
  }
  out.sort((a, b) => {
    if (a.port !== b.port) return a.port - b.port;
    if (a.addr !== b.addr) return a.addr < b.addr ? -1 : 1;
    if (a.proto !== b.proto) return a.proto < b.proto ? -1 : 1;
    return a.family < b.family ? -1 : a.family > b.family ? 1 : 0;
  });
  return out;
}

/**
 * Listening sockets from `ss -H -tulpn` (tcp LISTEN, udp UNCONN).
 * Returns the deduped, sorted port list.
 */
function parseSs(text) {
  const ports = [];
  for (const row of parseSsRows(text)) {
    if (!isListeningState(row.proto, row.state)) continue;
    if (row.localPort === null) continue;
    ports.push({
      proto: row.proto,
      family: row.family,
      addr: row.localAddr,
      port: row.localPort,
      public: isPublicAddr(row.localAddr),
      process: row.process,
      pid: row.pid,
    });
  }
  return finalizePorts(ports);
}

/**
 * Connection rows from `ss -H -tn state established` (every row already has
 * a remote peer).
 */
function parseSsConnections(text) {
  return parseSsRows(text).filter((r) => r.remoteAddr !== '' || r.remotePort !== null);
}

function isWildcardEndpoint(addr, port) {
  if (isWildcardAddr(addr)) {
    return port === null || port === 0 || port === undefined;
  }
  return false;
}

/**
 * Group connection rows by remote endpoint, keep the top 6 by count.
 * Row: { proto, family, state, remoteAddr, remotePort, localAddr, localPort }
 */
function summarizeConnections(rows) {
  const list = Array.isArray(rows)
    ? rows.filter((r) => r && (r.remoteAddr || r.remotePort !== null))
    : [];
  let tcp = 0;
  let udp = 0;
  let established = 0;
  const groups = new Map();
  for (const r of list) {
    if (r.proto === 'tcp') tcp += 1;
    else if (r.proto === 'udp') udp += 1;
    const state = r.state ? String(r.state) : null;
    if (state === 'ESTABLISHED' || state === 'ESTAB') established += 1;
    const remoteAddr = normalizeAddr(r.remoteAddr);
    const remotePort = Number.isInteger(r.remotePort) ? r.remotePort : null;
    const key = `${remoteAddr}|${remotePort === null ? '' : remotePort}`;
    let g = groups.get(key);
    if (!g) {
      g = { remoteAddr, remotePort, states: new Map(), count: 0 };
      groups.set(key, g);
    }
    g.count += 1;
    if (state) g.states.set(state, (g.states.get(state) || 0) + 1);
  }
  const top = [...groups.values()]
    .map((g) => {
      let best = null;
      let bestN = -1;
      for (const [state, n] of g.states) {
        if (n > bestN) {
          best = state;
          bestN = n;
        }
      }
      return { remoteAddr: g.remoteAddr, remotePort: g.remotePort, state: best, count: g.count };
    })
    .sort((a, b) => {
      if (b.count !== a.count) return b.count - a.count;
      if (a.remoteAddr !== b.remoteAddr) return a.remoteAddr < b.remoteAddr ? -1 : 1;
      const ap = a.remotePort === null ? -1 : a.remotePort;
      const bp = b.remotePort === null ? -1 : b.remotePort;
      return ap - bp;
    })
    .slice(0, TOP_REMOTES);
  return { tcp, udp, established, total: tcp + udp, top };
}

function parseEndpoint(token) {
  return splitAddrPort(token);
}

function parsePidProgram(token) {
  if (!token || token === '-') return { process: null, pid: null };
  const m = /^(\d+)\/(.*)$/.exec(token);
  if (!m) return { process: null, pid: null };
  const pid = Number(m[1]);
  let process = m[2].trim();
  // "sshd: k1yr5" / "nginx: worker process" -> keep the program name only.
  const colon = process.indexOf(':');
  if (colon > 0) process = process.slice(0, colon).trim();
  return { process: process || null, pid: Number.isFinite(pid) ? pid : null };
}

function cleanState(token) {
  if (!token) return null;
  const s = token.replace(/^\(+|\)+$/g, '').toUpperCase();
  return s || null;
}

function parseNetstatWindows(lines) {
  const ports = [];
  const connRows = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const tokens = line.split(/\s+/);
    const proto = tokens[0].toLowerCase();
    if (proto !== 'tcp' && proto !== 'udp') continue; // header / Active Connections
    if (tokens.length < 4) continue;
    const local = parseEndpoint(tokens[1]);
    const foreignTok = tokens[2];
    const foreign = parseEndpoint(foreignTok);
    let state = null;
    let pidTok = null;
    if (tokens.length >= 5) {
      state = cleanState(tokens[3]);
      pidTok = tokens[4];
    } else {
      pidTok = tokens[3];
    }
    const pidNum = pidTok !== null && /^\d+$/.test(pidTok) ? Number(pidTok) : null;
    const pid = pidNum !== null && pidNum > 0 ? pidNum : null;
    if (state !== null && !TCP_STATES.has(state) && !UDP_STATES.has(state)) {
      // Not a state token: skip the row if it is not even followed by a PID.
      if (tokens.length >= 5 && !/^\d+$/.test(tokens[4])) continue;
    }
    const family = familyOf('', local.addr);
    const remoteIsWild = isWildcardEndpoint(foreign.addr, foreign.port) ||
      foreignTok === '*:*' || foreignTok === '0.0.0.0:0' || foreignTok === '[::]:0';
    const listening =
      proto === 'tcp' ? state === 'LISTENING' || state === 'LISTEN' : remoteIsWild || state === null;
    const localPortOk = local.port !== null && local.port !== 0;

    if (listening) {
      if (localPortOk) {
        ports.push({
          proto,
          family,
          addr: local.addr,
          port: local.port,
          public: isPublicAddr(local.addr),
          process: null,
          pid,
        });
      }
    } else {
      connRows.push({
        proto,
        family,
        state,
        localAddr: local.addr,
        localPort: local.port,
        remoteAddr: foreign.addr,
        remotePort: foreign.port,
      });
    }
  }
  return { ports, connRows };
}

function parseNetstatUnix(lines) {
  const ports = [];
  const connRows = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const tokens = line.split(/\s+/);
    const protoTok = tokens[0].toLowerCase();
    if (!/^(tcp|udp)(4|6|46)?$/.test(protoTok)) continue;
    const proto = normalizeProto(protoTok);
    const v6Hint = /6/.test(protoTok.slice(3));
    if (tokens.length < 5) continue;
    // Proto Recv-Q Send-Q Local Foreign [State] [PID/Program]
    const local = parseEndpoint(tokens[3]);
    const foreign = parseEndpoint(tokens[4]);
    let state = null;
    let process = null;
    let pid = null;
    for (let i = 5; i < tokens.length; i += 1) {
      const tok = tokens[i];
      const cleaned = cleanState(tok);
      if (cleaned && (TCP_STATES.has(cleaned) || UDP_STATES.has(cleaned))) {
        if (state === null) state = cleaned;
        continue;
      }
      const pp = parsePidProgram(tok);
      if (pp.pid !== null) {
        pid = pp.pid;
        process = pp.process;
      }
    }
    const family = v6Hint || local.addr.includes(':') ? 'ipv6' : 'ipv4';
    const remoteIsWild = isWildcardEndpoint(foreign.addr, foreign.port);
    const localPortOk = local.port !== null && local.port !== 0;

    let listening = false;
    if (proto === 'tcp') {
      listening = state === 'LISTEN';
    } else {
      // UDP has no handshake: a wildcard remote (or no state) means it is a
      // bound listener; a concrete remote means a connected UDP socket.
      listening = remoteIsWild && state !== 'ESTABLISHED' && state !== 'ESTAB';
    }

    if (listening) {
      if (localPortOk) {
        ports.push({
          proto,
          family,
          addr: local.addr,
          port: local.port,
          public: isPublicAddr(local.addr),
          process,
          pid,
        });
      }
    } else if (state !== null || !remoteIsWild) {
      // Non-listening TCP states and connected UDP sockets count as connections.
      if (foreign.addr !== '' || foreign.port !== null) {
        connRows.push({
          proto,
          family,
          state,
          localAddr: local.addr,
          localPort: local.port,
          remoteAddr: foreign.addr,
          remotePort: foreign.port,
        });
      }
    }
  }
  return { ports, connRows };
}

/**
 * Parse `netstat` output.
 *   win32: `netstat -ano`  (Proto Local Foreign State PID, UDP rows have no state)
 *   other: `netstat -an`   (Proto Recv-Q Send-Q Local Foreign [State] [PID/Program])
 * Returns { ports, connections } where ports are deduped/sorted and
 * connections is the summarized count object.
 */
function parseNetstat(text, opts = {}) {
  const platform = opts && opts.platform ? String(opts.platform) : '';
  const lines = typeof text === 'string' ? text.split(/\r?\n/) : [];
  let windows;
  if (platform === 'win32') windows = true;
  else if (platform) windows = false;
  else {
    windows = lines.some((l) => /^\s*(TCP|UDP)\s+\S+\s+\S+\s+(LISTENING|ESTABLISHED|TIME_WAIT)\b/.test(l)) ||
      lines.some((l) => /Active Connections/i.test(l));
  }
  const parsed = windows ? parseNetstatWindows(lines) : parseNetstatUnix(lines);
  const ports = finalizePorts(parsed.ports);
  return { ports, connections: summarizeConnections(parsed.connRows) };
}

/**
 * Parse /proc/net/dev. Returns { [iface]: { rxBytes, txBytes } }.
 */
function parseProcNetDev(text) {
  const out = {};
  if (typeof text !== 'string' || text === '') return out;
  for (const rawLine of text.split(/\r?\n/)) {
    const m = /^\s*([^:|\s]+):\s*(.*)$/.exec(rawLine);
    if (!m) continue;
    const name = m[1];
    const cols = m[2].trim().split(/\s+/);
    if (cols.length < 9) continue;
    const rxBytes = Number(cols[0]);
    const txBytes = Number(cols[8]);
    if (!Number.isFinite(rxBytes) || !Number.isFinite(txBytes)) continue;
    out[name] = { rxBytes, txBytes };
  }
  return out;
}

module.exports = {
  parseSs,
  parseSsRows,
  parseSsConnections,
  parseNetstat,
  parseProcNetDev,
  isPublicAddr,
  isWildcardAddr,
  splitAddrPort,
  normalizeAddr,
  finalizePorts,
  summarizeConnections,
  emptyConnections,
  TOP_REMOTES,
};
