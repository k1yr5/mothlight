'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  parseSs,
  parseSsConnections,
  parseNetstat,
  parseProcNetDev,
  parseProcNetFile,
  parseProcNetSockets,
  parseSocketInode,
  decodeProcAddr,
  isPublicAddr,
  isWildcardAddr,
  expandIpv6,
  splitAddrPort,
  finalizePorts,
  summarizeConnections,
  emptyConnections,
} = require('../src/parse/sockets.js');
const {
  createNetworkCollector,
  SS_ARGS,
  SS_ESTABLISHED_ARGS,
  NETSTAT_UNIX_ARGS,
  NETSTAT_WINDOWS_ARGS,
  SS_TIMEOUT_MS,
} = require('../src/collectors/network.js');

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

// `ss -H -tulpn`: tcp4/tcp6/udp, wildcard / loopback / public binds, zone id,
// multiple processes, no process column, empty users, quoted name with space,
// header row, duplicate row.
const SS_TULPN = [
  'Netid State  Recv-Q Send-Q Local Address:Port  Peer Address:Port Process',
  'tcp   LISTEN 0      4096         0.0.0.0:80          0.0.0.0:*    users:(("nginx",pid=1337,fd=6),("nginx",pid=1338,fd=6))',
  'tcp   LISTEN 0      511            [::]:443              [::]:*    users:(("nginx",pid=1400,fd=7))',
  'tcp   LISTEN 0      128         127.0.0.1:5432      0.0.0.0:*    users:(("postgres",pid=2048,fd=5))',
  'tcp   LISTEN 0      4096            *:8080               *:*      users:(("node",pid=2201,fd=18))',
  'udp   UNCONN 0      0         127.0.0.53%lo:53      0.0.0.0:*    users:(("systemd-resolve",pid=812,fd=13))',
  'udp   UNCONN 0      0            10.0.0.5:51820     0.0.0.0:*    users:(("wireguard",pid=901,fd=3))',
  'tcp   LISTEN 0      128            0.0.0.0:22          0.0.0.0:*',
  'tcp   LISTEN 0      128         127.0.0.1:6379      0.0.0.0:*    users:(("redis-server",pid=4096,fd=6))',
  'udp   UNCONN 0      0                [::]:5353           [::]:*    users:(())',
  'tcp   LISTEN 0      128         127.0.0.1:9000      0.0.0.0:*    users:(("my app",pid=3001,fd=9))',
  'tcp   LISTEN 0      511            [::]:443              [::]:*    users:(("nginx",pid=1400,fd=7))',
  '',
].join('\n');

// `ss -H -tn state established`
const SS_ESTABLISHED = [
  'tcp   ESTAB 0      0      10.0.0.5:22        10.0.0.9:51234',
  'tcp   ESTAB 0      0      10.0.0.5:443       93.184.216.34:50001',
  'tcp   ESTAB 0      0      10.0.0.5:443       93.184.216.34:50002',
  'tcp   ESTAB 0      0      [::ffff:10.0.0.5]:22  [::ffff:10.0.0.9]:51235',
  '',
].join('\n');

// `ss -H -tn state established` as it really looks: a state filter makes ss
// drop both the Netid and the State column (Recv-Q Send-Q Local Peer).
const SS_ESTABLISHED_REAL = [
  'Recv-Q Send-Q Local Address:Port Peer Address:Port',
  '0      0      10.0.0.5:22        10.0.0.9:51234',
  '0      0      10.0.0.5:443       93.184.216.34:50001',
  '0      0      10.0.0.5:443       93.184.216.34:50001',
  '0      0      [::ffff:10.0.0.5]:22  [::ffff:10.0.0.9]:51235',
  '',
].join('\n');

// `ss -H -tn` without a state filter keeps State but has no Netid column.
const SS_STATE_ONLY = [
  'ESTAB  0      0      10.0.0.5:22        10.0.0.9:51234',
  'ESTAB  0      0      10.0.0.5:443       93.184.216.34:50001',
  '',
].join('\n');

const SS_ESTABLISHED_GROUPED = [
  'tcp   ESTAB 0 0 10.0.0.5:443 93.184.216.34:443',
  'tcp   ESTAB 0 0 10.0.0.5:444 93.184.216.34:443',
  'tcp   ESTAB 0 0 10.0.0.5:445 93.184.216.34:443',
  'tcp   ESTAB 0 0 10.0.0.5:446 198.51.100.7:80',
  '',
].join('\n');

// `netstat -ano` on Windows
const WIN_NETSTAT = [
  '',
  'Active Connections',
  '',
  '  Proto  Local Address          Foreign Address        State           PID',
  '  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1120',
  '  TCP    127.0.0.1:445          0.0.0.0:0              LISTENING       4',
  '  TCP    127.0.0.1:4280         0.0.0.0:0              LISTENING       8820',
  '  TCP    [::]:135               [::]:0                 LISTENING       1120',
  '  TCP    [::]:445               [::]:0                 LISTENING       4',
  '  TCP    192.168.1.10:49712     93.184.216.34:443      ESTABLISHED     8820',
  '  TCP    192.168.1.10:49713     93.184.216.34:443      ESTABLISHED     8820',
  '  TCP    192.168.1.10:49714     93.184.216.34:443      TIME_WAIT       0',
  '  TCP    192.168.1.10:49715     198.51.100.9:80        ESTABLISHED     7000',
  '  UDP    0.0.0.0:5353           *:*                                    2204',
  '  UDP    [::]:5353              *:*                                    2204',
  '  UDP    127.0.0.53%lo:53       *:*                                    812',
  '',
].join('\r\n');

// Linux `netstat -an -p`-style output (also includes PID/Program column)
const LINUX_NETSTAT = [
  'Active Internet connections (servers and established)',
  'Proto Recv-Q Send-Q Local Address           Foreign Address         State       PID/Program name',
  'tcp        0      0 127.0.0.1:3306          0.0.0.0:*               LISTEN      1234/mysqld',
  'tcp        0      0 0.0.0.0:80              0.0.0.0:*               LISTEN      1337/nginx',
  'tcp6       0      0 :::443                  :::*                    LISTEN      1400/nginx',
  'tcp        0      0 10.0.0.5:22             10.0.0.9:51234          ESTABLISHED 1500/sshd: k1yr5',
  'tcp        0      0 10.0.0.5:22             10.0.0.8:40000          ESTABLISHED 1501/sshd: deploy',
  'tcp        0      0 10.0.0.5:8080           198.51.100.4:5555       TIME_WAIT   -',
  'udp        0      0 0.0.0.0:68              0.0.0.0:*                           900/dhclient',
  'udp        0      0 10.0.0.5:51820          0.0.0.0:*               UNCONN      901/wireguard',
  'udp        0      0 10.0.0.5:12345          203.0.113.5:123         ESTABLISHED 902/ntp',
  'tcp        0      0 127.0.0.1:3306          0.0.0.0:*               LISTEN      1234/mysqld',
  '',
].join('\n');

// macOS/BSD `netstat -an` output (dotted addr.port, tcp4/tcp46/udp4)
const MAC_NETSTAT = [
  'Active Internet connections (including servers)',
  'Proto Recv-Q Send-Q  Local Address          Foreign Address        (state)',
  'tcp4       0      0  127.0.0.1.631          *.*                    LISTEN',
  'tcp46      0      0  *.22                   *.*                    LISTEN',
  'tcp4       0      0  127.0.0.1.5432         *.*                    LISTEN',
  'udp4       0      0  *.5353                 *.*',
  'tcp4       0      0  192.168.1.10.55000     93.184.216.34.443      ESTABLISHED',
  'tcp6       0      0  fe80::1%en0.8080       *.*                    LISTEN',
  '',
].join('\n');

const PROC_NET_DEV_T0 = [
  'Inter-|   Receive                                                |  Transmit',
  ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
  '    lo:    1000      10    0    0    0     0          0         0     1000      10    0    0    0     0       0          0',
  '  eth0: 1000000    1000    0    0    0     0          0         0   500000     500    0    0    0     0       0          0',
  '',
].join('\n');

const PROC_NET_DEV_T1 = [
  'Inter-|   Receive                                                |  Transmit',
  ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
  '    lo:    1400      14    0    0    0     0          0         0     1600      16    0    0    0     0       0          0',
  '  eth0: 1030000    1030    0    0    0     0          0         0   500800     501    0    0    0     0       0          0',
  '',
].join('\n');

function fakeInterfaces() {
  return {
    lo: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: true }],
    eth0: [
      { address: '10.0.0.5', netmask: '255.255.255.0', family: 4, mac: '52:54:00:12:34:56', internal: false },
      { address: 'fe80::1', netmask: 'ffff:ffff:ffff:ffff::', family: 'IPv6', mac: '52:54:00:12:34:56', internal: false },
    ],
  };
}

// ---------------------------------------------------------------------------
// isPublicAddr
// ---------------------------------------------------------------------------

test('isPublicAddr: loopback, wildcard and routable addresses', () => {
  // not public
  for (const a of ['127.0.0.1', '127.0.0.53', '127.1.2.3', '::1', '[::1]', '::ffff:127.0.0.1',
    '::ffff:127.8.9.10', 'localhost', 'LOCALHOST', '::1%lo', '[::1]%lo', '']) {
    assert.equal(isPublicAddr(a), false, `expected ${JSON.stringify(a)} to be private/loopback`);
  }
  // public (wildcard binds count as reachable from outside)
  for (const a of ['0.0.0.0', '*', '::', '[::]', '0:0:0:0:0:0:0:0', '10.0.0.5', '192.168.1.10',
    '93.184.216.34', '2001:db8::1', '[2001:db8::1]', 'fe80::1%eth0', '::ffff:10.0.0.5', '::ffff:8.8.8.8']) {
    assert.equal(isPublicAddr(a), true, `expected ${JSON.stringify(a)} to be public`);
  }
  assert.equal(isPublicAddr(null), false);
  assert.equal(isPublicAddr(undefined), false);
});

// ---------------------------------------------------------------------------
// splitAddrPort
// ---------------------------------------------------------------------------

test('splitAddrPort: ipv4, ipv6 brackets, wildcards, zones', () => {
  assert.deepEqual(splitAddrPort('0.0.0.0:80'), { addr: '0.0.0.0', port: 80 });
  assert.deepEqual(splitAddrPort('127.0.0.1:5432'), { addr: '127.0.0.1', port: 5432 });
  assert.deepEqual(splitAddrPort('*:443'), { addr: '*', port: 443 });
  assert.deepEqual(splitAddrPort('*:*'), { addr: '*', port: null });
  assert.deepEqual(splitAddrPort('0.0.0.0:*'), { addr: '0.0.0.0', port: null });
  assert.deepEqual(splitAddrPort('[::]:443'), { addr: '::', port: 443 });
  assert.deepEqual(splitAddrPort('[::1]:8080'), { addr: '::1', port: 8080 });
  assert.deepEqual(splitAddrPort('[::]:*'), { addr: '::', port: null });
  assert.deepEqual(splitAddrPort('[2001:db8::1]:22'), { addr: '2001:db8::1', port: 22 });
  assert.deepEqual(splitAddrPort('127.0.0.53%lo:53'), { addr: '127.0.0.53', port: 53 });
  assert.deepEqual(splitAddrPort('[fe80::1%eth0]:8080'), { addr: 'fe80::1', port: 8080 });
  assert.deepEqual(splitAddrPort(':::22'), { addr: '::', port: 22 });
  assert.deepEqual(splitAddrPort(':::*'), { addr: '::', port: null });
  assert.deepEqual(splitAddrPort(':::80'), { addr: '::', port: 80 });
  assert.deepEqual(splitAddrPort('::'), { addr: '::', port: null });
  assert.deepEqual(splitAddrPort('::1'), { addr: '::1', port: null });
  // unix netstat dotted flavour
  assert.deepEqual(splitAddrPort('127.0.0.1.631'), { addr: '127.0.0.1', port: 631 });
  assert.deepEqual(splitAddrPort('*.22'), { addr: '*', port: 22 });
  assert.deepEqual(splitAddrPort('*.*'), { addr: '*', port: null });
  assert.deepEqual(splitAddrPort('fe80::1%en0.8080'), { addr: 'fe80::1', port: 8080 });
  assert.deepEqual(splitAddrPort('::1.631'), { addr: '::1', port: 631 });
  // invalid / overflow ports become null
  assert.deepEqual(splitAddrPort('1.2.3.4:99999'), { addr: '1.2.3.4', port: null });
  assert.deepEqual(splitAddrPort('1.2.3.4:abc'), { addr: '1.2.3.4', port: null });
  assert.deepEqual(splitAddrPort(''), { addr: '', port: null });
  // service names printed by ss/netstat when name resolution is on
  assert.deepEqual(splitAddrPort('*:ssh'), { addr: '*', port: 22 });
  assert.deepEqual(splitAddrPort('0.0.0.0:http'), { addr: '0.0.0.0', port: 80 });
  assert.deepEqual(splitAddrPort('0.0.0.0:https'), { addr: '0.0.0.0', port: 443 });
  assert.deepEqual(splitAddrPort('[::]:https'), { addr: '::', port: 443 });
  assert.deepEqual(splitAddrPort('127.0.0.53%lo:domain'), { addr: '127.0.0.53', port: 53 });
  assert.deepEqual(splitAddrPort(':::https'), { addr: '::', port: 443 });
  assert.deepEqual(splitAddrPort('*:bootpc'), { addr: '*', port: 68 });
  assert.deepEqual(splitAddrPort('127.0.0.1:http-alt'), { addr: '127.0.0.1', port: 8080 });
  assert.deepEqual(splitAddrPort('*:nosuchservice'), { addr: '*', port: null });
  // bare addresses without a port are not misread as addr.port
  assert.deepEqual(splitAddrPort('127.0.0.1'), { addr: '127.0.0.1', port: null });
  assert.deepEqual(splitAddrPort('0.0.0.0'), { addr: '0.0.0.0', port: null });
  assert.deepEqual(splitAddrPort('::ffff:10.0.0.5'), { addr: '::ffff:10.0.0.5', port: null });
  assert.deepEqual(splitAddrPort('::ffff:10.0.0.5.51235'), { addr: '::ffff:10.0.0.5', port: 51235 });
});

