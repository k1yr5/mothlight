'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  parsePs,
  parseWindowsProcesses,
  parseTasklist,
  processNameFromCommand,
} = require('../src/parse/processes.js');
const {
  createProcessCollector,
  TOP_N,
  WINDOWS_COMMAND,
  UNIX_ARGS,
  WINDOWS_TIMEOUT_MS,
  UNIX_TIMEOUT_MS,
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
  assert.equal(
    WINDOWS_COMMAND,
    'Get-Process | Sort-Object CPU -Descending | Select-Object -First 15 Id,ProcessName,CPU,WorkingSet64 | ConvertTo-Json -Compress'
  );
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
    if (n === 1) throw new Error('timed out');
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
