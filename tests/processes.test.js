'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  parsePs,
  parsePsBasic,
  parsePsMinimal,
  parseWindowsProcesses,
  parseTasklist,
  processNameFromCommand,
} = require('../src/parse/processes.js');
const {
  createProcessCollector,
  TOP_N,
  WINDOWS_ENCODING_PREFIX,
  WINDOWS_PIPELINE,
  WINDOWS_COMMAND,
  UNIX_ARGS,
  UNIX_ARGS_NO_SORT,
  UNIX_ARGS_BASIC,
  UNIX_ARGS_MIN,
  WINDOWS_TIMEOUT_MS,
  UNIX_TIMEOUT_MS,
  TASKLIST_ARGS,
  TASKLIST_TIMEOUT_MS,
} = require('../src/collectors/processes.js');

const PS_HEADER = '  PID  PPID USER     %CPU %MEM    RSS     ELAPSED COMMAND';

const PS_LINUX = [
  PS_HEADER,
  '    1     0 root      0.0  0.1  16804       12-03:44:10 /sbin/init splash',
  '    2     0 root      0.0  0.0      0       12-03:44:10 [kthreadd]',
  '  101     2 root      0.0  0.0      0       12-03:44:08 [kworker/0:1-events]',
  ' 1337     1 www-data  0.3  2.4  98765    02:13:44 nginx: worker process',
  ' 1400     1 www-data  0.0  0.9  24576       01:02:03 nginx: master process /usr/sbin/nginx -g daemon on; master_process on;',
  ' 2048  1900 postgres 12.5  8.1 331776       03:15:09 /usr/lib/postgresql/16/bin/postgres -D /var/lib/postgresql/16/main -c config_file=/etc/postgresql/16/main/postgresql.conf',
  ' 2201  1900 k1yr5     42.7  3.3 135168          10:07 node /srv/app/server.js --port 3000 --verbose --max-old-space-size=512',
  ' 3001  2201 k1yr5      0.0  0.0      0       00:00 [bash] <defunct>',
  ' 4096     1 redis     95.1 12.5 512000          1:02 /usr/bin/redis-server 127.0.0.1:6379 --daemonize no --save "" --appendonly no',
  '',
].join('\n');

function psRow({ pid, ppid = 1, user = 'app', cpu = 0, mem = 0.5, rss = 2048, etime = '00:10', command = '/usr/bin/app' }) {
  return `${String(pid).padStart(6)} ${String(ppid).padStart(5)} ${user} ${cpu} ${mem} ${rss} ${etime} ${command}`;
}

function makeExec(handler) {
  const calls = [];
  const fn = (file, args, options) => {
    calls.push({ file, args, options });
    if (handler instanceof Error) throw handler;
    return typeof handler === 'function' ? handler(file, args, options, calls.length) : handler;
  };
  fn.calls = calls;
  return fn;
}

test('parsePs: typical Linux output maps every column', () => {
  const list = parsePs(PS_LINUX);
  assert.equal(list.length, 9);
  assert.deepEqual(list.map((p) => p.pid), [1, 2, 101, 1337, 1400, 2048, 2201, 3001, 4096]);

  assert.deepEqual(list[0], {
    pid: 1,
    ppid: 0,
    user: 'root',
    name: 'init',
    command: '/sbin/init splash',
    cpuPct: 0,
    memPct: 0.1,
    rssBytes: 16804 * 1024,
    elapsed: '12-03:44:10',
  });

  const postgres = list.find((p) => p.pid === 2048);
  assert.equal(postgres.name, 'postgres');
  assert.equal(postgres.user, 'postgres');
  assert.equal(postgres.ppid, 1900);
  assert.equal(postgres.cpuPct, 12.5);
  assert.equal(postgres.memPct, 8.1);
  assert.equal(postgres.rssBytes, 331776 * 1024);
  assert.equal(postgres.elapsed, '03:15:09');
  assert.equal(
    postgres.command,
    '/usr/lib/postgresql/16/bin/postgres -D /var/lib/postgresql/16/main -c config_file=/etc/postgresql/16/main/postgresql.conf'
  );

  const node = list.find((p) => p.pid === 2201);
  assert.equal(node.name, 'node');
  assert.equal(node.cpuPct, 42.7);
  assert.equal(node.command, 'node /srv/app/server.js --port 3000 --verbose --max-old-space-size=512');
  assert.equal(node.elapsed, '10:07');

  const redis = list.find((p) => p.pid === 4096);
  assert.equal(redis.name, 'redis-server');
  assert.equal(redis.cpuPct, 95.1);
  assert.equal(redis.memPct, 12.5);
  assert.ok(redis.command.includes('--daemonize no --save "" --appendonly no'));
});

test('parsePs: kernel threads lose their brackets and keep their full command', () => {
  const list = parsePs(PS_LINUX);
  const kthreadd = list.find((p) => p.pid === 2);
  assert.equal(kthreadd.name, 'kthreadd');
  assert.equal(kthreadd.command, '[kthreadd]');
  assert.equal(kthreadd.rssBytes, 0);

  const kworker = list.find((p) => p.pid === 101);
  assert.equal(kworker.name, 'kworker/0:1-events');
  assert.equal(kworker.command, '[kworker/0:1-events]');
});

test('parsePs: "name:" style titles use the basename without trailing colon', () => {
  const list = parsePs(PS_LINUX);
  const worker = list.find((p) => p.pid === 1337);
  assert.equal(worker.name, 'nginx');
  assert.equal(worker.command, 'nginx: worker process');

  const master = list.find((p) => p.pid === 1400);
  assert.equal(master.name, 'nginx');
  assert.equal(master.command, 'nginx: master process /usr/sbin/nginx -g daemon on; master_process on;');
});

test('parsePs: header-only, empty, BOM/CRLF and junk input', () => {
  assert.deepEqual(parsePs(''), []);
  assert.deepEqual(parsePs(null), []);
  assert.deepEqual(parsePs(undefined), []);
  assert.deepEqual(parsePs(PS_HEADER), []);
  assert.deepEqual(parsePs('   \r\n\n  '), []);
  assert.deepEqual(parsePs('not a process listing\nfoo bar baz'), []);

  const crlf = `\uFEFF${PS_LINUX.replace(/\n/g, '\r\n')}`;
  assert.equal(parsePs(crlf).length, 9);

  const fromBuffer = parsePs(Buffer.from(PS_LINUX, 'utf8'));
  assert.equal(fromBuffer.length, 9);
  assert.equal(fromBuffer[5].pid, 2048);
});

test('parsePs: wrapped command continuation lines are joined to the previous row', () => {
  const text = [
    PS_HEADER,
    '  500     1 app       1.5  0.5  10240       00:42 /usr/bin/node /srv/app/server.js',
    '   --port 3000 --flag',
    '  501     1 app       0.1  0.2   4096       00:01 /bin/sh -c sleep 10',
  ].join('\n');
  const list = parsePs(text);
  assert.equal(list.length, 2);
  assert.equal(list[0].command, '/usr/bin/node /srv/app/server.js --port 3000 --flag');
  assert.equal(list[0].name, 'node');
  assert.equal(list[1].command, '/bin/sh -c sleep 10');
  assert.equal(list[1].name, 'sh');
});

test('parsePs: comma decimal separators are accepted', () => {
  const list = parsePs('  77 1 app 3,5 1,2 2048 00:10 /opt/app/bin/worker --run');
  assert.equal(list.length, 1);
  assert.equal(list[0].cpuPct, 3.5);
  assert.equal(list[0].memPct, 1.2);
  assert.equal(list[0].rssBytes, 2048 * 1024);
  assert.equal(list[0].name, 'worker');
});

test('parsePs: multi-core pcpu above 100 stays raw, negatives clamp to 0, long user names parse', () => {
  const text = [
    PS_HEADER,
    psRow({
      pid: 500,
      user: 'systemd-network',
      cpu: 250.5,
      mem: 12.5,
      rss: 4096,
      etime: '1-02:03:04',
      command: '/usr/lib/systemd/systemd-networkd --flag',
    }),
    psRow({ pid: 501, cpu: 99.9, mem: 1.5, rss: 2048, etime: '03:04', command: '/usr/bin/node /srv/app/server.js' }),
    psRow({ pid: 502, user: 'root', cpu: -1, mem: -0.5, rss: 0, etime: '00:00', command: '/bin/true' }),
  ].join('\n');
  const list = parsePs(text);
  assert.equal(list.length, 3);
  assert.equal(list[0].pid, 500);
  assert.equal(list[0].user, 'systemd-network');
  assert.equal(list[0].cpuPct, 250.5);
  assert.equal(list[0].memPct, 12.5);
  assert.equal(list[0].rssBytes, 4096 * 1024);
  assert.equal(list[0].elapsed, '1-02:03:04');
  assert.equal(list[0].name, 'systemd-networkd');
  assert.equal(list[1].cpuPct, 99.9);
  assert.equal(list[2].cpuPct, 0);
  assert.equal(list[2].memPct, 0);
  assert.equal(list[2].rssBytes, 0);
  assert.equal(list[2].name, 'true');
});

test('processNameFromCommand: shapes', () => {
  assert.equal(processNameFromCommand('/usr/sbin/sshd -D'), 'sshd');
  assert.equal(processNameFromCommand('sshd: /usr/sbin/sshd -D [listener]'), 'sshd');
  assert.equal(processNameFromCommand('[kthreadd]'), 'kthreadd');
  assert.equal(processNameFromCommand('[kworker/u16:2-events]'), 'kworker/u16:2-events');
  assert.equal(processNameFromCommand('node /srv/app/server.js'), 'node');
  assert.equal(processNameFromCommand('/usr/bin/'), 'bin');
  assert.equal(processNameFromCommand(''), '');
  assert.equal(processNameFromCommand(null), '');
});

test('parseWindowsProcesses: JSON array with BOM and null CPU', () => {
  const payload = [
    { Id: 2201, ProcessName: 'node', CPU: 412.53, WorkingSet64: 268435456 },
    { Id: 4, ProcessName: 'System', CPU: null, WorkingSet64: 123456 },
    { Id: 900, ProcessName: 'explorer', CPU: 12.5, WorkingSet64: 104857600 },
  ];
  const list = parseWindowsProcesses(`\uFEFF${JSON.stringify(payload)}`);
  assert.deepEqual(list, [
    {
      pid: 2201,
      ppid: null,
      user: null,
      name: 'node',
      command: 'node',
      cpuPct: null,
      memPct: null,
      rssBytes: 268435456,
      elapsed: null,
    },
    {
      pid: 4,
      ppid: null,
      user: null,
      name: 'System',
      command: 'System',
      cpuPct: null,
      memPct: null,
      rssBytes: 123456,
      elapsed: null,
    },
    {
      pid: 900,
      ppid: null,
      user: null,
      name: 'explorer',
      command: 'explorer',
      cpuPct: null,
      memPct: null,
      rssBytes: 104857600,
      elapsed: null,
    },
  ]);
  // CPU seconds must not leak into cpuPct.
  assert.ok(list.every((p) => p.cpuPct === null));
  assert.ok(!Object.prototype.hasOwnProperty.call(list[0], 'cpuSeconds'));
});