// ---------------------------------------------------------------------------
// parseSs
// ---------------------------------------------------------------------------

test('parseSs: tcp4/tcp6/udp listeners, process variants, dedupe + sort', () => {
  const ports = parseSs(SS_TULPN);
  assert.equal(ports.length, 10);
  assert.deepEqual(ports.map((p) => p.port), [22, 53, 80, 443, 5353, 5432, 6379, 8080, 9000, 51820]);

  const by = (port, addr) => ports.find((p) => p.port === port && p.addr === addr);

  assert.deepEqual(by(22, '0.0.0.0'), {
    proto: 'tcp', family: 'ipv4', addr: '0.0.0.0', port: 22, public: true, process: null, pid: null,
  });
  // multiple processes -> first wins; same row repeated -> deduped
  assert.deepEqual(by(80, '0.0.0.0'), {
    proto: 'tcp', family: 'ipv4', addr: '0.0.0.0', port: 80, public: true, process: 'nginx', pid: 1337,
  });
  assert.equal(ports.filter((p) => p.port === 443).length, 1);
  // IPv6 wildcard [::] without zone, public, kept bracketed like the demo snapshot
  assert.deepEqual(by(443, '[::]'), {
    proto: 'tcp', family: 'ipv6', addr: '[::]', port: 443, public: true, process: 'nginx', pid: 1400,
  });
  // loopback
  assert.deepEqual(by(5432, '127.0.0.1'), {
    proto: 'tcp', family: 'ipv4', addr: '127.0.0.1', port: 5432, public: false, process: 'postgres', pid: 2048,
  });
  assert.equal(by(6379, '127.0.0.1').public, false);
  // "*" bind is public
  assert.equal(by(8080, '*').public, true);
  // udp row with %lo zone stripped, loopback
  assert.deepEqual(by(53, '127.0.0.53'), {
    proto: 'udp', family: 'ipv4', addr: '127.0.0.53', port: 53, public: false, process: 'systemd-resolve', pid: 812,
  });
  // udp on a public address
  assert.deepEqual(by(51820, '10.0.0.5'), {
    proto: 'udp', family: 'ipv4', addr: '10.0.0.5', port: 51820, public: true, process: 'wireguard', pid: 901,
  });
  // empty users:(()) -> no process
  assert.deepEqual(by(5353, '[::]'), {
    proto: 'udp', family: 'ipv6', addr: '[::]', port: 5353, public: true, process: null, pid: null,
  });
  // quoted name containing a space
  assert.deepEqual(by(9000, '127.0.0.1'), {
    proto: 'tcp', family: 'ipv4', addr: '127.0.0.1', port: 9000, public: false, process: 'my app', pid: 3001,
  });
});

test('parseSs: skips headers, non-listening rows, garbage and empty input', () => {
  assert.deepEqual(parseSs(''), []);
  assert.deepEqual(parseSs(null), []);
  assert.deepEqual(parseSs('Netid State Recv-Q Send-Q Local Address:Port Peer Address:Port Process\n'), []);
  const mixed = [
    'tcp   ESTAB  0  0  10.0.0.5:22  10.0.0.9:51234  users:(("sshd",pid=1500,fd=4))',
    'raw   UNCONN 0  0  0.0.0.0:112  0.0.0.0:*',
    'tcp   LISTEN 0  128  [::1]:4280  [::]:*  users:(("node",pid=77,fd=21))',
    'not a socket line at all',
  ].join('\n');
  const ports = parseSs(mixed);
  assert.deepEqual(ports, [
    { proto: 'tcp', family: 'ipv6', addr: '[::1]', port: 4280, public: false, process: 'node', pid: 77 },
  ]);
});

test('parseSs: service names from ss without -n resolve to numeric ports', () => {
  const text = [
    'tcp   LISTEN 0      4096             *:ssh                *:*    users:(("sshd",pid=812,fd=3))',
    'tcp   LISTEN 0      511          0.0.0.0:http          0.0.0.0:*  users:(("nginx",pid=1204,fd=6))',
    'tcp   LISTEN 0      511             [::]:https            [::]:*  users:(("nginx",pid=1204,fd=7))',
    'udp   UNCONN 0      0      127.0.0.53%lo:domain        0.0.0.0:*  users:(("systemd-resolve",pid=567,fd=13))',
    'tcp   LISTEN 0      4096             *:https               *:*    users:(("caddy",pid=900,fd=3))',
    'udp   UNCONN 0      0                  *:bootpc              *:*    users:(("dhclient",pid=901,fd=6))',
    'tcp   LISTEN 0      128     127.0.0.1:http-alt       0.0.0.0:*  users:(("node",pid=77,fd=21))',
    'udp   UNCONN 0      0             [::]:mdns             [::]:*  users:(("avahi-daemon",pid=640,fd=12))',
    '',
  ].join('\n');
  const ports = parseSs(text);
  assert.deepEqual(ports.map((p) => `${p.port}/${p.proto}/${p.addr}`), [
    '22/tcp/*', '53/udp/127.0.0.53', '68/udp/*', '80/tcp/0.0.0.0', '443/tcp/*', '443/tcp/[::]',
    '5353/udp/[::]', '8080/tcp/127.0.0.1',
  ]);
  assert.equal(ports.find((p) => p.port === 22).process, 'sshd');
  assert.equal(ports.find((p) => p.port === 22).public, true);
  assert.equal(ports.find((p) => p.port === 53).public, false);
  const httpsV4 = ports.find((p) => p.port === 443 && p.family === 'ipv4');
  const httpsV6 = ports.find((p) => p.port === 443 && p.family === 'ipv6');
  assert.equal(httpsV4.addr, '*');
  assert.equal(httpsV4.process, 'caddy');
  assert.equal(httpsV6.addr, '[::]');
  assert.equal(httpsV6.process, 'nginx');
});

test('finalizePorts: dedupes and sorts by port asc then addr asc', () => {
  const out = finalizePorts([
    { proto: 'tcp', family: 'ipv6', addr: '::', port: 80, public: true, process: 'b', pid: 2 },
    { proto: 'tcp', family: 'ipv4', addr: '0.0.0.0', port: 80, public: true, process: 'a', pid: 1 },
    { proto: 'tcp', family: 'ipv6', addr: '::', port: 80, public: true, process: 'dup', pid: 3 },
    { proto: 'udp', family: 'ipv4', addr: '127.0.0.1', port: 22, public: false, process: null, pid: null },
    { proto: 'tcp', family: 'ipv4', addr: '127.0.0.2', port: 80, public: false, process: null, pid: null },
    { proto: 'bogus', family: 'ipv4', addr: '1.2.3.4', port: 10, public: true, process: null, pid: null },
  ]);
  assert.deepEqual(out.map((p) => `${p.port}/${p.addr}/${p.proto}`), [
    '22/127.0.0.1/udp', '80/0.0.0.0/tcp', '80/127.0.0.2/tcp', '80/[::]/tcp',
  ]);
  assert.equal(out.find((p) => p.port === 80 && p.addr === '[::]').process, 'b');
  assert.equal(out.find((p) => p.port === 80 && p.addr === '127.0.0.2').public, false);
});

// ---------------------------------------------------------------------------
// ss established -> connections
// ---------------------------------------------------------------------------

test('parseSsConnections + summarizeConnections: counts, established, top 6', () => {
  const rows = parseSsConnections(SS_ESTABLISHED);
  assert.equal(rows.length, 4);
  assert.deepEqual(rows[0], {
    proto: 'tcp', family: 'ipv4', state: 'ESTAB', localAddr: '10.0.0.5', localPort: 22,
    remoteAddr: '10.0.0.9', remotePort: 51234, process: null, pid: null,
  });
  assert.equal(rows[3].family, 'ipv6');

  const summary = summarizeConnections(rows);
  assert.equal(summary.tcp, 4);
  assert.equal(summary.udp, 0);
  assert.equal(summary.established, 4);
  assert.equal(summary.total, 4);
  assert.deepEqual(summary.top.map((t) => `${t.remoteAddr}:${t.remotePort}x${t.count}`), [
    '10.0.0.9:51234x1', '93.184.216.34:50001x1', '93.184.216.34:50002x1', '::ffff:10.0.0.9:51235x1',
  ]);
  assert.equal(summary.top[0].state, 'ESTABLISHED');
});

test('parseSsConnections: real state-filtered output has no Netid/State columns', () => {
  const rows = parseSsConnections(SS_ESTABLISHED_REAL);
  assert.equal(rows.length, 4);
  assert.deepEqual(rows[0], {
    proto: 'tcp', family: 'ipv4', state: 'ESTAB', localAddr: '10.0.0.5', localPort: 22,
    remoteAddr: '10.0.0.9', remotePort: 51234, process: null, pid: null,
  });
  assert.equal(rows[3].family, 'ipv6');
  assert.equal(rows[3].remoteAddr, '::ffff:10.0.0.9');
  assert.equal(rows[3].remotePort, 51235);

  const summary = summarizeConnections(rows);
  assert.equal(summary.tcp, 4);
  assert.equal(summary.udp, 0);
  assert.equal(summary.established, 4);
  assert.equal(summary.total, 4);
  assert.equal(summary.top.length, 3);
  assert.equal(summary.top[0].state, 'ESTABLISHED');
  assert.equal(summary.top[0].remoteAddr, '93.184.216.34');
  assert.equal(summary.top[0].remotePort, 50001);
  assert.equal(summary.top[0].count, 2);
  // header / garbage rows are ignored
  assert.deepEqual(parseSsConnections('Recv-Q Send-Q Local Address:Port Peer Address:Port\n'), []);
  assert.deepEqual(parseSsConnections(''), []);
});

test('parseSsConnections: State column without Netid (`ss -H -tn`) is accepted', () => {
  const summary = summarizeConnections(parseSsConnections(SS_STATE_ONLY));
  assert.equal(summary.established, 2);
  assert.equal(summary.tcp, 2);
  assert.equal(summary.top[0].state, 'ESTABLISHED');
});

test('summarizeConnections: groups by remote endpoint + state and keeps the top 6', () => {
  const grouped = summarizeConnections(parseSsConnections(SS_ESTABLISHED_GROUPED));
  assert.equal(grouped.total, 4);
  assert.equal(grouped.established, 4);
  assert.equal(grouped.top.length, 2);
  assert.deepEqual(grouped.top[0], {
    remoteAddr: '93.184.216.34', remotePort: 443, state: 'ESTABLISHED', count: 3,
  });
  assert.deepEqual(grouped.top[1], {
    remoteAddr: '198.51.100.7', remotePort: 80, state: 'ESTABLISHED', count: 1,
  });

  const many = [];
  for (let i = 1; i <= 9; i += 1) {
    many.push({
      proto: 'tcp', family: 'ipv4', state: 'ESTAB', localAddr: '10.0.0.5', localPort: 1000 + i,
      remoteAddr: `203.0.113.${i}`, remotePort: 443,
    });
  }
  many.push({ ...many[8] }); // 203.0.113.9 now has count 2
  const capped = summarizeConnections(many);
  assert.equal(capped.top.length, 6);
  assert.equal(capped.total, 10);
  assert.equal(capped.top[0].remoteAddr, '203.0.113.9');
  assert.equal(capped.top[0].count, 2);
});

