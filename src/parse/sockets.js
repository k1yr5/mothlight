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
  'ESTABLISHED', 'ESTAB', 'TIME_WAIT', 'CLOSE_WAIT', 'SYN_SENT', 'SYN_RECV', 'SYN_RCVD',
  'FIN_WAIT1', 'FIN_WAIT2', 'FIN_WAIT_1', 'FIN_WAIT_2', 'LAST_ACK', 'LAST_ACTIVE',
  'CLOSING', 'CLOSED', 'CLOSE', 'LISTEN', 'LISTENING', 'BOUND', 'IDLE', 'UNKNOWN',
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
  // Expand the full IPv4-mapped IPv6 prefix ("0:0:0:0:0:ffff:127.0.0.1") to
  // the compressed form so every spelling of ::ffff:127.* stays loopback.
  const expandedMapped = /^(?:0:){5}ffff:(.+)$/.exec(a);
  const mappedAddr = expandedMapped ? `::ffff:${expandedMapped[1]}` : a;
  if (mappedAddr.startsWith('::ffff:')) {
    const mapped = mappedAddr.slice(7);
    if (mapped.startsWith('127.') || mapped === '7f00:1' || /^7f00:0*1$/.test(mapped)) return false;
    return true;
  }
  if (mappedAddr === '::1' || a === '0:0:0:0:0:0:0:1' || mappedAddr === '::0.0.0.1') return false;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(a)) return false;
  return true;
}

// Well-known service names that ss/netstat print instead of numeric ports
// when name resolution is left on (`ss -tulpn` runs without -n, so
// "*:ssh", "0.0.0.0:http" and "127.0.0.53%lo:domain" are normal output).
const SERVICE_PORTS = {
  ftp: 21, ssh: 22, telnet: 23, smtp: 25, domain: 53, bootps: 67, bootpc: 68,
  tftp: 69, http: 80, kerberos: 88, pop3: 110, sunrpc: 111, auth: 113, ntp: 123,
  'netbios-ns': 137, 'netbios-dgm': 138, 'netbios-ssn': 139, imap: 143,
  snmp: 161, snmptrap: 162, bgp: 179, https: 443, 'microsoft-ds': 445,
  isakmp: 500, syslog: 514, submission: 587, ipp: 631, ldaps: 636, imaps: 993,
  pop3s: 995, socks: 1080, openvpn: 1194, 'ms-sql-s': 1433, nfs: 2049,
  mysql: 3306, 'ms-wbt-server': 3389, postgresql: 5432, postgres: 5432,
  'dhcpv6-client': 546, 'dhcpv6-server': 547, rtsp: 554, mdns: 5353,
  llmnr: 5355, 'xmpp-client': 5222, 'xmpp-server': 5269, sip: 5060, sips: 5061,
  amqps: 5671, amqp: 5672, vnc: 5900, redis: 6379, http_alt: 8080,
  'http-alt': 8080, https_alt: 8443, 'https-alt': 8443, mqtt: 1883,
  etcd: 2379, wsd: 5357, kubernetes: 6443, elasticsearch: 9200, mongodb: 27017,
  memcache: 11211, whois: 43, ntpdate: 123,
};

function resolvePort(token) {
  if (token === null || token === undefined) return null;
  const s = String(token).trim().toLowerCase();
  if (s === '' || s === '*') return null;
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    return n >= 0 && n <= 65535 ? n : null;
  }
  if (Object.prototype.hasOwnProperty.call(SERVICE_PORTS, s)) return SERVICE_PORTS[s];
  return null;
}

function isServiceName(token) {
  const s = String(token || '').toLowerCase();
  return Object.prototype.hasOwnProperty.call(SERVICE_PORTS, s);
}

function isDottedEndpoint(s) {
  // BSD/macOS netstat writes "addr.port": 127.0.0.1.631, ::1.631,
  // fe80::1%en0.8080, *.22, *.*. A bare IPv4 address (127.0.0.1) and a bare
  // IPv4-mapped IPv6 address (::ffff:10.0.0.5) have no port and must stay whole.
  const dot = s.lastIndexOf('.');
  const tail = s.slice(dot + 1);
  const head = s.slice(0, dot);
  const tailOk = tail === '*' || /^\d+$/.test(tail) || isServiceName(tail);
  if (!tailOk) return false;
  if (head.includes(':')) {
    const afterColon = s.slice(s.lastIndexOf(':') + 1);
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(afterColon)) return false;
    return true;
  }
  if (head.startsWith('*')) return true;
  return (s.match(/\./g) || []).length >= 4;
}