test('parseWindowsProcesses: single object (PowerShell emits this for one process)', () => {
  const single = { Id: 8800, ProcessName: 'mothlight', CPU: null, WorkingSet64: 52428800 };
  const list = parseWindowsProcesses(JSON.stringify(single));
  assert.equal(list.length, 1);
  assert.equal(list[0].pid, 8800);
  assert.equal(list[0].name, 'mothlight');
  assert.equal(list[0].command, 'mothlight');
  assert.equal(list[0].rssBytes, 52428800);
  assert.equal(list[0].cpuPct, null);
  assert.equal(list[0].memPct, null);
  assert.equal(list[0].ppid, null);
  assert.equal(list[0].user, null);
  assert.equal(list[0].elapsed, null);
});

test('parseWindowsProcesses: tolerates buffers, already-parsed values, empties and bad JSON', () => {
  const payload = [{ Id: 1, ProcessName: 'Idle', CPU: null, WorkingSet64: 8192 }];
  assert.equal(parseWindowsProcesses(Buffer.from(`\uFEFF${JSON.stringify(payload)}`, 'utf8')).length, 1);
  assert.equal(parseWindowsProcesses(payload).length, 1);
  assert.equal(parseWindowsProcesses(payload[0]).length, 1);
  assert.deepEqual(parseWindowsProcesses(''), []);
  assert.deepEqual(parseWindowsProcesses('  \r\n\t '), []);
  assert.deepEqual(parseWindowsProcesses('\uFEFF'), []);
  assert.deepEqual(parseWindowsProcesses(null), []);
  assert.deepEqual(parseWindowsProcesses(undefined), []);
  assert.deepEqual(parseWindowsProcesses('[]'), []);
  assert.deepEqual(parseWindowsProcesses('{not json'), []);
  assert.deepEqual(parseWindowsProcesses('"just a string"'), []);
  assert.deepEqual(parseWindowsProcesses([{ ProcessName: 'no-pid', CPU: 1 }]), []);
});

test('parseTasklist: table output with footer junk and spaced image names', () => {
  const text = [
    '',
    'Image Name                     PID Session Name        Session#    Mem Usage',
    '========================= ======== ================ =========== ============',
    'System Idle Process              0 Services                   0          8 K',
    'System                           4 Services                   0      1,436 K',
    'Registry                       120 Services                   0     24,576 K',
    'Memory Compression             432 Services                   0    128,512 K',
    'chrome.exe                   12345 Console                    1    234,567 K',
    'node.exe                      8800 Console                    1     98,304 K',
    'INFO: No tasks are running which match the specified criteria.',
    '',
  ].join('\r\n');
  const list = parseTasklist(text);
  assert.equal(list.length, 6);

  assert.deepEqual(list[0], {
    pid: 0,
    ppid: null,
    user: null,
    name: 'System Idle Process',
    command: 'System Idle Process',
    cpuPct: null,
    memPct: null,
    rssBytes: 8 * 1024,
    elapsed: null,
  });
  assert.equal(list[1].pid, 4);
  assert.equal(list[1].rssBytes, 1436 * 1024);
  assert.equal(list[3].name, 'Memory Compression');
  assert.equal(list[3].pid, 432);
  assert.equal(list[3].rssBytes, 128512 * 1024);

  const chrome = list[4];
  assert.equal(chrome.pid, 12345);
  assert.equal(chrome.name, 'chrome.exe');
  assert.equal(chrome.command, 'chrome.exe');
  assert.equal(chrome.rssBytes, 234567 * 1024);
  assert.equal(chrome.cpuPct, null);
  assert.equal(chrome.memPct, null);
  assert.equal(list[5].name, 'node.exe');
  assert.equal(list[5].rssBytes, 98304 * 1024);

  assert.deepEqual(parseTasklist(''), []);
  assert.deepEqual(parseTasklist(null), []);
  assert.deepEqual(parseTasklist('\uFEFFImage Name PID Session Name Session# Mem Usage\r\n'), []);
  assert.equal(parseTasklist(Buffer.from(text, 'utf8')).length, 6);
});

test('collector (win32): exact PowerShell invocation, parsing, memPct and top-15 cap', () => {
  const total = 16 * 1024 * 1024 * 1024;
  const rows = [];
  for (let i = 0; i < 20; i += 1) {
    rows.push({
      Id: 1000 + i,
      ProcessName: `proc-${i}`,
      CPU: i === 7 ? null : 500 - i * 13.5,
      WorkingSet64: (i === 0 ? 1 : i) * 64 * 1024 * 1024,
    });
  }
  const exec = makeExec(`\uFEFF${JSON.stringify(rows)}`);
  const collector = createProcessCollector({ platform: 'win32', exec, totalmem: () => total });
  const list = collector.collect();

  assert.equal(exec.calls.length, 1);
  const call = exec.calls[0];
  assert.equal(call.file, 'powershell');
  assert.deepEqual(call.args, ['-NoProfile', '-Command', WINDOWS_COMMAND]);
  // The Get-Process pipeline is exactly the one SPEC §7 names; the encoding
  // switch runs first in the same invocation so non-ASCII process names are
  // sent as UTF-8 instead of the console's OEM code page.
  assert.equal(
    WINDOWS_PIPELINE,
    'Get-Process | Sort-Object CPU -Descending | Select-Object -First 15 Id,ProcessName,CPU,WorkingSet64 | ConvertTo-Json -Compress'
  );
  assert.equal(
    WINDOWS_ENCODING_PREFIX,
    'try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch {}; '
  );
  assert.equal(WINDOWS_COMMAND, WINDOWS_ENCODING_PREFIX + WINDOWS_PIPELINE);
  assert.ok(WINDOWS_COMMAND.endsWith(WINDOWS_PIPELINE));
  assert.equal(call.args[2], `${WINDOWS_ENCODING_PREFIX}${WINDOWS_PIPELINE}`);
  assert.equal(call.options.timeout, 2500);
  assert.equal(call.options.timeout, WINDOWS_TIMEOUT_MS);

  assert.equal(TOP_N, 15);
  assert.equal(list.length, 15);
  // PowerShell already orders by CPU time; the collector keeps that order.
  assert.deepEqual(list.map((p) => p.pid), rows.slice(0, 15).map((r) => r.Id));

  assert.equal(list[0].name, 'proc-0');
  assert.equal(list[0].command, 'proc-0');
  assert.equal(list[0].cpuPct, null);
  assert.equal(list[0].rssBytes, 64 * 1024 * 1024);
  assert.equal(list[0].memPct, 0.39); // 64 MiB of 16 GiB = 0.390625 -> 0.39
  assert.equal(list[0].ppid, null);
  assert.equal(list[0].user, null);
  assert.equal(list[0].elapsed, null);

  assert.equal(list[7].pid, 1007);
  assert.equal(list[7].cpuPct, null);
  assert.ok(Math.abs(list[7].memPct - (7 * 64 * 1024 * 1024 * 100) / total) < 0.01);
});

test('collector (win32): single-object output and missing/zero/failing totalmem', () => {
  const one = { Id: 8800, ProcessName: 'mothlight', CPU: null, WorkingSet64: 104857600 };

  const withTotal = createProcessCollector({
    platform: 'win32',
    exec: makeExec(JSON.stringify(one)),
    totalmem: () => 4 * 1024 * 1024 * 1024,
  }).collect();
  assert.equal(withTotal.length, 1);
  assert.equal(withTotal[0].pid, 8800);
  assert.equal(withTotal[0].memPct, 2.44); // 100 MiB of 4 GiB = 2.44140625

  const numericTotal = createProcessCollector({
    platform: 'win32',
    exec: makeExec(JSON.stringify(one)),
    totalmem: 1024 * 1024 * 1024,
  }).collect();
  assert.equal(numericTotal[0].memPct, 9.77); // 100 MiB of 1 GiB = 9.765625

  const zeroTotal = createProcessCollector({
    platform: 'win32',
    exec: makeExec(JSON.stringify(one)),
    totalmem: () => 0,
  }).collect();
  assert.equal(zeroTotal.length, 1);
  assert.equal(zeroTotal[0].memPct, null);

  const brokenTotal = createProcessCollector({
    platform: 'win32',
    exec: makeExec(JSON.stringify(one)),
    totalmem: () => {
      throw new Error('no total memory');
    },
  }).collect();
  assert.equal(brokenTotal.length, 1);
  assert.equal(brokenTotal[0].memPct, null);
});

test('collector (win32): failures and unreadable output yield []', () => {
  assert.deepEqual(
    createProcessCollector({ platform: 'win32', exec: makeExec(new Error('timeout')), totalmem: () => 1024 }).collect(),
    []
  );
  assert.deepEqual(
    createProcessCollector({ platform: 'win32', exec: makeExec(''), totalmem: () => 1024 }).collect(),
    []
  );
  assert.deepEqual(
    createProcessCollector({ platform: 'win32', exec: makeExec('not json at all'), totalmem: () => 1024 }).collect(),
    []
  );
  assert.deepEqual(
    createProcessCollector({ platform: 'win32', exec: makeExec(null), totalmem: () => 1024 }).collect(),
    []
  );
});

test('parseTasklist: space-grouped and no-break-space memory units', () => {
  const text = [
    'Image Name                     PID Session Name        Session#    Mem Usage',
    '========================= ======== ================ =========== ============',
    'firefox.exe                  4242 Console                    1       12 345 K',
    'explorer.exe                  900 Console                    1   24\u00A0576 K',
    'teams.exe                    5150 Console                    1    8\u202F192 K',
    'notepad.exe                   777 Console                    1        4 K',
    'junk line without memory',
    'Image Name                     PID Session Name        Session#    Mem Usage',
  ].join('\n');
  const list = parseTasklist(text);
  assert.deepEqual(list.map((p) => p.name), ['firefox.exe', 'explorer.exe', 'teams.exe', 'notepad.exe']);
  assert.deepEqual(list.map((p) => p.pid), [4242, 900, 5150, 777]);
  assert.deepEqual(list.map((p) => p.rssBytes), [12345 * 1024, 24576 * 1024, 8192 * 1024, 4 * 1024]);
  // Session names with spaces still resolve to the right memory column.
  const spaced = parseTasklist('my app.exe  321  RDP-Tcp#0   2   51 200 K');
  assert.equal(spaced.length, 1);
  assert.equal(spaced[0].name, 'my app.exe');
  assert.equal(spaced[0].rssBytes, 51200 * 1024);
});