test('emptyConnections: null counts, empty top', () => {
  assert.deepEqual(emptyConnections(), { tcp: null, udp: null, established: null, total: null, top: [] });
  assert.deepEqual(summarizeConnections([]), { tcp: 0, udp: 0, established: 0, total: 0, top: [] });
});

// ---------------------------------------------------------------------------
// parseNetstat
// ---------------------------------------------------------------------------

test('parseNetstat: Windows netstat -ano listeners, UDP rows, established counts', () => {
  const { ports, connections } = parseNetstat(WIN_NETSTAT, { platform: 'win32' });
  assert.equal(ports.length, 8);
  assert.deepEqual(ports.map((p) => `${p.port}/${p.proto}/${p.addr}`), [
    '53/udp/127.0.0.53',
    '135/tcp/0.0.0.0',
    '135/tcp/[::]',
    '445/tcp/127.0.0.1',
    '445/tcp/[::]',
    '4280/tcp/127.0.0.1',
    '5353/udp/0.0.0.0',
    '5353/udp/[::]',
  ]);
  for (const p of ports) {
    assert.equal(p.process, null);
  }
  const find = (proto, addr, port) => ports.find((p) => p.proto === proto && p.addr === addr && p.port === port);
  assert.deepEqual(find('tcp', '0.0.0.0', 135), {
    proto: 'tcp', family: 'ipv4', addr: '0.0.0.0', port: 135, public: true, process: null, pid: 1120,
  });
  assert.deepEqual(find('tcp', '[::]', 135), {
    proto: 'tcp', family: 'ipv6', addr: '[::]', port: 135, public: true, process: null, pid: 1120,
  });
  assert.deepEqual(find('tcp', '127.0.0.1', 445), {
    proto: 'tcp', family: 'ipv4', addr: '127.0.0.1', port: 445, public: false, process: null, pid: 4,
  });
  assert.deepEqual(find('udp', '127.0.0.53', 53), {
    proto: 'udp', family: 'ipv4', addr: '127.0.0.53', port: 53, public: false, process: null, pid: 812,
  });
  assert.equal(find('udp', '0.0.0.0', 5353).public, true);
  assert.equal(find('udp', '0.0.0.0', 5353).pid, 2204);
  assert.equal(find('udp', '[::]', 5353).family, 'ipv6');

  assert.equal(connections.tcp, 9);
  assert.equal(connections.udp, 3);
  assert.equal(connections.established, 3);
  assert.equal(connections.total, 12);
  assert.deepEqual(connections.top, [
    { remoteAddr: '93.184.216.34', remotePort: 443, state: 'ESTABLISHED', count: 2 },
    { remoteAddr: '198.51.100.9', remotePort: 80, state: 'ESTABLISHED', count: 1 },
    { remoteAddr: '93.184.216.34', remotePort: 443, state: 'TIME_WAIT', count: 1 },
  ]);
});

test('parseNetstat: Windows detection without explicit platform', () => {
  const res = parseNetstat(WIN_NETSTAT);
  assert.equal(res.ports.length, 8);
  assert.equal(res.connections.total, 12);
});

test('parseNetstat: Windows connected UDP, service names and localized LISTENING', () => {
  const text = [
    '  Proto  Local Address          Foreign Address        State           PID',
    '  TCP    0.0.0.0:445            0.0.0.0:0              LISTENING       4',
    '  TCP    0.0.0.0:3389           0.0.0.0:0              ABH\u00d6REN       1234',
    '  TCP    10.0.0.5:50000         203.0.113.24:443       ESTABLISHED     777',
    '  UDP    0.0.0.0:123            *:*                                    1120',
    '  UDP    10.0.0.5:55555         203.0.113.5:53                         9999',
    '',
  ].join('\r\n');
  const { ports, connections } = parseNetstat(text, { platform: 'win32' });
  assert.deepEqual(ports.map((p) => `${p.port}/${p.proto}/${p.addr}`), ['123/udp/0.0.0.0', '445/tcp/0.0.0.0', '3389/tcp/0.0.0.0']);
  assert.equal(ports.find((p) => p.port === 3389).pid, 1234);
  // the connected UDP socket has a concrete peer: counted, not a listener
  assert.equal(connections.tcp, 3);
  assert.equal(connections.udp, 2);
  assert.equal(connections.established, 1);
  assert.equal(connections.total, 5);
  assert.deepEqual(connections.top.map((t) => `${t.remoteAddr}:${t.remotePort}/${t.state}`), [
    '203.0.113.24:443/ESTABLISHED', '203.0.113.5:53/null',
  ]);
});

test('parseNetstat: Linux unix netstat -an listeners, pid/process, connections', () => {
  const { ports, connections } = parseNetstat(LINUX_NETSTAT, { platform: 'linux' });
  assert.deepEqual(ports.map((p) => `${p.port}/${p.proto}/${p.addr}`), [
    '68/udp/0.0.0.0', '80/tcp/0.0.0.0', '443/tcp/[::]', '3306/tcp/127.0.0.1', '51820/udp/10.0.0.5',
  ]);
  const find = (port, addr) => ports.find((p) => p.port === port && p.addr === addr);
  assert.deepEqual(find(80, '0.0.0.0'), {
    proto: 'tcp', family: 'ipv4', addr: '0.0.0.0', port: 80, public: true, process: 'nginx', pid: 1337,
  });
  assert.deepEqual(find(443, '[::]'), {
    proto: 'tcp', family: 'ipv6', addr: '[::]', port: 443, public: true, process: 'nginx', pid: 1400,
  });
  assert.deepEqual(find(3306, '127.0.0.1'), {
    proto: 'tcp', family: 'ipv4', addr: '127.0.0.1', port: 3306, public: false, process: 'mysqld', pid: 1234,
  });
  assert.deepEqual(find(68, '0.0.0.0'), {
    proto: 'udp', family: 'ipv4', addr: '0.0.0.0', port: 68, public: true, process: 'dhclient', pid: 900,
  });
  assert.deepEqual(find(51820, '10.0.0.5'), {
    proto: 'udp', family: 'ipv4', addr: '10.0.0.5', port: 51820, public: true, process: 'wireguard', pid: 901,
  });
  // duplicate LISTEN row deduped
  assert.equal(ports.filter((p) => p.port === 3306).length, 1);

  assert.equal(connections.tcp, 7);
  assert.equal(connections.udp, 3);
  assert.equal(connections.established, 3);
  assert.equal(connections.total, 10);
  assert.deepEqual(connections.top, [
    { remoteAddr: '10.0.0.8', remotePort: 40000, state: 'ESTABLISHED', count: 1 },
    { remoteAddr: '10.0.0.9', remotePort: 51234, state: 'ESTABLISHED', count: 1 },
    { remoteAddr: '203.0.113.5', remotePort: 123, state: 'ESTABLISHED', count: 1 },
    { remoteAddr: '198.51.100.4', remotePort: 5555, state: 'TIME_WAIT', count: 1 },
  ]);
});

test('parseNetstat: macOS/BSD dotted format', () => {
  const { ports, connections } = parseNetstat(MAC_NETSTAT, { platform: 'darwin' });
  assert.deepEqual(ports.map((p) => `${p.port}/${p.proto}/${p.family}/${p.addr}`), [
    '22/tcp/ipv6/*', '631/tcp/ipv4/127.0.0.1', '5353/udp/ipv4/*', '5432/tcp/ipv4/127.0.0.1',
    '8080/tcp/ipv6/[fe80::1]',
  ]);
  assert.equal(ports[0].public, true);
  assert.equal(ports[0].process, null);
  assert.equal(ports[1].public, false);
  assert.equal(ports[2].public, true);
  assert.equal(ports[4].public, true);
  assert.equal(connections.tcp, 5);
  assert.equal(connections.udp, 1);
  assert.equal(connections.established, 1);
  assert.equal(connections.total, 6);
  assert.deepEqual(connections.top, [
    { remoteAddr: '93.184.216.34', remotePort: 443, state: 'ESTABLISHED', count: 1 },
  ]);
});

test('parseNetstat: empty or garbage input yields empty results with zero counts', () => {
  for (const platform of ['win32', 'linux', 'darwin']) {
    const res = parseNetstat('', { platform });
    assert.deepEqual(res.ports, []);
    assert.deepEqual(res.connections, { tcp: 0, udp: 0, established: 0, total: 0, top: [] });
  }
  const garbage = parseNetstat('hello world\nfoo bar baz qux quux\n', { platform: 'linux' });
  assert.deepEqual(garbage.ports, []);
  assert.equal(garbage.connections.total, 0);
});

// ---------------------------------------------------------------------------
// parseProcNetDev
// ---------------------------------------------------------------------------

test('parseProcNetDev: per-interface rx/tx byte counters', () => {
  const dev = parseProcNetDev(PROC_NET_DEV_T0);
  assert.deepEqual(dev, {
    lo: { rxBytes: 1000, txBytes: 1000 },
    eth0: { rxBytes: 1000000, txBytes: 500000 },
  });
  const dev1 = parseProcNetDev(PROC_NET_DEV_T1.replace(/\n/g, '\r\n'));
  assert.deepEqual(dev1.eth0, { rxBytes: 1030000, txBytes: 500800 });
  assert.deepEqual(dev1.lo, { rxBytes: 1400, txBytes: 1600 });
});

test('parseProcNetDev: ignores headers, short rows and non-numeric counters', () => {
  const dev = parseProcNetDev([
    'Inter-|   Receive | Transmit',
    ' face |bytes packets errs drop fifo frame compressed multicast|bytes packets errs drop fifo colls carrier compressed',
    '  eth0: 1 2 3',
    '  wlan0: abc 1 0 0 0 0 0 0 999 1 0 0 0 0 0 0',
    '  tun0: 500 1 0 0 0 0 0 0 700 1 0 0 0 0 0 0',
    '',
  ].join('\n'));
  assert.deepEqual(dev, { tun0: { rxBytes: 500, txBytes: 700 } });
  assert.deepEqual(parseProcNetDev(''), {});
  assert.deepEqual(parseProcNetDev(null), {});
});

// ---------------------------------------------------------------------------
// Collector: interfaces, rates, platform commands
// ---------------------------------------------------------------------------

function fakeLinuxExec(calls, opts = {}) {
  return (file, args, options) => {
    calls.push({ file, args, options });
    if (file === 'ss' && args.join(' ') === SS_ARGS.join(' ')) {
      if (opts.ssThrows) throw new Error('ss: command not found');
      return opts.ssText !== undefined ? opts.ssText : SS_TULPN;
    }
    if (file === 'ss' && args.join(' ') === SS_ESTABLISHED_ARGS.join(' ')) {
      if (opts.establishedThrows) throw new Error('ss established failed');
      return opts.establishedText !== undefined ? opts.establishedText : SS_ESTABLISHED;
    }
    if (file === 'netstat') {
      if (opts.netstatThrows) throw new Error('netstat: command not found');
      return opts.netstatText !== undefined ? opts.netstatText : LINUX_NETSTAT;
    }
    throw new Error(`unexpected exec: ${file} ${args.join(' ')}`);
  };
}