/**
 * Split "addr:port" into { addr, port }. Handles [v6]:port, bare IPv6,
 * wildcard "*:443" / "*:*", zone ids (%eth0), service names ("*:ssh",
 * "0.0.0.0:http", "127.0.0.53%lo:domain"), the unix netstat ":::22" form and
 * the BSD/macOS dotted "127.0.0.1.631" / "*.22" / "*.*" form.
 * port is a number 0..65535 or null when absent / unknown.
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
  } else if (s.includes('.') && s.lastIndexOf('.') > s.lastIndexOf(':') && isDottedEndpoint(s)) {
    const dot = s.lastIndexOf('.');
    host = s.slice(0, dot);
    portStr = s.slice(dot + 1);
  } else {
    const first = s.indexOf(':');
    const last = s.lastIndexOf(':');
    if (first === -1) {
      host = s;
    } else if (first === last) {
      host = s.slice(0, first);
      portStr = s.slice(first + 1);
    } else {
      // Several colons: either "bare v6:port" (netstat ":::80", "::1:631") or
      // a bare IPv6 address. Treat the tail as a port only when the head is a
      // plausible IPv6 prefix containing "::" and the tail is numeric, "*", or
      // a known service name.
      const tail = s.slice(last + 1);
      const head = s.slice(0, last);
      const tailOk = /^\d+$/.test(tail) || tail === '*' || isServiceName(tail);
      if (tailOk && head.includes('::') && /^[0-9a-fA-F:.*]+$/.test(head)) {
        host = head;
        portStr = tail;
      } else {
        host = s;
        portStr = null;
      }
    }
  }

  host = normalizeAddr(host);
  return { addr: host, port: resolvePort(portStr) };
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
 * Parse every data row of ss output. Returns raw rows (not filtered to
 * listeners). Layouts handled:
 *   Netid State Recv-Q Send-Q Local Peer [Process]   `ss -H -tulpn`
 *   State Recv-Q Send-Q Local Peer [Process]         `ss -H -tn`
 *   Recv-Q Send-Q Local Peer [Process]               `ss -H -tn state established`
 * (single-protocol output omits Netid, and a state filter also omits State).
 * `opts.defaultProto` / `opts.defaultState` fill those columns when absent.
 */
function parseSsRows(text, opts = {}) {
  const rows = [];
  if (typeof text !== 'string' || text === '') return rows;
  const defaultProto = opts.defaultProto === 'udp' || opts.defaultProto === 'tcp' ? opts.defaultProto : null;
  const defaultState = opts.defaultState ? String(opts.defaultState).toUpperCase() : null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let netid;
    let state;
    let localTok;
    let peerTok;
    let procField = '';
    // Netid State Recv-Q Send-Q Local Peer [Process]
    let m = /^(\S+)\s+(\S+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)(?:\s+(.*))?$/.exec(line);
    if (m && /^(tcp|udp)6?$/i.test(m[1])) {
      netid = m[1].toLowerCase();
      state = m[2].toUpperCase();
      localTok = m[5];
      peerTok = m[6];
      procField = m[7] || '';
    } else {
      // State Recv-Q Send-Q Local Peer [Process] (no Netid column)
      m = /^(\S+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)(?:\s+(.*))?$/.exec(line);
      if (m && !/^\d+$/.test(m[1])) {
        state = m[1].toUpperCase();
        localTok = m[4];
        peerTok = m[5];
        procField = m[6] || '';
      } else {
        // Recv-Q Send-Q Local Peer [Process] (state-filtered output)
        m = /^(\d+)\s+(\d+)\s+(\S+)\s+(\S+)(?:\s+(.*))?$/.exec(line);
        if (!m) continue;
        state = defaultState;
        localTok = m[3];
        peerTok = m[4];
        procField = m[5] || '';
      }
      if (!defaultProto) continue; // no Netid column and no protocol given: skip
      netid = defaultProto;
    }
    const proto = normalizeProto(netid);
    if (!proto) continue;

    // Anything after the peer column is the process field; names could
    // contain spaces, so keep the whole tail.
    if (!state) state = defaultState || '';
    const local = splitAddrPort(localTok);
    const peer = splitAddrPort(peerTok);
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
  if (proto === 'udp') return s === 'UNCONN' || s === 'LISTEN' || s === '';
  return false;
}

function formatPortAddr(addr, family) {
  if (family === 'ipv6' && addr.includes(':') && !(addr.startsWith('[') && addr.endsWith(']'))) {
    return `[${addr}]`;
  }
  return addr;
}

/**
 * Dedupe by proto+family+addr+port (first wins) and sort by port asc, then
 * addr asc, then proto, then family. IPv6 addresses are kept in brackets
 * ("[::]", "[fe80::1]") so "addr:port" evidence reads correctly everywhere.
 */
