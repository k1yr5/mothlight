'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');

const {
  parseMeminfo,
  parseDf,
  filterDisks,
  dedupeDisks,
  isStorageDisk,
  parseProcStat,
  parseThermal,
} = require('../src/parse/system.js');
const { createSystemCollector, defaultExecFn } = require('../src/collectors/system.js');

const KIB = 1024;
const GIB = 1024 * 1024 * 1024;

const round1 = (n) => Math.round(n * 10) / 10;

const ZERO_MEM = {
  totalBytes: 0,
  usedBytes: 0,
  availableBytes: 0,
  usedPct: 0,
  swapTotalBytes: 0,
  swapUsedBytes: 0,
  swapUsedPct: 0,
};

const EMPTY_CPU = { model: null, cores: 0, usagePct: 0, perCore: [] };

const MEMINFO_FIXTURE = [
  'MemTotal:       16777216 kB',
  'MemFree:         2097152 kB',
  'MemAvailable:    8388608 kB',
  'Buffers:          524288 kB',
  'Cached:          4194304 kB',
  'SwapCached:            0 kB',
  'Active:          6291456 kB',
  'Inactive:        2097152 kB',
  'SwapTotal:       4194304 kB',
  'SwapFree:        3145728 kB',
  'Dirty:               128 kB',
  'HugePages_Total:       0',
  '',
].join('\n');

const DF_FIXTURE = [
  'Filesystem     1024-blocks      Used Available Capacity Mounted on',
  '/dev/sda1          41152736  12345678  26703100      32% /',
  '/dev/sdb1         102400000  87000000  15400000      85% /var/lib/postgresql',
  '/dev/mapper/vg-data 512000000 460800000  51200000      90% /mnt/my data',
  '//nas/share          1048576    524288    524288      50% /mnt/shared folder/with spaces',
  'map -hosts                 0         0         0     100% /net',
  'tmpfs                1638400         0   1638400       0% /run/user/1000',
  'df: /run/user/1000/doc: Operation not permitted',
  '',
].join('\n');

const DF_DISKS = [
  {
    mount: '/',
    fs: '/dev/sda1',
    totalBytes: 41152736 * KIB,
    usedBytes: 12345678 * KIB,
    availBytes: 26703100 * KIB,
    usedPct: 32,
  },
  {
    mount: '/var/lib/postgresql',
    fs: '/dev/sdb1',
    totalBytes: 102400000 * KIB,
    usedBytes: 87000000 * KIB,
    availBytes: 15400000 * KIB,
    usedPct: 85,
  },
  {
    mount: '/mnt/my data',
    fs: '/dev/mapper/vg-data',
    totalBytes: 512000000 * KIB,
    usedBytes: 460800000 * KIB,
    availBytes: 51200000 * KIB,
    usedPct: 90,
  },
  {
    mount: '/mnt/shared folder/with spaces',
    fs: '//nas/share',
    totalBytes: 1048576 * KIB,
    usedBytes: 524288 * KIB,
    availBytes: 524288 * KIB,
    usedPct: 50,
  },
  {
    mount: '/net',
    fs: 'map -hosts',
    totalBytes: 0,
    usedBytes: 0,
    availBytes: 0,
    usedPct: 100,
  },
  {
    mount: '/run/user/1000',
    fs: 'tmpfs',
    totalBytes: 1638400 * KIB,
    usedBytes: 0,
    availBytes: 1638400 * KIB,
    usedPct: 0,
  },
];

// The collector drops the zero-sized macOS autofs placeholder (`map -hosts`)
// from df output; parseDf itself stays faithful. tmpfs is real RAM-backed
// storage that can fill up, so it stays.
const DF_COLLECTED_DISKS = DF_DISKS.filter((d) => d.fs !== 'map -hosts');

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

function coreTimes({ user = 0, nice = 0, sys = 0, idle = 0, irq = 0, model = 'Fake Xeon' } = {}) {
  return { model, speed: 2400, times: { user, nice, sys, idle, irq } };
}

function seqCpus(sequence) {
  let index = 0;
  return () => sequence[Math.min(index++, sequence.length - 1)];
}