test('collector (linux): interfaces merged with /proc/net/dev and rate math from prev sample', () => {
  let clock = 1_000_000;
  let devText = PROC_NET_DEV_T0;
  const calls = [];
  const reads = [];
  const readFile = (file, enc) => {
    reads.push({ file, enc });
    if (file === '/proc/net/dev') return devText;
    throw new Error(`unexpected read ${file}`);
  };

  const collector = createNetworkCollector({
    platform: 'linux',
    interfaces: fakeInterfaces,
    readFile,
    exec: fakeLinuxExec(calls),
    now: () => clock,
  });

  // --- first sample: rates are null ---
  const first = collector.collect();
  assert.deepEqual(Object.keys(first).sort(), ['connections', 'interfaces', 'ports']);
  assert.deepEqual(reads, [{ file: '/proc/net/dev', enc: 'utf8' }]);

  assert.equal(first.interfaces.length, 2);
  assert.deepEqual(first.interfaces[0], {
    name: 'lo',
    addresses: [{ family: 'IPv4', address: '127.0.0.1', internal: true }],
    rxBytes: 1000,
    txBytes: 1000,
    rxBps: null,
    txBps: null,
  });
  assert.deepEqual(first.interfaces[1], {
    name: 'eth0',
    addresses: [
      { family: 'IPv4', address: '10.0.0.5', internal: false },
      { family: 'IPv6', address: 'fe80::1', internal: false },
    ],
    rxBytes: 1000000,
    txBytes: 500000,
    rxBps: null,
    txBps: null,
  });

  // ss was asked for listeners and established connections with the right args
  assert.equal(calls.length, 2);
  assert.equal(calls[0].file, 'ss');
  assert.deepEqual(calls[0].args, ['-H', '-tulpn']);
  assert.equal(calls[0].options.timeout, SS_TIMEOUT_MS);
  assert.equal(calls[0].options.timeout, 1500);
  assert.equal(calls[1].file, 'ss');
  assert.deepEqual(calls[1].args, ['-H', '-tn', 'state', 'established']);

  assert.deepEqual(first.ports.map((p) => p.port), [22, 53, 80, 443, 5353, 5432, 6379, 8080, 9000, 51820]);
  assert.equal(first.ports.find((p) => p.port === 80).process, 'nginx');
  // tcp = 4 established + 7 TCP listeners (22, 80, 443, 5432, 6379, 8080, 9000)
  // udp = 3 bound UDP sockets (53, 5353, 51820); total = tcp + udp
  assert.equal(first.connections.tcp, 11);
  assert.equal(first.connections.udp, 3);
  assert.equal(first.connections.established, 4);
  assert.equal(first.connections.total, 14);
  assert.equal(first.connections.top.length, 4);

  // --- second sample two seconds later: deltas / 2 s ---
  clock = 1_002_000;
  devText = PROC_NET_DEV_T1;
  // Server passes the previous snapshot.network back (no bookkeeping keys).
  const second = collector.collect(first);
  assert.deepEqual(Object.keys(second).sort(), ['connections', 'interfaces', 'ports']);
  const lo = second.interfaces.find((i) => i.name === 'lo');
  const eth0 = second.interfaces.find((i) => i.name === 'eth0');
  // lo: +400 rx, +600 tx over 2 s -> 200 / 300 B/s
  assert.equal(lo.rxBytes, 1400);
  assert.equal(lo.txBps, 300);
  assert.equal(lo.rxBps, 200);
  // eth0: +30000 rx, +800 tx over 2 s -> 15000 / 400 B/s
  assert.equal(eth0.rxBytes, 1030000);
  assert.equal(eth0.txBytes, 500800);
  assert.equal(eth0.rxBps, 15000);
  assert.equal(eth0.txBps, 400);
  assert.equal(reads.length, 2);
});

test('collector (linux): honours an explicit prev { at, totalByIface } and guards zero/negative dt', () => {
  let clock = 50_000;
  const collector = createNetworkCollector({
    platform: 'linux',
    interfaces: fakeInterfaces,
    readFile: () => PROC_NET_DEV_T1,
    exec: fakeLinuxExec([]),
    now: () => clock,
  });
  const prev = {
    at: 49_000, // 1 s earlier
    totalByIface: {
      eth0: { rxBytes: 1020000, txBytes: 499000 },
      // lo missing -> its rates stay null
    },
  };
  const res = collector.collect(prev);
  const lo = res.interfaces.find((i) => i.name === 'lo');
  const eth0 = res.interfaces.find((i) => i.name === 'eth0');
  assert.equal(eth0.rxBps, 10000); // +10000 B / 1 s
  assert.equal(eth0.txBps, 1800); // +1800 B / 1 s
  assert.equal(lo.rxBps, null);
  assert.equal(lo.txBps, null);

  // Same timestamp -> no delta window -> rates null (never NaN/Infinity).
  clock = 50_000;
  const again = collector.collect({ at: 50_000, totalByIface: { eth0: { rxBytes: 1, txBytes: 1 } } });
  assert.equal(again.interfaces.find((i) => i.name === 'eth0').rxBps, null);

  // Counter reset (bytes went down) clamps to 0, never negative.
  clock = 51_000;
  const reset = collector.collect({ at: 50_000, totalByIface: { eth0: { rxBytes: 9_000_000, txBytes: 9_000_000 } } });
  assert.equal(reset.interfaces.find((i) => i.name === 'eth0').rxBps, 0);
  assert.equal(reset.interfaces.find((i) => i.name === 'eth0').txBps, 0);
});

test('collector (linux): includes /proc/net/dev interfaces missing from os.networkInterfaces', () => {
  const collector = createNetworkCollector({
    platform: 'linux',
    interfaces: () => ({ eth0: fakeInterfaces().eth0 }),
    readFile: () => PROC_NET_DEV_T0,
    exec: fakeLinuxExec([]),
    now: () => 1000,
  });
  const res = collector.collect();
  assert.deepEqual(res.interfaces.map((i) => i.name), ['eth0', 'lo']);
  assert.deepEqual(res.interfaces[1].addresses, []);
  assert.equal(res.interfaces[1].rxBytes, 1000);
  assert.equal(res.interfaces[1].txBytes, 1000);
});

test('collector (linux): ss failure falls back to netstat -an', () => {
  const calls = [];
  const collector = createNetworkCollector({
    platform: 'linux',
    interfaces: fakeInterfaces,
    readFile: () => PROC_NET_DEV_T0,
    exec: fakeLinuxExec(calls, { ssThrows: true }),
    now: () => 5000,
  });
  const res = collector.collect();
  assert.deepEqual(calls.map((c) => `${c.file} ${c.args.join(' ')}`), ['ss -H -tulpn', 'netstat -an']);
  assert.deepEqual(res.ports.map((p) => p.port), [68, 80, 443, 3306, 51820]);
  assert.equal(res.ports.find((p) => p.port === 80).process, 'nginx');
  assert.equal(res.connections.tcp, 7);
  assert.equal(res.connections.udp, 3);
  assert.equal(res.connections.established, 3);
  assert.equal(res.connections.total, 10);
});

test('collector (linux): established query failure keeps ports and nulls connection counts', () => {
  const collector = createNetworkCollector({
    platform: 'linux',
    interfaces: fakeInterfaces,
    readFile: () => PROC_NET_DEV_T0,
    exec: fakeLinuxExec([], { establishedThrows: true }),
    now: () => 5000,
  });
  const res = collector.collect();
  assert.equal(res.ports.length, 10);
  assert.deepEqual(res.connections, { tcp: null, udp: null, established: null, total: null, top: [] });
});

test('collector (linux): empty ss established output is zero, not null', () => {
  const collector = createNetworkCollector({
    platform: 'linux',
    interfaces: fakeInterfaces,
    readFile: () => PROC_NET_DEV_T0,
    exec: fakeLinuxExec([], { establishedText: '' }),
    now: () => 5000,
  });
  const res = collector.collect();
  assert.equal(res.ports.length, 10);
  assert.deepEqual(res.connections, { tcp: 7, udp: 3, established: 0, total: 10, top: [] });
});

test('collector (linux): real state-filtered established output (no State column) is counted', () => {
  const collector = createNetworkCollector({
    platform: 'linux',
    interfaces: fakeInterfaces,
    readFile: () => PROC_NET_DEV_T0,
    exec: fakeLinuxExec([], { establishedText: SS_ESTABLISHED_REAL }),
    now: () => 5000,
  });
  const res = collector.collect();
  assert.equal(res.connections.tcp, 11);
  assert.equal(res.connections.udp, 3);
  assert.equal(res.connections.established, 4);
  assert.equal(res.connections.total, 14);
  assert.equal(res.connections.top.length, 3);
  assert.equal(res.connections.top[0].state, 'ESTABLISHED');
  assert.equal(res.connections.top[0].remoteAddr, '93.184.216.34');
  assert.equal(res.connections.top[0].remotePort, 50001);
  assert.equal(res.connections.top[0].count, 2);
});

test('collector (linux): everything failing yields safe empty results, never throws', () => {
  const boom = () => {
    throw new Error('boom');
  };
  const collector = createNetworkCollector({
    platform: 'linux',
    interfaces: fakeInterfaces,
    readFile: boom,
    exec: boom,
    now: boom, // falling back to Date.now must still work
  });
  const res = collector.collect();
  assert.deepEqual(res.ports, []);
  assert.deepEqual(res.connections, emptyConnections());
  assert.equal(res.interfaces.length, 2);
  for (const iface of res.interfaces) {
    assert.equal(iface.rxBytes, null);
    assert.equal(iface.txBytes, null);
    assert.equal(iface.rxBps, null);
    assert.equal(iface.txBps, null);
  }
  assert.equal(res.interfaces[1].addresses.length, 2);
  // second call still fine
  const again = collector.collect(res);
  assert.deepEqual(again.ports, []);
  assert.deepEqual(again.connections, emptyConnections());
});

test('collector (linux): interfaces() throwing leaves ports intact', () => {
  const collector = createNetworkCollector({
    platform: 'linux',
    interfaces: () => {
      throw new Error('uv failed');
    },
    readFile: () => PROC_NET_DEV_T0,
    exec: fakeLinuxExec([]),
    now: () => 1000,
  });
  const res = collector.collect();
  assert.equal(res.interfaces.length, 2);
  assert.deepEqual(res.interfaces.map((i) => i.name), ['lo', 'eth0']);
  assert.equal(res.ports.length, 10);
});

test('collector (darwin): netstat -an, null byte counters, no /proc read', () => {
  const calls = [];
  const collector = createNetworkCollector({
    platform: 'darwin',
    interfaces: fakeInterfaces,
    readFile: () => {
      throw new Error('/proc/net/dev must not be read on darwin');
    },
    exec: (file, args, options) => {
      calls.push({ file, args, options });
      if (file === 'netstat' && args.join(' ') === NETSTAT_UNIX_ARGS.join(' ')) {
        return Buffer.from(MAC_NETSTAT, 'utf8');
      }
      throw new Error(`unexpected exec: ${file} ${args.join(' ')}`);
    },
    now: () => 1000,
  });
  const res = collector.collect();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, 'netstat');
  assert.deepEqual(calls[0].args, ['-an']);
  assert.equal(calls[0].options.timeout, 2000);
  assert.deepEqual(res.ports.map((p) => p.port), [22, 631, 5353, 5432, 8080]);
  assert.equal(res.connections.tcp, 5);
  assert.equal(res.connections.udp, 1);
  assert.equal(res.connections.established, 1);
  assert.equal(res.connections.total, 6);
  for (const iface of res.interfaces) {
    assert.equal(iface.rxBytes, null);
    assert.equal(iface.txBytes, null);
    assert.equal(iface.rxBps, null);
    assert.equal(iface.txBps, null);
  }
});

test('collector (win32): netstat -ano, process null, pid kept', () => {
  const calls = [];
  const collector = createNetworkCollector({
    platform: 'win32',
    interfaces: fakeInterfaces,
    readFile: () => {
      throw new Error('readFile must not be called on win32');
    },
    exec: (file, args, options) => {
      calls.push({ file, args, options });
      if (file === 'netstat' && args.join(' ') === NETSTAT_WINDOWS_ARGS.join(' ')) return WIN_NETSTAT;
      throw new Error(`unexpected exec: ${file} ${args.join(' ')}`);
    },
    now: () => 1000,
  });
  const res = collector.collect();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, 'netstat');
  assert.deepEqual(calls[0].args, ['-ano']);
  assert.equal(res.ports.length, 8);
  assert.ok(res.ports.every((p) => p.process === null));
  assert.equal(res.ports.find((p) => p.port === 4280).pid, 8820);
  assert.equal(res.ports.find((p) => p.port === 4280).public, false);
  assert.equal(res.connections.tcp, 9);
  assert.equal(res.connections.udp, 3);
  assert.equal(res.connections.established, 3);
  assert.equal(res.connections.total, 12);
  for (const iface of res.interfaces) {
    assert.equal(iface.rxBytes, null);
    assert.equal(iface.txBytes, null);
  }
});

test('collector (win32): netstat failure yields empty ports and null counts', () => {
  const collector = createNetworkCollector({
    platform: 'win32',
    interfaces: fakeInterfaces,
    exec: () => {
      throw new Error('netstat missing');
    },
    now: () => 1000,
  });
  const res = collector.collect();
  assert.deepEqual(res.ports, []);
  assert.deepEqual(res.connections, emptyConnections());
  assert.equal(res.interfaces.length, 2);
});

test('collector: exported command constants', () => {
  assert.deepEqual(SS_ARGS, ['-H', '-tulpn']);
  assert.deepEqual(SS_ESTABLISHED_ARGS, ['-H', '-tn', 'state', 'established']);
  assert.deepEqual(NETSTAT_UNIX_ARGS, ['-an']);
  assert.deepEqual(NETSTAT_WINDOWS_ARGS, ['-ano']);
});

// ---------------------------------------------------------------------------
// Extra edge cases seen in real command output
// ---------------------------------------------------------------------------