function finalizePorts(ports) {
  const seen = new Set();
  const out = [];
  for (const p of Array.isArray(ports) ? ports : []) {
    if (!p || typeof p !== 'object') continue;
    if (p.proto !== 'tcp' && p.proto !== 'udp') continue;
    // Port 0 is what the kernel hands out for an unbound socket; it never
    // accepts connections and is not a listening port (netstat rows already
    // drop it the same way).
    if (!Number.isInteger(p.port) || p.port < 1 || p.port > 65535) continue;
    const bareAddr = normalizeAddr(p.addr);
    const family = p.family === 'ipv6' || p.family === 'ipv4' ? p.family : familyOf('', bareAddr);
    const addr = formatPortAddr(bareAddr, family);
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
 * Connection rows from `ss -H -tn state established`. The state filter makes
 * ss drop both the Netid and State columns, so rows normally look like
 * "0 0 10.0.0.5:22 10.0.0.9:51234"; rows that still carry a state or netid
 * column are accepted too.
 */
function parseSsConnections(text) {
  return parseSsRows(text, { defaultProto: 'tcp', defaultState: 'ESTAB' })
    .filter((r) => r.remoteAddr !== '' || r.remotePort !== null);
}

function isWildcardEndpoint(addr, port) {
  if (isWildcardAddr(addr)) {
    return port === null || port === 0 || port === undefined;
  }
  return false;
}

/**
 * Group connection rows by remote endpoint AND state, keep the top 6 by
 * count. Keeping the state in the key means a lingering TIME_WAIT socket to a
 * peer never inflates that peer's established count, so the state chip shown
 * next to each peer always matches its number. Ties prefer ESTABLISHED peers.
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
    const rawState = r.state ? String(r.state).toUpperCase() : null;
    const state = rawState === 'ESTAB' ? 'ESTABLISHED' : rawState;
    if (state === 'ESTABLISHED') established += 1;
    const remoteAddr = normalizeAddr(r.remoteAddr);
    const remotePort = Number.isInteger(r.remotePort) ? r.remotePort : null;
    const key = `${remoteAddr}|${remotePort === null ? '' : remotePort}|${state || ''}`;
    let g = groups.get(key);
    if (!g) {
      g = { remoteAddr, remotePort, state, count: 0 };
      groups.set(key, g);
    }
    g.count += 1;
  }
  const top = [...groups.values()]
    .sort((a, b) => {
      if (b.count !== a.count) return b.count - a.count;
      const ae = a.state === 'ESTABLISHED' ? 0 : 1;
      const be = b.state === 'ESTABLISHED' ? 0 : 1;
      if (ae !== be) return ae - be;
      if (a.remoteAddr !== b.remoteAddr) return a.remoteAddr < b.remoteAddr ? -1 : 1;
      const ap = a.remotePort === null ? -1 : a.remotePort;
      const bp = b.remotePort === null ? -1 : b.remotePort;
      if (ap !== bp) return ap - bp;
      const as = a.state || '';
      const bs = b.state || '';
      return as < bs ? -1 : as > bs ? 1 : 0;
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
  let tcpAll = 0;
  let udpAll = 0;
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
    if (proto === 'tcp') tcpAll += 1;
    else udpAll += 1;
    const remoteIsWild = isWildcardEndpoint(foreign.addr, foreign.port) ||
      foreignTok === '*:*' || foreignTok === '0.0.0.0:0' || foreignTok === '[::]:0';
    // A TCP row whose peer is wildcard:0 is a listener even when the state
    // word is localized. UDP rows listen only while their peer stays wildcard;
    // a concrete peer means a connected UDP socket (counted, not a port).
    const listening =
      proto === 'tcp'
        ? state === 'LISTENING' || state === 'LISTEN' || remoteIsWild
        : remoteIsWild || state === 'UNCONN' || state === 'LISTEN';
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
  return { ports, connRows, tcpAll, udpAll };
}

function parseNetstatUnix(lines) {
  const ports = [];
  const connRows = [];
  let tcpAll = 0;
  let udpAll = 0;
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
    if (proto === 'tcp') tcpAll += 1;
    else udpAll += 1;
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
  return { ports, connRows, tcpAll, udpAll };
}

/**
 * Parse `netstat` output.
 *   win32: `netstat -ano`  (Proto Local Foreign State PID, UDP rows have no state)
 *   other: `netstat -an`   (Proto Recv-Q Send-Q Local Foreign [State] [PID/Program])
 * Returns { ports, connections } where ports are deduped/sorted and
 * connections is the summarized count object. tcp/udp/total count every
 * socket row (listeners included, like the Linux ss path); established and
 * top are derived from non-listening rows with a real remote peer.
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
  const summary = summarizeConnections(parsed.connRows);
  summary.tcp = parsed.tcpAll;
  summary.udp = parsed.udpAll;
  summary.total = parsed.tcpAll + parsed.udpAll;
  return { ports, connections: summary };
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