test('parseTasklist: image names containing spaces and digits keep their real pid', () => {
  const text = [
    'Image Name                     PID Session Name        Session#    Mem Usage',
    '========================= ======== ================ =========== ============',
    'my 2 app.exe                   55 Console                    1     51,200 K',
    '7zFM.exe                     7788 Console                    1     12,345 K',
    'helper 64 v2.exe              901 RDP-Tcp#0                 2      4,096 K',
    'Memory Compression             432 Services                   0    128,512 K',
    'pack 3 tool 9.exe             1234 Services                   0        N/A',
  ].join('\r\n');
  const list = parseTasklist(text);
  assert.deepEqual(list.map((p) => [p.pid, p.name, p.rssBytes]), [
    [55, 'my 2 app.exe', 51200 * 1024],
    [7788, '7zFM.exe', 12345 * 1024],
    [901, 'helper 64 v2.exe', 4096 * 1024],
    [432, 'Memory Compression', 128512 * 1024],
    [1234, 'pack 3 tool 9.exe', 0],
  ]);
  // The existing single-space fixture stays intact.
  const spaced = parseTasklist('my app.exe  321  RDP-Tcp#0   2   51 200 K');
  assert.deepEqual(spaced.map((p) => [p.pid, p.name, p.rssBytes]), [[321, 'my app.exe', 51200 * 1024]]);
});

test('parseTasklist: dot and apostrophe grouping, Cyrillic unit and N/A memory', () => {
  const text = [
    'Image Name                     PID Session Name        Session#    Mem Usage',
    '========================= ======== ================ =========== ============',
    'Secure System                   88 Services                   0     40.536 K',
    "swiss.exe                     7001 Console                    1     40'536 K",
    'quebec.exe                    7002 Console                    1     12\u2019345 K',
    'russian.exe                   7003 Console                    1     7\u00A0891 \u041A',
    'big.exe                       7004 Console                    1     1.234.567 K',
    'capped.exe                    7005 Console                    1    12 345 \u041A\u0411',
    'System Idle Process              0 Services                   0          8 K',
  ].join('\r\n');
  const list = parseTasklist(text);
  assert.deepEqual(list.map((p) => [p.pid, p.name]), [
    [88, 'Secure System'],
    [7001, 'swiss.exe'],
    [7002, 'quebec.exe'],
    [7003, 'russian.exe'],
    [7004, 'big.exe'],
    [7005, 'capped.exe'],
    [0, 'System Idle Process'],
  ]);
  assert.deepEqual(list.map((p) => p.rssBytes), [
    40536 * 1024,
    40536 * 1024,
    12345 * 1024,
    7891 * 1024,
    1234567 * 1024,
    12345 * 1024,
    8 * 1024,
  ]);
  assert.equal(list[0].command, 'Secure System');
  assert.equal(list[0].cpuPct, null);
  assert.equal(list[0].memPct, null);
  assert.equal(list[0].ppid, null);
  assert.equal(list[0].user, null);
  assert.equal(list[0].elapsed, null);

  const na = parseTasklist('scvhost.exe  1444  Services  0  N/A\napp.exe 55 Console 1 N/A K');
  assert.deepEqual(na.map((p) => [p.pid, p.name, p.rssBytes]), [
    [1444, 'scvhost.exe', 0],
    [55, 'app.exe', 0],
  ]);
  // Rows without a readable memory column are skipped, not guessed.
  assert.deepEqual(parseTasklist('app.exe 55 Console 1 ??? K'), []);
});

function tasklistFixture(rows) {
  const lines = [
    'Image Name                     PID Session Name        Session#    Mem Usage',
    '========================= ======== ================ =========== ============',
  ];
  for (const [name, pid, kib] of rows) {
    lines.push(`${name.padEnd(26)} ${String(pid).padStart(6)} Console                    1 ${kib.toLocaleString('en-US').padStart(12)} K`);
  }
  return lines.join('\r\n');
}

test('collector (win32): PowerShell failure falls back to tasklist, memory order, top 15', () => {
  const total = 8 * 1024 * 1024 * 1024;
  const rows = [];
  for (let i = 0; i < 20; i += 1) {
    // Deliberately not sorted: sizes rise with i except for a peak at i=3.
    rows.push([`app-${i}.exe`, 3000 + i, i === 3 ? 900000 : (i + 1) * 4096]);
  }
  const tasklist = tasklistFixture(rows);
  const exec = makeExec((file) => {
    if (file === 'powershell') throw new Error('powershell blocked');
    if (file === 'tasklist') return tasklist;
    throw new Error(`unexpected ${file}`);
  });
  const collector = createProcessCollector({ platform: 'win32', exec, totalmem: () => total });
  const list = collector.collect();

  assert.equal(exec.calls.length, 2);
  assert.equal(exec.calls[0].file, 'powershell');
  assert.equal(exec.calls[1].file, 'tasklist');
  assert.deepEqual(exec.calls[1].args, ['/NH']);
  assert.deepEqual(TASKLIST_ARGS, ['/NH']);
  assert.equal(exec.calls[1].options.timeout, TASKLIST_TIMEOUT_MS);
  assert.ok(TASKLIST_TIMEOUT_MS > 0 && TASKLIST_TIMEOUT_MS <= WINDOWS_TIMEOUT_MS);

  assert.equal(list.length, 15);
  for (let i = 1; i < list.length; i += 1) {
    assert.ok(list[i - 1].rssBytes >= list[i].rssBytes, 'expected rssBytes descending');
  }
  assert.equal(list[0].pid, 3003);
  assert.equal(list[0].name, 'app-3.exe');
  assert.equal(list[0].command, 'app-3.exe');
  assert.equal(list[0].rssBytes, 900000 * 1024);
  assert.equal(list[0].cpuPct, null);
  assert.equal(list[0].ppid, null);
  assert.equal(list[0].user, null);
  assert.equal(list[0].elapsed, null);
  assert.equal(list[0].memPct, Math.round((900000 / 1024 / 8 / 1024) * 100 * 100) / 100);

  assert.equal(list[1].pid, 3019);
  assert.equal(list[1].rssBytes, 20 * 4096 * 1024);
  assert.equal(list[14].pid, 3006); // 7 * 4096 KiB is the 15th largest
  const pids = new Set(list.map((p) => p.pid));
  assert.ok(!pids.has(3000), 'smallest row falls outside the top 15');
  assert.ok(!pids.has(3005), '6 * 4096 KiB is the 16th largest');
  assert.ok(pids.has(3004) === false, '5 * 4096 KiB is the 17th largest');
  assert.ok(pids.has(3006));
});

test('collector (win32): empty or unreadable PowerShell output also falls back to tasklist', () => {
  const tasklist = tasklistFixture([['node.exe', 8800, 102400], ['System', 4, 1436]]);
  for (const psOut of ['', '   ', 'not json at all', '[]']) {
    const exec = makeExec((file) => {
      if (file === 'powershell') return psOut;
      if (file === 'tasklist') return tasklist;
      throw new Error(`unexpected ${file}`);
    });
    const list = createProcessCollector({ platform: 'win32', exec, totalmem: () => 0 }).collect();
    assert.equal(exec.calls.length, 2, `expected tasklist attempt after ${JSON.stringify(psOut)}`);
    assert.deepEqual(list.map((p) => p.name), ['node.exe', 'System']);
    assert.equal(list[0].rssBytes, 102400 * 1024);
    assert.equal(list[0].cpuPct, null);
    assert.equal(list[0].memPct, null);
  }
});

test('collector (win32): PowerShell success never calls tasklist; both failing yields []', () => {
  const okExec = makeExec((file) => {
    if (file === 'powershell') return JSON.stringify([{ Id: 5, ProcessName: 'ok', CPU: 1, WorkingSet64: 4096 }]);
    throw new Error(`unexpected ${file}`);
  });
  const okList = createProcessCollector({ platform: 'win32', exec: okExec }).collect();
  assert.equal(okExec.calls.length, 1);
  assert.equal(okList[0].name, 'ok');

  const bothFail = makeExec((file) => {
    if (file === 'powershell') throw new Error('timeout');
    if (file === 'tasklist') throw new Error('tasklist missing');
    throw new Error(`unexpected ${file}`);
  });
  assert.deepEqual(createProcessCollector({ platform: 'win32', exec: bothFail }).collect(), []);
  assert.equal(bothFail.calls.length, 2);

  const junkTasklist = makeExec((file) => {
    if (file === 'powershell') return '';
    if (file === 'tasklist') return 'INFO: No tasks are running which match the specified criteria.\r\n';
    throw new Error(`unexpected ${file}`);
  });
  assert.deepEqual(createProcessCollector({ platform: 'win32', exec: junkTasklist }).collect(), []);
  assert.equal(junkTasklist.calls.length, 2);
});

test('collector (linux): exact ps invocation, cpuPct descending sort, top 15', () => {
  const cpus = [0.1, 42.7, 12.5, 95.1, 0, 3.3, 7.8, 55.5, 1.1, 88.8, 22.2, 66.6, 0.4, 33.3, 77.7, 5.5, 99.9, 2.2, 61.4, 18.6];
  const rows = cpus.map((cpu, i) => psRow({
    pid: 2000 + i,
    ppid: 1,
    user: i % 2 === 0 ? 'root' : 'k1yr5',
    cpu,
    mem: 1 + i * 0.25,
    rss: 1024 * (i + 1),
    etime: `${String(i).padStart(2, '0')}:${String((i * 7) % 60).padStart(2, '0')}`,
    command: `/usr/bin/worker-${i} --index ${i} --long-flag=value${i}`,
  }));
  const psText = [PS_HEADER, ...rows].join('\n');

  const exec = makeExec(psText);
  const collector = createProcessCollector({ platform: 'linux', exec });
  const list = collector.collect();

  assert.equal(exec.calls.length, 1);
  const call = exec.calls[0];
  assert.equal(call.file, 'ps');
  assert.deepEqual(call.args, ['-eo', 'pid,ppid,user,pcpu,pmem,rss,etime,args', '-r']);
  assert.deepEqual(call.args, UNIX_ARGS);
  assert.equal(call.options.timeout, 2000);
  assert.equal(call.options.timeout, UNIX_TIMEOUT_MS);

  assert.equal(list.length, 15);
  const sortedCpus = cpus.slice().sort((a, b) => b - a);
  assert.deepEqual(list.map((p) => p.cpuPct), sortedCpus.slice(0, 15));
  assert.equal(list[0].pid, 2016); // 99.9 %
  assert.equal(list[0].name, 'worker-16');
  assert.equal(list[0].command, '/usr/bin/worker-16 --index 16 --long-flag=value16');
  assert.equal(list[0].rssBytes, 1024 * 17 * 1024);
  assert.equal(list[1].pid, 2003); // 95.1 %
  assert.equal(list[14].pid, 2005); // 3.3 % takes the last slot (20 rows total)

  for (let i = 1; i < list.length; i += 1) {
    assert.ok(list[i - 1].cpuPct >= list[i].cpuPct, 'expected cpuPct descending');
  }
  const pids = new Set(list.map((p) => p.pid));
  assert.ok(pids.has(2004) === false, '0 % row is cut');
  assert.ok(pids.has(2000) === false, '0.1 % row is cut');
  assert.ok(pids.has(2008) === false, '1.1 % row is cut');
  assert.ok(pids.has(2017) === false, '2.2 % row is cut');
  assert.ok(pids.has(2012) === false, '0.4 % row is cut');
  assert.ok(pids.has(2019) === true, '18.6 % row stays inside the top 15');
});