test('parseSs: tab-separated rows, trailing timer column and awkward process names', () => {
  const text = [
    // tabs instead of runs of spaces
    'tcp\tLISTEN\t0\t4096\t0.0.0.0:80\t0.0.0.0:*\tusers:(("nginx",pid=1337,fd=6))',
    // timer column after the peer before the process list
    'udp\tUNCONN\t0\t0\t[::]:5353\t[::]:*\ttimer:(on,inf,0)\tusers:(("avahi-daemon",pid=551,fd=12))',
    // name containing a closing paren and a comma; second process must be ignored
    'tcp   LISTEN 0 128 127.0.0.1:9001 0.0.0.0:* users:(("pool (worker), 2",pid=4321,fd=9),("other",pid=4322,fd=9))',
    // escaped quote inside the quoted name
    'tcp   LISTEN 0 128 0.0.0.0:9002 0.0.0.0:* users:(("we\\"ird",pid=77,fd=3))',
    '',
  ].join('\n');
  const ports = parseSs(text);
  assert.deepEqual(ports.map((p) => `${p.port}:${p.process}:${p.pid}`), [
    '80:nginx:1337', '5353:avahi-daemon:551', '9001:pool (worker), 2:4321', '9002:we"ird:77',
  ]);
  assert.equal(ports[1].proto, 'udp');
  assert.equal(ports[1].family, 'ipv6');
  assert.equal(ports[1].public, true);
  assert.equal(ports[2].public, false);
});

test('isPublicAddr + splitAddrPort: bracketed IPv4-mapped IPv6 and zones', () => {
  assert.deepEqual(splitAddrPort('[::ffff:127.0.0.1]:80'), { addr: '::ffff:127.0.0.1', port: 80 });
  assert.deepEqual(splitAddrPort('[fe80::1%eth0]:443'), { addr: 'fe80::1', port: 443 });
  assert.equal(isPublicAddr('::ffff:127.0.0.1'), false);
  assert.equal(isPublicAddr('[::ffff:127.0.0.1]'), false);
  assert.equal(isPublicAddr('::ffff:8.8.8.8'), true);
  // empty / missing input never throws
  assert.deepEqual(splitAddrPort(null), { addr: '', port: null });
  assert.deepEqual(splitAddrPort(undefined), { addr: '', port: null });
});

test('parseNetstat: Windows IPv6 zone ids, port 0 rows and UDP-only listeners', () => {
  const text = [
    'Active Connections',
    '  Proto  Local Address          Foreign Address        State           PID',
    '  TCP    0.0.0.0:0              0.0.0.0:0              LISTENING       4',
    '  TCP    [fe80::1%12]:445       [::]:0                 LISTENING       4',
    '  TCP    10.0.0.5:50123         10.0.0.9:443           ESTABLISHED     900',
    '  UDP    [fe80::1%12]:1900      *:*                                    1234',
    '  UDP    10.0.0.5:5353          10.0.0.9:53                            1235',
    '',
  ].join('\r\n');
  const { ports, connections } = parseNetstat(text, { platform: 'win32' });
  // port 0 row is dropped, IPv6 zone is stripped and bracketed; the connected
  // UDP socket (concrete peer 10.0.0.9:53) is a connection, not a listener
  assert.deepEqual(ports.map((p) => `${p.proto}/${p.addr}:${p.port}/${p.public}/${p.pid}`), [
    'tcp/[fe80::1]:445/true/4', 'udp/[fe80::1]:1900/true/1234',
  ]);
  assert.equal(ports[0].family, 'ipv6');
  assert.equal(connections.tcp, 3);
  assert.equal(connections.udp, 2);
  assert.equal(connections.established, 1);
  assert.equal(connections.total, 5);
  assert.deepEqual(connections.top.map((t) => `${t.remoteAddr}:${t.remotePort}/${t.state}`), [
    '10.0.0.9:443/ESTABLISHED', '10.0.0.9:53/null',
  ]);
});

test('collector (linux): accepts Buffer output from readFile and recovers rates after a failed /proc read', () => {
  let clock = 10_000;
  let mode = 'buffer';
  const collector = createNetworkCollector({
    platform: 'linux',
    interfaces: fakeInterfaces,
    readFile: (file) => {
      if (file !== '/proc/net/dev') throw new Error('unexpected read');
      if (mode === 'fail') throw new Error('EACCES');
      return Buffer.from(mode === 'buffer' ? PROC_NET_DEV_T0 : PROC_NET_DEV_T1, 'utf8');
    },
    exec: fakeLinuxExec([]),
    now: () => clock,
  });
  const first = collector.collect();
  assert.equal(first.interfaces.find((i) => i.name === 'eth0').rxBytes, 1000000);
  assert.equal(first.interfaces.find((i) => i.name === 'eth0').rxBps, null);

  // transient /proc read failure: byte counters become null, ports still collected
  clock = 11_000;
  mode = 'fail';
  const broken = collector.collect(first);
  const ethBroken = broken.interfaces.find((i) => i.name === 'eth0');
  assert.equal(ethBroken.rxBytes, null);
  assert.equal(ethBroken.rxBps, null);
  assert.equal(broken.ports.length, 10);

  // next good read resumes rates against the last good sample (t0 -> t2 = 2 s)
  clock = 12_000;
  mode = 'ok';
  const recovered = collector.collect(broken);
  const eth = recovered.interfaces.find((i) => i.name === 'eth0');
  assert.equal(eth.rxBytes, 1030000);
  assert.equal(eth.rxBps, 15000);
  assert.equal(eth.txBps, 400);
});

test('collector (linux): keeps the rate baseline across a transient /proc/net/dev failure', () => {
  let clock = 10_000;
  let mode = 'buffer';
  const collector = createNetworkCollector({
    platform: 'linux',
    interfaces: fakeInterfaces,
    readFile: (file) => {
      if (file !== '/proc/net/dev') throw new Error('unexpected read');
      if (mode === 'fail') throw new Error('EACCES');
      return Buffer.from(mode === 'buffer' ? PROC_NET_DEV_T0 : PROC_NET_DEV_T1, 'utf8');
    },
    exec: fakeLinuxExec([]),
    now: () => clock,
  });
  const first = collector.collect();
  assert.equal(first.interfaces.find((i) => i.name === 'eth0').rxBytes, 1000000);
  assert.equal(first.interfaces.find((i) => i.name === 'eth0').rxBps, null);

  // transient /proc read failure: byte counters become null, sockets still collected
  clock = 11_000;
  mode = 'fail';
  const broken = collector.collect(first);
  const ethBroken = broken.interfaces.find((i) => i.name === 'eth0');
  assert.equal(ethBroken.rxBytes, null);
  assert.equal(ethBroken.rxBps, null);
  assert.equal(broken.ports.length, first.ports.length);

  // next good read resumes rates against the last good sample (t0 -> t2 = 2 s)
  clock = 12_000;
  mode = 'ok';
  const recovered = collector.collect(broken);
  const eth = recovered.interfaces.find((i) => i.name === 'eth0');
  assert.equal(eth.rxBytes, 1030000);
  assert.equal(eth.rxBps, 15000);
  assert.equal(eth.txBps, 400);
});

test('collector: tolerates null and primitive options', () => {
  for (const bad of [null, 42, 'linux', true]) {
    const collector = createNetworkCollector(bad);
    assert.equal(typeof collector.collect, 'function');
  }
  // null behaves like the default options: collect() still yields the shape.
  const res = createNetworkCollector(null).collect();
  assert.ok(Array.isArray(res.interfaces));
  assert.ok(Array.isArray(res.ports));
  assert.deepEqual(Object.keys(res.connections).sort(), ['established', 'tcp', 'top', 'total', 'udp']);
  assert.ok(Array.isArray(res.connections.top));
});

test('collector: interface address families match os.networkInterfaces (IPv4/IPv6)', () => {
  const collector = createNetworkCollector({
    platform: 'linux',
    interfaces: () => ({
      eth0: [
        { address: '10.0.0.5', family: 'IPv4', internal: false },
        { address: 'fe80::1', family: 'IPv6', internal: false },
        { address: '2001:db8::5', family: 6, internal: false },
        { address: '192.168.1.2', family: 4, internal: false },
        { address: 'odd', family: 'IPv8', internal: 0 },
        null,
      ],
      empty: null,
    }),
    readFile: () => PROC_NET_DEV_T0,
    exec: fakeLinuxExec([]),
    now: () => 1000,
  });
  const res = collector.collect();
  const eth0 = res.interfaces.find((i) => i.name === 'eth0');
  assert.deepEqual(eth0.addresses, [
    { family: 'IPv4', address: '10.0.0.5', internal: false },
    { family: 'IPv6', address: 'fe80::1', internal: false },
    { family: 'IPv6', address: '2001:db8::5', internal: false },
    { family: 'IPv4', address: '192.168.1.2', internal: false },
    { family: 'IPv4', address: 'odd', internal: false },
  ]);
  assert.deepEqual(res.interfaces.find((i) => i.name === 'empty').addresses, []);
  // ports keep the SPEC §6 lowercase enum
  assert.ok(res.ports.some((p) => p.family === 'ipv6'));
  assert.ok(res.ports.every((p) => p.family === 'ipv4' || p.family === 'ipv6'));
});

test('parseSs / finalizePorts: port 0 is not a listening port', () => {
  const text = [
    'tcp   LISTEN 0 4096 0.0.0.0:0 0.0.0.0:* users:(("node",pid=10,fd=3))',
    'udp   UNCONN 0 0 [::]:0 [::]:* users:(("node",pid=10,fd=4))',
    'udp   UNCONN 0 0 0.0.0.0:68 0.0.0.0:* users:(("dhclient",pid=11,fd=5))',
    '',
  ].join('\n');
  assert.deepEqual(parseSs(text).map((p) => `${p.port}/${p.proto}`), ['68/udp']);
  assert.deepEqual(
    finalizePorts([
      { proto: 'tcp', family: 'ipv4', addr: '0.0.0.0', port: 0, public: true, process: null, pid: null },
      { proto: 'tcp', family: 'ipv4', addr: '0.0.0.0', port: 1, public: true, process: null, pid: null },
    ]).map((p) => p.port),
    [1]
  );
});

test('isPublicAddr: expanded IPv4-mapped IPv6 spellings of loopback', () => {
  for (const a of [
    '0:0:0:0:0:ffff:127.0.0.1', '0:0:0:0:0:ffff:7f00:1', '[0:0:0:0:0:ffff:127.0.0.1]',
    '::ffff:7f00:1', '0:0:0:0:0:0:0:1',
    // IPv4-mapped loopback beyond 127.0.0.1 (hex-group form from /proc/net/tcp6).
    '::ffff:7f00:2', '::ffff:7f00:35', '::ffff:7f01:203', '::ffff:7fff:ffff',
    '[::ffff:7f00:35]', '0:0:0:0:0:ffff:7f00:35',
  ]) {
    assert.equal(isPublicAddr(a), false, a);
  }
  for (const a of [
    '0:0:0:0:0:ffff:10.0.0.5', '0:0:0:0:0:ffff:808:808',
    '::ffff:8000:1', '::ffff:7e00:1', '::ffff:7f00:10000',
  ]) {
    assert.equal(isPublicAddr(a), true, a);
  }
});

test('parseProcNetSockets: IPv4-mapped loopback listeners other than 127.0.0.1 are not public', () => {
  const hex = (addr, port) => `${addr}:${port.toString(16).toUpperCase().padStart(4, '0')}`;
  const tcp6 = [
    '  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
    `   0: ${hex('0000000000000000FFFF00000200007F', 54)} 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 1001 1 0000000000000000 100 0 0 10 0`,
    `   1: ${hex('0000000000000000FFFF00003500007F', 53)} 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 1002 1 0000000000000000 100 0 0 10 0`,
  ].join('\n');
  const { ports } = parseProcNetSockets({ tcp6 });
  const byPort = new Map(ports.map((p) => [p.port, p]));
  assert.equal(byPort.get(54).addr, '[::ffff:7f00:2]');
  assert.equal(byPort.get(54).proto, 'tcp');
  assert.equal(byPort.get(54).public, false);
  assert.equal(byPort.get(53).addr, '[::ffff:7f00:35]');
  assert.equal(byPort.get(53).public, false);
});