function baseOpts(overrides = {}) {
  return {
    platform: 'linux',
    cpus: () => [coreTimes({ user: 20, sys: 10, idle: 70 })],
    totalmem: () => 16 * GIB,
    freemem: () => 4 * GIB,
    loadavg: () => [0.5, 0.25, 0.1],
    uptime: () => 100.9,
    readFile: () => null,
    readdir: () => [],
    statfs: () => {
      throw new Error('ENOENT');
    },
    execFn: () => null,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// parseMeminfo
// ---------------------------------------------------------------------------

test('parseMeminfo: typical /proc/meminfo maps bytes and percentages', () => {
  const mem = parseMeminfo(MEMINFO_FIXTURE);
  assert.deepEqual(mem, {
    totalBytes: 16 * GIB,
    usedBytes: 8 * GIB,
    availableBytes: 8 * GIB,
    usedPct: 50,
    swapTotalBytes: 4 * GIB,
    swapUsedBytes: 1 * GIB,
    swapUsedPct: 25,
  });
});

test('parseMeminfo: falls back to MemFree+Buffers+Cached when MemAvailable is absent', () => {
  const text = [
    'MemTotal:       10000000 kB',
    'MemFree:         1000000 kB',
    'Buffers:          500000 kB',
    'Cached:          1500000 kB',
    'SwapTotal:             0 kB',
    'SwapFree:              0 kB',
  ].join('\n');
  const mem = parseMeminfo(text);
  assert.equal(mem.totalBytes, 10000000 * KIB);
  assert.equal(mem.availableBytes, 3000000 * KIB);
  assert.equal(mem.usedBytes, 7000000 * KIB);
  assert.equal(mem.usedPct, 70);
  assert.equal(mem.swapTotalBytes, 0);
  assert.equal(mem.swapUsedBytes, 0);
  assert.equal(mem.swapUsedPct, 0);
});

test('parseMeminfo: clamps inconsistent values and rounds percentages to one decimal', () => {
  // MemAvailable larger than MemTotal is capped; SwapFree larger than SwapTotal is capped.
  const capped = parseMeminfo(
    ['MemTotal: 1000 kB', 'MemAvailable: 5000 kB', 'SwapTotal: 1000 kB', 'SwapFree: 5000 kB'].join('\n')
  );
  assert.equal(capped.availableBytes, 1000 * KIB);
  assert.equal(capped.usedBytes, 0);
  assert.equal(capped.usedPct, 0);
  assert.equal(capped.swapUsedBytes, 0);
  assert.equal(capped.swapUsedPct, 0);

  // MemAvailable present but zero is honoured (machine really is out of memory).
  const full = parseMeminfo(['MemTotal: 1000 kB', 'MemFree: 400 kB', 'Cached: 300 kB', 'MemAvailable: 0 kB'].join('\n'));
  assert.equal(full.availableBytes, 0);
  assert.equal(full.usedBytes, 1000 * KIB);
  assert.equal(full.usedPct, 100);

  // 2 of 3 used = 66.666... -> 66.7
  const third = parseMeminfo(['MemTotal: 3000 kB', 'MemAvailable: 1000 kB', 'SwapTotal: 300 kB', 'SwapFree: 200 kB'].join('\n'));
  assert.equal(third.usedPct, 66.7);
  assert.equal(third.swapUsedPct, 33.3);
});

test('parseMeminfo: empty, missing, malformed, BOM/CRLF and Buffer input never throw', () => {
  for (const input of ['', '   \n\t', null, undefined, 'garbage without colons', 'MemTotal: notanumber kB', ':::']) {
    assert.deepEqual(parseMeminfo(input), ZERO_MEM);
  }
  // Swap is still reported when MemTotal is absent (physical memory stays zeroed).
  assert.deepEqual(parseMeminfo('SwapTotal: 100 kB\nSwapFree: 50 kB'), {
    ...ZERO_MEM,
    swapTotalBytes: 100 * KIB,
    swapUsedBytes: 50 * KIB,
    swapUsedPct: 50,
  });
  // No MemTotal plus a MemAvailable stays zeroed.
  assert.deepEqual(parseMeminfo('MemAvailable: 500 kB'), ZERO_MEM);

  const crlfBom = Buffer.from(`\uFEFF${MEMINFO_FIXTURE.replace(/\n/g, '\r\n')}`, 'utf8');
  assert.deepEqual(parseMeminfo(crlfBom), parseMeminfo(MEMINFO_FIXTURE));
});

// ---------------------------------------------------------------------------
// parseDf
// ---------------------------------------------------------------------------

test('parseDf: rows with spaces in mount paths, multi-word filesystems, error lines skipped', () => {
  assert.deepEqual(parseDf(DF_FIXTURE), DF_DISKS);
});

test('parseDf: header-only, empty, junk, Buffer and CRLF input', () => {
  assert.deepEqual(parseDf(''), []);
  assert.deepEqual(parseDf(null), []);
  assert.deepEqual(parseDf(undefined), []);
  assert.deepEqual(parseDf('Filesystem 1024-blocks Used Available Capacity Mounted on\n'), []);
  assert.deepEqual(parseDf('df: /run/user/1000/doc: Operation not permitted'), []);
  assert.deepEqual(parseDf('50% /missing-fields'), []);
  assert.deepEqual(parseDf('only 4 5 6'), []);
  // Row without a mount point is dropped.
  assert.deepEqual(parseDf('/dev/sda1 100 50 50 50%'), []);

  const fromBuffer = parseDf(Buffer.from(DF_FIXTURE.replace(/\n/g, '\r\n'), 'utf8'));
  assert.deepEqual(fromBuffer, DF_DISKS);

  // Capacity is clamped to 0..100, values convert from 1K blocks to bytes,
  // and runs of whitespace inside a mount path collapse to one space.
  const odd = parseDf('/dev/x 2 1 1 150% /data  dir');
  assert.deepEqual(odd, [
    { mount: '/data dir', fs: '/dev/x', totalBytes: 2 * KIB, usedBytes: 1 * KIB, availBytes: 1 * KIB, usedPct: 100 },
  ]);
});

test('parseDf: wrapped long filesystem names (BSD/macOS) join their indented continuation row', () => {
  const text = [
    'Filesystem 1024-blocks Used Available Capacity Mounted on',
    '//nas.example.com/very-long-share-name',
    '                1048576    524288    524288      50% /mnt/team share',
    '/dev/disk3s1s1   971350180  10268708 536688920       2% /',
    'devfs                  200       200         0     100% /dev',
  ].join('\n');
  assert.deepEqual(parseDf(text), [
    {
      mount: '/mnt/team share',
      fs: '//nas.example.com/very-long-share-name',
      totalBytes: 1048576 * KIB,
      usedBytes: 524288 * KIB,
      availBytes: 524288 * KIB,
      usedPct: 50,
    },
    {
      mount: '/',
      fs: '/dev/disk3s1s1',
      totalBytes: 971350180 * KIB,
      usedBytes: 10268708 * KIB,
      availBytes: 536688920 * KIB,
      usedPct: 2,
    },
    { mount: '/dev', fs: 'devfs', totalBytes: 200 * KIB, usedBytes: 200 * KIB, availBytes: 0, usedPct: 100 },
  ]);

  // First data row wrapped directly under the header (tabs indent too).
  const firstWrapped = parseDf(
    [
      'Filesystem 1024-blocks Used Available Capacity Mounted on',
      'very-long-nfs-export-name:/srv/data',
      '\t2048 1024 1024 50% /mnt/data',
    ].join('\n')
  );
  assert.deepEqual(
    firstWrapped.map((d) => [d.fs, d.mount, d.usedPct]),
    [['very-long-nfs-export-name:/srv/data', '/mnt/data', 50]]
  );

  // CRLF + Buffer input behaves the same.
  assert.deepEqual(parseDf(Buffer.from(text.replace(/\n/g, '\r\n'), 'utf8')), parseDf(text));

  // Conservative: orphan continuation rows, error lines before a continuation,
  // non-indented numeric rows and bad numbers never borrow a pending name.
  assert.deepEqual(parseDf('                1048576    524288    524288      50% /mnt/orphan'), []);
  assert.deepEqual(parseDf('df: /mnt/nfs: Resource temporarily unavailable\n   1048576 524288 524288 50% /mnt/nfs'), []);
  assert.deepEqual(parseDf('some-pending-name\n1048576 524288 524288 50% /mnt/flat'), []);
  assert.deepEqual(parseDf('pending-name\n   garbage 524288 524288 50% /mnt/nfs'), []);
  assert.deepEqual(parseDf('pending-name\n   10 5 5 - /mnt/nfs'), []);
});

test('parseDf: zero-block pseudo filesystems with "-" capacity are skipped (real GNU df output)', () => {
  const text = [
    'Filesystem     1024-blocks    Used Available Capacity Mounted on',
    'sysfs                    0       0         0        - /sys',
    'proc                     0       0         0        - /proc',
    'udev               8123456       0   8123456       0% /dev',
    'tmpfs               404092    1160    402932       1% /run',
  ].join('\n');
  assert.deepEqual(parseDf(text), [
    { mount: '/dev', fs: 'udev', totalBytes: 8123456 * KIB, usedBytes: 0, availBytes: 8123456 * KIB, usedPct: 0 },
    { mount: '/run', fs: 'tmpfs', totalBytes: 404092 * KIB, usedBytes: 1160 * KIB, availBytes: 402932 * KIB, usedPct: 1 },
  ]);
});

// ---------------------------------------------------------------------------
// filterDisks / isStorageDisk
// ---------------------------------------------------------------------------

test('filterDisks: drops zero-sized autofs, devfs, read-only images and full loop devices', () => {
  const disk = (fs, extra = {}) => ({
    mount: '/mnt/x',
    fs,
    totalBytes: 100 * KIB,
    usedBytes: 40 * KIB,
    availBytes: 60 * KIB,
    usedPct: 40,
    ...extra,
  });
  const rows = [
    disk('map -hosts', { mount: '/net', totalBytes: 0, usedBytes: 0, availBytes: 0, usedPct: 100 }),
    disk('map auto_home', { mount: '/home', totalBytes: 0, usedBytes: 0, availBytes: 0, usedPct: 100 }),
    disk('devfs', { mount: '/dev', totalBytes: 368 * 512, usedBytes: 368 * 512, availBytes: 0, usedPct: 100 }),
    disk('squashfs', { usedBytes: 100 * KIB, availBytes: 0, usedPct: 100 }),
    disk('iso9660', { mount: '/media/cdrom', usedBytes: 100 * KIB, availBytes: 0, usedPct: 100 }),
    disk('udf', { mount: '/media/dvd', usedBytes: 100 * KIB, availBytes: 0, usedPct: 100 }),
    disk('/dev/loop0', { mount: '/snap/core22/1380', usedBytes: 100 * KIB, availBytes: 0, usedPct: 100 }),
    disk('/dev/loop12', { mount: '/snap/core20/2105', usedBytes: 100 * KIB, availBytes: 0, usedPct: 100 }),
    // Kept rows:
    disk('/dev/sda1', { mount: '/' }),
    disk('tmpfs', { mount: '/run' }),
    disk('overlay', { mount: '/var/lib/docker' }),
    disk('/dev/loop3', { mount: '/mnt/image.img', usedBytes: 20 * KIB, availBytes: 80 * KIB, usedPct: 20 }),
    disk('zfs', { mount: '/tank' }),
  ];
  assert.deepEqual(
    filterDisks(rows).map((d) => `${d.fs}@${d.mount}`),
    ['/dev/sda1@/', 'tmpfs@/run', 'overlay@/var/lib/docker', '/dev/loop3@/mnt/image.img', 'zfs@/tank']
  );
  // Pure / tolerant: non-arrays and junk entries never throw.
  assert.deepEqual(filterDisks(null), []);
  assert.deepEqual(filterDisks(undefined), []);
  assert.deepEqual(filterDisks('nope'), []);
  assert.deepEqual(filterDisks([null, undefined, 42, {}, { fs: 'x', totalBytes: NaN }]), []);
  assert.equal(isStorageDisk(disk('DEVFS')), false);
  assert.equal(isStorageDisk({ ...disk('/dev/loop0'), availBytes: 1 }), true);
});

test('dedupeDisks: collapses identical same-filesystem rows and keeps distinct ones', () => {
  const disk = (fs, mount, extra = {}) => ({
    mount,
    fs,
    totalBytes: 100 * KIB,
    usedBytes: 40 * KIB,
    availBytes: 60 * KIB,
    usedPct: 40,
    ...extra,
  });
  const rows = [
    disk('/dev/sda1', '/'),
    disk('/dev/sda1', '/etc/hosts'),
    disk('/dev/sda1', '/etc/hostname'),
    disk('/dev/sda1', '/etc/resolv.conf'),
    disk('/dev/sda1', '/mnt/other-size', { totalBytes: 200 * KIB }),
    disk('tmpfs', '/dev'),
    disk('shm', '/dev/shm', { totalBytes: 100 * KIB, usedBytes: 0, availBytes: 100 * KIB, usedPct: 0 }),
  ];
  // First occurrence wins.
  assert.deepEqual(
    dedupeDisks(rows).map((d) => `${d.fs}@${d.mount}`),
    ['/dev/sda1@/', '/dev/sda1@/mnt/other-size', 'tmpfs@/dev', 'shm@/dev/shm']
  );
  // Same name and size but a different percentage is a different row.
  assert.deepEqual(
    dedupeDisks([disk('/dev/sda1', '/'), disk('/dev/sda1', '/x', { usedPct: 41 })]).map((d) => d.mount),
    ['/', '/x']
  );
  // Non-arrays and junk entries never throw.
  assert.deepEqual(dedupeDisks(null), []);
  assert.deepEqual(dedupeDisks(undefined), []);
  assert.deepEqual(dedupeDisks('nope'), []);
  assert.deepEqual(dedupeDisks([null, undefined, 42, disk('tmpfs', '/run'), disk('tmpfs', '/run')]).length, 1);
});

// ---------------------------------------------------------------------------
// parseProcStat
// ---------------------------------------------------------------------------

test('parseProcStat: aggregate row and per-core rows (intr/ctxt ignored, cores ordered)', () => {
  const text = [
    'cpu  10132153 290696 3084719 46828483 16683 0 25195 0 0 0',
    'cpu1 4965872 145348 1542360 23414242 8342 0 12598 0 0 0',
    'cpu0 5161281 145348 1542359 23414241 8341 0 12597 0 0 0',
    'intr 123456 1 2 3',
    'ctxt 789012',
    'btime 1700000000',
    'processes 4321',
    'procs_running 2',
  ].join('\n');
  const stat = parseProcStat(text);
  assert.deepEqual(stat.total, {
    user: 10132153,
    nice: 290696,
    system: 3084719,
    idle: 46828483,
    iowait: 16683,
    irq: 0,
    softirq: 25195,
    steal: 0,
    guest: 0,
    guestNice: 0,
  });
  assert.equal(stat.cores.length, 2);
  assert.equal(stat.cores[0].user, 5161281); // cpu0 sorted before cpu1
  assert.equal(stat.cores[0].idle, 23414241);
  assert.equal(stat.cores[1].user, 4965872);
  assert.equal(stat.cores[1].idle, 23414242);
  assert.equal(stat.cores[1].softirq, 12598);
});

test('parseProcStat: optional/short rows, empty and junk input', () => {
  assert.deepEqual(parseProcStat(''), { total: null, cores: [] });
  assert.deepEqual(parseProcStat(null), { total: null, cores: [] });
  assert.deepEqual(parseProcStat('intr 1 2 3\nctxt 4'), { total: null, cores: [] });

  const short = parseProcStat('cpu 10 20 30 40\ncpu0 1 2 3 4\ncpu1 1 2\nnot a cpu line');
  assert.equal(short.total.user, 10);
  assert.equal(short.total.idle, 40);
  assert.equal(short.total.iowait, 0);
  assert.equal(short.total.guestNice, 0);
  assert.equal(short.cores.length, 1);
  assert.deepEqual(short.cores[0], {
    user: 1,
    nice: 2,
    system: 3,
    idle: 4,
    iowait: 0,
    irq: 0,
    softirq: 0,
    steal: 0,
    guest: 0,
    guestNice: 0,
  });

  const fromBuffer = parseProcStat(Buffer.from('cpu  5 0 5 90 0 0 0 0 0 0\n', 'utf8'));
  assert.equal(fromBuffer.total.user, 5);
  assert.equal(fromBuffer.total.idle, 90);
});

// ---------------------------------------------------------------------------
// parseThermal
// ---------------------------------------------------------------------------

test('parseThermal: single readings in millidegrees or degrees', () => {
  assert.equal(parseThermal('45000\n'), 45);
  assert.equal(parseThermal(45000), 45);
  assert.equal(parseThermal('45500'), 45.5);
  assert.equal(parseThermal('45123'), 45.1);
  assert.equal(parseThermal('1000'), 1000); // rule: only values above 1000 are millidegrees
  assert.equal(parseThermal('1001'), 1);
  assert.equal(parseThermal('45.5'), 45.5);
  assert.equal(parseThermal(' 38 '), 38);
  assert.equal(parseThermal('-5000'), -5);
  assert.equal(parseThermal('-5'), -5);
  assert.equal(parseThermal(0), 0);
  assert.equal(parseThermal(Buffer.from('38000\n', 'utf8')), 38);

  for (const bad of ['', '   ', null, undefined, 'not-a-number', NaN, Infinity, {}, true]) {
    assert.equal(parseThermal(bad), null);
  }
  // An array input is always an array result (see next test); [] has no entries.
  assert.deepEqual(parseThermal([]), []);
});

test('parseThermal: array of entries drops unusable readings and keeps labels', () => {
  const readings = parseThermal([
    { label: 'thermal_zone0', temp: '45000' },
    { label: 'thermal_zone1', text: 'garbage' },
    { label: 'thermal_zone2', value: 38500 },
    ['thermal_zone3', '39996'],
    ['thermal_zone4', ''],
    { label: 'thermal_zone5', celsius: 51.26 },
    { label: 'thermal_zone6', raw: '12000' },
    null,
    undefined,
    'junk',
  ]);
  assert.deepEqual(readings, [
    { label: 'thermal_zone0', celsius: 45 },
    { label: 'thermal_zone2', celsius: 38.5 },
    { label: 'thermal_zone3', celsius: 40 },
    { label: 'thermal_zone5', celsius: 51.3 },
    { label: 'thermal_zone6', celsius: 12 },
  ]);
  assert.deepEqual(parseThermal([]), []);
});

// ---------------------------------------------------------------------------
// collector: full Linux snapshot + CPU deltas
// ---------------------------------------------------------------------------

test('collector (linux): full snapshot with deltas, meminfo, df, load, uptime, temps', () => {
  const sequence = [
    [coreTimes({ user: 100, sys: 100, idle: 800 }), coreTimes({ user: 300, sys: 100, idle: 600 })],
    [coreTimes({ user: 150, sys: 120, idle: 930 }), coreTimes({ user: 310, sys: 110, idle: 880 })],
  ];
  const cpus = seqCpus(sequence);
  const files = {
    '/proc/meminfo': MEMINFO_FIXTURE,
    '/sys/class/thermal/thermal_zone0/temp': '45000\n',
    '/sys/class/thermal/thermal_zone1/temp': '38500\n',
    '/sys/class/thermal/thermal_zone3/temp': 'not a number',
  };
  const readFileCalls = [];
  const readFile = (p) => {
    readFileCalls.push(p);
    if (p === '/sys/class/thermal/thermal_zone2/temp') throw new Error('EIO');
    return Object.prototype.hasOwnProperty.call(files, p) ? files[p] : null;
  };
  const readdirCalls = [];
  const readdir = (p) => {
    readdirCalls.push(p);
    if (p !== '/sys/class/thermal') return [];
    return ['thermal_zone3', 'thermal_zone1', 'thermal_zone0', 'thermal_zone2', 'cooling_device0'];
  };
  const exec = makeExec(DF_FIXTURE);
  const statfsCalls = [];
  const statfs = (p) => {
    statfsCalls.push(p);
    throw new Error('statfs should not be needed when df works');
  };

  const collector = createSystemCollector({
    platform: 'linux',
    cpus,
    totalmem: () => 16 * GIB,
    freemem: () => 2 * GIB,
    loadavg: () => [0.52, 0.44, 0.31],
    uptime: () => 123456.78,
    hostProc: '/proc',
    readFile,
    readdir,
    statfs,
    execFn: exec,
  });

  // First call: busy/total since boot (600 busy of 2000 total = 30%).
  const first = collector.collect();
  assert.deepEqual(first, {
    cpu: { model: 'Fake Xeon', cores: 2, usagePct: 30, perCore: [20, 40] },
    mem: {
      totalBytes: 16 * GIB,
      usedBytes: 8 * GIB,
      availableBytes: 8 * GIB, // MemAvailable, not MemFree
      usedPct: 50,
      swapTotalBytes: 4 * GIB,
      swapUsedBytes: 1 * GIB,
      swapUsedPct: 25,
    },
    load: [0.52, 0.44, 0.31],
    uptimeSec: 123456,
    disks: DF_COLLECTED_DISKS,
    temps: [
      { label: 'thermal_zone0', celsius: 45 },
      { label: 'thermal_zone1', celsius: 38.5 },
    ],
  });

  assert.equal(exec.calls.length, 1);
  assert.equal(exec.calls[0].file, 'df');
  assert.deepEqual(exec.calls[0].args, ['-kP']);
  assert.equal(exec.calls[0].options.timeout, 1500);
  assert.equal(exec.calls[0].options.encoding, 'utf8');
  assert.equal(statfsCalls.length, 0);
  assert.ok(readFileCalls.includes('/proc/meminfo'));
  assert.deepEqual(readdirCalls, ['/sys/class/thermal']);

  // Second call: per-core deltas. core0: busy +70 / total +200 = 35%;
  // core1: busy +20 / total +300 = 6.666... -> 6.7%; aggregate 90/500 = 18%.
  const second = collector.collect(first);
  assert.deepEqual(second.cpu, { model: 'Fake Xeon', cores: 2, usagePct: 18, perCore: [35, 6.7] });
  assert.deepEqual(second.mem, first.mem);
  assert.deepEqual(second.disks, DF_COLLECTED_DISKS);
  assert.deepEqual(second.temps, first.temps);

  // Third call: identical counters (zero delta) falls back to since-boot:
  // core0 270/1200 = 22.5%, core1 420/1300 = 32.307... -> 32.3%, aggregate 690/2500 = 27.6%.
  const third = collector.collect(second);
  assert.deepEqual(third.cpu, { model: 'Fake Xeon', cores: 2, usagePct: 27.6, perCore: [22.5, 32.3] });
  assert.equal(exec.calls.length, 3);
});

test('collector: CPU delta rounding, first-call since-boot, reset and model/core-count changes', () => {
  // Rounding of delta usage: 1/3 -> 33.3, then 2/3 -> 66.7.
  const rounding = createSystemCollector(
    baseOpts({
      cpus: seqCpus([
        [coreTimes({ idle: 3 })],
        [coreTimes({ user: 1, idle: 5 })],
        [coreTimes({ user: 3, idle: 6 })],
      ]),
    })
  );
  assert.deepEqual(rounding.collect().cpu, { model: 'Fake Xeon', cores: 1, usagePct: 0, perCore: [0] });
  assert.deepEqual(rounding.collect().cpu, { model: 'Fake Xeon', cores: 1, usagePct: 33.3, perCore: [33.3] });
  assert.deepEqual(rounding.collect().cpu, { model: 'Fake Xeon', cores: 1, usagePct: 66.7, perCore: [66.7] });

  // Multi-core aggregate is busy/total across deltas, not the mean of rounded cores.
  const multi = createSystemCollector(
    baseOpts({
      cpus: seqCpus([
        [coreTimes({ user: 1, idle: 2 }), coreTimes({ user: 2, idle: 1 }), coreTimes({ user: 10, idle: 0 })],
        [coreTimes({ user: 3, idle: 4 }), coreTimes({ user: 2, idle: 3 }), coreTimes({ user: 10, idle: 10 })],
      ]),
    })
  );
  // First call: busy 1/3 = 33.3%, 2/3 = 66.7%, 10/10 = 100%; aggregate 13/16 = 81.25 -> 81.3
  // (not the mean of the rounded cores, which would be 66.7).
  assert.deepEqual(multi.collect().cpu, { model: 'Fake Xeon', cores: 3, usagePct: 81.3, perCore: [33.3, 66.7, 100] });
  // Deltas: core0 busy +2 / total +4 = 50%; core1 busy +0 / total +2 = 0%; core2 busy +0 / total +10 = 0%.
  // Aggregate: 2/16 = 12.5%.
  assert.deepEqual(multi.collect().cpu, { model: 'Fake Xeon', cores: 3, usagePct: 12.5, perCore: [50, 0, 0] });

  // Counters going backwards (reset) fall back to since-boot: 50%.
  const reset = createSystemCollector(
    baseOpts({
      cpus: seqCpus([[coreTimes({ user: 500, idle: 500 })], [coreTimes({ user: 100, idle: 100 })]]),
    })
  );
  assert.deepEqual(reset.collect().cpu, { model: 'Fake Xeon', cores: 1, usagePct: 50, perCore: [50] });
  assert.deepEqual(reset.collect().cpu, { model: 'Fake Xeon', cores: 1, usagePct: 50, perCore: [50] });

  // A changed model name restarts that core from since-boot: 150/1150 = 13.043... -> 13%.
  const modelChange = createSystemCollector(
    baseOpts({
      cpus: seqCpus([
        [coreTimes({ user: 100, idle: 900, model: 'Old CPU' })],
        [coreTimes({ user: 150, idle: 1000, model: 'New CPU' })],
      ]),
    })
  );
  assert.equal(modelChange.collect().cpu.usagePct, 10);
  const afterModel = modelChange.collect().cpu;
  assert.equal(afterModel.model, 'New CPU');
  assert.equal(afterModel.usagePct, 13);
  assert.deepEqual(afterModel.perCore, [13]);

  // A changed core count restarts from since-boot: 110/1100 = 10%.
  const countChange = createSystemCollector(
    baseOpts({
      cpus: seqCpus([
        [coreTimes({ user: 100, idle: 900 }), coreTimes({ user: 100, idle: 900 })],
        [coreTimes({ user: 110, idle: 990 })],
      ]),
    })
  );
  assert.deepEqual(countChange.collect().cpu, { model: 'Fake Xeon', cores: 2, usagePct: 10, perCore: [10, 10] });
  assert.deepEqual(countChange.collect().cpu, { model: 'Fake Xeon', cores: 1, usagePct: 10, perCore: [10] });

  // Empty or broken cpus() yields the empty CPU shape instead of throwing.
  assert.deepEqual(createSystemCollector(baseOpts({ cpus: () => [] })).collect().cpu, EMPTY_CPU);
  assert.deepEqual(createSystemCollector(baseOpts({ cpus: () => null })).collect().cpu, EMPTY_CPU);
  assert.deepEqual(
    createSystemCollector(
      baseOpts({
        cpus: () => {
          throw new Error('cpus unavailable');
        },
      })
    ).collect().cpu,
    EMPTY_CPU
  );
});

// ---------------------------------------------------------------------------
// collector: disks
// ---------------------------------------------------------------------------

const FALLBACK_STAT = { type: 0, bsize: 4096, blocks: 1000000, bfree: 400000, bavail: 350000, files: 100000, ffree: 90000 };
const FALLBACK_DISK = {
  mount: '/',
  fs: 'statfs',
  totalBytes: 1000000 * 4096,
  usedBytes: 600000 * 4096,
  availBytes: 350000 * 4096,
  // used / (used + avail) = 600000 / 950000 = 63.157... -> 63.2
  usedPct: 63.2,
};

test('collector (unix): df -kP output is used (minus placeholder rows) and statfs is not consulted', () => {
  const exec = makeExec(DF_FIXTURE);
  let statfsCalls = 0;
  const collector = createSystemCollector(
    baseOpts({
      execFn: exec,
      statfs: () => {
        statfsCalls += 1;
        return FALLBACK_STAT;
      },
    })
  );
  const snap = collector.collect();
  assert.deepEqual(snap.disks, DF_COLLECTED_DISKS);
  assert.equal(exec.calls.length, 1);
  assert.equal(exec.calls[0].file, 'df');
  assert.deepEqual(exec.calls[0].args, ['-kP']);
  assert.equal(exec.calls[0].options.timeout, 1500);
  assert.equal(statfsCalls, 0);
});

test('collector (unix): snap squashfs, devfs and autofs rows never surface as full disks', () => {
  const text = [
    'Filesystem     1024-blocks      Used Available Capacity Mounted on',
    '/dev/root         41019912  12345678  28674234      31% /',
    'devfs                   368       368         0     100% /dev',
    'map -hosts                0         0         0     100% /net',
    'map auto_home             0         0         0     100% /home',
    '/dev/loop0            63488     63488         0     100% /snap/core20/2105',
    '/dev/loop1            70656     70656         0     100% /snap/lxd/25000',
    'tmpfs                  5120         0      5120       0% /run/lock',
    'tmpfs                404096      1024    403072       1% /run/user/1000',
  ].join('\n');
  const exec = makeExec(text);
  const collector = createSystemCollector(
    baseOpts({
      platform: 'darwin',
      execFn: exec,
      statfs: () => {
        throw new Error('statfs should not be needed');
      },
    })
  );
  const snap = collector.collect();
  assert.deepEqual(
    snap.disks.map((d) => [d.mount, d.fs, d.usedPct]),
    [
      ['/', '/dev/root', 31],
      ['/run/lock', 'tmpfs', 0],
      ['/run/user/1000', 'tmpfs', 1],
    ]
  );
  assert.equal(exec.calls.length, 1);
  assert.equal(snap.disks.some((d) => d.usedPct >= 85), false);
});

test('collector (unix): container file bind-mount duplicates collapse to one row', () => {
  const text = [
    'Filesystem     1024-blocks      Used Available Capacity Mounted on',
    'overlay         104857600  40000000  64857600      39% /',
    'tmpfs               65536         0     65536       0% /dev',
    'shm                 65536         0     65536       0% /dev/shm',
    '/dev/sda1       104857600  40000000  64857600      39% /etc/hosts',
    '/dev/sda1       104857600  40000000  64857600      39% /etc/hostname',
    '/dev/sda1       104857600  40000000  64857600      39% /etc/resolv.conf',
    'tmpfs            16433136         0  16433136       0% /sys/fs/cgroup',
  ].join('\n');
  const exec = makeExec(text);
  const collector = createSystemCollector(
    baseOpts({
      execFn: exec,
      statfs: () => {
        throw new Error('statfs should not be needed when df works');
      },
    })
  );
  const snap = collector.collect();
  assert.deepEqual(
    snap.disks.map((d) => [d.fs, d.mount, d.usedPct]),
    [
      ['overlay', '/', 39],
      ['tmpfs', '/dev', 0],
      ['shm', '/dev/shm', 0],
      ['/dev/sda1', '/etc/hosts', 39],
      ['tmpfs', '/sys/fs/cgroup', 0],
    ]
  );
  assert.equal(exec.calls.length, 1);
});

test('collector (unix): falls back to statfs("/") when df returns null, empty, junk or throws', () => {
  const cases = [
    null,
    undefined,
    '',
    'Filesystem 1024-blocks Used Available Capacity Mounted on\n',
    'garbage output',
    new Error('df not found'),
    () => {
      throw new Error('timed out');
    },
  ];
  for (const handler of cases) {
    const exec = makeExec(handler);
    const statfsCalls = [];
    const statfs = (p) => {
      statfsCalls.push(p);
      return FALLBACK_STAT;
    };
    const spied = createSystemCollector(baseOpts({ execFn: exec, statfs }));
    const snap = spied.collect();
    assert.deepEqual(snap.disks, [FALLBACK_DISK], `fallback expected for handler ${String(handler)}`);
    assert.deepEqual(statfsCalls, ['/']);
    assert.equal(exec.calls.length, 1);
    assert.equal(exec.calls[0].file, 'df');
    assert.deepEqual(exec.calls[0].args, ['-kP']);
    assert.equal(exec.calls[0].options.timeout, 1500);
  }
});

test('collector (unix): statfs fallback tolerates throwing or malformed results', () => {
  const throwing = createSystemCollector(
    baseOpts({
      execFn: () => null,
      statfs: () => {
        throw new Error('EACCES');
      },
    })
  );
  assert.deepEqual(throwing.collect().disks, []);

  for (const bogus of [null, undefined, 'nope', 42, {}, { bsize: 0, blocks: 100 }, { bsize: 4096, blocks: 0 }, { bsize: 4096 }]) {
    const collector = createSystemCollector(baseOpts({ execFn: () => null, statfs: () => bogus }));
    assert.deepEqual(collector.collect().disks, [], `expected [] for statfs result ${JSON.stringify(bogus)}`);
  }

  // BigInt-style statfs fields are converted, and bavail defaults to bfree.
  const big = createSystemCollector(
    baseOpts({
      execFn: () => null,
      statfs: () => ({ bsize: 4096, blocks: 1000n, bfree: 250n }),
    })
  );
  assert.deepEqual(big.collect().disks, [
    {
      mount: '/',
      fs: 'statfs',
      totalBytes: 1000 * 4096,
      usedBytes: 750 * 4096,
      availBytes: 250 * 4096,
      usedPct: 75,
    },
  ]);
});

// ---------------------------------------------------------------------------
// collector: Windows branch
// ---------------------------------------------------------------------------

test('collector (win32): drive letters via statfs, no df, zero loadavg -> null', () => {
  const statfsCalls = [];
  const statfs = (p) => {
    statfsCalls.push(p);
    if (p === 'C:\\') return { type: 0, bsize: 4096, blocks: 500000000, bfree: 200000000, bavail: 180000000, files: 0, ffree: 0 };
    if (p === 'D:\\') return { type: 0, bsize: 4096, blocks: 100000000, bfree: 60000000, bavail: 59000000, files: 0, ffree: 0 };
    if (p === 'E:\\') return { type: 0, bsize: 4096, blocks: 0, bfree: 0, bavail: 0, files: 0, ffree: 0 };
    if (p === 'F:\\') return null;
    throw new Error('ENOENT');
  };
  const exec = makeExec(() => {
    throw new Error('df must not run on win32');
  });
  const readFileCalls = [];
  const collector = createSystemCollector({
    platform: 'win32',
    cpus: () => [{ model: 'Win CPU', speed: 3600, times: { user: 25, nice: 0, sys: 25, idle: 50, irq: 0 } }],
    totalmem: () => 8 * GIB,
    freemem: () => 2 * GIB,
    loadavg: () => [0, 0, 0],
    uptime: () => 42.9,
    hostProc: 'C:\\proc-does-not-exist',
    readFile: (p) => {
      readFileCalls.push(p);
      return MEMINFO_FIXTURE; // must be ignored on win32 (swap stays zero)
    },
    readdir: () => {
      throw new Error('no thermal zones on Windows');
    },
    statfs,
    execFn: exec,
  });

  const snap = collector.collect();
  assert.deepEqual(snap, {
    cpu: { model: 'Win CPU', cores: 1, usagePct: 50, perCore: [50] },
    mem: {
      totalBytes: 8 * GIB,
      usedBytes: 6 * GIB,
      availableBytes: 2 * GIB,
      usedPct: 75,
      swapTotalBytes: 0,
      swapUsedBytes: 0,
      swapUsedPct: 0,
    },
    load: null,
    uptimeSec: 42,
    disks: [
      {
        mount: 'C:\\',
        fs: 'local',
        totalBytes: 500000000 * 4096,
        usedBytes: 300000000 * 4096,
        availBytes: 180000000 * 4096,
        usedPct: 62.5,
      },
      {
        mount: 'D:\\',
        fs: 'local',
        totalBytes: 100000000 * 4096,
        usedBytes: 40000000 * 4096,
        availBytes: 59000000 * 4096,
        usedPct: 40.4,
      },
    ],
    temps: [],
  });

  assert.equal(exec.calls.length, 0);
  assert.equal(readFileCalls.length, 0);
  assert.deepEqual(
    statfsCalls,
    'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map((letter) => `${letter}:\\`)
  );
});

test('collector (win32): nonzero loadavg is passed through and missing drives yield []', () => {
  const snap = createSystemCollector(
    baseOpts({
      platform: 'win32',
      cpus: () => [coreTimes({ user: 10, idle: 90 })],
      totalmem: () => 4 * GIB,
      freemem: () => 1 * GIB,
      loadavg: () => [1.25, 0.5, 0.1],
      uptime: () => 7,
      readFile: () => MEMINFO_FIXTURE,
      readdir: () => ['thermal_zone0'],
      statfs: () => {
        throw new Error('ENOENT');
      },
      execFn: () => DF_FIXTURE,
    })
  ).collect();

  assert.deepEqual(snap, {
    cpu: { model: 'Fake Xeon', cores: 1, usagePct: 10, perCore: [10] },
    mem: {
      totalBytes: 4 * GIB,
      usedBytes: 3 * GIB,
      availableBytes: 1 * GIB,
      usedPct: 75,
      swapTotalBytes: 0,
      swapUsedBytes: 0,
      swapUsedPct: 0,
    },
    load: [1.25, 0.5, 0.1],
    uptimeSec: 7,
    disks: [],
    temps: [],
  });
});

// ---------------------------------------------------------------------------
// collector: non-linux unix, broken readers
// ---------------------------------------------------------------------------

test('collector (darwin): no swap, no meminfo read, no temps, statfs fallback', () => {
  const readFileCalls = [];
  const statfsCalls = [];
  const snap = createSystemCollector(
    baseOpts({
      platform: 'darwin',
      cpus: () => [coreTimes({ user: 20, sys: 10, idle: 70 })],
      totalmem: () => 16 * GIB,
      freemem: () => 4 * GIB,
      loadavg: () => [0, 0, 0],
      uptime: () => 10.9,
      readFile: (p) => {
        readFileCalls.push(p);
        return MEMINFO_FIXTURE;
      },
      readdir: () => ['thermal_zone0'],
      statfs: (p) => {
        statfsCalls.push(p);
        return { bsize: 4096, blocks: 1000, bfree: 250, bavail: 200 };
      },
      execFn: new Error('df missing'),
    })
  ).collect();

  assert.deepEqual(snap, {
    cpu: { model: 'Fake Xeon', cores: 1, usagePct: 30, perCore: [30] },
    mem: {
      totalBytes: 16 * GIB,
      usedBytes: 12 * GIB,
      availableBytes: 4 * GIB,
      usedPct: 75,
      swapTotalBytes: 0,
      swapUsedBytes: 0,
      swapUsedPct: 0,
    },
    load: [0, 0, 0],
    uptimeSec: 10,
    disks: [
      {
        mount: '/',
        fs: 'statfs',
        totalBytes: 1000 * 4096,
        usedBytes: 750 * 4096,
        availBytes: 200 * 4096,
        // 750 / 950 = 78.947... -> 78.9
        usedPct: 78.9,
      },
    ],
    temps: [],
  });
  assert.deepEqual(readFileCalls, []);
  assert.deepEqual(statfsCalls, ['/']);
});

test('collector: every reader throwing never throws and yields empty sections', () => {
  const boom = () => {
    throw new Error('boom');
  };
  const expected = { cpu: EMPTY_CPU, mem: ZERO_MEM, load: null, uptimeSec: 0, disks: [], temps: [] };

  const linux = createSystemCollector({
    platform: 'linux',
    cpus: boom,
    totalmem: boom,
    freemem: boom,
    loadavg: boom,
    uptime: boom,
    readFile: boom,
    readdir: boom,
    statfs: boom,
    execFn: boom,
  });
  assert.deepEqual(linux.collect(), expected);
  assert.deepEqual(linux.collect(), expected);

  const windows = createSystemCollector({
    platform: 'win32',
    cpus: boom,
    totalmem: boom,
    freemem: boom,
    loadavg: boom,
    uptime: boom,
    readFile: boom,
    readdir: boom,
    statfs: boom,
    execFn: boom,
  });
  assert.deepEqual(windows.collect(), expected);
});

test('collector: empty and garbled reader results never throw', () => {
  const expected = { cpu: EMPTY_CPU, mem: ZERO_MEM, load: null, uptimeSec: 0, disks: [], temps: [] };
  const empty = createSystemCollector({
    platform: 'linux',
    cpus: () => [],
    totalmem: () => 0,
    freemem: () => 0,
    loadavg: () => [],
    uptime: () => undefined,
    readFile: () => '',
    readdir: () => [],
    statfs: () => null,
    execFn: () => '',
  });
  assert.deepEqual(empty.collect(), expected);

  const garbage = createSystemCollector({
    platform: 'linux',
    cpus: () => 'nope',
    totalmem: () => 'abc',
    freemem: () => NaN,
    loadavg: () => [NaN, 1, 2],
    uptime: () => -5,
    readFile: () => 12345,
    readdir: () => 'not-an-array',
    statfs: () => 'nope',
    execFn: () => 'garbage df output',
  });
  assert.deepEqual(garbage.collect(), expected);

  // cpus entries that are not objects are tolerated as zero-time cores.
  const oddCores = createSystemCollector(baseOpts({ cpus: () => [null, { model: 'M' }] })).collect();
  assert.deepEqual(oddCores.cpu, { model: null, cores: 2, usagePct: 0, perCore: [0, 0] });

  // Garbage-shaped meminfo still yields the full mem shape.
  const garbageMem = createSystemCollector(baseOpts({ totalmem: () => 1000, freemem: () => 5000, readFile: () => 'x: y' })).collect();
  assert.deepEqual(garbageMem.mem, {
    totalBytes: 1000,
    usedBytes: 0,
    availableBytes: 1000,
    usedPct: 0,
    swapTotalBytes: 0,
    swapUsedBytes: 0,
    swapUsedPct: 0,
  });

  // loadavg with non-finite members is treated as unavailable.
  assert.equal(createSystemCollector(baseOpts({ loadavg: () => [NaN, 0, 0] })).collect().load, null);
  assert.equal(createSystemCollector(baseOpts({ loadavg: () => 'nope' })).collect().load, null);
});

test('collector: linux mem falls back to totalmem/freemem when meminfo disagrees or is unreadable', () => {
  // Meminfo describes a different machine (e.g. container view): totalmem/freemem win, swap still reported.
  const mismatch = createSystemCollector(
    baseOpts({
      totalmem: () => 2 * GIB,
      freemem: () => 512 * 1024 * 1024,
      readFile: () => MEMINFO_FIXTURE,
    })
  ).collect();
  assert.deepEqual(mismatch.mem, {
    totalBytes: 2 * GIB,
    usedBytes: 2 * GIB - 512 * 1024 * 1024,
    availableBytes: 512 * 1024 * 1024,
    usedPct: 75,
    swapTotalBytes: 4 * GIB,
    swapUsedBytes: 1 * GIB,
    swapUsedPct: 25,
  });

  // Unreadable meminfo: no swap, totalmem/freemem used.
  const unreadable = createSystemCollector(
    baseOpts({
      totalmem: () => 2 * GIB,
      freemem: () => 2 * GIB + 123,
      readFile: () => null,
    })
  ).collect();
  assert.deepEqual(unreadable.mem, {
    totalBytes: 2 * GIB,
    usedBytes: 0,
    availableBytes: 2 * GIB,
    usedPct: 0,
    swapTotalBytes: 0,
    swapUsedBytes: 0,
    swapUsedPct: 0,
  });

  // totalmem failing on linux but meminfo readable: the kernel numbers are adopted.
  const brokenTotal = createSystemCollector(
    baseOpts({
      totalmem: () => {
        throw new Error('no totalmem');
      },
      freemem: () => 0,
      readFile: () => MEMINFO_FIXTURE,
    })
  ).collect();
  assert.equal(brokenTotal.mem.totalBytes, 16 * GIB);
  assert.equal(brokenTotal.mem.availableBytes, 8 * GIB);
  assert.equal(brokenTotal.mem.usedPct, 50);
});

// ---------------------------------------------------------------------------
// collector: real defaults
// ---------------------------------------------------------------------------

test('collector: real defaults return a well-formed snapshot', () => {
  const collector = createSystemCollector();
  const first = collector.collect();
  const second = collector.collect(first);
  for (const snap of [first, second]) {
    assert.deepEqual(Object.keys(snap).sort(), ['cpu', 'disks', 'load', 'mem', 'temps', 'uptimeSec']);

    assert.ok(snap.cpu.model === null || typeof snap.cpu.model === 'string');
    assert.ok(Number.isInteger(snap.cpu.cores) && snap.cpu.cores >= 0);
    assert.equal(snap.cpu.perCore.length, snap.cpu.cores);
    assert.ok(snap.cpu.usagePct >= 0 && snap.cpu.usagePct <= 100);
    for (const pct of snap.cpu.perCore) assert.ok(typeof pct === 'number' && pct >= 0 && pct <= 100);

    assert.ok(snap.mem.totalBytes >= 0 && snap.mem.availableBytes >= 0 && snap.mem.usedBytes >= 0);
    assert.equal(snap.mem.usedBytes + snap.mem.availableBytes, snap.mem.totalBytes);
    assert.ok(snap.mem.usedPct >= 0 && snap.mem.usedPct <= 100);
    assert.ok(snap.mem.swapUsedBytes <= snap.mem.swapTotalBytes);
    assert.ok(snap.mem.swapUsedPct >= 0 && snap.mem.swapUsedPct <= 100);

    assert.ok(snap.load === null || (Array.isArray(snap.load) && snap.load.length === 3));
    assert.ok(Number.isInteger(snap.uptimeSec) && snap.uptimeSec >= 0);

    assert.ok(Array.isArray(snap.disks));
    for (const disk of snap.disks) {
      assert.equal(typeof disk.mount, 'string');
      assert.equal(typeof disk.fs, 'string');
      assert.ok(disk.totalBytes > 0 && disk.usedBytes >= 0 && disk.availBytes >= 0);
      assert.ok(disk.usedPct >= 0 && disk.usedPct <= 100);
    }

    assert.ok(Array.isArray(snap.temps));
    for (const temp of snap.temps) {
      assert.equal(typeof temp.label, 'string');
      assert.equal(typeof temp.celsius, 'number');
    }
  }

  // The default collector keeps its own CPU snapshot, so round1 values stay in range.
  for (const pct of [first.cpu.usagePct, ...first.cpu.perCore, ...second.cpu.perCore]) {
    assert.equal(pct, round1(pct));
  }
});

// ---------------------------------------------------------------------------
// collector: prev cpu times snapshot
// ---------------------------------------------------------------------------

const PREV_S1 = [
  coreTimes({ user: 100, sys: 100, idle: 800 }),
  coreTimes({ user: 300, sys: 100, idle: 600 }),
];
const PREV_S2 = [
  coreTimes({ user: 150, sys: 120, idle: 930 }),
  coreTimes({ user: 310, sys: 110, idle: 880 }),
];
// Deltas S1 -> S2: core0 busy +70 / total +200 = 35 %, core1 busy +20 / total +300 = 6.7 %,
// aggregate 90 / 500 = 18 %.
const PREV_DELTA = { model: 'Fake Xeon', cores: 2, usagePct: 18, perCore: [35, 6.7] };
// S2 since boot: core0 270/1200 = 22.5 %, core1 420/1300 = 32.3 %, aggregate 690/2500 = 27.6 %.
const PREV_S2_BOOT = { model: 'Fake Xeon', cores: 2, usagePct: 27.6, perCore: [22.5, 32.3] };

test('collector cpu: deltas from a prev cpu times snapshot ({ model, speed, times })', () => {
  // Own snapshot shape: { cpu: { times: [{ model, speed, times }, ...] } }.
  const viaCpuTimes = createSystemCollector(baseOpts({ cpus: () => PREV_S2 })).collect({
    cpu: { model: 'Fake Xeon', speed: 2400, times: PREV_S1 },
  });
  assert.deepEqual(viaCpuTimes.cpu, PREV_DELTA);

  // Raw os.cpus()-shaped array as prev.
  const viaArray = createSystemCollector(baseOpts({ cpus: () => PREV_S2 })).collect(PREV_S1);
  assert.deepEqual(viaArray.cpu, PREV_DELTA);

  // Bare per-core times objects under prev.times.
  const viaBare = createSystemCollector(baseOpts({ cpus: () => PREV_S2 })).collect({
    times: [PREV_S1[0].times, PREV_S1[1].times],
  });
  assert.deepEqual(viaBare.cpu, PREV_DELTA);

  // Single core cpu entry: prev { model, speed, times: { user, nice, sys, idle, irq } }.
  const singlePrev = { model: 'Fake Xeon', speed: 2400, times: { user: 10, nice: 0, sys: 0, idle: 90, irq: 0 } };
  const singleCur = [coreTimes({ user: 20, sys: 10, idle: 120 })]; // +50 total, +30 idle -> 20/50 busy
  const single = createSystemCollector(baseOpts({ cpus: () => singleCur })).collect(singlePrev);
  assert.deepEqual(single.cpu, { model: 'Fake Xeon', cores: 1, usagePct: 40, perCore: [40] });

  // The returned cpu carries the raw counters for the next prev as a non-enumerable times array.
  assert.ok(Array.isArray(viaCpuTimes.cpu.times));
  assert.deepEqual(Object.keys(viaCpuTimes.cpu), ['model', 'cores', 'usagePct', 'perCore']);
  assert.deepEqual(Object.keys(viaCpuTimes.cpu.times[0]), ['model', 'speed', 'times']);
  assert.deepEqual(
    viaCpuTimes.cpu.times,
    PREV_S2.map((c) => ({ model: c.model, speed: c.speed, times: { ...c.times } }))
  );
  assert.equal('times' in JSON.parse(JSON.stringify(viaCpuTimes.cpu)), false);
});

test('collector cpu: prev snapshot handoff, explicit prev wins over internal baseline', () => {
  // First snapshot from one collector drives the delta of a fresh collector.
  const first = createSystemCollector(baseOpts({ cpus: seqCpus([PREV_S1, PREV_S2]) })).collect();
  assert.deepEqual(first.cpu, { model: 'Fake Xeon', cores: 2, usagePct: 30, perCore: [20, 40] });
  const handedOff = createSystemCollector(baseOpts({ cpus: () => PREV_S2 })).collect(first);
  assert.deepEqual(handedOff.cpu, PREV_DELTA);

  // Explicit prev equal to the current counters overrides the internal baseline:
  // zero delta falls back to since-boot for S2, not the S1 -> S2 delta.
  const collector = createSystemCollector(baseOpts({ cpus: seqCpus([PREV_S1, PREV_S2]) }));
  collector.collect();
  const zeroDelta = collector.collect({ cpu: { model: 'Fake Xeon', speed: 2400, times: PREV_S2 } });
  assert.deepEqual(zeroDelta.cpu, PREV_S2_BOOT);

  // A prev whose core count does not match the current cpus() is ignored in
  // favour of the collector's own matching baseline.
  const mismatch = createSystemCollector(baseOpts({ cpus: seqCpus([PREV_S1, PREV_S2]) }));
  mismatch.collect();
  const afterMismatch = mismatch.collect({ cpu: { times: [PREV_S1[0]] } });
  assert.deepEqual(afterMismatch.cpu, PREV_DELTA);

  // A core whose model differs from the prev entry restarts from since-boot,
  // the other core still uses its delta: (70 + 420) / (200 + 1300) = 32.7 %.
  const modelMismatch = createSystemCollector(baseOpts({ cpus: () => PREV_S2 })).collect({
    cpu: { times: [PREV_S1[0], { ...PREV_S1[1], model: 'Other CPU' }] },
  });
  assert.deepEqual(modelMismatch.cpu, { model: 'Fake Xeon', cores: 2, usagePct: 32.7, perCore: [35, 32.3] });
});

// ---------------------------------------------------------------------------
// defaultExecFn + thermal ordering
// ---------------------------------------------------------------------------

const EXEC_OPTS = {
  timeout: 1500,
  encoding: 'utf8',
  windowsHide: true,
  stdio: ['ignore', 'pipe', 'ignore'],
  maxBuffer: 1024 * 1024,
};

test('defaultExecFn: returns stdout, keeps complete df rows after a non-zero exit, null otherwise', () => {
  // Success: stdout is returned as text.
  const ok = defaultExecFn(process.execPath, ['-e', 'process.stdout.write("row1\\nrow2\\n")'], EXEC_OPTS);
  assert.equal(ok, 'row1\nrow2\n');

  // Non-zero exit with rows on stdout (df when one unrelated mount is denied):
  // the rows survive instead of dropping the whole disk list to the fallback.
  const partial = defaultExecFn(
    process.execPath,
    [
      '-e',
      'process.stdout.write("Filesystem 1024-blocks Used Available Capacity Mounted on\\n/dev/sda1 100 50 50 50% /\\n/dev/sdb1 200 100 100 50% /var\\n"); process.exit(1)',
    ],
    EXEC_OPTS
  );
  assert.equal(typeof partial, 'string');
  assert.deepEqual(parseDf(partial).map((d) => [d.fs, d.mount, d.usedPct]), [
    ['/dev/sda1', '/', 50],
    ['/dev/sdb1', '/var', 50],
  ]);

  // Non-zero exit with Buffer stdout (encoding: 'buffer') is decoded to a string.
  const bufPartial = defaultExecFn(
    process.execPath,
    ['-e', 'process.stdout.write("plain\\n"); process.exit(3)'],
    { ...EXEC_OPTS, encoding: 'buffer' }
  );
  assert.equal(bufPartial, 'plain\n');

  // Non-zero exit with nothing on stdout, missing binary and timeout all yield null.
  const silentFail = defaultExecFn(process.execPath, ['-e', 'process.exit(2)'], EXEC_OPTS);
  assert.equal(silentFail, null);
  const whitespaceOnly = defaultExecFn(process.execPath, ['-e', 'process.stdout.write("  \\n"); process.exit(2)'], EXEC_OPTS);
  assert.equal(whitespaceOnly, null);
  const missing = defaultExecFn('mothlight-definitely-not-a-command', [], EXEC_OPTS);
  assert.equal(missing, null);
  const started = Date.now();
  const timedOut = defaultExecFn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { ...EXEC_OPTS, timeout: 150 });
  assert.equal(timedOut, null);
  assert.ok(Date.now() - started < 5000, 'timeout must abort the child promptly');
});

test('collector: flat single-core times object as prev drives the delta', () => {
  // A prev shaped like one core's raw times (no { model, speed, times } wrapper).
  const cur = [coreTimes({ user: 150, sys: 10, idle: 1040 })]; // +200 total, +140 idle -> 60/200 busy
  const collector = createSystemCollector(baseOpts({ cpus: () => cur }));
  const prev = { model: 'Fake Xeon', speed: 2400, user: 100, nice: 0, sys: 0, idle: 900, irq: 0 };
  assert.deepEqual(collector.collect(prev).cpu, { model: 'Fake Xeon', cores: 1, usagePct: 30, perCore: [30] });
});

test('collector (linux without procfs/sysfs): default readFile/readdir failures degrade gracefully', () => {
  const missing = path.join(os.tmpdir(), 'mothlight-no-such-dir-for-system-tests');
  const collector = createSystemCollector({
    platform: 'linux',
    cpus: () => [coreTimes({ user: 20, sys: 10, idle: 70 })],
    totalmem: () => 8 * GIB,
    freemem: () => 2 * GIB,
    loadavg: () => [0.1, 0.2, 0.3],
    uptime: () => 55.5,
    hostProc: `${missing}/`, // trailing slash is trimmed; meminfo read fails -> os.freemem fallback, no swap
    thermalDir: `${missing}/thermal`,
    statfs: () => FALLBACK_STAT,
    execFn: () => null,
  });
  const snap = collector.collect();
  assert.deepEqual(snap, {
    cpu: { model: 'Fake Xeon', cores: 1, usagePct: 30, perCore: [30] },
    mem: {
      totalBytes: 8 * GIB,
      usedBytes: 6 * GIB,
      availableBytes: 2 * GIB,
      usedPct: 75,
      swapTotalBytes: 0,
      swapUsedBytes: 0,
      swapUsedPct: 0,
    },
    load: [0.1, 0.2, 0.3],
    uptimeSec: 55,
    disks: [FALLBACK_DISK],
    temps: [],
  });
});

test('collector (linux): thermal zones are ordered numerically (zone2 before zone10)', () => {
  const files = {
    '/sys/class/thermal/thermal_zone0/temp': '40000\n',
    '/sys/class/thermal/thermal_zone1/temp': '41000\n',
    '/sys/class/thermal/thermal_zone2/temp': '42000\n',
    '/sys/class/thermal/thermal_zone10/temp': '50000\n',
  };
  const collector = createSystemCollector(
    baseOpts({
      readFile: (p) => (Object.prototype.hasOwnProperty.call(files, p) ? files[p] : null),
      readdir: () => ['thermal_zone10', 'thermal_zone2', 'thermal_zone1', 'thermal_zone0'],
    })
  );
  assert.deepEqual(collector.collect().temps, [
    { label: 'thermal_zone0', celsius: 40 },
    { label: 'thermal_zone1', celsius: 41 },
    { label: 'thermal_zone2', celsius: 42 },
    { label: 'thermal_zone10', celsius: 50 },
  ]);
});

// ---------------------------------------------------------------------------
// parser resilience, guest time, injected paths
// ---------------------------------------------------------------------------

test('parsers: zero-argument calls return empty shapes', () => {
  assert.deepEqual(parseMeminfo(), ZERO_MEM);
  assert.deepEqual(parseDf(), []);
  assert.deepEqual(parseProcStat(), { total: null, cores: [] });
  assert.equal(parseThermal(), null);
});

test('parseDf: df diagnostic lines are skipped even when they look like rows', () => {
  const text = [
    'Filesystem 1024-blocks Used Available Capacity Mounted on',
    'df: /mnt/nfs 100 50 50 50% /mnt/nfs',
    '/dev/sda1 1000 400 600 40% /',
    'df: /mnt/other: 100 50 50 50% /mnt/other',
    'df: /mnt/stale: Stale file handle',
    '   2048 1024 1024 50% /mnt/orphan',
  ].join('\n');
  assert.deepEqual(parseDf(text), [
    { mount: '/', fs: '/dev/sda1', totalBytes: 1000 * KIB, usedBytes: 400 * KIB, availBytes: 600 * KIB, usedPct: 40 },
  ]);
  // A diagnostic line right after a wrapped name discards the pending name.
  assert.deepEqual(parseDf('//nas/long-name\ndf: /mnt/x 100 50 50 50% /mnt/x\n   100 50 50 50% /mnt/x'), []);
});

test('parseThermal: Buffer readings inside array entries are decoded', () => {
  assert.deepEqual(
    parseThermal([
      { label: 'thermal_zone0', temp: Buffer.from('41000\n', 'utf8') },
      ['thermal_zone1', Buffer.from('39.5')],
    ]),
    [
      { label: 'thermal_zone0', celsius: 41 },
      { label: 'thermal_zone1', celsius: 39.5 },
    ]
  );
});

test('collector cpu: guest/guest_nice time inside user/nice is not double-counted', () => {
  // Since boot: 100 busy (50 of it guest, 30 guest_nice) of 200 total = 50%.
  const boot = createSystemCollector(
    baseOpts({
      cpus: () => [
        { model: 'Fake Xeon', speed: 2400, times: { user: 100, nice: 0, sys: 0, idle: 100, guest: 50, guestNice: 0, guest_nice: 30 } },
      ],
    })
  ).collect();
  assert.deepEqual(boot.cpu, { model: 'Fake Xeon', cores: 1, usagePct: 50, perCore: [50] });

  // Deltas: user +100 (guest +40 inside), idle +100 -> 100 busy of 200 = 50%.
  const delta = createSystemCollector(
    baseOpts({
      cpus: () => [
        { model: 'Fake Xeon', speed: 2400, times: { user: 200, nice: 0, sys: 0, idle: 200, guest: 90, guestNice: 0 } },
      ],
    })
  ).collect({
    cpu: {
      times: [{ model: 'Fake Xeon', speed: 2400, times: { user: 100, nice: 0, sys: 0, idle: 100, guest: 50, guestNice: 0 } }],
    },
  });
  assert.deepEqual(delta.cpu, { model: 'Fake Xeon', cores: 1, usagePct: 50, perCore: [50] });
});

test('collector cpu: iowait counts as idle in since-boot and delta math', () => {
  const core = (user, sys, idle, iowait) => ({ model: 'Fake Xeon', speed: 2400, times: { user, nice: 0, sys, idle, iowait, irq: 0 } });

  // Since boot: busy 20 / total 180 = 11.1%.
  const boot = createSystemCollector(baseOpts({ cpus: () => [core(20, 0, 100, 60)] })).collect();
  assert.deepEqual(boot.cpu, { model: 'Fake Xeon', cores: 1, usagePct: 11.1, perCore: [11.1] });

  // Deltas: user +20, sys +20, idle +120, iowait +60 -> busy 40 / total 220 = 18.2%.
  const delta = createSystemCollector(baseOpts({ cpus: () => [core(40, 20, 220, 120)] })).collect({
    cpu: { times: [core(20, 0, 100, 60)] },
  });
  assert.deepEqual(delta.cpu, { model: 'Fake Xeon', cores: 1, usagePct: 18.2, perCore: [18.2] });
});

test('collector cpu: zeroed counters never divide by zero', () => {
  const snap = createSystemCollector(
    baseOpts({ cpus: () => [{ model: 'Idle', speed: 0, times: { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 } }] })
  ).collect();
  assert.deepEqual(snap.cpu, { model: 'Idle', cores: 1, usagePct: 0, perCore: [0] });
});

test('collector cpu: single-core prev under prev.cpu.times takes model/speed from prev.cpu', () => {
  const cur = [coreTimes({ user: 80, sys: 20, idle: 100 })]; // total 200, since-boot 50%
  const prevTimes = { user: 10, nice: 0, sys: 0, idle: 90, irq: 0 }; // total 100

  // Matching model: delta busy +90 / total +100 = 90%.
  const matching = createSystemCollector(baseOpts({ cpus: () => cur })).collect({
    cpu: { model: 'Fake Xeon', speed: 2400, times: prevTimes },
  });
  assert.deepEqual(matching.cpu, { model: 'Fake Xeon', cores: 1, usagePct: 90, perCore: [90] });

  // Different model: the baseline does not apply, so since-boot is used instead.
  const mismatch = createSystemCollector(baseOpts({ cpus: () => cur })).collect({
    cpu: { model: 'Other CPU', speed: 2400, times: prevTimes },
  });
  assert.deepEqual(mismatch.cpu, { model: 'Fake Xeon', cores: 1, usagePct: 50, perCore: [50] });
});

test('collector: loadavg with fewer than three values is unavailable; numeric strings convert', () => {
  assert.equal(createSystemCollector(baseOpts({ loadavg: () => [0.5, 0.4] })).collect().load, null);
  assert.deepEqual(createSystemCollector(baseOpts({ loadavg: () => ['0.75', '0.5', '0.25'] })).collect().load, [0.75, 0.5, 0.25]);
});

test('collector (win32): BigInt statfs fields convert on the drive-letter branch', () => {
  const snap = createSystemCollector(
    baseOpts({
      platform: 'win32',
      loadavg: () => [0, 0, 0],
      statfs: (p) => {
        if (p === 'C:\\') return { bsize: 4096n, blocks: 1000n, bfree: 400n, bavail: 300n };
        throw new Error('ENOENT');
      },
    })
  ).collect();
  assert.equal(snap.load, null);
  assert.deepEqual(snap.disks, [
    {
      mount: 'C:\\',
      fs: 'local',
      totalBytes: 1000 * 4096,
      usedBytes: 600 * 4096,
      availBytes: 300 * 4096,
      // 600 / 900 = 66.666... -> 66.7
      usedPct: 66.7,
    },
  ]);
});

test('collector: custom hostProc and thermalDir are honored (trailing slashes trimmed)', () => {
  const files = {
    '/host/proc/meminfo': [
      'MemTotal:        4194304 kB',
      'MemAvailable:    1048576 kB',
      'SwapTotal:       2097152 kB',
      'SwapFree:        1572864 kB',
    ].join('\n'),
    '/host/thermal/thermal_zone0/temp': '52000\n',
  };
  const readFileCalls = [];
  const readdirCalls = [];
  const collector = createSystemCollector(
    baseOpts({
      hostProc: '/host/proc/',
      thermalDir: '/host/thermal/',
      totalmem: () => 4 * GIB,
      freemem: () => 3 * GIB,
      readFile: (p) => {
        readFileCalls.push(p);
        return Object.prototype.hasOwnProperty.call(files, p) ? files[p] : null;
      },
      readdir: (p) => {
        readdirCalls.push(p);
        return p === '/host/thermal' ? ['thermal_zone0'] : [];
      },
    })
  );
  const snap = collector.collect();
  assert.deepEqual(snap.mem, {
    totalBytes: 4 * GIB,
    usedBytes: 3 * GIB,
    availableBytes: 1 * GIB,
    usedPct: 75,
    swapTotalBytes: 2 * GIB,
    swapUsedBytes: 512 * 1024 * 1024,
    swapUsedPct: 25,
  });
  assert.deepEqual(snap.temps, [{ label: 'thermal_zone0', celsius: 52 }]);
  assert.ok(readFileCalls.includes('/host/proc/meminfo'));
  assert.ok(readFileCalls.includes('/host/thermal/thermal_zone0/temp'));
  assert.deepEqual(readdirCalls, ['/host/thermal']);
});

test('collector (unix): Buffer df output is parsed and exec options are fixed', () => {
  const exec = makeExec(Buffer.from(DF_FIXTURE.replace(/\n/g, '\r\n'), 'utf8'));
  const collector = createSystemCollector(
    baseOpts({
      execFn: exec,
      statfs: () => {
        throw new Error('statfs should not be consulted');
      },
    })
  );
  const snap = collector.collect();
  assert.deepEqual(snap.disks, DF_COLLECTED_DISKS);
  assert.equal(exec.calls.length, 1);
  assert.deepEqual(exec.calls[0], {
    file: 'df',
    args: ['-kP'],
    options: {
      timeout: 1500,
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 1024 * 1024,
      env: { ...process.env, LC_ALL: 'C', LANG: 'C' },
    },
  });
});

test('collector (unix): df is pinned to the C locale and keeps the inherited environment', () => {
  const exec = makeExec(DF_FIXTURE);
  createSystemCollector(baseOpts({ execFn: exec })).collect();
  const { env } = exec.calls[0].options;
  assert.equal(env.LC_ALL, 'C');
  assert.equal(env.LANG, 'C');
  // The inherited environment is passed through (same keys as process.env).
  assert.deepEqual(Object.keys(env).sort(), Array.from(new Set([...Object.keys(process.env), 'LC_ALL', 'LANG'])).sort());
});

test('defaultExecFn: applies its own 1500 ms timeout and utf8 decoding without options', () => {
  // Called directly with no options (or null): stdout comes back as a string.
  const ok = defaultExecFn(process.execPath, ['-e', 'process.stdout.write("plain\\n")']);
  assert.equal(ok, 'plain\n');
  const viaNull = defaultExecFn(process.execPath, ['-e', 'process.stdout.write("ok")'], null);
  assert.equal(viaNull, 'ok');

  // The wrapper's built-in timeout aborts a hung child even without caller options.
  const started = Date.now();
  const timedOut = defaultExecFn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)']);
  assert.equal(timedOut, null);
  assert.ok(Date.now() - started < 5000, 'default timeout must abort the child promptly');

  // Explicit defined options still win over the defaults.
  const override = defaultExecFn(process.execPath, ['-e', 'process.stdout.write("x")'], { encoding: 'buffer' });
  assert.equal(Buffer.isBuffer(override), true);
  assert.equal(override.toString('utf8'), 'x');
});