test('collector (darwin and unknown unix): use the same ps invocation and sort', () => {
  const text = [
    PS_HEADER,
    psRow({ pid: 10, cpu: 1.0, command: '/usr/sbin/syslogd' }),
    psRow({ pid: 11, cpu: 24.5, command: '/Applications/App.app/Contents/MacOS/App --flag' }),
    psRow({ pid: 12, cpu: 8.0, command: 'node /srv/app/server.js' }),
  ].join('\n');

  for (const platform of ['darwin', 'freebsd']) {
    const exec = makeExec(text);
    const list = createProcessCollector({ platform, exec }).collect();
    assert.equal(exec.calls[0].file, 'ps');
    assert.deepEqual(exec.calls[0].args, UNIX_ARGS);
    assert.equal(exec.calls[0].options.timeout, 2000);
    assert.deepEqual(list.map((p) => p.pid), [11, 12, 10]);
    assert.equal(list[0].name, 'App');
    assert.equal(list[1].name, 'node');
  }
});

test('collector (linux): failures yield [], and a later successful call recovers', () => {
  const throwing = makeExec(new Error('ps not found'));
  assert.deepEqual(createProcessCollector({ platform: 'linux', exec: throwing }).collect(), []);
  assert.deepEqual(createProcessCollector({ platform: 'linux', exec: makeExec('') }).collect(), []);
  assert.deepEqual(createProcessCollector({ platform: 'linux', exec: makeExec('garbage output') }).collect(), []);
  assert.deepEqual(createProcessCollector({ platform: 'linux', exec: makeExec(null) }).collect(), []);

  const flaky = makeExec((file, args, options, n) => {
    if (n === 1) {
      const timeout = new Error('timed out');
      timeout.code = 'ETIMEDOUT';
      throw timeout;
    }
    return [PS_HEADER, psRow({ pid: 42, cpu: 5.5, command: '/usr/bin/node app.js' })].join('\n');
  });
  const collector = createProcessCollector({ platform: 'linux', exec: flaky });
  assert.deepEqual(collector.collect(), []);
  const list = collector.collect();
  assert.equal(flaky.calls.length, 2);
  assert.equal(list.length, 1);
  assert.equal(list[0].pid, 42);
  assert.equal(list[0].name, 'node');
  assert.equal(list[0].cpuPct, 5.5);
});

test('collector (win32): derived memPct is clamped to 0..100 even when rss exceeds totalmem', () => {
  const rows = [
    { Id: 1, ProcessName: 'tiny', CPU: 1, WorkingSet64: 0 },
    { Id: 2, ProcessName: 'half', CPU: 2, WorkingSet64: 512 * 1024 * 1024 },
    { Id: 3, ProcessName: 'huge', CPU: 3, WorkingSet64: 4 * 1024 * 1024 * 1024 },
  ];
  const list = createProcessCollector({
    platform: 'win32',
    exec: makeExec(JSON.stringify(rows)),
    totalmem: () => 1024 * 1024 * 1024, // 1 GiB total, 'huge' reports 4 GiB
  }).collect();
  assert.deepEqual(list.map((p) => p.pid), [1, 2, 3]);
  assert.equal(list[0].memPct, 0);
  assert.equal(list[1].memPct, 50);
  assert.equal(list[2].memPct, 100);
  for (const p of list) assert.ok(p.memPct >= 0 && p.memPct <= 100);

  const tinyTotal = createProcessCollector({
    platform: 'win32',
    exec: makeExec(JSON.stringify({ Id: 9, ProcessName: 'p', CPU: null, WorkingSet64: 4096 })),
    totalmem: 1024,
  }).collect();
  assert.equal(tinyTotal[0].memPct, 100);
});

test('collector: non-object opts, null totalmem and non-numeric totalmem do not throw', () => {
  const text = [PS_HEADER, psRow({ pid: 7, cpu: 1, command: '/bin/sh' })].join('\n');
  for (const totalmem of [null, 'not-a-number', NaN]) {
    const list = createProcessCollector({ platform: 'linux', exec: makeExec(text), totalmem }).collect();
    assert.equal(list.length, 1);
    assert.equal(list[0].pid, 7);
  }
  const one = JSON.stringify({ Id: 3, ProcessName: 'p', CPU: null, WorkingSet64: 2048 });
  for (const totalmem of [null, 'not-a-number', NaN]) {
    const list = createProcessCollector({ platform: 'win32', exec: makeExec(one), totalmem }).collect();
    assert.equal(list.length, 1);
    assert.equal(list[0].memPct, null);
  }
  assert.equal(typeof createProcessCollector(null).collect, 'function');
  assert.equal(typeof createProcessCollector('nope').collect, 'function');
});

test('collector: each collect() call returns a fresh array', () => {
  const text = [PS_HEADER, psRow({ pid: 7, cpu: 1, command: '/bin/sh' })].join('\n');
  const exec = makeExec(text);
  const collector = createProcessCollector({ platform: 'linux', exec });
  const first = collector.collect();
  first.push({ pid: 999 });
  first[0].name = 'mutated';
  const second = collector.collect();
  assert.equal(second.length, 1);
  assert.equal(second[0].name, 'sh');
  assert.equal(exec.calls.length, 2);
});

test('collector (win32): keeps PowerShell order even when RSS disagrees, and caps at 15', () => {
  const rows = [
    { Id: 11, ProcessName: 'cpu-heavy', CPU: 900.5, WorkingSet64: 10 * 1024 * 1024 },
    { Id: 12, ProcessName: 'mem-heavy', CPU: 12, WorkingSet64: 900 * 1024 * 1024 },
    { Id: 13, ProcessName: 'idle', CPU: null, WorkingSet64: 0 },
  ];
  for (let i = 0; i < 20; i += 1) {
    rows.push({ Id: 100 + i, ProcessName: `extra-${i}`, CPU: 1, WorkingSet64: (i + 1) * 1024 * 1024 });
  }
  const exec = makeExec(JSON.stringify(rows));
  const list = createProcessCollector({
    platform: 'win32',
    exec,
    totalmem: 2 * 1024 * 1024 * 1024,
  }).collect();

  assert.equal(exec.calls.length, 1);
  assert.equal(exec.calls[0].file, 'powershell');
  assert.equal(exec.calls[0].options.encoding, 'utf8');
  assert.equal(exec.calls[0].options.windowsHide, true);
  assert.equal(list.length, 15);
  assert.deepEqual(list.slice(0, 3).map((p) => [p.pid, p.name]), [
    [11, 'cpu-heavy'],
    [12, 'mem-heavy'],
    [13, 'idle'],
  ]);
  assert.equal(list[0].cpuPct, null);
  assert.equal(list[0].rssBytes, 10 * 1024 * 1024);
  assert.equal(list[0].memPct, 0.49); // 10 MiB of 2 GiB = 0.48828125
  assert.equal(list[1].rssBytes, 900 * 1024 * 1024);
  assert.equal(list[1].memPct, 43.95); // 900 MiB of 2 GiB = 43.9453125
  assert.equal(list[2].rssBytes, 0);
  assert.equal(list[2].memPct, 0);
  assert.deepEqual(list.slice(3).map((p) => p.pid), [100, 101, 102, 103, 104, 105, 106, 107, 108, 109, 110, 111]);
});

test('collector (linux): exec options pin utf8 output, no stdin and hidden window', () => {
  const text = [PS_HEADER, psRow({ pid: 9, cpu: 1, command: '/bin/sh' })].join('\n');
  const exec = makeExec(text);
  createProcessCollector({ platform: 'linux', exec }).collect();
  const call = exec.calls[0];
  assert.equal(call.options.encoding, 'utf8');
  assert.equal(call.options.windowsHide, true);
  assert.deepEqual(call.options.stdio, ['ignore', 'pipe', 'ignore']);
  assert.ok(call.options.maxBuffer >= 1024 * 1024);
});

test('parsePs: wrapped continuation lines that begin with numbers are not misread as rows', () => {
  const text = [
    PS_HEADER,
    '  500     1 app       1.5  0.5  10240       00:42 /usr/bin/node /srv/app/server.js --endpoint',
    ' 8080 2 4 1 0.5 2048 00:10 --retry 3',
    '  501     1 app       0.1  0.2   4096       00:01 /bin/sh -c sleep 10',
    ' 7000 9 2 3 1 1 1',
  ].join('\n');
  const list = parsePs(text);
  assert.equal(list.length, 2);
  assert.equal(list[0].pid, 500);
  assert.equal(
    list[0].command,
    '/usr/bin/node /srv/app/server.js --endpoint 8080 2 4 1 0.5 2048 00:10 --retry 3'
  );
  assert.equal(list[0].name, 'node');
  assert.equal(list[1].pid, 501);
  assert.equal(list[1].command, '/bin/sh -c sleep 10 7000 9 2 3 1 1 1');
  assert.equal(list[1].name, 'sh');
});

test('parsePs: ps table with a widened PID column keeps every aligned row', () => {
  const text = [
    '  PID  PPID USER     %CPU %MEM    RSS     ELAPSED COMMAND',
    '     1     0 root      0.0  0.1  16804       12-03:44:10 /sbin/init',
    '123456  2201 k1yr5    99.5  3.3 135168          10:07 node /srv/app/server.js',
    ' 3000 2 4 1 0.5 2048 00:10 --retry 3',
    '  2201  1900 k1yr5    42.7  3.3 135168          10:07 node /srv/app/server.js --flag',
    '    99  2201 k1yr5     1.0  0.1   1024          00:05 sleep 1',
  ].join('\n');
  const list = parsePs(text);
  assert.deepEqual(list.map((p) => p.pid), [1, 123456, 2201, 99]);
  assert.equal(
    list[1].command,
    'node /srv/app/server.js 3000 2 4 1 0.5 2048 00:10 --retry 3'
  );
  assert.equal(list[1].name, 'node');
  assert.equal(list[2].command, 'node /srv/app/server.js --flag');
  assert.equal(list[3].command, 'sleep 1');
  assert.equal(list[3].name, 'sleep');
});