test('summarizeConnections: TIME_WAIT rows never inflate an established peer count', () => {
  const row = (remoteAddr, remotePort, state) => ({
    proto: 'tcp', family: 'ipv4', state, localAddr: '10.0.0.5', localPort: 50000,
    remoteAddr, remotePort,
  });
  const rows = [
    row('93.184.216.34', 443, 'ESTABLISHED'),
    row('93.184.216.34', 443, 'ESTABLISHED'),
    row('93.184.216.34', 443, 'TIME_WAIT'),
    row('93.184.216.34', 443, 'TIME_WAIT'),
    row('93.184.216.34', 443, 'TIME_WAIT'),
    row('198.51.100.7', 80, 'TIME_WAIT'),
    row('198.51.100.8', 80, 'ESTAB'),
    row('203.0.113.9', 8443, 'CLOSE_WAIT'),
  ];
  const summary = summarizeConnections(rows);
  assert.equal(summary.tcp, 8);
  assert.equal(summary.established, 3); // 2 ESTABLISHED + 1 ESTAB abbreviation
  assert.equal(summary.total, 8);
  // Each (remote, state) pair is its own group: the peer with 2 established
  // and 3 TIME_WAIT sockets reports 2 ESTABLISHED (not 5) plus a TIME_WAIT
  // row of 3; equal counts rank ESTABLISHED ahead of other states.
  assert.deepEqual(summary.top, [
    { remoteAddr: '93.184.216.34', remotePort: 443, state: 'TIME_WAIT', count: 3 },
    { remoteAddr: '93.184.216.34', remotePort: 443, state: 'ESTABLISHED', count: 2 },
    { remoteAddr: '198.51.100.8', remotePort: 80, state: 'ESTABLISHED', count: 1 },
    { remoteAddr: '198.51.100.7', remotePort: 80, state: 'TIME_WAIT', count: 1 },
    { remoteAddr: '203.0.113.9', remotePort: 8443, state: 'CLOSE_WAIT', count: 1 },
  ]);

  // UDP rows have no state: connected sockets to one peer still group, and
  // a larger unstated group outranks a smaller ESTABLISHED one.
  const udp = summarizeConnections([
    { proto: 'udp', state: null, remoteAddr: '203.0.113.5', remotePort: 53 },
    { proto: 'udp', state: null, remoteAddr: '203.0.113.5', remotePort: 53 },
    { proto: 'udp', state: 'ESTABLISHED', remoteAddr: '203.0.113.5', remotePort: 53 },
  ]);
  assert.equal(udp.udp, 3);
  assert.equal(udp.established, 1);
  assert.deepEqual(udp.top, [
    { remoteAddr: '203.0.113.5', remotePort: 53, state: null, count: 2 },
    { remoteAddr: '203.0.113.5', remotePort: 53, state: 'ESTABLISHED', count: 1 },
  ]);
});

// ---------------------------------------------------------------------------
// /proc/net/{tcp,tcp6,udp,udp6} fallback (no ss / netstat on the host)
// ---------------------------------------------------------------------------

// 10.0.0.5 is 0500000A, 10.0.0.9 is 0900000A, 93.184.216.34 is 22D8B85D,
// 5.3.0.11 is 0B000305, ports are big-endian hex (0016 = 22, C822 = 51234).
const PROC_NET_TCP = [
  '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
  // 127.0.0.1:5432 LISTEN, 0.0.0.0:80 LISTEN, 0.0.0.0:22 LISTEN
  '   0: 0100007F:1538 00000000:0000 0A 00000000:00000000 00:00000000 00000000   102        0 12345 1 0000000000000000 100 0 0 10 0',
  '   1: 00000000:0050 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 12346 1 0000000000000000 100 0 0 10 0',
  '   2: 00000000:0016 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 12347 1 0000000000000000 100 0 0 10 0',
  // 10.0.0.5:22 -> 10.0.0.9:51234 and :51235 ESTABLISHED
  '   3: 0500000A:0016 0900000A:C822 01 00000000:00000000 00:00000000 00000000     0        0 12348 1 0000000000000000 20 4 30 10 -1',
  '   4: 0500000A:0016 0900000A:C823 01 00000000:00000000 00:00000000 00000000     0        0 12349 1 0000000000000000 20 4 30 10 -1',
  // 10.0.0.5:443 -> 93.184.216.34:443 ESTABLISHED (x2) and one TIME_WAIT
  '   5: 0500000A:01BB 22D8B85D:01BB 01 00000000:00000000 00:00000000 00000000     0        0 12350 1 0000000000000000 20 4 30 10 -1',
  '   6: 0500000A:01BB 22D8B85D:01BB 01 00000000:00000000 00:00000000 00000000     0        0 12351 1 0000000000000000 20 4 30 10 -1',
  '   7: 0500000A:01BB 22D8B85D:01BB 06 00000000:00000000 00:00000000 00000000     0        0 12352 1 0000000000000000 20 4 30 10 -1',
  '',
].join('\n');

const PROC_NET_TCP6 = [
  '  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
  // [::]:443 LISTEN, [::1]:8080 LISTEN, [::ffff:10.0.0.5]:22 LISTEN
  '   0: 00000000000000000000000000000000:01BB 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 22345 1 0000000000000000 100 0 0 10 0',
  '   1: 00000000000000000000000001000000:1F90 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 22346 1 0000000000000000 100 0 0 10 0',
  '   2: 0000000000000000FFFF00000500000A:0016 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 22347 1 0000000000000000 100 0 0 10 0',
  '',
].join('\n');

const PROC_NET_UDP = [
  '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode ref pointer drops',
  // 0.0.0.0:68 UNCONN, 10.0.0.5:51820 -> 5.3.0.11:123 connected, 127.0.0.1:53 UNCONN
  '   0: 00000000:0044 00000000:0000 07 00000000:00000000 00:00000000 00000000     0        0 32345 2 0000000000000000 0',
  '   1: 0500000A:CA6C 0B000305:007B 01 00000000:00000000 00:00000000 00000000     0        0 32346 2 0000000000000000 0',
  '   2: 0100007F:0035 00000000:0000 07 00000000:00000000 00:00000000 00000000   102        0 32347 2 0000000000000000 0',
  '',
].join('\n');

const PROC_NET_UDP6 = [
  '  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode ref pointer drops',
  // [::]:5353, [::1]:500, [::ffff:127.0.0.1]:5353 all UNCONN
  '   0: 00000000000000000000000000000000:14E9 00000000000000000000000000000000:0000 07 00000000:00000000 00:00000000 00000000     0        0 42345 2 0000000000000000 0',
  '   1: 00000000000000000000000001000000:01F4 00000000000000000000000000000000:0000 07 00000000:00000000 00:00000000 00000000     0        0 42346 2 0000000000000000 0',
  '   2: 0000000000000000FFFF00000100007F:14E9 00000000000000000000000000000000:0000 07 00000000:00000000 00:00000000 00000000     0        0 42347 2 0000000000000000 0',
  '',
].join('\n');

test('decodeProcAddr + parseProcNetFile: kernel hex address decoding and row validation', () => {
  assert.equal(decodeProcAddr('0100007F', 'ipv4'), '127.0.0.1');
  assert.equal(decodeProcAddr('00000000', 'ipv4'), '0.0.0.0');
  assert.equal(decodeProcAddr('0500000A', 'ipv4'), '10.0.0.5');
  assert.equal(decodeProcAddr('00000000000000000000000000000000', 'ipv6'), '::');
  assert.equal(decodeProcAddr('00000000000000000000000001000000', 'ipv6'), '::1');
  assert.equal(decodeProcAddr('0000000000000000FFFF00000500000A', 'ipv6'), '::ffff:a00:5');
  assert.equal(decodeProcAddr('0000000000000000FFFF00000100007F', 'ipv6'), '::ffff:7f00:1');
  assert.equal(decodeProcAddr('B80D0120000000000000000001000000', 'ipv6'), '2001:db8::1');
  assert.equal(decodeProcAddr('nothex', 'ipv4'), '');
  assert.equal(decodeProcAddr('0100007F', 'ipv6'), '');

  const tcp = parseProcNetFile(PROC_NET_TCP, { proto: 'tcp', family: 'ipv4' });
  assert.equal(tcp.length, 8);
  assert.deepEqual(tcp[0], {
    proto: 'tcp', family: 'ipv4', state: 'LISTEN', localAddr: '127.0.0.1', localPort: 5432,
    remoteAddr: '0.0.0.0', remotePort: 0, process: null, pid: null,
  });
  assert.equal(tcp[3].state, 'ESTABLISHED');
  assert.equal(tcp[3].remoteAddr, '10.0.0.9');
  assert.equal(tcp[3].remotePort, 51234);
  assert.equal(tcp[7].state, 'TIME_WAIT');

  const udp = parseProcNetFile(PROC_NET_UDP, { proto: 'udp', family: 'ipv4' });
  assert.deepEqual(udp.map((r) => r.state), ['UNCONN', 'ESTABLISHED', 'UNCONN']);
  assert.equal(udp[1].localPort, 51820);
  assert.equal(udp[1].remoteAddr, '5.3.0.11');
  assert.equal(udp[1].remotePort, 123);

  // Garbage, headers, short rows, bad hex and bare IPv4 rows without a port are skipped.
  assert.deepEqual(parseProcNetFile('', { proto: 'tcp', family: 'ipv4' }), []);
  assert.deepEqual(parseProcNetFile(null, { proto: 'tcp', family: 'ipv4' }), []);
  const junk = [
    '  sl  local_address rem_address   st',
    '   0: 0100007F 00000000:0000 0A 00000000:00000000',
    '   1: ZZZZZZZZ:0050 00000000:0000 0A 00000000:00000000',
    '   2: 0100007F:0050 00000000',
    '   x: 0100007F:0050 00000000:0000 0A',
    '   3: 0100007F:0050 00000000:0000 0A 00000000:00000000',
  ].join('\n');
  const rows = parseProcNetFile(junk, { proto: 'tcp', family: 'ipv4' });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].localAddr, '127.0.0.1');
  assert.equal(rows[0].localPort, 80);
});

test('parseProcNetSockets: listeners, connected UDP and TCP connection summary', () => {
  const { ports, connections } = parseProcNetSockets({
    tcp: PROC_NET_TCP, tcp6: PROC_NET_TCP6, udp: PROC_NET_UDP, udp6: PROC_NET_UDP6,
  });
  assert.deepEqual(
    ports.map((p) => `${p.proto}/${p.addr}:${p.port}/${p.family}/${p.public}/${p.process}/${p.pid}`),
    [
      'tcp/0.0.0.0:22/ipv4/true/null/null',
      'tcp/[::ffff:a00:5]:22/ipv6/true/null/null',
      'udp/127.0.0.1:53/ipv4/false/null/null',
      'udp/0.0.0.0:68/ipv4/true/null/null',
      'tcp/0.0.0.0:80/ipv4/true/null/null',
      'tcp/[::]:443/ipv6/true/null/null',
      'udp/[::1]:500/ipv6/false/null/null',
      'udp/[::]:5353/ipv6/true/null/null',
      'udp/[::ffff:7f00:1]:5353/ipv6/false/null/null',
      'tcp/127.0.0.1:5432/ipv4/false/null/null',
      'tcp/[::1]:8080/ipv6/false/null/null',
    ]
  );
  // tcp = 8 (tcp) + 3 (tcp6) rows, udp = 6 rows; total = tcp + udp.
  assert.equal(connections.tcp, 11);
  assert.equal(connections.udp, 6);
  assert.equal(connections.established, 5); // 4 TCP + 1 connected UDP
  assert.equal(connections.total, 17);
  assert.deepEqual(connections.top, [
    { remoteAddr: '93.184.216.34', remotePort: 443, state: 'ESTABLISHED', count: 2 },
    { remoteAddr: '10.0.0.9', remotePort: 51234, state: 'ESTABLISHED', count: 1 },
    { remoteAddr: '10.0.0.9', remotePort: 51235, state: 'ESTABLISHED', count: 1 },
    { remoteAddr: '5.3.0.11', remotePort: 123, state: 'ESTABLISHED', count: 1 },
    { remoteAddr: '93.184.216.34', remotePort: 443, state: 'TIME_WAIT', count: 1 },
  ]);

  // Missing tables are simply skipped; no tables at all is all zeroes, not null.
  const partial = parseProcNetSockets({ tcp: PROC_NET_TCP });
  assert.equal(partial.ports.length, 3);
  assert.equal(partial.connections.tcp, 8);
  assert.equal(partial.connections.udp, 0);
  assert.equal(partial.connections.total, 8);
  const none = parseProcNetSockets({});
  assert.deepEqual(none.ports, []);
  assert.deepEqual(none.connections, { tcp: 0, udp: 0, established: 0, total: 0, top: [] });
  assert.deepEqual(parseProcNetSockets(null).ports, []);
});