test('collector: non-callable execFn (null) is treated as unavailable df and falls back to statfs', () => {
  const statfsCalls = [];
  const snap = createSystemCollector(
    baseOpts({
      execFn: null,
      statfs: (p) => {
        statfsCalls.push(p);
        return FALLBACK_STAT;
      },
    })
  ).collect();
  assert.deepEqual(snap.disks, [FALLBACK_DISK]);
  assert.deepEqual(statfsCalls, ['/']);
});

test('collector cpu: a prev snapshot without raw times (JSON round-trip) uses the own last counters', () => {
  // Same collector: the JSON round-tripped prev has no hidden times, so the
  // collector's own baseline provides the delta.
  const collector = createSystemCollector(baseOpts({ cpus: seqCpus([PREV_S1, PREV_S2]) }));
  const first = collector.collect();
  const roundTripped = JSON.parse(JSON.stringify(first));
  assert.equal('times' in roundTripped.cpu, false);
  const second = collector.collect(roundTripped);
  assert.deepEqual(second.cpu, PREV_DELTA);

  // A fresh collector given only the round-tripped snapshot has no baseline:
  // it reports usage since boot for the current counters.
  const fresh = createSystemCollector(baseOpts({ cpus: () => PREV_S2 })).collect(roundTripped);
  assert.deepEqual(fresh.cpu, PREV_S2_BOOT);
});