test('parsePs: rows with equal PID/PPID column edges are all kept regardless of value widths', () => {
  const rows = [
    psRow({ pid: 7, ppid: 1, user: 'root', cpu: 0, mem: 0.1, rss: 1024, etime: '00:01', command: '/sbin/init' }),
    psRow({ pid: 123456, ppid: 999, user: 'systemd-network', cpu: 12.5, mem: 1.5, rss: 2048, etime: '12-03:44:10', command: '/usr/lib/systemd/systemd-networkd' }),
    psRow({ pid: 65535, ppid: 0, user: 'a', cpu: 3, mem: 0, rss: 0, etime: '00:00', command: '[ksoftirqd/0]' }),
  ];
  const list = parsePs([PS_HEADER, ...rows].join('\n'));
  assert.deepEqual(list.map((p) => p.pid), [7, 123456, 65535]);
  assert.equal(list[1].name, 'systemd-networkd');
  assert.equal(list[2].name, 'ksoftirqd/0');
});

test('parseWindowsProcesses: stray text around a JSON document is tolerated', () => {
  const rows = [
    { Id: 2201, ProcessName: 'node', CPU: 412.53, WorkingSet64: 268435456 },
    { Id: 4, ProcessName: 'System', CPU: null, WorkingSet64: 123456 },
  ];
  const noisy = `WARNING: something harmless\r\n${JSON.stringify(rows)}\r\n#< CLIXML trailer`;
  const list = parseWindowsProcesses(noisy);
  assert.equal(list.length, 2);
  assert.equal(list[0].pid, 2201);
  assert.equal(list[0].name, 'node');
  assert.equal(list[0].cpuPct, null);
  assert.equal(list[0].rssBytes, 268435456);
  assert.equal(list[1].pid, 4);

  const single = parseWindowsProcesses(`banner text\n${JSON.stringify(rows[0])}\n`);
  assert.equal(single.length, 1);
  assert.equal(single[0].pid, 2201);

  // Truncated or structurally broken documents still yield [].
  assert.deepEqual(parseWindowsProcesses(`noise ${JSON.stringify(rows).slice(0, -3)}`), []);
  assert.deepEqual(parseWindowsProcesses('noise [{bad json}] tail'), []);
  assert.deepEqual(parseWindowsProcesses('noise ] } [ {'), []);
});

test('collector (win32): noisy PowerShell output still yields rows without tasklist', () => {
  const payload = `\uFEFFWARNING: harmless\r\n${JSON.stringify([{ Id: 77, ProcessName: 'app', CPU: 3, WorkingSet64: 2048 }])}\r\n`;
  const exec = makeExec(payload);
  const list = createProcessCollector({ platform: 'win32', exec, totalmem: () => 0 }).collect();
  assert.equal(exec.calls.length, 1);
  assert.equal(exec.calls[0].file, 'powershell');
  assert.equal(list.length, 1);
  assert.equal(list[0].pid, 77);
  assert.equal(list[0].name, 'app');
});

test('processNameFromCommand: quoted first token with spaces resolves to its basename', () => {
  assert.equal(processNameFromCommand('"/opt/My App/bin/app" --flag value'), 'app');
  assert.equal(processNameFromCommand("'/usr/local/Big Tools/run.sh' -x"), 'run.sh');
  assert.equal(processNameFromCommand('"/Applications/Visual Studio Code.app/Contents/MacOS/Electron"'), 'Electron');
  assert.equal(processNameFromCommand('"/opt/My App/bin/app"'), 'app');
  // Unbalanced or empty quotes fall back to whitespace tokenisation.
  assert.equal(processNameFromCommand('"/opt/My App/bin/app --flag'), 'My');
  assert.equal(processNameFromCommand('"" --flag'), '""');
  // Non-quoted and bracketed forms are unchanged.
  assert.equal(processNameFromCommand('/usr/bin/node --title="my app"'), 'node');
  assert.equal(processNameFromCommand('[kworker/0:1-events]'), 'kworker/0:1-events');
});

test('parsePs: quoted commands keep their full args and quoted name', () => {
  const text = [
    PS_HEADER,
    '  700     1 app      12.0  1.0  16384       00:30 "/opt/My App/bin/engine" --serve --name "night watch"',
    '  701     1 app       0.5  0.1   2048       00:01 [kworker/u16:2-events]',
  ].join('\n');
  const list = parsePs(text);
  assert.equal(list.length, 2);
  assert.equal(list[0].name, 'engine');
  assert.equal(list[0].command, '"/opt/My App/bin/engine" --serve --name "night watch"');
  assert.equal(list[1].name, 'kworker/u16:2-events');
});

test('parsePs: very long command lines are kept whole, not truncated', () => {
  const longArgs = Array.from({ length: 400 }, (_, i) => `--flag-${i}=${'x'.repeat(20)}`).join(' ');
  const command = `/usr/bin/node /srv/app/server.js ${longArgs}`;
  const text = [PS_HEADER, psRow({ pid: 4242, cpu: 55.5, mem: 4.2, rss: 65536, etime: '3-04:05:06', command })].join('\n');
  const list = parsePs(text);
  assert.equal(list.length, 1);
  assert.equal(list[0].command, command);
  assert.ok(list[0].command.length > 9000);
  assert.equal(list[0].name, 'node');
  assert.equal(list[0].elapsed, '3-04:05:06');
});

test('parseWindowsProcesses: brackets and braces in surrounding noise and inside strings', () => {
  const rows = [
    { Id: 501, ProcessName: 'svc[0]{a}', CPU: 12.25, WorkingSet64: 8192 },
    { Id: 502, ProcessName: 'plain', CPU: null, WorkingSet64: 4096 },
  ];
  const cases = [
    `[WARN] using cached profile\n${JSON.stringify(rows)}`,
    `[WARN] (cached)\r\n${JSON.stringify(rows)}\r\n[done]`,
    `WARNING: profile path is C:\\Users\\[odd]\\AppData\r\n${JSON.stringify(rows)}`,
    `prefix } ] junk ${JSON.stringify(rows)} suffix { [`,
    `\u001B[33mWARN\u001B[0m something\n${JSON.stringify(rows)}\n\u001B[0m`,
    `[WARN] ${JSON.stringify(rows)}`,
  ];
  for (const raw of cases) {
    const list = parseWindowsProcesses(raw);
    assert.deepEqual(list.map((p) => [p.pid, p.name, p.rssBytes]), [
      [501, 'svc[0]{a}', 8192],
      [502, 'plain', 4096],
    ], `failed for ${JSON.stringify(raw.slice(0, 60))}`);
  }

  // Single object between bracket noise (PowerShell's one-row shape).
  const single = parseWindowsProcesses(`[notice] ${JSON.stringify(rows[0])} [end]`);
  assert.equal(single.length, 1);
  assert.equal(single[0].pid, 501);
  assert.equal(single[0].name, 'svc[0]{a}');

  // ANSI escapes directly wrapping the document still parse.
  const wrapped = parseWindowsProcesses(`\u001B[32m${JSON.stringify(rows)}\u001B[0m`);
  assert.equal(wrapped.length, 2);
});

test('parseWindowsProcesses: unbalanced bracket noise before a complete document does not hide it', () => {
  // A stray unmatched opener in front of the payload: the balanced object wins.
  const docs = [
    { Id: 9, ProcessName: 'solo', CPU: null, WorkingSet64: 1024 },
    [{ Id: 10, ProcessName: 'pair', CPU: 1, WorkingSet64: 2048 }, { Id: 11, ProcessName: 'two', CPU: 2, WorkingSet64: 4096 }],
  ];
  const closedPair = parseWindowsProcesses(`noise [unclosed\n${JSON.stringify(docs[0])}`);
  assert.equal(closedPair.length, 1);
  assert.equal(closedPair[0].pid, 9);
  // An unbalanced opener swallows nothing: the scan stops at it (truncated output yields []).
  assert.deepEqual(parseWindowsProcesses(`noise ${JSON.stringify(docs[1]).slice(0, -3)}`), []);
  assert.deepEqual(parseWindowsProcesses(`[${JSON.stringify(docs[1])}`), []);
  assert.deepEqual(parseWindowsProcesses('[{bad}]'), []);
  assert.deepEqual(parseWindowsProcesses('[WARN]'), []);
  assert.deepEqual(parseWindowsProcesses('{unclosed'), []);
});

test('parseWindowsProcesses: non-process JSON in surrounding noise does not hide the listing', () => {
  const rows = [
    { Id: 601, ProcessName: 'node', CPU: 12.5, WorkingSet64: 4096 },
    { Id: 602, ProcessName: 'redis', CPU: 4, WorkingSet64: 2048 },
  ];
  const both = JSON.stringify(rows);
  const cases = [
    [`WARNING: profile {"level":"warn","scope":"config"}\r\n${both}`, [601, 602]],
    [`[]\n${JSON.stringify(rows[0])}`, [601]],
    [`{"code":0,"messages":["ready",{"ok":true}]} ${JSON.stringify(rows[1])}`, [602]],
    [`\uFEFF[1,2,3] {"warning":"cache {cold}"} ${both}`, [601, 602]],
    [`{"note":"[not a bracket] {nor this}"}\r\n${both}\r\n{"trailer":true}`, [601, 602]],
  ];
  for (const [raw, pids] of cases) {
    const list = parseWindowsProcesses(raw);
    assert.deepEqual(list.map((p) => p.pid), pids, `failed for ${JSON.stringify(raw.slice(0, 70))}`);
    assert.ok(list.every((p) => p.cpuPct === null));
  }

  // A truncated listing stays rejected even when a valid non-process object precedes it.
  assert.deepEqual(parseWindowsProcesses(`{"note":"start"} ${both.slice(0, -3)}`), []);
  assert.deepEqual(parseWindowsProcesses(`[] [${JSON.stringify(rows[0])}`), []);
  assert.deepEqual(parseWindowsProcesses('{"note":"only noise"}'), []);
});

test('collector (win32): PowerShell output with a JSON log line before the listing still yields rows', () => {
  const payload = `\uFEFF{"level":"warn","msg":"profile fallback"}\r\n${JSON.stringify([
    { Id: 701, ProcessName: 'worker', CPU: 9, WorkingSet64: 8192 },
  ])}\r\n`;
  const exec = makeExec(payload);
  const list = createProcessCollector({ platform: 'win32', exec, totalmem: () => 0 }).collect();
  assert.equal(exec.calls.length, 1);
  assert.equal(exec.calls[0].file, 'powershell');
  assert.deepEqual(list.map((p) => [p.pid, p.name, p.rssBytes]), [[701, 'worker', 8192]]);
});