test('collector (linux): ss and netstat both missing falls back to /proc/net socket tables', () => {
  const calls = [];
  const reads = [];
  const tables = {
    '/proc/net/tcp': PROC_NET_TCP,
    '/proc/net/tcp6': PROC_NET_TCP6,
    '/proc/net/udp': PROC_NET_UDP,
    '/proc/net/udp6': PROC_NET_UDP6,
  };
  const readFile = (file) => {
    reads.push(file);
    if (file === '/proc/net/dev') return PROC_NET_DEV_T0;
    if (Object.prototype.hasOwnProperty.call(tables, file)) return tables[file];
    throw new Error(`unexpected read ${file}`);
  };
  const collector = createNetworkCollector({
    platform: 'linux',
    interfaces: fakeInterfaces,
    readFile,
    readdir: () => [],
    exec: fakeLinuxExec(calls, { ssThrows: true, netstatThrows: true }),
    now: () => 5000,
  });
  const res = collector.collect();
  assert.deepEqual(calls.map((c) => `${c.file} ${c.args.join(' ')}`), ['ss -H -tulpn', 'netstat -an']);
  assert.deepEqual(reads, ['/proc/net/dev', '/proc/net/tcp', '/proc/net/tcp6', '/proc/net/udp', '/proc/net/udp6']);
  assert.equal(res.ports.length, 11);
  assert.equal(res.ports.find((p) => p.port === 443).addr, '[::]');
  assert.equal(res.ports.find((p) => p.port === 443).public, true);
  assert.equal(res.connections.tcp, 11);
  assert.equal(res.connections.udp, 6);
  assert.equal(res.connections.established, 5);
  assert.equal(res.connections.total, 17);
  assert.equal(res.connections.top[0].remoteAddr, '93.184.216.34');
  assert.equal(res.connections.top[0].count, 2);
  // Interface accounting is unaffected by the socket fallback.
  assert.equal(res.interfaces[1].rxBytes, 1000000);
});

test('collector (linux): /proc/net fallback tolerates partially readable tables and total failure', () => {
  const readFile = (file) => {
    if (file === '/proc/net/tcp') return PROC_NET_TCP;
    throw new Error(`unreadable ${file}`);
  };
  const collector = createNetworkCollector({
    platform: 'linux',
    interfaces: fakeInterfaces,
    readFile,
    exec: () => {
      throw new Error('command not found');
    },
    now: () => 5000,
  });
  const res = collector.collect();
  assert.deepEqual(res.ports.map((p) => p.port), [22, 80, 5432]);
  assert.equal(res.connections.tcp, 8);
  assert.equal(res.connections.udp, 0);
  assert.equal(res.connections.established, 4);
  for (const iface of res.interfaces) {
    assert.equal(iface.rxBytes, null);
    assert.equal(iface.rxBps, null);
  }

  // Nothing readable and no tools: safe empty result.
  const none = createNetworkCollector({
    platform: 'linux',
    interfaces: fakeInterfaces,
    readFile: () => {
      throw new Error('no procfs');
    },
    exec: () => {
      throw new Error('no tools');
    },
    now: () => 5000,
  }).collect();
  assert.deepEqual(none.ports, []);
  assert.deepEqual(none.connections, emptyConnections());
});

test('collector (linux): empty ss stdout is treated as unavailable and falls back to netstat', () => {
  const calls = [];
  const collector = createNetworkCollector({
    platform: 'linux',
    interfaces: fakeInterfaces,
    readFile: () => PROC_NET_DEV_T0,
    exec: fakeLinuxExec(calls, { ssText: '' }),
    now: () => 5000,
  });
  const res = collector.collect();
  assert.deepEqual(calls.map((c) => `${c.file} ${c.args.join(' ')}`), ['ss -H -tulpn', 'netstat -an']);
  assert.deepEqual(res.ports.map((p) => p.port), [68, 80, 443, 3306, 51820]);
  assert.equal(res.connections.tcp, 7);
  assert.equal(res.connections.udp, 3);
  assert.equal(res.connections.established, 3);
});

test('collector (linux): header-only netstat output falls through to /proc/net tables', () => {
  const calls = [];
  const tables = {
    '/proc/net/tcp': PROC_NET_TCP,
    '/proc/net/tcp6': PROC_NET_TCP6,
    '/proc/net/udp': PROC_NET_UDP,
    '/proc/net/udp6': PROC_NET_UDP6,
  };
  const readFile = (file) => {
    if (file === '/proc/net/dev') return PROC_NET_DEV_T0;
    if (Object.prototype.hasOwnProperty.call(tables, file)) return tables[file];
    throw new Error(`unexpected read ${file}`);
  };
  const headerOnly = 'Active Internet connections (servers and established)\n' +
    'Proto Recv-Q Send-Q Local Address Foreign Address State\n';
  const collector = createNetworkCollector({
    platform: 'linux',
    interfaces: fakeInterfaces,
    readFile,
    exec: fakeLinuxExec(calls, { ssThrows: true, netstatText: headerOnly }),
    now: () => 5000,
  });
  const res = collector.collect();
  assert.deepEqual(calls.map((c) => `${c.file} ${c.args.join(' ')}`), ['ss -H -tulpn', 'netstat -an']);
  assert.equal(res.ports.length, 11);
  assert.equal(res.connections.tcp, 11);
  assert.equal(res.connections.udp, 6);
  assert.equal(res.connections.established, 5);
  // ss output that is only whitespace behaves the same way as empty output
  const blank = createNetworkCollector({
    platform: 'linux',
    interfaces: fakeInterfaces,
    readFile,
    exec: fakeLinuxExec([], { ssText: '  \n\t\n' }),
    now: () => 5000,
  }).collect();
  assert.equal(blank.ports.length, 5);
  assert.equal(blank.connections.total, 10);
});

test('isPublicAddr: every IPv6 spelling of loopback, wildcard and mapped addresses', () => {
  // loopback in non-canonical spellings (expanded, leading zeros, "::0:1", dotted tails)
  for (const a of ['::0:1', '::0001', '0::1', '0000:0000:0000:0000:0000:0000:0000:0001',
    '[::0:1]', '::0.0.0.1', '::127.0.0.1', '::7f00:1', '::ffff:7f00:1',
    '0:0:0:0:0:ffff:7f00:1', '::FFFF:127.0.0.53', '0:0:0:0:0:ffff:127.0.0.1']) {
    assert.equal(isPublicAddr(a), false, `expected ${JSON.stringify(a)} to be loopback`);
  }
  // wildcard binds in every all-zero spelling
  for (const a of ['::', '[::]', '::0', '0::0', '::0:0', '0000::', '0:0:0:0:0:0:0:0',
    '[0:0:0:0:0:0:0:0]', '0:0:0:0:0:0:0.0.0.0']) {
    assert.equal(isWildcardAddr(a), true, `expected ${JSON.stringify(a)} to be wildcard`);
    assert.equal(isPublicAddr(a), true, `expected wildcard ${JSON.stringify(a)} to be public`);
  }
  // neighbours stay public and are not mistaken for loopback or wildcard
  for (const a of ['::2', '::8.8.8.8', '::ff00:1', '::ffff:8.8.8.8', '::ffff:8000:1',
    '::ffff:7e00:1', '0:0:0:0:0:ffff:8.8.8.8', '2001:db8::1', 'fe80::1%eth0', '::1:631']) {
    assert.equal(isWildcardAddr(a), false, `expected ${JSON.stringify(a)} not to be wildcard`);
    assert.equal(isPublicAddr(a), true, `expected ${JSON.stringify(a)} to be public`);
  }
  assert.equal(isWildcardAddr('::1'), false);
  assert.equal(isWildcardAddr('0.0.0.0'), true);
  assert.equal(isWildcardAddr('*'), true);
  assert.equal(isWildcardAddr(''), true);
  assert.equal(isWildcardAddr('10.0.0.5'), false);
});

test('isPublicAddr: IPv4-embedding prefixes must have all-zero upper bits', () => {
  // global unicast addresses that merely contain ffff/7f00 groups stay public
  for (const a of ['2001:db8::7f00:1', '2001:db8::ffff:7f00:1', '2001:db8::ffff:127.0.0.1',
    '2001:db8:0:0:0:0:7f00:1', '64:ff9b::127.0.0.1', '2606:4700:4700::6810:1',
    'fe80::7f00:1', '::ffff:0:10.0.0.5', '::ffff:0:a00:5', '0:0:0:0:ffff:0:a00:5', '::10.0.0.5']) {
    assert.equal(isPublicAddr(a), true, `expected ${JSON.stringify(a)} to be public`);
  }
  // the ::ffff:0:0:0/96 translated prefix still follows the 127.0.0.0/8 rule
  for (const a of ['::ffff:0:127.0.0.1', '::ffff:0:127.8.9.10', '::ffff:0:7f00:1',
    '0:0:0:0:ffff:0:7f00:1', '[::ffff:0:127.0.0.1]', '::ffff:0:127.0.0.53%eth0']) {
    assert.equal(isPublicAddr(a), false, `expected ${JSON.stringify(a)} to be loopback`);
  }
  // compatible ::/96 keeps the same rule for non-canonical spellings
  for (const a of ['::127.0.0.53', '::7f01:203', '0:0:0:0:0:0:7f00:1', '::0:127.0.0.1']) {
    assert.equal(isPublicAddr(a), false, `expected ${JSON.stringify(a)} to be loopback`);
  }
  // ::0.0.0.x with x != 1 is 0.0.0.x, not loopback
  assert.equal(isPublicAddr('::0.0.0.2'), true);
});