test('parseWindowsProcesses: bracket noise is scanned once, not rescanned per opener', () => {
  // Regression: every unmatched "[" used to rescan the rest of the payload, so
  // a modest banner of stray openers blocked the process collector for seconds.
  const payloads = [
    '[a'.repeat(50000),
    '[x'.repeat(50000) + ']'.repeat(49999),
    '{'.repeat(25000) + '["a"',
  ];
  for (const raw of payloads) {
    const started = process.hrtime.bigint();
    const list = parseWindowsProcesses(raw);
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    assert.deepEqual(list, [], `unexpected rows for payload of ${raw.length} chars`);
    assert.ok(ms < 1500, `payload of ${raw.length} chars took ${ms.toFixed(0)} ms`);
  }
  // The balanced document behind unmatched opener noise is still recovered.
  const doc = JSON.stringify([{ Id: 21, ProcessName: 'svc', WorkingSet64: 2048 }]);
  const recovered = parseWindowsProcesses(`[a`.repeat(30000) + '\n' + doc);
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].pid, 21);
  assert.equal(recovered[0].rssBytes, 2048);
});

test('parsePs: a header repeated between rows is skipped, not glued to the previous command', () => {
  const text = [
    PS_HEADER,
    '   500     1 app       1.5  0.5  10240       00:42 /usr/bin/node /srv/app/server.js',
    PS_HEADER,
    '   501     1 app       9.9  0.2   4096       00:01 /opt/bin/worker --run',
  ].join('\n');
  const list = parsePs(text);
  assert.equal(list.length, 2);
  assert.equal(list[0].command, '/usr/bin/node /srv/app/server.js');
  assert.equal(list[1].command, '/opt/bin/worker --run');
  assert.equal(list[1].name, 'worker');
});

test('parsePs: BSD-style header and concatenated listings with different column widths', () => {
  const bsdHeader = '  PID  PPID USER     %CPU %MEM    RSS ELAPSED COMMAND';
  const narrow = [
    bsdHeader,
    '  700     1 root      0.2  0.1   1024    00:05 /usr/sbin/cron -f',
    '  701   700 www-data  0.4  0.3   2048    00:06 nginx: worker process',
  ];
  // A second listing starts with a wider PID/PPID column after its own header.
  const wide = [
    '    PID    PPID USER     %CPU %MEM    RSS     ELAPSED COMMAND',
    ' 123456       1 app       3.0  1.0  16384 2-03:04:05 /opt/app/bin/api --serve',
    '   --workers 4',
  ];
  const list = parsePs([...narrow, ...wide, ''].join('\n'));
  assert.equal(list.length, 3);
  assert.deepEqual(list.map((p) => p.pid), [700, 701, 123456]);
  assert.equal(list[2].command, '/opt/app/bin/api --serve --workers 4');
  assert.equal(list[2].name, 'api');
  assert.equal(list[0].command, '/usr/sbin/cron -f');
});

test('parsePsBasic: BusyBox reduced ps columns map rows with null cpuPct and memPct', () => {
  const text = [
    '\uFEFFjunk line before the header is ignored',
    '  PID  PPID USER       RSS     ELAPSED COMMAND',
    '    1     0 root      1680       12:34 /sbin/init splash',
    '  101     2 root         0       9h35 [kworker/0:1-events]',
    ' 1337     1 www-data  9876      2d04 nginx: worker process',
    ' 2048  1900 postgres 331776    03:15:09 /usr/lib/postgresql/16/bin/postgres -D /var/lib/postgresql/16/main',
    '  501     1 app      4096       00:05 /bin/sh -c sleep 10',
    '',
  ].join('\r\n');
  const list = parsePsBasic(text);
  assert.deepEqual(list.map((p) => [p.pid, p.ppid, p.user, p.name]), [
    [1, 0, 'root', 'init'],
    [101, 2, 'root', 'kworker/0:1-events'],
    [1337, 1, 'www-data', 'nginx'],
    [2048, 1900, 'postgres', 'postgres'],
    [501, 1, 'app', 'sh'],
  ]);
  assert.deepEqual(list[0], {
    pid: 1,
    ppid: 0,
    user: 'root',
    name: 'init',
    command: '/sbin/init splash',
    cpuPct: null,
    memPct: null,
    rssBytes: 1680 * 1024,
    elapsed: '12:34',
  });
  assert.ok(list.every((p) => p.cpuPct === null && p.memPct === null));
  assert.equal(list[1].rssBytes, 0);
  assert.equal(list[1].elapsed, '9h35');
  assert.equal(list[1].command, '[kworker/0:1-events]');
  assert.equal(list[2].command, 'nginx: worker process');
  assert.equal(list[2].elapsed, '2d04');
  assert.equal(list[3].rssBytes, 331776 * 1024);
  assert.equal(list[3].elapsed, '03:15:09');
  assert.equal(list[4].command, '/bin/sh -c sleep 10');

  assert.deepEqual(parsePsBasic(''), []);
  assert.deepEqual(parsePsBasic(null), []);
  assert.deepEqual(parsePsBasic('PID PPID USER RSS ELAPSED COMMAND'), []);
  assert.deepEqual(parsePsBasic('not a row\nfoo'), []);
  assert.deepEqual(parsePsBasic(Buffer.from(text, 'utf8')).length, 5);
});

test('parsePsBasic: wrapped continuations and misaligned numeric lines stay part of the previous command', () => {
  const text = [
    'junk before the header is ignored',
    '  PID  PPID USER       RSS     ELAPSED COMMAND',
    '    1     0 root      1680       12:34 /sbin/init splash',
    '  300     1 app       4096       00:05 /usr/bin/node /srv/app/server.js --endpoint',
    // Same PID width as the rows, but the PPID column ends earlier: a wrapped argument, not a process.
    ' 8080 2 4 1 0.5 2048 00:10 --retry 3',
    '                    --max-old-space-size=512',
    '  301     1 app       2048       00:07 /opt/bin/worker --run',
    // A repeated header starts a second listing whose columns are wider.
    '  PID  PPID USER       RSS     ELAPSED COMMAND',
    ' 123456     1 postgres 331776 1-02:03:04 /usr/lib/postgresql/16/bin/postgres -D /var/lib/postgresql/16/main',
    '   9000     1 app      1024 00:01 /usr/bin/redis-server *:6379',
    '      9000     1 app      1024 00:01 --stray flag',
    '',
  ].join('\n');
  const list = parsePsBasic(text);
  assert.deepEqual(list.map((p) => p.pid), [1, 300, 301, 123456, 9000]);
  assert.equal(list[0].command, '/sbin/init splash');
  assert.equal(list[0].name, 'init');
  assert.equal(
    list[1].command,
    '/usr/bin/node /srv/app/server.js --endpoint 8080 2 4 1 0.5 2048 00:10 --retry 3 --max-old-space-size=512'
  );
  assert.equal(list[1].name, 'node');
  assert.equal(list[1].rssBytes, 4096 * 1024);
  assert.equal(list[1].elapsed, '00:05');
  assert.equal(list[2].command, '/opt/bin/worker --run');
  assert.equal(list[2].name, 'worker');
  assert.equal(list[3].name, 'postgres');
  assert.equal(list[3].elapsed, '1-02:03:04');
  assert.equal(list[3].rssBytes, 331776 * 1024);
  assert.equal(list[4].name, 'redis-server');
  assert.equal(list[4].command, '/usr/bin/redis-server *:6379 9000     1 app      1024 00:01 --stray flag');
  assert.ok(list.every((p) => p.cpuPct === null && p.memPct === null));

  // Header-less listings align against their own first row.
  const compact = parsePsBasic('77 1 app 2048 00:05 /opt/app/bin/worker --run\n78  2 app 4096 00:06 1 2 3 /not-a-row');
  assert.deepEqual(compact.map((p) => [p.pid, p.name]), [[77, 'worker']]);
  assert.equal(compact[0].command, '/opt/app/bin/worker --run 78  2 app 4096 00:06 1 2 3 /not-a-row');
});

test('collector (linux): ps without -r is tried when the sort flag is rejected', () => {
  const text = [
    PS_HEADER,
    psRow({ pid: 10, cpu: 1.5, command: '/usr/sbin/cron -f' }),
    psRow({ pid: 11, cpu: 44, command: '/opt/bin/api --serve' }),
    psRow({ pid: 12, cpu: 7.25, command: 'node /srv/app/server.js' }),
  ].join('\n');
  const exec = makeExec((file, args) => {
    if (file !== 'ps') throw new Error(`unexpected ${file}`);
    if (args.includes('-r')) throw new Error('ps: illegal option -- r');
    return text;
  });
  const list = createProcessCollector({ platform: 'linux', exec }).collect();
  assert.equal(exec.calls.length, 2);
  assert.deepEqual(exec.calls[0].args, UNIX_ARGS);
  assert.deepEqual(exec.calls[1].args, UNIX_ARGS_NO_SORT);
  assert.deepEqual(exec.calls[1].args, ['-eo', 'pid,ppid,user,pcpu,pmem,rss,etime,args']);
  for (const call of exec.calls) assert.equal(call.options.timeout, 2000);
  // Without -r the rows are still sorted by cpuPct desc and capped at 15.
  assert.deepEqual(list.map((p) => p.pid), [11, 12, 10]);
  assert.deepEqual(list.map((p) => p.cpuPct), [44, 7.25, 1.5]);
  assert.equal(list[0].name, 'api');
});

function busyboxFixture(count) {
  const lines = ['  PID  PPID USER       RSS     ELAPSED COMMAND'];
  for (let i = 0; i < count; i += 1) {
    const rss = i === 5 ? 900000 : (i + 1) * 4096;
    const user = i % 2 === 0 ? 'root' : 'k1yr5';
    lines.push(
      `${String(2000 + i).padStart(5)}     1 ${user.padEnd(8)} ${String(rss).padStart(7)}      9h${String(i).padStart(2, '0')} /usr/bin/worker-${i} --flag ${i}`
    );
  }
  return lines.join('\n');
}

test('collector (linux): BusyBox reduced ps fallback orders by rss, keeps cpuPct null and derives memPct', () => {
  const total = 8 * 1024 * 1024 * 1024;
  const exec = makeExec((file, args) => {
    if (file !== 'ps') throw new Error(`unexpected ${file}`);
    if (args.includes('-eo')) throw new Error('ps: unrecognized option');
    return busyboxFixture(18);
  });
  const collector = createProcessCollector({ platform: 'linux', exec, totalmem: () => total });
  const list = collector.collect();

  assert.equal(exec.calls.length, 3);
  assert.deepEqual(exec.calls[0].args, UNIX_ARGS);
  assert.deepEqual(exec.calls[1].args, UNIX_ARGS_NO_SORT);
  assert.deepEqual(exec.calls[2].args, UNIX_ARGS_BASIC);
  assert.deepEqual(exec.calls[2].args, ['-o', 'pid,ppid,user,rss,etime,args']);
  for (const call of exec.calls) {
    assert.equal(call.file, 'ps');
    assert.equal(call.options.timeout, 2000);
    assert.equal(call.options.encoding, 'utf8');
  }

  assert.equal(list.length, 15);
  assert.equal(list[0].pid, 2005);
  assert.equal(list[0].user, 'k1yr5');
  assert.equal(list[0].name, 'worker-5');
  assert.equal(list[0].command, '/usr/bin/worker-5 --flag 5');
  assert.equal(list[0].rssBytes, 900000 * 1024);
  assert.equal(list[0].cpuPct, null);
  assert.equal(list[0].elapsed, '9h05');
  assert.equal(list[0].memPct, Math.round((900000 / 1024 / 8 / 1024) * 100 * 100) / 100);
  for (let i = 1; i < list.length; i += 1) {
    assert.ok(list[i - 1].rssBytes >= list[i].rssBytes, 'expected rssBytes descending');
  }
  assert.deepEqual(list.map((p) => p.pid), [
    2005, 2017, 2016, 2015, 2014, 2013, 2012, 2011, 2010, 2009, 2008, 2007, 2006, 2004, 2003,
  ]);
  assert.equal(list[1].name, 'worker-17');
  assert.equal(list[1].elapsed, '9h17');
  assert.equal(list[1].memPct, Math.round((18 * 4096 / 1024 / 8 / 1024) * 100 * 100) / 100);
  assert.ok(list.every((p) => p.cpuPct === null));

  // Without a known total memory the rows keep memPct null.
  const noTotal = createProcessCollector({ platform: 'linux', exec, totalmem: () => 0 }).collect();
  assert.equal(noTotal.length, 15);
  assert.equal(noTotal[0].pid, 2005);
  assert.equal(noTotal[0].memPct, null);
});

test('collector (linux): empty or unreadable full-width output falls through to the reduced fallback', () => {
  for (const fullOut of ['', '   ', 'garbage output', null]) {
    const exec = makeExec((file, args) => {
      if (args.includes('-eo')) return fullOut;
      return '  42     1 app  2048  00:05 /usr/bin/app --serve';
    });
    const list = createProcessCollector({ platform: 'linux', exec, totalmem: () => 0 }).collect();
    assert.equal(exec.calls.length, 3, `expected all three tiers after ${JSON.stringify(fullOut)}`);
    assert.equal(list.length, 1);
    assert.equal(list[0].pid, 42);
    assert.equal(list[0].ppid, 1);
    assert.equal(list[0].user, 'app');
    assert.equal(list[0].name, 'app');
    assert.equal(list[0].command, '/usr/bin/app --serve');
    assert.equal(list[0].cpuPct, null);
    assert.equal(list[0].memPct, null);
    assert.equal(list[0].rssBytes, 2048 * 1024);
    assert.equal(list[0].elapsed, '00:05');
  }
});

test('collector (linux): a ps timeout returns [] without trying the fallback invocations', () => {
  const timeout = new Error('ps timed out');
  timeout.code = 'ETIMEDOUT';
  const exec = makeExec(timeout);
  assert.deepEqual(createProcessCollector({ platform: 'linux', exec }).collect(), []);
  assert.equal(exec.calls.length, 1);
  assert.deepEqual(exec.calls[0].args, UNIX_ARGS);

  // Killed or signalled calls are treated the same way.
  const signalled = new Error('killed');
  signalled.signal = 'SIGTERM';
  const exec2 = makeExec(signalled);
  assert.deepEqual(createProcessCollector({ platform: 'darwin', exec: exec2 }).collect(), []);
  assert.equal(exec2.calls.length, 1);
});

test('collector (linux): all four ps invocations failing yields []', () => {
  const exec = makeExec((file, args) => {
    throw new Error(`ps rejected ${args.join(' ')}`);
  });
  assert.deepEqual(createProcessCollector({ platform: 'linux', exec }).collect(), []);
  assert.equal(exec.calls.length, 4);
  assert.deepEqual(exec.calls.map((c) => c.args), [UNIX_ARGS, UNIX_ARGS_NO_SORT, UNIX_ARGS_BASIC, UNIX_ARGS_MIN]);
  assert.deepEqual(UNIX_ARGS_MIN, ['-o', 'pid,ppid,user,args']);
});

test('parsePsMinimal: header, kernel threads, quoted paths, wrapped lines and junk', () => {
  const text = [
    '\uFEFF  PID  PPID USER     COMMAND',
    '    1     0 root     /sbin/init splash',
    '    2     0 root     [kthreadd]',
    ' 1337     1 www-data nginx: worker process',
    ' 2048  1900 postgres /usr/lib/postgresql/16/bin/postgres -D /var/lib/postgresql/16/main',
    ' 2201  1900 k1yr5    "/opt/My App/bin/engine" --serve --name "night watch"',
    '  300     1 app      /usr/bin/node /srv/app/server.js --endpoint',
    ' 8080 2 4 1 0.5 2048 00:10 --retry 3',
    'junk line that is not a process row',
    '',
  ].join('\r\n');
  const list = parsePsMinimal(text);
  assert.deepEqual(list.map((p) => [p.pid, p.ppid, p.user, p.name]), [
    [1, 0, 'root', 'init'],
    [2, 0, 'root', 'kthreadd'],
    [1337, 1, 'www-data', 'nginx'],
    [2048, 1900, 'postgres', 'postgres'],
    [2201, 1900, 'k1yr5', 'engine'],
    [300, 1, 'app', 'node'],
  ]);
  assert.deepEqual(list[0], {
    pid: 1,
    ppid: 0,
    user: 'root',
    name: 'init',
    command: '/sbin/init splash',
    cpuPct: null,
    memPct: null,
    rssBytes: 0,
    elapsed: null,
  });
  assert.equal(list[1].command, '[kthreadd]');
  assert.equal(list[2].command, 'nginx: worker process');
  assert.equal(list[4].command, '"/opt/My App/bin/engine" --serve --name "night watch"');
  // The numeric continuation and the unparseable line belong to pid 300, not to a phantom row.
  assert.equal(
    list[5].command,
    '/usr/bin/node /srv/app/server.js --endpoint 8080 2 4 1 0.5 2048 00:10 --retry 3 junk line that is not a process row'
  );
  assert.ok(list.every((p) => p.cpuPct === null && p.memPct === null && p.rssBytes === 0 && p.elapsed === null));

  // Header-less single-spaced rows stay aligned with each other.
  const compact = parsePsMinimal('77 1 app /opt/app/bin/worker --run\n78 1 app [kworker/0:1-events]');
  assert.deepEqual(compact.map((p) => [p.pid, p.name]), [[77, 'worker'], [78, 'kworker/0:1-events']]);

  assert.deepEqual(parsePsMinimal(''), []);
  assert.deepEqual(parsePsMinimal(null), []);
  assert.deepEqual(parsePsMinimal('  PID  PPID USER     COMMAND'), []);
  assert.deepEqual(parsePsMinimal('not a row\nfoo'), []);
  assert.deepEqual(parsePsMinimal('   -     - app    - [gone]'), []);
  assert.equal(parsePsMinimal(Buffer.from(text, 'utf8')).length, 6);
});

test('collector (linux): minimal pid,ppid,user,args fallback when BusyBox rejects rss/etime columns', () => {
  const lines = ['  PID  PPID USER     COMMAND'];
  for (let i = 0; i < 18; i += 1) {
    lines.push(
      `${String(2000 + i).padStart(5)}     1 ${(i % 2 ? 'k1yr5' : 'root').padEnd(8)} /usr/bin/worker-${i} --flag ${i}`
    );
  }
  const exec = makeExec((file, args) => {
    if (file !== 'ps') throw new Error(`unexpected ${file}`);
    if (args.includes('-eo') || args.some((a) => a.includes('rss'))) {
      throw new Error(`ps: bad column in ${args.join(' ')}`);
    }
    return lines.join('\n');
  });
  const total = 8 * 1024 * 1024 * 1024;
  const list = createProcessCollector({ platform: 'linux', exec, totalmem: () => total }).collect();

  assert.equal(exec.calls.length, 4);
  assert.deepEqual(exec.calls.map((c) => c.args), [UNIX_ARGS, UNIX_ARGS_NO_SORT, UNIX_ARGS_BASIC, UNIX_ARGS_MIN]);
  for (const call of exec.calls) {
    assert.equal(call.file, 'ps');
    assert.equal(call.options.timeout, 2000);
    assert.equal(call.options.encoding, 'utf8');
  }
  // ps order (PID ascending) is kept, capped at 15, with no invented RSS or memPct.
  assert.equal(list.length, 15);
  assert.deepEqual(list.map((p) => p.pid), Array.from({ length: 15 }, (_, i) => 2000 + i));
  assert.equal(list[0].name, 'worker-0');
  assert.equal(list[0].command, '/usr/bin/worker-0 --flag 0');
  assert.equal(list[0].user, 'root');
  assert.equal(list[0].ppid, 1);
  assert.equal(list[0].cpuPct, null);
  assert.equal(list[0].memPct, null);
  assert.equal(list[0].rssBytes, 0);
  assert.equal(list[0].elapsed, null);
});

test('collector (linux): a missing ps binary (ENOENT) stops the fallback chain after one call', () => {
  const missing = new Error('spawn ps ENOENT');
  missing.code = 'ENOENT';
  const exec = makeExec(missing);
  assert.deepEqual(createProcessCollector({ platform: 'linux', exec }).collect(), []);
  assert.equal(exec.calls.length, 1);
  assert.deepEqual(exec.calls[0].args, UNIX_ARGS);

  const execDarwin = makeExec(missing);
  assert.deepEqual(createProcessCollector({ platform: 'darwin', exec: execDarwin }).collect(), []);
  assert.equal(execDarwin.calls.length, 1);

  // Missing on the minimal tier too (tier 3 rejects columns, tier 4 hits ENOENT).
  const lateMissing = makeExec((file, args) => {
    if (args.includes('-eo') || args.some((a) => a.includes('rss'))) throw new Error('bad column');
    const e = new Error('spawn ps ENOENT');
    e.code = 'ENOENT';
    throw e;
  });
  assert.deepEqual(createProcessCollector({ platform: 'linux', exec: lateMissing }).collect(), []);
  assert.equal(lateMissing.calls.length, 4);
});