test('expandIpv6: group expansion and malformed input', () => {
  assert.deepEqual(expandIpv6('::'), [0, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(expandIpv6('::1'), [0, 0, 0, 0, 0, 0, 0, 1]);
  assert.deepEqual(expandIpv6('[2001:db8::1]:443'), null); // full endpoint, not a bare address
  assert.deepEqual(expandIpv6('fe80::1%eth0'), [0xfe80, 0, 0, 0, 0, 0, 0, 1]);
  assert.deepEqual(expandIpv6('::ffff:127.0.0.1'), [0, 0, 0, 0, 0, 0xffff, 0x7f00, 1]);
  assert.deepEqual(expandIpv6('1:2:3:4:5:6:7:8'), [1, 2, 3, 4, 5, 6, 7, 8]);
  for (const bad of ['', '127.0.0.1', 'localhost', '1:2:3', ':::22', '1::2::3', '12345::1',
    '::ffff:999.0.0.1', '::ffff:1.2.3', 'g::1', null, undefined]) {
    assert.equal(expandIpv6(bad), null, `expected ${JSON.stringify(bad)} to be rejected`);
  }
});

test('parseSs: expanded/zero-padded IPv6 listeners classify public correctly', () => {
  const text = [
    'tcp LISTEN 0 128 [0:0:0:0:0:0:0:1]:5432 [::]:* users:(("postgres",pid=77,fd=5))',
    'tcp LISTEN 0 128 [::0:1]:6379 [::]:* users:(("redis-server",pid=78,fd=6))',
    'tcp LISTEN 0 128 [0000:0000:0000:0000:0000:0000:0000:0000]:80 [::]:* users:(("nginx",pid=79,fd=7))',
    'tcp LISTEN 0 128 [::ffff:7f00:35]:53 [::]:*',
    'tcp LISTEN 0 128 [2001:db8::1]:8443 [::]:*',
  ].join('\n');
  const res = parseSs(text);
  assert.deepEqual(res.map((p) => [p.port, p.family, p.public, p.process]), [
    [53, 'ipv6', false, null],
    [80, 'ipv6', true, 'nginx'],
    [5432, 'ipv6', false, 'postgres'],
    [6379, 'ipv6', false, 'redis-server'],
    [8443, 'ipv6', true, null],
  ]);
  assert.equal(res[1].addr, '[0000:0000:0000:0000:0000:0000:0000:0000]');
  assert.equal(res[3].addr, '[::0:1]');
});

test('splitAddrPort + parseNetstat: unbracketed IPv6 zone ids with a port', () => {
  assert.deepEqual(splitAddrPort('fe80::1%eth0:8080'), { addr: 'fe80::1', port: 8080 });
  assert.deepEqual(splitAddrPort('fe80::1%eth0:https'), { addr: 'fe80::1', port: 443 });
  assert.deepEqual(splitAddrPort('fe80::1%eth0:*'), { addr: 'fe80::1', port: null });
  assert.deepEqual(splitAddrPort('fe80::1%eth0'), { addr: 'fe80::1', port: null });
  // malformed head still does not throw; port stays null
  assert.deepEqual(splitAddrPort('fe80::1%:8080'), { addr: 'fe80::1', port: null });

  const text = [
    'Active Internet connections (servers and established)',
    'Proto Recv-Q Send-Q Local Address           Foreign Address         State       PID/Program name',
    'tcp6       0      0 fe80::1%eth0:8080      :::*                    LISTEN      42/node',
    'tcp6       0      0 fe80::2%eth0:443       fe80::9%eth0:51234      ESTABLISHED 43/nginx',
    '',
  ].join('\n');
  const { ports, connections } = parseNetstat(text, { platform: 'linux' });
  assert.deepEqual(ports, [
    { proto: 'tcp', family: 'ipv6', addr: '[fe80::1]', port: 8080, public: true, process: 'node', pid: 42 },
  ]);
  assert.equal(connections.tcp, 2);
  assert.equal(connections.established, 1);
  assert.deepEqual(connections.top, [
    { remoteAddr: 'fe80::9', remotePort: 51234, state: 'ESTABLISHED', count: 1 },
  ]);
});

// ---------------------------------------------------------------------------
// /proc/net inode -> pid/process lookup (ss/netstat-less fallback)
// ---------------------------------------------------------------------------

test('parseSocketInode: readlink targets of socket fds only', () => {
  assert.equal(parseSocketInode('socket:[12345]'), '12345');
  assert.equal(parseSocketInode(Buffer.from('socket:[42]', 'utf8')), '42');
  assert.equal(parseSocketInode(' socket:[7]\n'), '7');
  for (const bad of ['/dev/null', 'pipe:[999]', 'anon_inode:[eventpoll]', 'socket:[]', 'socket:[abc]',
    'socket:[12]x', '', null, undefined]) {
    assert.equal(parseSocketInode(bad), null, JSON.stringify(bad));
  }
});

test('parseProcNetFile: inode is opt-in; parseProcNetSockets fills listener owners from an inode map', () => {
  // default rows keep the exact snapshot shape (no inode key)
  const plain = parseProcNetFile(PROC_NET_TCP, { proto: 'tcp', family: 'ipv4' });
  assert.equal(Object.prototype.hasOwnProperty.call(plain[0], 'inode'), false);
  // column 10 of /proc/net/tcp is the socket inode
  const withInode = parseProcNetFile(PROC_NET_TCP6, { proto: 'tcp', family: 'ipv6', withInode: true });
  assert.deepEqual(withInode.map((r) => [r.localPort, r.inode]), [[443, '22345'], [8080, '22346'], [22, '22347']]);
  const noInode = parseProcNetFile('   0: 0100007F:0050 00000000:0000 0A 00000000:00000000 00:00000000 00000000 0 0 -\n',
    { proto: 'tcp', family: 'ipv4', withInode: true });
  assert.equal(noInode[0].inode, null);

  const files = { tcp: PROC_NET_TCP, tcp6: PROC_NET_TCP6, udp: PROC_NET_UDP, udp6: PROC_NET_UDP6 };
  const owners = new Map([
    ['12346', { process: 'nginx', pid: 1337 }],
    ['22345', { process: 'nginx', pid: 1400 }],
    ['32345', { process: 'dhclient', pid: 900 }],
    ['42345', { process: null, pid: 551 }], // comm unreadable: pid still known
    ['32346', { process: 'wrong', pid: 1 }], // inode of a connected UDP socket, not a listener
    ['99999', { process: 'nobody', pid: 2 }], // inode not in any table
  ]);
  const { ports, connections } = parseProcNetSockets(files, { owners });
  const by = (addr, port) => ports.find((p) => p.addr === addr && p.port === port);
  assert.deepEqual(by('0.0.0.0', 80), {
    proto: 'tcp', family: 'ipv4', addr: '0.0.0.0', port: 80, public: true, process: 'nginx', pid: 1337,
  });
  assert.deepEqual(by('[::]', 443), {
    proto: 'tcp', family: 'ipv6', addr: '[::]', port: 443, public: true, process: 'nginx', pid: 1400,
  });
  assert.deepEqual(by('0.0.0.0', 68), {
    proto: 'udp', family: 'ipv4', addr: '0.0.0.0', port: 68, public: true, process: 'dhclient', pid: 900,
  });
  assert.deepEqual(by('[::]', 5353), {
    proto: 'udp', family: 'ipv6', addr: '[::]', port: 5353, public: true, process: null, pid: 551,
  });
  // listeners without a known inode keep null owner
  assert.deepEqual(by('127.0.0.1', 5432), {
    proto: 'tcp', family: 'ipv4', addr: '127.0.0.1', port: 5432, public: false, process: null, pid: null,
  });
  assert.deepEqual(by('127.0.0.1', 53), {
    proto: 'udp', family: 'ipv4', addr: '127.0.0.1', port: 53, public: false, process: null, pid: null,
  });
  // counts are untouched by owner lookup
  assert.equal(connections.tcp, 11);
  assert.equal(connections.udp, 6);
  assert.equal(connections.established, 5);
  assert.equal(connections.total, 17);

  // a plain object map works too; non-integer / missing pids degrade to null/null
  const asObject = parseProcNetSockets({ tcp: PROC_NET_TCP }, {
    owners: { 12347: { process: 'sshd', pid: 812 }, 12345: { process: 'bad', pid: 'x' } },
  });
  const ssh = asObject.ports.find((p) => p.port === 22);
  assert.equal(ssh.process, 'sshd');
  assert.equal(ssh.pid, 812);
  const pg = asObject.ports.find((p) => p.port === 5432);
  assert.equal(pg.process, 'bad'); // name kept even though the pid is unusable
  assert.equal(pg.pid, null);
});

test('collector (linux): /proc/net fallback resolves listener process and pid via /proc/<pid>/fd + comm', () => {
  const tables = {
    '/proc/net/tcp': PROC_NET_TCP,
    '/proc/net/tcp6': PROC_NET_TCP6,
    '/proc/net/udp': PROC_NET_UDP,
    '/proc/net/udp6': PROC_NET_UDP6,
  };
  const reads = [];
  const readFile = (file) => {
    reads.push(file);
    if (file === '/proc/net/dev') return PROC_NET_DEV_T0;
    if (Object.prototype.hasOwnProperty.call(tables, file)) return tables[file];
    if (file === '/proc/1/comm') return 'nginx\n';
    if (file === '/proc/812/comm') return Buffer.from('systemd-resolve\n', 'utf8');
    if (file === '/proc/99999/comm') return 'caddy\n';
    throw new Error(`unexpected read ${file}`);
  };
  const readdir = (dir) => {
    if (dir === '/proc') return ['self', 'net', '1', '812', '2048', '99999', 'notapid'];
    if (dir === '/proc/1/fd') return ['0', '3', '4', '9'];
    if (dir === '/proc/812/fd') return ['0', '13'];
    if (dir === '/proc/2048/fd') throw new Error('EACCES');
    if (dir === '/proc/99999/fd') return ['7'];
    throw new Error(`unexpected readdir ${dir}`);
  };
  const readlink = (path) => {
    switch (path) {
      case '/proc/1/fd/0': return '/dev/null';
      case '/proc/1/fd/3': return 'socket:[12346]'; // 0.0.0.0:80
      case '/proc/1/fd/4': return 'socket:[12345]'; // 127.0.0.1:5432
      case '/proc/1/fd/9': throw new Error('ENOENT');
      case '/proc/812/fd/0': return 'socket:[32347]'; // bound 127.0.0.1:53 (first socket fd)
      case '/proc/812/fd/13': return Buffer.from('socket:[32345]'); // 0.0.0.0:68
      case '/proc/99999/fd/7': return 'pipe:[5]';
      default: throw new Error(`unexpected readlink ${path}`);
    }
  };
  const collector = createNetworkCollector({
    platform: 'linux',
    interfaces: fakeInterfaces,
    readFile,
    readdir,
    readlink,
    exec: fakeLinuxExec([], { ssThrows: true, netstatThrows: true }),
    now: () => 5000,
  });
  const res = collector.collect();
  const owner = (port, addr) => {
    const p = res.ports.find((x) => x.port === port && x.addr === addr);
    return `${p.process}/${p.pid}`;
  };
  assert.equal(owner(80, '0.0.0.0'), 'nginx/1');
  assert.equal(owner(5432, '127.0.0.1'), 'nginx/1');
  assert.equal(owner(53, '127.0.0.1'), 'systemd-resolve/812');
  assert.equal(owner(68, '0.0.0.0'), 'systemd-resolve/812');
  // pid 99999 only holds a pipe, pid 2048 fds are unreadable, non-numeric entries skipped
  assert.equal(owner(443, '[::]'), 'null/null');
  assert.equal(owner(8080, '[::1]'), 'null/null');
  // comm is read once per pid, and only for pids that actually own a socket inode
  assert.deepEqual(reads.filter((f) => f.endsWith('/comm')).sort(), ['/proc/1/comm', '/proc/812/comm']);
  assert.equal(reads.some((f) => f.includes('2048') || f.includes('99999') || f.includes('self')), false);
  // interface + connection accounting unaffected
  assert.equal(res.connections.tcp, 11);
  assert.equal(res.connections.udp, 6);
  assert.equal(res.connections.established, 5);
  assert.equal(res.connections.total, 17);
});

test('collector (linux): owner lookup failures are tolerated and never drop ports', () => {
  const readFile = (file) => {
    if (file === '/proc/net/dev') return PROC_NET_DEV_T0;
    if (file === '/proc/net/tcp') return PROC_NET_TCP;
    if (file === '/proc/net/tcp6') return PROC_NET_TCP6;
    if (file.startsWith('/proc/') && file.endsWith('/comm')) return 'node\n';
    throw new Error(`unreadable ${file}`);
  };
  const mk = (extra) => createNetworkCollector({
    platform: 'linux',
    interfaces: fakeInterfaces,
    readFile,
    exec: () => {
      throw new Error('command not found');
    },
    now: () => 5000,
    ...extra,
  });

  // readdir('/proc') throws -> plain ports, no owner info
  const noProc = mk({ readdir: () => { throw new Error('EACCES'); }, readlink: () => { throw new Error('nope'); } }).collect();
  // only the tcp + tcp6 tables are readable in this fixture: 6 listeners
  assert.equal(noProc.ports.length, 6);
  assert.ok(noProc.ports.every((p) => p.process === null && p.pid === null));
  assert.equal(noProc.connections.tcp, 11);

  // every readlink throws -> same
  const noLinks = mk({
    readdir: (dir) => (dir === '/proc' ? ['77'] : dir === '/proc/77/fd' ? ['3'] : (() => { throw new Error('x'); })()),
    readlink: () => { throw new Error('EACCES'); },
  }).collect();
  assert.equal(noLinks.ports.length, 6);
  assert.ok(noLinks.ports.every((p) => p.process === null && p.pid === null));

  // comm unreadable -> pid is still reported, process null
  const noComm = mk({
    readFile: (file) => {
      if (file.endsWith('/comm')) throw new Error('EACCES');
      return readFile(file);
    },
    readdir: (dir) => (dir === '/proc' ? ['77'] : dir === '/proc/77/fd' ? ['4'] : (() => { throw new Error('x'); })()),
    readlink: () => 'socket:[12346]',
  }).collect();
  const p80 = noComm.ports.find((p) => p.port === 80);
  assert.equal(p80.pid, 77);
  assert.equal(p80.process, null);
  assert.equal(noComm.ports.length, 6);
});

test('collector (linux): custom procDir points both /proc/net/dev and the inode lookup at it', () => {
  const seen = [];
  const collector = createNetworkCollector({
    platform: 'linux',
    interfaces: fakeInterfaces,
    procDir: '/host/proc/',
    readFile: (file) => {
      seen.push(file);
      if (file === '/host/proc/net/dev') return PROC_NET_DEV_T0;
      if (file === '/host/proc/net/tcp') return PROC_NET_TCP;
      if (file === '/host/proc/123/comm') return 'sshd\n';
      throw new Error(`unexpected read ${file}`);
    },
    readdir: (dir) => {
      if (dir === '/host/proc') return ['123'];
      if (dir === '/host/proc/123/fd') return ['5'];
      throw new Error(`unexpected readdir ${dir}`);
    },
    readlink: (path) => {
      assert.equal(path, '/host/proc/123/fd/5');
      return 'socket:[12347]';
    },
    exec: () => {
      throw new Error('no tools');
    },
    now: () => 5000,
  });
  const res = collector.collect();
  const ssh = res.ports.find((p) => p.port === 22 && p.addr === '0.0.0.0');
  assert.equal(ssh.process, 'sshd');
  assert.equal(ssh.pid, 123);
  assert.equal(res.ports.length, 3);
  assert.ok(seen.includes('/host/proc/net/dev'));
  assert.ok(seen.every((f) => f.startsWith('/host/proc/')));
});