test('parseWindowsProcesses: non-ASCII process names survive UTF-8 output', () => {
  const rows = [
    { Id: 3001, ProcessName: 'café.exe', CPU: 12.5, WorkingSet64: 4096 },
    { Id: 3002, ProcessName: 'Görev Yöneticisi', CPU: null, WorkingSet64: 8192 },
    { Id: 3003, ProcessName: '日本語ツール', CPU: 1, WorkingSet64: 1024 },
    { Id: 3004, ProcessName: 'приложение', CPU: 2, WorkingSet64: 512 },
    { Id: 3005, ProcessName: '🚀-launcher', CPU: 3, WorkingSet64: 256 },
  ];
  const list = parseWindowsProcesses(`\uFEFF${JSON.stringify(rows)}\r\n`);
  assert.deepEqual(list.map((p) => p.name), rows.map((r) => r.ProcessName));
  assert.ok(list.every((p) => !p.name.includes('\uFFFD')), 'no replacement characters expected');
  assert.deepEqual(list.map((p) => p.command), rows.map((r) => r.ProcessName));
  assert.deepEqual(list.map((p) => p.rssBytes), [4096, 8192, 1024, 512, 256]);

  // A single object and a Buffer take the same path.
  const single = parseWindowsProcesses(Buffer.from(JSON.stringify(rows[1]), 'utf8'));
  assert.equal(single.length, 1);
  assert.equal(single[0].name, 'Görev Yöneticisi');
});

test('collector (win32): UTF-8 encoding switch precedes the Get-Process pipeline', () => {
  const payload = [
    { Id: 4101, ProcessName: 'café.exe', CPU: 30.5, WorkingSet64: 10 * 1024 * 1024 },
    { Id: 4102, ProcessName: 'чекер', CPU: null, WorkingSet64: 2 * 1024 * 1024 },
  ];
  const exec = makeExec(`\uFEFF${JSON.stringify(payload)}\r\n`);
  const list = createProcessCollector({ platform: 'win32', exec, totalmem: () => 1024 * 1024 * 1024 }).collect();

  assert.equal(exec.calls.length, 1);
  const [file, args, options] = [exec.calls[0].file, exec.calls[0].args, exec.calls[0].options];
  assert.equal(file, 'powershell');
  assert.deepEqual(args.slice(0, 2), ['-NoProfile', '-Command']);
  // The console code page is switched to UTF-8 before Get-Process runs, so the
  // JSON bytes execFileSync reads as utf8 really are UTF-8.
  const script = args[2];
  assert.ok(script.startsWith(WINDOWS_ENCODING_PREFIX));
  assert.ok(script.endsWith(WINDOWS_PIPELINE));
  assert.ok(script.indexOf('[Console]::OutputEncoding') < script.indexOf('Get-Process'));
  assert.ok(script.indexOf('Get-Process') < script.indexOf('ConvertTo-Json'));
  assert.ok(!script.slice(WINDOWS_ENCODING_PREFIX.length).includes('OutputEncoding'));
  assert.equal(options.encoding, 'utf8');
  assert.equal(options.timeout, 2500);

  assert.deepEqual(list.map((p) => [p.pid, p.name, p.command]), [
    [4101, 'café.exe', 'café.exe'],
    [4102, 'чекер', 'чекер'],
  ]);
  assert.ok(list.every((p) => !p.name.includes('\uFFFD')));
  assert.equal(list[0].cpuPct, null);
  assert.equal(list[0].memPct, 0.98); // 10 MiB of 1 GiB = 0.9765625
  assert.equal(list[1].rssBytes, 2 * 1024 * 1024);
});

test('parsePs: non-ASCII users, commands and paths map to readable names', () => {
  const text = [
    '  PID  PPID USER     %CPU %MEM    RSS     ELAPSED COMMAND',
    ' 5101     1 münchen   4.0  1.0  16384       00:30 /opt/uygulama/çalıştır --ad "Görev"',
    ' 5102     1 root      0.5  0.1   2048       00:02 /usr/bin/日本語ツール --serve',
    ' 5103     1 app       0.0  0.0      0    1-00:00:00 [kworker/0:1-events]',
  ].join('\n');
  const list = parsePs(`\uFEFF${text}`);
  assert.deepEqual(list.map((p) => [p.pid, p.user, p.name]), [
    [5101, 'münchen', 'çalıştır'],
    [5102, 'root', '日本語ツール'],
    [5103, 'app', 'kworker/0:1-events'],
  ]);
  assert.equal(list[0].command, '/opt/uygulama/çalıştır --ad "Görev"');
  assert.equal(list[0].cpuPct, 4);
  assert.equal(list[0].memPct, 1);
  assert.equal(list[1].elapsed, '00:02');
});

test('parsePs: "-" placeholders for processes that vanished mid-scan stay separate rows', () => {
  const text = [
    PS_HEADER,
    '   500     1 app       1.5  0.5  10240       00:42 /usr/bin/node /srv/app/server.js --serve',
    '   501     1 app         -    -      -           - [worker]',
    '   502     1 app       3.0  0.2   4096       00:07 /opt/bin/api --listen 8080',
    '   503     1 app         -  1.5  81920       01:02:03 /usr/bin/redis-server *:6379',
    '   504     1 app       9.9    -      0           - [kworker/0:1-events]',
    '   505     1 app         -    -      -           -',
    '   506     1 app       2,5    -   2048       00:09 /bin/sh -c sleep 10',
  ].join('\n');
  const list = parsePs(text);
  assert.deepEqual(list.map((p) => p.pid), [500, 501, 502, 503, 504, 505, 506]);

  // The row after the first placeholder row is not glued onto pid 500's command.
  assert.equal(list[0].command, '/usr/bin/node /srv/app/server.js --serve');
  assert.equal(list[0].cpuPct, 1.5);

  assert.deepEqual(list[1], {
    pid: 501,
    ppid: 1,
    user: 'app',
    name: 'worker',
    command: '[worker]',
    cpuPct: null,
    memPct: null,
    rssBytes: 0,
    elapsed: null,
  });

  assert.equal(list[2].command, '/opt/bin/api --listen 8080');
  assert.equal(list[2].cpuPct, 3);
  assert.equal(list[2].memPct, 0.2);

  assert.equal(list[3].cpuPct, null);
  assert.equal(list[3].memPct, 1.5);
  assert.equal(list[3].rssBytes, 81920 * 1024);
  assert.equal(list[3].elapsed, '01:02:03');
  assert.equal(list[3].name, 'redis-server');

  assert.equal(list[4].cpuPct, 9.9);
  assert.equal(list[4].memPct, null);
  assert.equal(list[4].rssBytes, 0);
  assert.equal(list[4].elapsed, null);
  assert.equal(list[4].name, 'kworker/0:1-events');

  // A dash row without any command keeps an empty command/name.
  assert.equal(list[5].command, '');
  assert.equal(list[5].name, '');
  assert.equal(list[5].cpuPct, null);
  assert.equal(list[5].memPct, null);
  assert.equal(list[5].rssBytes, 0);
  assert.equal(list[5].elapsed, null);

  // Comma decimals still parse on rows that mix numbers and placeholders.
  assert.equal(list[6].cpuPct, 2.5);
  assert.equal(list[6].memPct, null);
  assert.equal(list[6].rssBytes, 2048 * 1024);
  assert.equal(list[6].command, '/bin/sh -c sleep 10');
  assert.equal(list[6].name, 'sh');

  // Junk rows with dashes in the pid columns are still ignored / folded, never parsed as processes.
  const junk = parsePs(['  PID  PPID USER %CPU %MEM RSS ELAPSED COMMAND', '   -     - app    -    -   -       - [gone]'].join('\n'));
  assert.deepEqual(junk, []);
});

test('parseWindowsProcesses: noise JSON objects with a numeric id do not hide the listing', () => {
  const rows = [
    { Id: 901, ProcessName: 'node', CPU: 21.5, WorkingSet64: 4096 },
    { Id: 902, ProcessName: 'redis', CPU: null, WorkingSet64: 2048 },
  ];
  const listing = JSON.stringify(rows);
  const cases = [
    [`{"id":7,"level":"warn","msg":"profile retry"}\r\n${listing}`, [901, 902]],
    [`{"event":"boot","id":0,"pid":1,"data":["x"]}\n${listing}\n{"id":8,"ok":true}`, [901, 902]],
    [`[{"id":1},{"pid":2,"note":"noise"}]\r\n${listing}`, [901, 902]],
    [`{"id":3,"name":"config-object"}\n${listing}`, [901, 902]],
    // A mixed array keeps only rows that actually look like process objects.
    [`[{"id":1},{"Id":903,"ProcessName":"solo","WorkingSet64":512}]\n${JSON.stringify(rows[0])}`, [903]],
  ];
  for (const [raw, pids] of cases) {
    const list = parseWindowsProcesses(raw);
    assert.deepEqual(list.map((p) => p.pid), pids, `failed for ${JSON.stringify(raw.slice(0, 60))}`);
    assert.ok(list.every((p) => p.name !== ''), 'no empty-name process from noise');
  }

  // Directly supplied JSON accepts lowercase/alias keys, but still needs a
  // process name or working-set field alongside the id.
  const direct = parseWindowsProcesses([{ id: 12, name: 'lower' }]);
  assert.deepEqual(direct.map((p) => [p.pid, p.name]), [[12, 'lower']]);
  assert.deepEqual(parseWindowsProcesses([{ id: 12 }]), []);
  assert.deepEqual(parseWindowsProcesses('{"id":7,"level":"warn"}'), []);
});

test('parseWindowsProcesses: stray prose braces before the listing do not end the search', () => {
  const rows = [
    { Id: 411, ProcessName: 'worker', CPU: 4, WorkingSet64: 1024 },
    { Id: 412, ProcessName: 'api', CPU: 2, WorkingSet64: 2048 },
  ];
  const listing = JSON.stringify(rows);
  const cases = [
    [`WARNING: cannot read {config profile\n${listing}`, [411, 412]],
    [`WARNING: skipped {HKLM\\Software\\Broken\r\n${listing}\r\n#< CLIXML`, [411, 412]],
    [`noise { one { two\r\n${JSON.stringify(rows[0])}`, [411]],
    [`${'{'.repeat(20000)}\n${listing}`, [411, 412]],
  ];
  for (const [raw, pids] of cases) {
    const list = parseWindowsProcesses(raw);
    assert.deepEqual(list.map((p) => p.pid), pids, `failed for ${JSON.stringify(raw.slice(0, 60))}`);
  }
  // Truncated JSON objects (opener followed by a quoted key) still stop the search.
  assert.deepEqual(parseWindowsProcesses(`{"Id":413,"ProcessName":"half" ${listing}`), []);
  assert.deepEqual(parseWindowsProcesses(`WARNING {"level":"warn" ${listing}`), []);
});
