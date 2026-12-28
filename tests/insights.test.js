'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { evaluate, SEVERITY_ORDER, THRESHOLDS, _format } = require('../src/insights.js');

const KIB = 1024;
const MIB = 1024 * KIB;
const GIB = 1024 * MIB;
const TIB = 1024 * GIB;

const SEV_RANK = { warn: 0, notice: 1, note: 2 };

function disk(mount, usedPct, over = {}) {
  const totalBytes = over.totalBytes ?? 100 * GIB;
  const availBytes = over.availBytes ?? Math.round(totalBytes * (1 - usedPct / 100));
  return { mount, fs: 'ext4', totalBytes, usedBytes: totalBytes - availBytes, availBytes, usedPct, ...over };
}

// A calm live snapshot with one log source, so no rule fires unless a test says so.
function makeInput(over = {}) {
  const s = over.system || {};
  const n = over.network || {};
  const l = over.logs || {};
  const ls = over.logStats || {};
  const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
  return {
    system: {
      cpu: { model: 'test cpu', cores: 4, usagePct: 10, perCore: [10, 10, 10, 10], ...(s.cpu || {}) },
      mem: {
        totalBytes: 8 * GIB,
        usedBytes: 2 * GIB,
        availableBytes: 6 * GIB,
        usedPct: 25,
        swapTotalBytes: 2 * GIB,
        swapUsedBytes: 0,
        swapUsedPct: 0,
        ...(s.mem || {}),
      },
      load: has(s, 'load') ? s.load : [0.5, 0.4, 0.3],
      uptimeSec: has(s, 'uptimeSec') ? s.uptimeSec : 3600,
      disks: has(s, 'disks') ? s.disks : [disk('/', 40)],
    },
    network: { interfaces: [], ports: [], connections: {}, ...n },
    processes: over.processes ?? [],
    logs: { sources: [{ id: 'app', name: 'app.log', kind: 'file', path: '/srv/app/app.log' }], ...l },
    dbs: over.dbs ?? [],
    logStats: { errors5m: 0, errorsPrev5m: 0, topErrorSource: null, ...ls },
    mode: over.mode ?? 'live',
    justStarted: over.justStarted ?? false,
  };
}

function find(insights, id) {
  return insights.find((i) => i.id === id);
}

function assertShape(insights) {
  assert.ok(Array.isArray(insights), 'evaluate returns an array');
  for (const ins of insights) {
    assert.equal(typeof ins.id, 'string');
    assert.ok(ins.id.length > 0, 'id is non-empty');
    assert.ok(Object.prototype.hasOwnProperty.call(SEVERITY_ORDER, ins.severity), `known severity: ${ins.severity}`);
    assert.equal(typeof ins.title, 'string');
    assert.ok(ins.title.length > 0, `title is non-empty for ${ins.id}`);
    assert.equal(typeof ins.detail, 'string');
    assert.ok(ins.detail.length > 0, `detail is non-empty for ${ins.id}`);
    assert.ok(Array.isArray(ins.evidence), `evidence is an array for ${ins.id}`);
    for (const line of ins.evidence) assert.equal(typeof line, 'string', `evidence entries are strings for ${ins.id}`);
  }
}

function assertSorted(insights) {
  for (let i = 1; i < insights.length; i++) {
    const a = insights[i - 1];
    const b = insights[i];
    const ra = SEV_RANK[a.severity];
    const rb = SEV_RANK[b.severity];
    assert.ok(ra < rb || (ra === rb && a.id <= b.id), `${a.id}/${a.severity} must come before ${b.id}/${b.severity}`);
  }
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

function evaluateChecked(input) {
  const out = evaluate(input);
  assertShape(out);
  assertSorted(out);
  return out;
}

// ------------------------------------------------------------------ exports

test('exports evaluate, SEVERITY_ORDER, THRESHOLDS and _format with the documented values', () => {
  assert.equal(typeof evaluate, 'function');
  assert.deepEqual(SEVERITY_ORDER, { warn: 0, notice: 1, note: 2 });
  assert.equal(THRESHOLDS.diskNoticePct, 85);
  assert.equal(THRESHOLDS.diskWarnPct, 92);
  assert.equal(THRESHOLDS.memNoticePct, 88);
  assert.equal(THRESHOLDS.memWarnPct, 95);
  assert.equal(THRESHOLDS.swapNoticePct, 60);
  assert.equal(THRESHOLDS.loadNoticeFactor, 1);
  assert.equal(THRESHOLDS.loadWarnFactor, 2);
  assert.equal(THRESHOLDS.cpuNoticePct, 90);
  assert.equal(THRESHOLDS.procNoticePct, 95);
  assert.equal(THRESHOLDS.logErrorsNotice, 5);
  assert.equal(THRESHOLDS.logErrorsWarn, 25);
  assert.equal(THRESHOLDS.sqliteWalNoticeBytes, 32 * MIB);
  assert.equal(THRESHOLDS.sqliteWalWarnBytes, 256 * MIB);
  assert.equal(THRESHOLDS.sqliteBigTableRows, 1000000);
  assert.equal(THRESHOLDS.recentBootSec, 600);
  assert.equal(THRESHOLDS.maxPortInsights, 8);
  for (const name of ['fmtPct', 'fmtBytes', 'fmtRows', 'fmtDuration']) {
    assert.equal(typeof _format[name], 'function', `_format.${name}`);
  }
});

// ------------------------------------------------------------------ disk-high

test('disk-high: below 85% is quiet, 85% is a notice, 92% is a warn', () => {
  const cases = [
    [84.9, null],
    [85, 'notice'],
    [91.9, 'notice'],
    [92, 'warn'],
    [99.9, 'warn'],
  ];
  for (const [pct, expected] of cases) {
    const out = evaluateChecked(makeInput({ system: { disks: [disk('/', pct)] } }));
    const ins = find(out, 'disk-high');
    if (expected === null) {
      assert.equal(ins, undefined, `disk ${pct}% must not fire`);
      assert.ok(find(out, 'all-clear'), 'quiet disk leaves all-clear');
    } else {
      assert.ok(ins, `disk ${pct}% must fire`);
      assert.equal(ins.severity, expected, `disk ${pct}% severity`);
      assert.equal(ins.title, `Disk / is ${pct}% full`);
      assert.equal(ins.evidence.length, 1);
      assert.equal(ins.detail.includes('writes can start failing soon'), expected === 'warn');
    }
  }
});

test('disk-high: the worst disk sets title and severity, evidence lists every disk at or above 85%', () => {
  const disks = [
    disk('/home', 84.9),
    disk('/', 88, { totalBytes: 200 * GIB, availBytes: 24 * GIB }),
    disk('/var', 93, { totalBytes: 100 * GIB, availBytes: 7 * GIB }),
    disk('/boot', 85, { totalBytes: 1 * GIB, availBytes: 153.6 * MIB }),
  ];
  const out = evaluateChecked(makeInput({ system: { disks } }));
  const ins = find(out, 'disk-high');
  assert.ok(ins);
  assert.equal(ins.severity, 'warn');
  assert.equal(ins.title, 'Disk /var is 93% full');
  assert.ok(ins.detail.includes('Only 7.0 GiB is free on /var (100 GiB total).'));
  assert.equal(ins.evidence.length, 3);
  assert.match(ins.evidence[0], /^\/var\b.*93% used.*7\.0 GiB free of 100 GiB$/);
  assert.match(ins.evidence[1], /^\/ .*88% used.*24 GiB free of 200 GiB$/);
  assert.match(ins.evidence[2], /^\/boot\b.*85% used.*154 MiB free of 1\.0 GiB$/);
  assert.ok(!ins.evidence.some((line) => line.includes('/home')));

  const notice = find(evaluateChecked(makeInput({ system: { disks: [disk('/', 85), disk('/var', 86)] } })), 'disk-high');
  assert.equal(notice.severity, 'notice');
  assert.equal(notice.title, 'Disk /var is 86% full');
  assert.equal(notice.evidence.length, 2);
  assert.match(notice.evidence[0], /^\/var\b/);
  assert.match(notice.evidence[1], /^\/ /);
});

test('disk-high and all-clear keep plain wording when a mount label is missing or not text', () => {
  const out = evaluateChecked(makeInput({
    system: { disks: [{ mount: {}, totalBytes: 10 * GIB, availBytes: 512 * MIB, usedPct: 95 }] },
  }));
  const ins = find(out, 'disk-high');
  assert.ok(ins);
  assert.equal(ins.severity, 'warn');
  assert.equal(ins.title, 'Disk ? is 95% full');
  assert.ok(ins.detail.startsWith('Only 512 MiB is free on that disk (10 GiB total).'));
  assert.deepEqual(ins.evidence, ['? \u2014 95% used, 512 MiB free of 10 GiB']);

  const quiet = evaluateChecked(makeInput({
    system: { disks: [{ mount: ['/'], totalBytes: 10 * GIB, availBytes: 6 * GIB, usedPct: 40 }] },
  }));
  assert.deepEqual(quiet.map((i) => i.id), ['all-clear']);
  assert.equal(quiet[0].detail, 'Nothing crosses a threshold right now: CPU at 10%, memory at 25%, disk 40% on /.');
  for (const text of [ins.title, ins.detail, ...ins.evidence, quiet[0].detail]) {
    assert.ok(!text.includes('[object'), `no object leaks: ${text}`);
  }
});

// ------------------------------------------------------------------ mem-high

test('mem-high: below 88% is quiet, 88% is a notice, 95% is a warn', () => {
  const cases = [
    [87.9, null],
    [88, 'notice'],
    [94.9, 'notice'],
    [95, 'warn'],
    [99.5, 'warn'],
  ];
  for (const [pct, expected] of cases) {
    const mem = {
      usedPct: pct,
      usedBytes: Math.round(8 * GIB * pct / 100),
      availableBytes: Math.round(8 * GIB * (100 - pct) / 100),
    };
    const out = evaluateChecked(makeInput({ system: { mem } }));
    const ins = find(out, 'mem-high');
    if (expected === null) {
      assert.equal(ins, undefined, `memory ${pct}% must not fire`);
      assert.ok(find(out, 'all-clear'));
    } else {
      assert.ok(ins, `memory ${pct}% must fire`);
      assert.equal(ins.severity, expected, `memory ${pct}% severity`);
      assert.ok(ins.detail.includes(`${pct}%`), 'detail carries the used percentage');
      assert.equal(ins.title, expected === 'warn' ? 'Memory is almost full' : 'Memory is getting full');
      assert.equal(ins.detail.includes('swapping or killing processes'), expected === 'warn');
    }
  }
});

test('mem-high: evidence carries memory totals and the top three memory processes', () => {
  const processes = [
    { pid: 101, name: 'small', memPct: 1.5, rssBytes: 120 * MIB, cpuPct: 0 },
    { pid: 102, name: 'java', memPct: 30, rssBytes: 2 * GIB, cpuPct: 5 },
    { pid: 103, name: 'postgres', memPct: 20, rssBytes: 700 * MIB, cpuPct: 2 },
    { pid: 104, name: 'node', memPct: 15, rssBytes: 500 * MIB, cpuPct: 40 },
    { pid: 105, name: 'tie-small', memPct: 20, rssBytes: 300 * MIB, cpuPct: 1 },
    { pid: 106, name: 'tie-big', memPct: 20, rssBytes: 900 * MIB, cpuPct: 1 },
  ];
  const mem = { usedPct: 90, usedBytes: 7.2 * GIB, availableBytes: 0.8 * GIB };
  const out = evaluateChecked(makeInput({ system: { mem }, processes }));
  const ins = find(out, 'mem-high');
  assert.ok(ins);
  assert.equal(ins.severity, 'notice');
  assert.equal(ins.evidence.length, 4);
  assert.ok(ins.evidence[0].startsWith('used '));
  assert.ok(ins.evidence[0].includes('available '));
  assert.ok(ins.evidence[0].includes('total 8.0 GiB'));
  assert.equal(ins.evidence[1], 'java (pid 102) \u2014 30% memory, 2.0 GiB RSS');
  assert.equal(ins.evidence[2], 'tie-big (pid 106) \u2014 20% memory, 900 MiB RSS');
  assert.equal(ins.evidence[3], 'postgres (pid 103) \u2014 20% memory, 700 MiB RSS');
  assert.ok(!ins.evidence.some((line) => /small|node/.test(line)));

  const noProcs = evaluateChecked(makeInput({ system: { mem: { usedPct: 95, usedBytes: 7.6 * GIB, availableBytes: 0.4 * GIB } }, processes: [] }));
  const warn = find(noProcs, 'mem-high');
  assert.ok(warn);
  assert.equal(warn.severity, 'warn');
  assert.equal(warn.evidence.length, 1);
});

// ------------------------------------------------------------------ swap-high

test('swap-high: 60% is a notice, below is quiet, and zero or missing swap is ignored', () => {
  const cases = [
    [59.9, 2 * GIB, null],
    [60, 2 * GIB, 'notice'],
    [92.5, 2 * GIB, 'notice'],
    [100, 2 * GIB, 'notice'],
    [95, 0, null],
    [95, null, null],
    [95, undefined, null],
    [null, 2 * GIB, null],
  ];
  for (const [usedPct, total, expected] of cases) {
    const mem = {
      swapTotalBytes: total,
      swapUsedPct: usedPct,
      swapUsedBytes: total ? Math.round(total * usedPct / 100) : 0,
    };
    const out = evaluateChecked(makeInput({ system: { mem } }));
    const ins = find(out, 'swap-high');
    if (expected === null) {
      assert.equal(ins, undefined, `swap ${usedPct}% with total ${total} must not fire`);
      assert.ok(find(out, 'all-clear'));
    } else {
      assert.ok(ins, `swap ${usedPct}% must fire`);
      assert.equal(ins.severity, 'notice');
      assert.equal(ins.title, 'Swap is being used heavily');
      assert.ok(ins.detail.includes(`${usedPct}%`));
      assert.ok(ins.evidence[0].startsWith('swap used '));
    }
  }
});

// ------------------------------------------------------------------ load-high

test('load-high: above cores is a notice, above twice the cores is a warn, at or below is quiet', () => {
  const cases = [
    [3.9, 4, null],
    [4, 4, null],
    [4.01, 4, 'notice'],
    [8, 4, 'notice'],
    [8.01, 4, 'warn'],
    [12, 4, 'warn'],
    [1, 1, null],
    [1.01, 1, 'notice'],
    [2.01, 1, 'warn'],
  ];
  for (const [l1, cores, expected] of cases) {
    const out = evaluateChecked(makeInput({ system: { cpu: { cores }, load: [l1, 1, 0.5] } }));
    const ins = find(out, 'load-high');
    if (expected === null) {
      assert.equal(ins, undefined, `load ${l1} on ${cores} cores must not fire`);
      assert.ok(find(out, 'all-clear'));
    } else {
      assert.ok(ins, `load ${l1} on ${cores} cores must fire`);
      assert.equal(ins.severity, expected, `load ${l1} on ${cores} cores severity`);
      assert.ok(ins.title.includes(`${cores} core`));
      assert.ok(ins.evidence[0].includes(`load 1m ${l1.toFixed(2)}`));
      assert.ok(ins.evidence[0].includes('5m 1.00'));
      assert.ok(ins.evidence[0].includes('15m 0.50'));
      assert.ok(ins.evidence[0].includes(`cores ${cores}`));
    }
  }
});

test('load-high: null load, missing load, and zero or missing cores are ignored', () => {
  const inputs = [
    makeInput({ system: { load: null } }),
    makeInput({ system: { load: [12, 10, 8], cpu: { cores: 0 } } }),
    makeInput({ system: { load: [12, 10, 8], cpu: { cores: null } } }),
    makeInput({ system: { load: null, cpu: { cores: 0 } } }),
  ];
  for (const input of inputs) {
    const out = evaluateChecked(input);
    assert.equal(find(out, 'load-high'), undefined);
    assert.ok(find(out, 'all-clear'));
  }

  const noCores = makeInput({ system: { load: [12, 10, 8] } });
  delete noCores.system.cpu.cores;
  const out = evaluateChecked(noCores);
  assert.equal(find(out, 'load-high'), undefined);
  assert.ok(find(out, 'all-clear'));

  const noLoad = makeInput({});
  delete noLoad.system.load;
  assert.equal(find(evaluateChecked(noLoad), 'load-high'), undefined);
});

test('load-high: missing or non-numeric 5m and 15m averages read "not reported" instead of 0.00', () => {
  const one = find(evaluateChecked(makeInput({ system: { load: [9] } })), 'load-high');
  assert.ok(one);
  assert.equal(one.severity, 'warn');
  assert.deepEqual(one.evidence, ['load 1m 9.00 \u00b7 5m not reported \u00b7 15m not reported \u00b7 cores 4']);

  const partial = find(evaluateChecked(makeInput({ system: { load: [9, 6, null] } })), 'load-high');
  assert.ok(partial);
  assert.deepEqual(partial.evidence, ['load 1m 9.00 \u00b7 5m 6.00 \u00b7 15m not reported \u00b7 cores 4']);

  const bad = find(evaluateChecked(makeInput({ system: { load: [9, 'soon', {}] } })), 'load-high');
  assert.ok(bad);
  assert.deepEqual(bad.evidence, ['load 1m 9.00 \u00b7 5m not reported \u00b7 15m not reported \u00b7 cores 4']);
  assert.ok(!bad.evidence[0].includes('NaN'));
  for (const ins of [one, partial, bad]) {
    assert.ok(ins.detail.startsWith('The 1-minute load average is 9.00 with 4 cores available.'));
  }
});

// ------------------------------------------------------------------ cpu-high

test('cpu-high: overall usage at 90% is a notice, below stays quiet', () => {
  const cases = [
    [89.9, null],
    [90, 'notice'],
    [100, 'notice'],
  ];
  for (const [usagePct, expected] of cases) {
    const out = evaluateChecked(makeInput({ system: { cpu: { usagePct } } }));
    const ins = find(out, 'cpu-high');
    if (expected === null) {
      assert.equal(ins, undefined, `overall CPU ${usagePct}% must not fire`);
      assert.ok(find(out, 'all-clear'));
    } else {
      assert.ok(ins, `overall CPU ${usagePct}% must fire`);
      assert.equal(ins.severity, 'notice');
      assert.equal(ins.title, 'CPU is busy');
      assert.ok(ins.detail.includes(`${usagePct}%`));
      assert.ok(ins.detail.includes('4 cores'));
    }
  }
});

test('cpu-high: a top process at 95% fires even when overall usage is low, below does not', () => {
  const cases = [
    [94.9, null],
    [95, 'notice'],
    [120, 'notice'],
  ];
  for (const [cpuPct, expected] of cases) {
    const processes = [
      { pid: 7, name: 'node', cpuPct, rssBytes: 200 * MIB, memPct: 3 },
      { pid: 8, name: 'other', cpuPct: 20, rssBytes: 100 * MIB, memPct: 1 },
      { pid: 9, name: 'third', cpuPct: 5, rssBytes: 100 * MIB, memPct: 1 },
      { pid: 10, name: 'fourth', cpuPct: 1, rssBytes: 100 * MIB, memPct: 1 },
    ];
    const out = evaluateChecked(makeInput({ system: { cpu: { usagePct: 10 } }, processes }));
    const ins = find(out, 'cpu-high');
    if (expected === null) {
      assert.equal(ins, undefined, `top process ${cpuPct}% must not fire`);
      assert.ok(find(out, 'all-clear'));
    } else {
      assert.ok(ins, `top process ${cpuPct}% must fire`);
      assert.equal(ins.severity, 'notice');
      assert.equal(ins.title, `node is taking ${cpuPct}% CPU`);
      assert.ok(ins.detail.includes('overall CPU 10%'));
      assert.equal(ins.evidence.length, 3);
      assert.equal(ins.evidence[0], `node (pid 7) \u2014 ${cpuPct}% CPU`);
      assert.equal(ins.evidence[1], 'other (pid 8) \u2014 20% CPU');
      assert.equal(ins.evidence[2], 'third (pid 9) \u2014 5% CPU');
      assert.ok(!ins.evidence.some((line) => line.includes('fourth')));
    }
  }
});

test('cpu-high: high overall usage and a hot process together produce one insight', () => {
  const processes = [{ pid: 1, name: 'busy', cpuPct: 97, rssBytes: 100 * MIB, memPct: 2 }];
  const out = evaluateChecked(makeInput({ system: { cpu: { usagePct: 93, cores: 2 } }, processes }));
  const hits = out.filter((i) => i.id === 'cpu-high');
  assert.equal(hits.length, 1);
  assert.match(hits[0].title, /^busy is taking 97% CPU$/);
  assert.ok(hits[0].detail.includes('93%'));
  assert.ok(hits[0].detail.includes('2 cores'));
});

test('cpu-high: a process without a usable name reads "A process is taking ..." and falls back to its command', () => {
  const unnamed = evaluateChecked(makeInput({
    processes: [{ pid: 7, name: null, cpuPct: 96, rssBytes: 100 * MIB, memPct: 2 }],
  }));
  const ins = find(unnamed, 'cpu-high');
  assert.ok(ins);
  assert.equal(ins.title, 'A process is taking 96% CPU');
  assert.deepEqual(ins.evidence, ['an unknown process (pid 7) \u2014 96% CPU']);

  const fromCommand = evaluateChecked(makeInput({
    processes: [{ pid: 8, name: '   ', command: 'worker --queue mail', cpuPct: 97, memPct: 1, rssBytes: 50 * MIB }],
  }));
  const cmd = find(fromCommand, 'cpu-high');
  assert.ok(cmd);
  assert.equal(cmd.title, 'worker is taking 97% CPU');
  assert.deepEqual(cmd.evidence, ['worker (pid 8) \u2014 97% CPU']);
});

test('cpu-high: processes without a CPU share read "CPU share not reported" instead of 0% CPU', () => {
  // Windows process rows carry rssBytes but no CPU percentage.
  const processes = [
    { pid: 300, name: 'chrome', cpuPct: null, memPct: 12, rssBytes: 900 * MIB },
    { pid: 301, name: 'node', cpuPct: undefined, memPct: 8, rssBytes: 400 * MIB },
    { pid: 302, name: 'idle', cpuPct: 0, memPct: 2, rssBytes: 50 * MIB },
    { pid: 303, name: 'fourth', cpuPct: 0, memPct: 1, rssBytes: 20 * MIB },
  ];
  const out = evaluateChecked(makeInput({ system: { cpu: { usagePct: 93, cores: 4 } }, processes }));
  const ins = find(out, 'cpu-high');
  assert.ok(ins);
  assert.equal(ins.severity, 'notice');
  assert.equal(ins.title, 'CPU is busy');
  assert.equal(ins.detail, 'Overall CPU use is 93% across 4 cores.');
  assert.deepEqual(ins.evidence, [
    'chrome (pid 300) \u2014 CPU share not reported',
    'node (pid 301) \u2014 CPU share not reported',
    'idle (pid 302) \u2014 0% CPU',
  ]);
  assert.ok(!ins.evidence.some((line) => line.includes('fourth')));
  assert.ok(!ins.evidence.some((line) => /chrome|node/.test(line) && line.includes('0%')));
  for (const line of ins.evidence) assert.ok(!/NaN|undefined|\[object/.test(line));

  // Unmeasured process shares never fire cpu-high on their own.
  const quiet = evaluateChecked(makeInput({ system: { cpu: { usagePct: 10 } }, processes }));
  assert.deepEqual(quiet.map((i) => i.id), ['all-clear']);
});

test('cpu-high: missing overall CPU or core count reads "not reported" instead of inventing 0% or "?"', () => {
  const noCores = find(evaluateChecked(makeInput({ system: { cpu: { usagePct: 95, cores: null } } })), 'cpu-high');
  assert.ok(noCores);
  assert.equal(noCores.title, 'CPU is busy');
  assert.equal(noCores.detail, 'Overall CPU use is 95% (core count not reported).');

  const hotNoUsage = find(evaluateChecked(makeInput({
    system: { cpu: { usagePct: null, cores: 4 } },
    processes: [{ pid: 3, name: 'node', cpuPct: 96, memPct: 5, rssBytes: 200 * MIB }],
  })), 'cpu-high');
  assert.ok(hotNoUsage);
  assert.equal(hotNoUsage.title, 'node is taking 96% CPU');
  assert.equal(hotNoUsage.detail, 'One process is taking most of a core (overall CPU not reported across 4 cores). If it stays there, check whether it is expected work or a loop.');

  const hotNoCores = find(evaluateChecked(makeInput({
    system: { cpu: { usagePct: 40, cores: 0 } },
    processes: [{ pid: 3, name: 'node', cpuPct: 96, memPct: 5, rssBytes: 200 * MIB }],
  })), 'cpu-high');
  assert.ok(hotNoCores);
  assert.equal(hotNoCores.detail, 'One process is taking most of a core (overall CPU 40%). If it stays there, check whether it is expected work or a loop.');

  const singleCore = find(evaluateChecked(makeInput({
    system: { cpu: { usagePct: 92, cores: 1 } },
    processes: [{ pid: 3, name: 'node', cpuPct: 97, memPct: 5, rssBytes: 200 * MIB }],
  })), 'cpu-high');
  assert.ok(singleCore);
  assert.equal(singleCore.detail, 'One process is taking most of a core (overall CPU 92% across 1 core). If it stays there, check whether it is expected work or a loop.');

  // An explicit zero is real data and is still reported as 0%.
  const zeroUsage = find(evaluateChecked(makeInput({
    system: { cpu: { usagePct: 0, cores: 4 } },
    processes: [{ pid: 3, name: 'node', cpuPct: 96, memPct: 5, rssBytes: 200 * MIB }],
  })), 'cpu-high');
  assert.ok(zeroUsage);
  assert.ok(zeroUsage.detail.includes('overall CPU 0% across 4 cores'));
  for (const ins of [noCores, hotNoUsage, hotNoCores, singleCore, zeroUsage]) {
    assert.ok(!ins.detail.includes('?'), `no placeholder in: ${ins.detail}`);
    assert.ok(!/undefined|NaN|Infinity/.test(ins.detail));
  }
});

test('cpu-high and mem-high: an unnamed process with no pid keeps the plain "an unknown process" wording', () => {
  const out = evaluateChecked(makeInput({
    system: { cpu: { usagePct: 10 }, mem: { usedPct: 90 } },
    processes: [{ name: {}, cpuPct: 95, memPct: 12, rssBytes: 300 * MIB }],
  }));
  const cpu = find(out, 'cpu-high');
  assert.equal(cpu.title, 'A process is taking 95% CPU');
  assert.deepEqual(cpu.evidence, ['an unknown process \u2014 95% CPU']);
  const mem = find(out, 'mem-high');
  assert.deepEqual(mem.evidence, [
    'used 2.0 GiB \u00b7 available 6.0 GiB \u00b7 total 8.0 GiB',
    'an unknown process \u2014 12% memory, 300 MiB RSS',
  ]);
});

// ------------------------------------------------------------------ port-open

test('port-open: object-valued process names and addresses fall back to plain wording', () => {
  const ports = [
    { port: 22, public: true, addr: {}, family: 'ipv4', process: {}, pid: 5 },
    { port: 8080, public: true, addr: ' 10.0.0.5 ', family: 'ipv4', process: '  node  ', pid: 6 },
  ];
  const out = evaluateChecked(makeInput({ network: { ports } }));
  const ssh = find(out, 'port-open-22');
  assert.ok(ssh.detail.startsWith('an unknown process (pid 5) is listening on 0.0.0.0:22 '));
  assert.deepEqual(ssh.evidence, ['0.0.0.0:22 \u2014 an unknown process (pid 5)']);
  const web = find(out, 'port-open-8080');
  assert.ok(web.detail.startsWith('node (pid 6) is listening on 10.0.0.5:8080 '));
  assert.deepEqual(web.evidence, ['10.0.0.5:8080 \u2014 node (pid 6)']);
  for (const ins of out) {
    const text = [ins.title, ins.detail, ...ins.evidence].join('\n');
    assert.ok(!text.includes('[object'), `${ins.id} leaks an object`);
  }
});

test('port-open: non-public, loopback-only and flagless listeners are ignored', () => {
  const ports = [
    { proto: 'tcp', family: 'ipv4', addr: '127.0.0.1', port: 3000, public: false, process: 'node', pid: 1 },
    { proto: 'tcp', family: 'ipv4', addr: '127.0.0.1', port: 6379, public: false, process: 'redis-server', pid: 2 },
    { proto: 'tcp', family: 'ipv4', addr: '0.0.0.0', port: 5432, process: 'postgres', pid: 3 },
    { proto: 'tcp', family: 'ipv4', addr: '0.0.0.0', port: 80, public: 'true', process: 'nginx', pid: 4 },
    { proto: 'tcp', family: 'ipv6', addr: '::1', port: 9229, public: false, process: null, pid: null },
  ];
  const out = evaluateChecked(makeInput({ network: { ports } }));
  assert.deepEqual(out.map((i) => i.id), ['all-clear']);
});

test('port-open: 80 and 443 are notes, other public ports are notices, listeners group by port', () => {
  const ports = [
    { proto: 'tcp', family: 'ipv4', addr: '0.0.0.0', port: 80, public: true, process: 'nginx', pid: 1204 },
    { proto: 'tcp', family: 'ipv6', addr: '[::]', port: 80, public: true, process: 'nginx', pid: 1204 },
    { proto: 'tcp', family: 'ipv4', addr: '0.0.0.0', port: 443, public: true, process: 'nginx', pid: 1204 },
    { proto: 'tcp', family: 'ipv4', addr: '0.0.0.0', port: 5432, public: true, process: 'postgres', pid: 1533 },
    { proto: 'tcp', family: 'ipv6', addr: '[::]', port: 5432, public: true, process: 'postgres', pid: 1533 },
    { proto: 'tcp', family: 'ipv4', addr: '127.0.0.1', port: 5432, public: false, process: 'postgres', pid: 1533 },
    { proto: 'tcp', family: 'ipv4', addr: '0.0.0.0', port: 8080, public: true, process: 'node', pid: 23119 },
  ];
  const out = evaluateChecked(makeInput({ network: { ports } }));
  assert.deepEqual(out.map((i) => `${i.id}:${i.severity}`), [
    'port-open-5432:notice',
    'port-open-8080:notice',
    'port-open-443:note',
    'port-open-80:note',
  ]);

  const pg = find(out, 'port-open-5432');
  assert.equal(pg.evidence.length, 2);
  assert.equal(pg.evidence[0], '0.0.0.0:5432 \u2014 postgres (pid 1533)');
  assert.equal(pg.evidence[1], '[::]:5432 \u2014 postgres (pid 1533)');
  assert.ok(!pg.evidence.some((line) => line.includes('127.0.0.1')));
  assert.equal(pg.title, 'Port 5432 is reachable from other machines');
  assert.ok(pg.detail.startsWith('postgres (pid 1533) is listening on '));
  assert.ok(pg.detail.includes('0.0.0.0:5432, [::]:5432'));

  const web80 = find(out, 'port-open-80');
  assert.equal(web80.evidence.length, 2);
  assert.ok(web80.evidence.some((line) => line.startsWith('0.0.0.0:80 ')));
  assert.ok(web80.evidence.some((line) => line.startsWith('[::]:80 ')));
  assert.equal(web80.title, 'Web port 80 is open to the network');
  assert.ok(web80.detail.includes('normal port for a web server'));
  assert.equal(find(out, 'port-open-443').severity, 'note');
  assert.equal(find(out, 'port-open-8080').severity, 'notice');
});

test('port-open: unknown owners read "an unknown process" and a missing pid is not shown as 0', () => {
  const ports = [
    { proto: 'tcp', family: 'ipv4', addr: '0.0.0.0', port: 22, public: true, pid: 812 },
    { proto: 'tcp', family: 'ipv4', addr: '0.0.0.0', port: 9229, public: true, process: null, pid: null },
    { proto: 'udp', family: 'ipv6', port: 5353, public: true, process: 'avahi-daemon', pid: null },
  ];
  const out = evaluateChecked(makeInput({ network: { ports } }));
  const p22 = find(out, 'port-open-22');
  assert.ok(p22);
  assert.equal(p22.severity, 'notice');
  assert.equal(p22.evidence[0], '0.0.0.0:22 \u2014 an unknown process (pid 812)');
  assert.ok(p22.detail.startsWith('an unknown process (pid 812) is listening on 0.0.0.0:22 '));

  const dbg = find(out, 'port-open-9229');
  assert.ok(dbg);
  assert.equal(dbg.evidence[0], '0.0.0.0:9229 \u2014 an unknown process');
  assert.ok(dbg.detail.startsWith('an unknown process is listening on 0.0.0.0:9229 '));

  const mdns = find(out, 'port-open-5353');
  assert.ok(mdns);
  assert.equal(mdns.evidence[0], '[::]:5353 \u2014 avahi-daemon');
  assert.ok(mdns.detail.includes('[::]:5353'));
  assert.ok(!mdns.evidence[0].includes('pid'));
});

test('port-open: bare or missing IPv6 addresses are wrapped in brackets in detail and evidence', () => {
  const ports = [
    { proto: 'tcp', family: 'ipv6', port: 8443, public: true, process: 'app', pid: 10 },
    { proto: 'tcp', family: 'ipv6', addr: '2001:db8::5', port: 9000, public: true, process: 'api', pid: 11 },
    { proto: 'tcp', family: 'ipv6', addr: '[::]', port: 9001, public: true, process: 'web', pid: 12 },
    { proto: 'tcp', addr: '::', port: 9100, public: true, process: 'bare', pid: 13 },
  ];
  const out = evaluateChecked(makeInput({ network: { ports } }));
  assert.deepEqual(find(out, 'port-open-8443').evidence, ['[::]:8443 \u2014 app (pid 10)']);
  assert.ok(find(out, 'port-open-8443').detail.startsWith('app (pid 10) is listening on [::]:8443 '));
  assert.deepEqual(find(out, 'port-open-9000').evidence, ['[2001:db8::5]:9000 \u2014 api (pid 11)']);
  assert.ok(find(out, 'port-open-9000').detail.includes('[2001:db8::5]:9000'));
  assert.deepEqual(find(out, 'port-open-9001').evidence, ['[::]:9001 \u2014 web (pid 12)']);
  assert.deepEqual(find(out, 'port-open-9100').evidence, ['[::]:9100 \u2014 bare (pid 13)']);
});

test('port-open: a later listener with an owner still names the process in the detail', () => {
  const ports = [
    { proto: 'tcp', family: 'ipv4', addr: '0.0.0.0', port: 5432, public: true, process: null, pid: null },
    { proto: 'tcp', family: 'ipv6', addr: '[::]', port: 5432, public: true, process: 'postgres', pid: 1533 },
  ];
  const out = evaluateChecked(makeInput({ network: { ports } }));
  const ins = find(out, 'port-open-5432');
  assert.ok(ins);
  assert.equal(ins.evidence.length, 2);
  assert.equal(ins.evidence[0], '0.0.0.0:5432 \u2014 an unknown process');
  assert.equal(ins.evidence[1], '[::]:5432 \u2014 postgres (pid 1533)');
  assert.ok(ins.detail.startsWith('postgres (pid 1533) is listening on 0.0.0.0:5432, [::]:5432'));
});

test('port-open: repeated identical listeners are listed once in evidence', () => {
  const ports = [
    { proto: 'tcp', family: 'ipv4', addr: '0.0.0.0', port: 53, public: true, process: 'dnsmasq', pid: 300 },
    { proto: 'udp', family: 'ipv4', addr: '0.0.0.0', port: 53, public: true, process: 'dnsmasq', pid: 300 },
    { proto: 'tcp', family: 'ipv6', addr: '[::]', port: 53, public: true, process: 'dnsmasq', pid: 300 },
    { proto: 'udp', family: 'ipv6', addr: '[::]', port: 53, public: true, process: 'dnsmasq', pid: 300 },
  ];
  const out = evaluateChecked(makeInput({ network: { ports } }));
  assert.deepEqual(out.map((i) => i.id), ['port-open-53']);
  const ins = find(out, 'port-open-53');
  assert.deepEqual(ins.evidence, [
    '0.0.0.0:53 \u2014 dnsmasq (pid 300)',
    '[::]:53 \u2014 dnsmasq (pid 300)',
  ]);
  assert.ok(ins.detail.startsWith('dnsmasq (pid 300) is listening on 0.0.0.0:53, [::]:53 and accepts connections from other machines.'));

  const sameProto = evaluateChecked(makeInput({
    network: {
      ports: [
        { proto: 'tcp', family: 'ipv4', addr: '0.0.0.0', port: 5432, public: true, process: 'postgres', pid: 1533 },
        { proto: 'tcp', family: 'ipv4', addr: '0.0.0.0', port: 5432, public: true, process: 'postgres', pid: 1533 },
      ],
    },
  }));
  assert.deepEqual(find(sameProto, 'port-open-5432').evidence, ['0.0.0.0:5432 \u2014 postgres (pid 1533)']);
});

test('port-open: non-integer and out-of-range port numbers are ignored; 1 and 65535 are kept', () => {
  const ports = [
    { proto: 'tcp', family: 'ipv4', addr: '0.0.0.0', port: 80.5, public: true, process: 'odd', pid: 1 },
    { proto: 'tcp', family: 'ipv4', addr: '0.0.0.0', port: 65536, public: true, process: 'high', pid: 2 },
    { proto: 'tcp', family: 'ipv4', addr: '0.0.0.0', port: 70000, public: true, process: 'higher', pid: 3 },
    { proto: 'tcp', family: 'ipv4', addr: '0.0.0.0', port: 1e21, public: true, process: 'huge', pid: 4 },
    { proto: 'tcp', family: 'ipv4', addr: '0.0.0.0', port: -1, public: true, process: 'neg', pid: 5 },
    { proto: 'tcp', family: 'ipv4', addr: '0.0.0.0', port: 0, public: true, process: 'zero', pid: 6 },
    { proto: 'tcp', family: 'ipv4', addr: '0.0.0.0', port: 'NaN', public: true, process: 'nan', pid: 7 },
    { proto: 'tcp', family: 'ipv4', addr: '0.0.0.0', port: 65535, public: true, process: 'top', pid: 8 },
    { proto: 'tcp', family: 'ipv4', addr: '0.0.0.0', port: 1, public: true, process: 'low', pid: 9 },
    { proto: 'tcp', family: 'ipv4', addr: '0.0.0.0', port: '80', public: true, process: 'nginx', pid: 10 },
  ];
  const out = evaluateChecked(makeInput({ network: { ports } }));
  assert.deepEqual(out.map((i) => `${i.id}:${i.severity}`), [
    'port-open-1:notice',
    'port-open-65535:notice',
    'port-open-80:note',
  ]);
  assert.deepEqual(find(out, 'port-open-1').evidence, ['0.0.0.0:1 \u2014 low (pid 9)']);
  assert.deepEqual(find(out, 'port-open-65535').evidence, ['0.0.0.0:65535 \u2014 top (pid 8)']);
  assert.deepEqual(find(out, 'port-open-80').evidence, ['0.0.0.0:80 \u2014 nginx (pid 10)']);
});

test('port-open: at most 8 ports per tick, non-web ports first in port order', () => {
  const ports = [];
  for (let i = 1; i <= 9; i++) {
    ports.push({ proto: 'tcp', family: 'ipv4', addr: '0.0.0.0', port: 9000 + i, public: true, process: `svc${i}`, pid: 100 + i });
  }
  ports.push({ proto: 'tcp', family: 'ipv4', addr: '0.0.0.0', port: 443, public: true, process: 'nginx', pid: 1204 });
  ports.push({ proto: 'tcp', family: 'ipv4', addr: '0.0.0.0', port: 80, public: true, process: 'nginx', pid: 1204 });
  const out = evaluateChecked(makeInput({ network: { ports } }));
  const portInsights = out.filter((i) => i.id.startsWith('port-open-'));
  assert.equal(portInsights.length, 8);
  assert.deepEqual(portInsights.map((i) => i.id), [
    'port-open-9001', 'port-open-9002', 'port-open-9003', 'port-open-9004',
    'port-open-9005', 'port-open-9006', 'port-open-9007', 'port-open-9008',
  ]);
  assert.ok(portInsights.every((i) => i.severity === 'notice'));
  assert.equal(find(out, 'port-open-9009'), undefined);
  assert.equal(find(out, 'port-open-80'), undefined);
  assert.equal(find(out, 'port-open-443'), undefined);
});

test('port-open: web ports fill only the remaining slots, port 80 before 443', () => {
  const ports = [];
  for (let i = 1; i <= 7; i++) {
    ports.push({ proto: 'tcp', family: 'ipv4', addr: '0.0.0.0', port: 9000 + i, public: true, process: `svc${i}`, pid: 100 + i });
  }
  ports.push({ proto: 'tcp', family: 'ipv4', addr: '0.0.0.0', port: 443, public: true, process: 'nginx', pid: 1204 });
  ports.push({ proto: 'tcp', family: 'ipv4', addr: '0.0.0.0', port: 80, public: true, process: 'nginx', pid: 1204 });
  const out = evaluateChecked(makeInput({ network: { ports } }));
  const portInsights = out.filter((i) => i.id.startsWith('port-open-'));
  assert.equal(portInsights.length, 8);
  assert.deepEqual(portInsights.map((i) => `${i.id}:${i.severity}`), [
    'port-open-9001:notice', 'port-open-9002:notice', 'port-open-9003:notice', 'port-open-9004:notice',
    'port-open-9005:notice', 'port-open-9006:notice', 'port-open-9007:notice', 'port-open-80:note',
  ]);
  assert.equal(find(out, 'port-open-443'), undefined);
});

// ------------------------------------------------------------------ log-errors

test('log-errors: 5 errors in five minutes is a notice, 25 is a warn, below is quiet', () => {
  const cases = [
    [4.9, null],
    [5, 'notice'],
    [24.9, 'notice'],
    [25, 'warn'],
    [60, 'warn'],
  ];
  for (const [errors5m, expected] of cases) {
    const out = evaluateChecked(makeInput({ logStats: { errors5m, topErrorSource: 'nginx-error', errorsPrev5m: 0 } }));
    const ins = find(out, 'log-errors');
    if (expected === null) {
      assert.equal(ins, undefined, `${errors5m} errors must not fire`);
      assert.ok(find(out, 'all-clear'));
    } else {
      assert.ok(ins, `${errors5m} errors must fire`);
      assert.equal(ins.severity, expected, `${errors5m} errors severity`);
      assert.equal(ins.title, expected === 'warn' ? 'Error lines are piling up in the logs' : 'Error lines are appearing in the logs');
      assert.ok(ins.detail.includes(`${errors5m} error line`));
      assert.ok(ins.detail.includes('from nginx-error'));
      assert.ok(ins.evidence.includes(`error lines in the last 5 minutes: ${errors5m}`));
      assert.ok(ins.evidence.includes('top source: nginx-error'));
      assert.ok(!ins.evidence.some((line) => line.includes('before')));
    }
  }
});

test('log-errors: top source and previous count are carried in detail and evidence', () => {
  const out = evaluateChecked(makeInput({ logStats: { errors5m: 7, errorsPrev5m: 3, topErrorSource: 'app' } }));
  const ins = find(out, 'log-errors');
  assert.ok(ins);
  assert.equal(ins.severity, 'notice');
  assert.deepEqual(ins.evidence, [
    'error lines in the last 5 minutes: 7',
    'error lines in the 5 minutes before: 3',
    'top source: app',
  ]);
  assert.ok(ins.detail.includes('7 error lines in the last 5 minutes, most of them from app.'));
  assert.ok(ins.detail.includes('(the 5 minutes before had 3)'));

  const quietPrev = evaluateChecked(makeInput({ logStats: { errors5m: 25, errorsPrev5m: 0 } }));
  const warn = find(quietPrev, 'log-errors');
  assert.ok(warn);
  assert.equal(warn.severity, 'warn');
  assert.deepEqual(warn.evidence, ['error lines in the last 5 minutes: 25']);
  assert.ok(!warn.detail.includes('most of them from'));
  assert.ok(!warn.detail.includes('before'));
  assert.ok(!warn.detail.includes('undefined'));
});

test('log-errors: a non-text topErrorSource is ignored instead of leaking an object', () => {
  const out = evaluateChecked(makeInput({ logStats: { errors5m: 6, errorsPrev5m: 0, topErrorSource: {} } }));
  const ins = find(out, 'log-errors');
  assert.ok(ins);
  assert.deepEqual(ins.evidence, ['error lines in the last 5 minutes: 6']);
  assert.ok(!ins.detail.includes('most of them from'));
  assert.ok(!ins.detail.includes('[object'));

  // Numbers are not source names either: 0 must not read as "top source: 0".
  for (const topErrorSource of [0, 42, true, [], ['app']]) {
    const odd = find(evaluateChecked(makeInput({ logStats: { errors5m: 6, errorsPrev5m: 2, topErrorSource } })), 'log-errors');
    assert.ok(odd);
    assert.deepEqual(odd.evidence, [
      'error lines in the last 5 minutes: 6',
      'error lines in the 5 minutes before: 2',
    ]);
    assert.ok(!odd.detail.includes('most of them from'), `topErrorSource ${String(topErrorSource)} must be ignored`);
    assert.ok(!odd.detail.includes('top source'));
  }

  const padded = find(evaluateChecked(makeInput({ logStats: { errors5m: 6, topErrorSource: '  app  ' } })), 'log-errors');
  assert.ok(padded.detail.includes('most of them from app.'));
  assert.ok(padded.evidence.includes('top source: app'));
});

// ------------------------------------------------------------------ sqlite-wal

test('sqlite-wal: below 32 MiB is quiet, 32 MiB is a notice, 256 MiB is a warn', () => {
  const cases = [
    [32 * MIB - 1, null, null],
    [32 * MIB, 'notice', '32.0 MiB'],
    [256 * MIB - 1, 'notice', '256 MiB'],
    [256 * MIB, 'warn', '256 MiB'],
    [300 * MIB, 'warn', '300 MiB'],
  ];
  for (const [walBytes, expected, walText] of cases) {
    const dbs = [{ name: 'shop.sqlite', path: '/srv/app/data/shop.sqlite', sizeBytes: 120 * MIB, walBytes, ok: true, tables: [] }];
    const out = evaluateChecked(makeInput({ dbs }));
    const ins = find(out, 'sqlite-wal');
    if (expected === null) {
      assert.equal(ins, undefined, `WAL of ${walBytes} bytes must not fire`);
      assert.ok(find(out, 'all-clear'));
    } else {
      assert.ok(ins, `WAL of ${walBytes} bytes must fire`);
      assert.equal(ins.severity, expected, `WAL of ${walBytes} bytes severity`);
      assert.equal(ins.title, 'SQLite write-ahead log is large');
      assert.ok(ins.detail.startsWith(`shop.sqlite has a ${walText} write-ahead log`));
      assert.deepEqual(ins.evidence, [`shop.sqlite \u2014 WAL ${walText}, database 120 MiB`]);
    }
  }
});

test('sqlite-wal: largest WAL sets severity and name, evidence lists every database at or above 32 MiB', () => {
  const dbs = [
    { name: 'small.sqlite', sizeBytes: 4 * MIB, walBytes: 31 * MIB, ok: true, tables: [] },
    { name: 'shop.sqlite', sizeBytes: 120 * MIB, walBytes: 41 * MIB, ok: true, tables: [] },
    { name: 'sessions.sqlite', sizeBytes: 20 * MIB, walBytes: 33 * MIB, ok: true, tables: [] },
    { name: 'archive.sqlite', sizeBytes: 2 * GIB, walBytes: 270 * MIB, ok: true, tables: [] },
  ];
  const out = evaluateChecked(makeInput({ dbs }));
  const ins = find(out, 'sqlite-wal');
  assert.ok(ins);
  assert.equal(ins.severity, 'warn');
  assert.ok(ins.detail.startsWith('archive.sqlite has a 270 MiB write-ahead log'));
  assert.deepEqual(ins.evidence, [
    'archive.sqlite \u2014 WAL 270 MiB, database 2.0 GiB',
    'shop.sqlite \u2014 WAL 41.0 MiB, database 120 MiB',
    'sessions.sqlite \u2014 WAL 33.0 MiB, database 20.0 MiB',
  ]);
  assert.ok(!ins.evidence.some((line) => line.includes('small.sqlite')));

  const noticeOut = evaluateChecked(makeInput({ dbs: dbs.filter((d) => d.name !== 'archive.sqlite') }));
  const notice = find(noticeOut, 'sqlite-wal');
  assert.ok(notice);
  assert.equal(notice.severity, 'notice');
  assert.ok(notice.detail.startsWith('shop.sqlite has a 41.0 MiB write-ahead log'));
  assert.equal(notice.evidence.length, 2);
});

// ------------------------------------------------------------------ sqlite-big

test('sqlite-big: 1,000,000 rows is a note, 999,999 is quiet', () => {
  const cases = [
    [999999, null],
    [1000000, 'note'],
    [1400000, 'note'],
  ];
  for (const [rows, expected] of cases) {
    const dbs = [{ name: 'shop.sqlite', ok: true, tables: [{ name: 'orders', rows, columns: 8 }] }];
    const out = evaluateChecked(makeInput({ dbs }));
    const ins = find(out, 'sqlite-big');
    if (expected === null) {
      assert.equal(ins, undefined, `${rows} rows must not fire`);
      assert.ok(find(out, 'all-clear'));
    } else {
      assert.ok(ins, `${rows} rows must fire`);
      assert.equal(ins.severity, 'note');
      assert.equal(ins.title, 'Tables with a million rows or more');
      assert.ok(ins.detail.startsWith(`shop.sqlite.orders holds ${rows.toLocaleString('en-US')} rows.`));
      assert.deepEqual(ins.evidence, [`shop.sqlite.orders \u2014 ${rows.toLocaleString('en-US')} rows`]);
    }
  }
});

test('sqlite-big: one note names the largest table, evidence lists up to five, ok:false databases are skipped', () => {
  const dbs = [
    {
      name: 'shop.sqlite',
      ok: true,
      tables: [
        { name: 'orders', rows: 1400000 },
        { name: 'events', rows: 2500000 },
        { name: 'small', rows: 500 },
        { name: 'a', rows: 1000000 },
        { name: 'b', rows: 1100000 },
        { name: 'c', rows: 1200000 },
        { name: 'd', rows: 1300000 },
      ],
    },
    { name: 'sessions.sqlite', ok: true, tables: [{ name: 'sessions', rows: 1000000 }] },
    { name: 'broken.sqlite', ok: false, error: 'File is not a database', tables: [{ name: 'ghost', rows: 9000000 }] },
    { name: 'missing-ok.sqlite', tables: [{ name: 'kept', rows: 1000000 }] },
  ];
  const out = evaluateChecked(makeInput({ dbs }));
  const big = out.filter((i) => i.id === 'sqlite-big');
  assert.equal(big.length, 1);
  const ins = big[0];
  assert.equal(ins.severity, 'note');
  assert.ok(ins.detail.startsWith('shop.sqlite.events holds 2,500,000 rows.'));
  assert.deepEqual(ins.evidence, [
    'shop.sqlite.events \u2014 2,500,000 rows',
    'shop.sqlite.orders \u2014 1,400,000 rows',
    'shop.sqlite.d \u2014 1,300,000 rows',
    'shop.sqlite.c \u2014 1,200,000 rows',
    'shop.sqlite.b \u2014 1,100,000 rows',
  ]);
  assert.ok(!ins.evidence.some((line) => /ghost|broken\.sqlite/.test(line)));

  const brokenOnly = evaluateChecked(makeInput({
    dbs: [{ name: 'broken.sqlite', ok: false, error: 'File is not a database', tables: [{ name: 'ghost', rows: 9000000 }] }],
  }));
  assert.equal(find(brokenOnly, 'sqlite-big'), undefined);
  assert.ok(find(brokenOnly, 'sqlite-error-broken.sqlite'));
});

test('sqlite-big: a table with no usable name is still counted and listed as "?"', () => {
  const dbs = [
    {
      name: 42,
      ok: true,
      tables: [
        { name: null, rows: 1500000 },
        { name: {}, rows: 1000000 },
      ],
    },
  ];
  const out = evaluateChecked(makeInput({ dbs }));
  const ins = find(out, 'sqlite-big');
  assert.ok(ins);
  assert.equal(ins.severity, 'note');
  assert.equal(ins.detail, '42.? holds 1,500,000 rows. Large tables are fine \u2014 just remember that counts and backups take longer as they grow.');
  assert.deepEqual(ins.evidence, ['42.? \u2014 1,500,000 rows', '42.? \u2014 1,000,000 rows']);
});

// ------------------------------------------------------------------ sqlite-error

test('sqlite-error: each ok:false database gets its own notice with path and error; ok databases do not', () => {
  const dbs = [
    { name: 'shop.sqlite', path: '/srv/app/data/shop.sqlite', ok: true, error: null, tables: [] },
    { name: 'missing.sqlite', path: '/srv/app/data/missing.sqlite', ok: false, error: 'File not found', tables: [] },
    { name: 'locked.sqlite', path: '/srv/app/data/locked.sqlite', ok: false, error: 'database is locked', tables: [] },
    { name: 'no-error.sqlite', path: '/srv/app/data/no-error.sqlite', ok: false, tables: [] },
    { name: 'unknown-ok.sqlite', path: '/srv/app/data/unknown-ok.sqlite', tables: [] },
  ];
  const out = evaluateChecked(makeInput({ dbs }));
  const errors = out.filter((i) => i.id.startsWith('sqlite-error-'));
  assert.deepEqual(errors.map((i) => i.id), [
    'sqlite-error-locked.sqlite',
    'sqlite-error-missing.sqlite',
    'sqlite-error-no-error.sqlite',
  ]);
  for (const ins of errors) {
    assert.equal(ins.severity, 'notice');
    assert.equal(ins.evidence.length, 1);
    assert.match(ins.title, /^Could not read /);
    assert.ok(ins.detail.includes('Check the path and file permissions.'));
  }

  const missing = find(out, 'sqlite-error-missing.sqlite');
  assert.equal(missing.title, 'Could not read missing.sqlite');
  assert.equal(missing.detail, 'mothlight could not open /srv/app/data/missing.sqlite read-only: File not found. Check the path and file permissions.');
  assert.deepEqual(missing.evidence, ['/srv/app/data/missing.sqlite']);

  const noError = find(out, 'sqlite-error-no-error.sqlite');
  assert.ok(noError.detail.includes('/srv/app/data/no-error.sqlite read-only. Check the path and file permissions.'));
  assert.ok(!noError.detail.includes('undefined'));

  assert.equal(find(out, 'sqlite-error-shop.sqlite'), undefined);
  assert.equal(find(out, 'sqlite-error-unknown-ok.sqlite'), undefined);
});

test('sqlite-error: id uses the base name when only a path is given', () => {
  const out = evaluateChecked(makeInput({
    dbs: [
      { path: '/srv/app/data/missing.sqlite', ok: false, error: 'File not found' },
      { path: 'C:\\data\\shop.sqlite', ok: false, error: 'access denied' },
      { ok: false, error: 'unreadable' },
    ],
  }));
  assert.deepEqual(out.map((i) => i.id), [
    'sqlite-error-database',
    'sqlite-error-missing.sqlite',
    'sqlite-error-shop.sqlite',
  ]);

  const missing = find(out, 'sqlite-error-missing.sqlite');
  assert.ok(missing.detail.includes('/srv/app/data/missing.sqlite'));
  assert.deepEqual(missing.evidence, ['/srv/app/data/missing.sqlite']);

  const win = find(out, 'sqlite-error-shop.sqlite');
  assert.ok(win.detail.includes('C:\\data\\shop.sqlite'));
  assert.deepEqual(win.evidence, ['C:\\data\\shop.sqlite']);

  const fallback = find(out, 'sqlite-error-database');
  assert.equal(fallback.title, 'Could not read database');
  assert.ok(fallback.detail.includes('read-only: unreadable.'));
  assert.deepEqual(fallback.evidence, ['database']);
});

test('sqlite-error: unreadable databases sharing a file name each keep a unique id', () => {
  const dbs = [
    { name: 'shop.sqlite', path: '/srv/a/shop.sqlite', ok: true, error: null, tables: [] },
    { name: 'shop.sqlite', path: '/srv/a/shop.sqlite', ok: false, error: 'File not found' },
    { path: '/srv/b/shop.sqlite', ok: false, error: 'database is locked' },
    { name: 'shop.sqlite', path: '/srv/c/shop.sqlite', ok: false, error: 'access denied' },
    { name: 'other.sqlite', path: '/srv/a/other.sqlite', ok: false, error: 'File not found' },
  ];
  const out = evaluateChecked(makeInput({ dbs }));
  const errors = out.filter((i) => i.id.startsWith('sqlite-error-'));
  assert.deepEqual(errors.map((i) => i.id), [
    'sqlite-error-other.sqlite',
    'sqlite-error-shop.sqlite',
    'sqlite-error-shop.sqlite-2',
    'sqlite-error-shop.sqlite-3',
  ]);
  assert.equal(new Set(errors.map((i) => i.id)).size, errors.length, 'ids are unique');
  // Input order decides suffixes, so the first unreadable shop.sqlite keeps the plain id.
  assert.deepEqual(errors.map((i) => i.evidence[0]), [
    '/srv/a/other.sqlite',
    '/srv/a/shop.sqlite',
    '/srv/b/shop.sqlite',
    '/srv/c/shop.sqlite',
  ]);
  const shop = errors.filter((i) => i.id.startsWith('sqlite-error-shop.sqlite'));
  assert.ok(shop.find((i) => i.id === 'sqlite-error-shop.sqlite').detail.includes('/srv/a/shop.sqlite'));
  assert.ok(shop.find((i) => i.id === 'sqlite-error-shop.sqlite-2').detail.includes('/srv/b/shop.sqlite'));
  assert.ok(shop.find((i) => i.id === 'sqlite-error-shop.sqlite-3').detail.includes('/srv/c/shop.sqlite'));
  for (const ins of shop) {
    assert.equal(ins.severity, 'notice');
    assert.equal(ins.title, 'Could not read shop.sqlite');
  }
  // The readable file with the same name never takes a suffix, and the result is stable.
  assert.deepEqual(evaluate(makeInput({ dbs })), out);
});

test('sqlite-error: suffix numbering skips names already in use and stays deterministic', () => {
  const dbs = [
    { name: 'shop.sqlite', path: '/srv/a/shop.sqlite', ok: false, error: 'File not found' },
    { name: 'shop.sqlite', path: '/srv/b/shop.sqlite', ok: false, error: 'File not found' },
    { name: 'shop.sqlite-2', path: '/srv/c/shop.sqlite-2', ok: false, error: 'File not found' },
    { name: 'shop.sqlite', path: '/srv/d/shop.sqlite', ok: false, error: 'File not found' },
  ];
  const out = evaluateChecked(makeInput({ dbs }));
  const errors = out.filter((i) => i.id.startsWith('sqlite-error-'));
  assert.deepEqual(errors.map((i) => i.id), [
    'sqlite-error-shop.sqlite',
    'sqlite-error-shop.sqlite-2',
    'sqlite-error-shop.sqlite-2-2',
    'sqlite-error-shop.sqlite-3',
  ]);
  assert.equal(new Set(errors.map((i) => i.id)).size, 4, 'ids are unique even when a file is literally named with a suffix');
  const byPath = new Map(errors.map((i) => [i.evidence[0], i.id]));
  assert.equal(byPath.get('/srv/a/shop.sqlite'), 'sqlite-error-shop.sqlite');
  assert.equal(byPath.get('/srv/b/shop.sqlite'), 'sqlite-error-shop.sqlite-2');
  assert.equal(byPath.get('/srv/c/shop.sqlite-2'), 'sqlite-error-shop.sqlite-2-2');
  assert.equal(byPath.get('/srv/d/shop.sqlite'), 'sqlite-error-shop.sqlite-3');
  for (const ins of errors) {
    assert.equal(ins.severity, 'notice');
    assert.ok(ins.detail.includes(`${ins.evidence[0]} read-only`));
    assert.ok(!/NaN|undefined|\[object/.test([ins.id, ins.title, ins.detail, ...ins.evidence].join('\n')));
  }
  assert.deepEqual(evaluate(makeInput({ dbs })), out);
});

test('sqlite rules fall back to the file name when a database has no usable name', () => {
  const dbs = [
    {
      path: '/srv/app/data/shop.sqlite',
      ok: true,
      sizeBytes: 120 * MIB,
      walBytes: 41 * MIB,
      tables: [{ name: 'orders', rows: 1400000 }],
    },
    { name: '   ', path: '/srv/app/data/sessions.sqlite', ok: true, sizeBytes: 4 * MIB, walBytes: 0, tables: [] },
    { name: [], path: 'C:\\data\\broken.sqlite', ok: false, error: 'File is not a database', sizeBytes: 1 * MIB, walBytes: 40 * MIB },
    { name: {}, ok: false, error: 'unreadable' },
  ];
  const out = evaluateChecked(makeInput({ dbs }));

  const wal = find(out, 'sqlite-wal');
  assert.ok(wal);
  assert.ok(wal.detail.startsWith('shop.sqlite has a 41.0 MiB write-ahead log'));
  assert.deepEqual(wal.evidence, [
    'shop.sqlite \u2014 WAL 41.0 MiB, database 120 MiB',
    'broken.sqlite \u2014 WAL 40.0 MiB, database 1.0 MiB',
  ]);

  const big = find(out, 'sqlite-big');
  assert.ok(big.detail.startsWith('shop.sqlite.orders holds 1,400,000 rows.'));
  assert.deepEqual(big.evidence, ['shop.sqlite.orders \u2014 1,400,000 rows']);

  const broken = find(out, 'sqlite-error-broken.sqlite');
  assert.equal(broken.title, 'Could not read broken.sqlite');
  assert.equal(broken.detail, 'mothlight could not open C:\\data\\broken.sqlite read-only: File is not a database. Check the path and file permissions.');
  assert.deepEqual(broken.evidence, ['C:\\data\\broken.sqlite']);

  const fallback = find(out, 'sqlite-error-database');
  assert.equal(fallback.title, 'Could not read database');
  assert.ok(fallback.detail.includes('read-only: unreadable.'));
  assert.deepEqual(fallback.evidence, ['database']);
  assert.deepEqual(out.filter((i) => i.id.startsWith('sqlite-error-')).map((i) => i.id), [
    'sqlite-error-broken.sqlite',
    'sqlite-error-database',
  ]);
});

// ------------------------------------------------------------------ recent-boot

test('recent-boot: uptime under 600s is a note, 600s or more is quiet, justStarted suppresses it', () => {
  const cases = [
    [0, null],
    [-5, null],
    [0.1, 'note'],
    [1, 'note'],
    [120, 'note'],
    [599, 'note'],
    [600, null],
    [601, null],
  ];
  for (const [uptimeSec, expected] of cases) {
    const out = evaluateChecked(makeInput({ system: { uptimeSec } }));
    const ins = find(out, 'recent-boot');
    if (expected === null) {
      assert.equal(ins, undefined, `uptime ${uptimeSec}s must not fire`);
      assert.ok(find(out, 'all-clear'));
    } else {
      assert.ok(ins, `uptime ${uptimeSec}s must fire`);
      assert.equal(ins.severity, 'note');
      assert.equal(ins.title, 'Host rebooted a short while ago');
      assert.ok(ins.evidence[0].startsWith('uptime '));
    }
  }

  const twoMin = find(evaluateChecked(makeInput({ system: { uptimeSec: 120 } })), 'recent-boot');
  assert.ok(twoMin.detail.includes('up for 2 minutes'));
  assert.deepEqual(twoMin.evidence, ['uptime 2 minutes']);

  const started = evaluateChecked(makeInput({ system: { uptimeSec: 120 }, justStarted: true }));
  assert.equal(find(started, 'recent-boot'), undefined);
  assert.deepEqual(started.map((i) => i.id), ['all-clear']);
});

// ------------------------------------------------------------------ no-logs

test('no-logs: live mode with zero sources is a note, with a source is quiet, demo suppresses it', () => {
  const none = evaluateChecked(makeInput({ logs: { sources: [] } }));
  assert.deepEqual(none.map((i) => i.id), ['no-logs']);
  assert.equal(none[0].severity, 'note');
  assert.equal(none[0].title, 'No logs are being watched');
  assert.ok(none[0].detail.includes('--logs'));
  assert.deepEqual(none[0].evidence, []);

  const missingSources = evaluateChecked(makeInput({ logs: { sources: null } }));
  assert.deepEqual(missingSources.map((i) => i.id), ['no-logs']);

  const noLogsKey = makeInput({});
  delete noLogsKey.logs;
  assert.deepEqual(evaluateChecked(noLogsKey).map((i) => i.id), ['no-logs']);

  const noMode = makeInput({ logs: { sources: [] } });
  delete noMode.mode;
  assert.deepEqual(evaluateChecked(noMode).map((i) => i.id), ['no-logs']);

  const withSource = evaluateChecked(makeInput({}));
  assert.equal(find(withSource, 'no-logs'), undefined);
  assert.deepEqual(withSource.map((i) => i.id), ['all-clear']);

  const demo = evaluateChecked(makeInput({ logs: { sources: [] }, mode: 'demo' }));
  assert.equal(find(demo, 'no-logs'), undefined);
  assert.deepEqual(demo.map((i) => i.id), ['all-clear']);

  const demoWithSource = evaluateChecked(makeInput({ mode: 'demo' }));
  assert.equal(find(demoWithSource, 'no-logs'), undefined);
  assert.deepEqual(demoWithSource.map((i) => i.id), ['all-clear']);
});

// ------------------------------------------------------------------ all-clear

test('all-clear: only when nothing else fired; title "All quiet"; one sentence with CPU, memory and disk numbers', () => {
  const out = evaluateChecked(makeInput({
    system: { cpu: { usagePct: 12.3 }, mem: { usedPct: 25 }, disks: [disk('/', 40), disk('/var', 70)] },
  }));
  assert.equal(out.length, 1);
  const ins = out[0];
  assert.equal(ins.id, 'all-clear');
  assert.equal(ins.severity, 'note');
  assert.equal(ins.title, 'All quiet');
  assert.deepEqual(ins.evidence, []);
  assert.equal(ins.detail, 'Nothing crosses a threshold right now: CPU at 12.3%, memory at 25%, disk 70% on /var.');
  assert.ok(!ins.detail.includes('%%'));
  assert.equal((ins.detail.match(/[.!?](?:\s|$)/g) || []).length, 1, 'detail is one sentence');
});

test('all-clear: reports disk usage not measured when there are no usable disk numbers', () => {
  const noDisks = evaluateChecked(makeInput({ system: { disks: [] } }));
  assert.deepEqual(noDisks.map((i) => i.id), ['all-clear']);
  assert.ok(noDisks[0].detail.includes('CPU at 10%'));
  assert.ok(noDisks[0].detail.includes('memory at 25%'));
  assert.ok(noDisks[0].detail.includes('disk usage not measured'));
  assert.ok(!noDisks[0].detail.includes('%%'));

  const unmeasured = evaluateChecked(makeInput({ system: { disks: [null, { mount: '/' }] } }));
  assert.deepEqual(unmeasured.map((i) => i.id), ['all-clear']);
  assert.ok(unmeasured[0].detail.includes('disk usage not measured'));
});

test('all-clear: a missing CPU or memory reading is reported as not reported, never as 0%', () => {
  const neither = evaluateChecked(makeInput({
    system: { cpu: { usagePct: null }, mem: { usedPct: null } },
  }));
  assert.deepEqual(neither.map((i) => i.id), ['all-clear']);
  assert.equal(neither[0].title, 'All quiet');
  assert.equal(neither[0].detail, 'Nothing crosses a threshold right now: CPU usage not reported, memory usage not reported, disk 40% on /.');
  assert.ok(!neither[0].detail.includes('CPU at 0%'));
  assert.ok(!neither[0].detail.includes('memory at 0%'));

  const noCpu = evaluateChecked(makeInput({ system: { cpu: { usagePct: undefined } } }));
  assert.equal(noCpu[0].detail, 'Nothing crosses a threshold right now: CPU usage not reported, memory at 25%, disk 40% on /.');

  const noMem = evaluateChecked(makeInput({ system: { mem: { usedPct: null } } }));
  assert.equal(noMem[0].detail, 'Nothing crosses a threshold right now: CPU at 10%, memory usage not reported, disk 40% on /.');

  // An explicit zero is real data and still reads 0%.
  const zero = evaluateChecked(makeInput({ system: { cpu: { usagePct: 0 }, mem: { usedPct: 0 } } }));
  assert.equal(zero[0].detail, 'Nothing crosses a threshold right now: CPU at 0%, memory at 0%, disk 40% on /.');

  // Nothing at all: no placeholder text or invented figures leak in.
  const bare = evaluateChecked({});
  assert.deepEqual(bare.map((i) => i.id), ['no-logs']);
  const quiet = evaluateChecked({ logs: { sources: [{ id: 'app' }] } });
  assert.deepEqual(quiet.map((i) => i.id), ['all-clear']);
  assert.equal(quiet[0].detail, 'Nothing crosses a threshold right now: CPU usage not reported, memory usage not reported, disk usage not measured.');
  for (const ins of [neither[0], noCpu[0], noMem[0], zero[0], quiet[0]]) {
    assert.ok(!/NaN|undefined|\[object/.test(ins.detail), ins.detail);
  }
  for (const ins of [neither[0], noCpu[0], noMem[0], quiet[0]]) {
    assert.ok(!ins.detail.includes('at 0%'), `missing readings never read as 0%: ${ins.detail}`);
  }
});

test('all-clear: never appears alongside another rule, including note-level rules', () => {
  const firing = [
    makeInput({ system: { disks: [disk('/', 85)] } }),
    makeInput({ system: { uptimeSec: 120 } }),
    makeInput({ logs: { sources: [] } }),
    makeInput({ network: { ports: [{ proto: 'tcp', family: 'ipv4', addr: '0.0.0.0', port: 80, public: true, process: 'nginx', pid: 1 }] } }),
    makeInput({ logStats: { errors5m: 5, topErrorSource: 'app' } }),
    makeInput({ system: { mem: { usedPct: 95 } } }),
  ];
  for (const input of firing) {
    const out = evaluateChecked(input);
    assert.ok(out.length >= 1);
    assert.ok(!out.some((i) => i.id === 'all-clear'), `all-clear must not appear with ${out.map((i) => i.id).join(',')}`);
  }
});

// ------------------------------------------------------------------ ordering, purity, tolerance

test('ordering: warn before notice before note, then id in code-unit order', () => {
  const input = makeInput({
    system: {
      cpu: { cores: 4, usagePct: 20 },
      mem: { usedPct: 96, swapTotalBytes: 2 * GIB, swapUsedPct: 70 },
      load: [5.5, 4, 3],
      uptimeSec: 120,
      disks: [disk('/', 95)],
    },
    network: {
      ports: [
        { proto: 'tcp', family: 'ipv4', addr: '0.0.0.0', port: 80, public: true, process: 'nginx', pid: 1 },
        { proto: 'tcp', family: 'ipv4', addr: '0.0.0.0', port: 443, public: true, process: 'nginx', pid: 1 },
        { proto: 'tcp', family: 'ipv4', addr: '0.0.0.0', port: 8080, public: true, process: 'node', pid: 2 },
        { proto: 'tcp', family: 'ipv4', addr: '0.0.0.0', port: 5432, public: true, process: 'postgres', pid: 3 },
      ],
    },
    processes: [
      { pid: 50, name: 'hot', cpuPct: 96, memPct: 40, rssBytes: 3 * GIB },
      { pid: 51, name: 'warm', cpuPct: 10, memPct: 10, rssBytes: 500 * MIB },
    ],
    dbs: [
      { name: 'shop.sqlite', ok: true, sizeBytes: 120 * MIB, walBytes: 64 * MIB, tables: [{ name: 'orders', rows: 1400000 }] },
      { name: 'Zeta.sqlite', path: '/srv/app/data/Zeta.sqlite', ok: false, error: 'File not found' },
      { name: 'alpha.sqlite', path: '/srv/app/data/alpha.sqlite', ok: false, error: 'database is locked' },
    ],
    logStats: { errors5m: 30, errorsPrev5m: 4, topErrorSource: 'app' },
  });

  const out = evaluateChecked(input);
  assert.deepEqual(out.map((i) => [i.id, i.severity]), [
    ['disk-high', 'warn'],
    ['log-errors', 'warn'],
    ['mem-high', 'warn'],
    ['cpu-high', 'notice'],
    ['load-high', 'notice'],
    ['port-open-5432', 'notice'],
    ['port-open-8080', 'notice'],
    ['sqlite-error-Zeta.sqlite', 'notice'],
    ['sqlite-error-alpha.sqlite', 'notice'],
    ['sqlite-wal', 'notice'],
    ['swap-high', 'notice'],
    ['port-open-443', 'note'],
    ['port-open-80', 'note'],
    ['recent-boot', 'note'],
    ['sqlite-big', 'note'],
  ]);
  assertSorted(out);

  const before = JSON.stringify(input);
  const again = evaluate(input);
  assert.deepEqual(again, out, 'the same input always gives the same result');
  assert.equal(JSON.stringify(input), before, 'evaluate does not mutate its input');
});

test('tolerates undefined, null, empty and non-object input without throwing', () => {
  for (const input of [undefined, null, {}, [], 'nope', 42, true]) {
    const out = evaluate(input);
    assertShape(out);
    assertSorted(out);
    assert.deepEqual(out.map((i) => i.id), ['no-logs'], `input ${String(input)} behaves as live mode with no sources`);
  }
});

test('tolerates partial and malformed sections without throwing', () => {
  const inputs = [
    { system: null, network: null, logs: null, dbs: null, processes: null, logStats: null },
    {
      system: { disks: 'bad', cpu: 'bad', mem: 7, load: 'bad', uptimeSec: 'soon' },
      network: { ports: 'bad' },
      logs: { sources: 'bad' },
      processes: 'bad',
      dbs: 'bad',
      logStats: 'bad',
    },
    {
      system: { disks: [null, undefined, { mount: '/' }, { mount: '/var', usedPct: null }, { mount: '/data', usedPct: 95 }] },
      logs: { sources: [null] },
    },
    {
      system: {
        cpu: { usagePct: null, cores: null },
        mem: { usedPct: null, swapTotalBytes: null, swapUsedPct: null },
        load: [null, null, null],
        disks: [{}],
      },
      processes: [null, undefined, { name: null, pid: null, cpuPct: 96, memPct: 20 }],
      network: { ports: [null, { port: 80, public: true }, { port: null, public: true }] },
      logs: { sources: [null] },
      dbs: [null, { ok: false }, { name: 'ok.sqlite', ok: true, tables: [null, { name: 't', rows: null }] }],
      logStats: { errors5m: null, topErrorSource: 0 },
    },
  ];

  for (const input of inputs) {
    const out = evaluate(input);
    assertShape(out);
    assertSorted(out);
  }

  assert.deepEqual(evaluate(inputs[0]).map((i) => i.id), ['no-logs']);
  assert.deepEqual(evaluate(inputs[1]).map((i) => i.id), ['no-logs']);

  const third = evaluate(inputs[2]);
  assert.deepEqual(third.map((i) => i.id), ['disk-high']);
  assert.equal(third[0].severity, 'warn');
  assert.equal(third[0].title, 'Disk /data is 95% full');
  assert.equal(third[0].evidence.length, 1);

  const fourth = evaluate(inputs[3]);
  assert.deepEqual(fourth.map((i) => i.id), ['cpu-high', 'sqlite-error-database', 'port-open-80']);
  const cpu = find(fourth, 'cpu-high');
  assert.equal(cpu.severity, 'notice');
  assert.equal(cpu.evidence.length, 1);
  assert.ok(cpu.evidence[0].includes('96% CPU'));
  assert.ok(!cpu.evidence[0].includes('pid'));
  const sqlite = find(fourth, 'sqlite-error-database');
  assert.equal(sqlite.evidence[0], 'database');
  const port = find(fourth, 'port-open-80');
  assert.equal(port.severity, 'note');
  assert.equal(port.evidence[0], '0.0.0.0:80 \u2014 an unknown process');
});

test('tolerates deeply frozen input and never mutates it, even when every rule fires', () => {
  const input = deepFreeze(makeInput({
    system: {
      cpu: { cores: 4, usagePct: 93 },
      mem: { usedPct: 96, swapTotalBytes: 2 * GIB, swapUsedBytes: GIB, swapUsedPct: 70 },
      load: [9.5, 6, 4],
      uptimeSec: 120,
      disks: [disk('/home', 86), disk('/var', 94), disk('/', 85)],
    },
    network: {
      ports: [
        { proto: 'tcp', family: 'ipv4', addr: '0.0.0.0', port: 80, public: true, process: 'nginx', pid: 1 },
        { proto: 'tcp', family: 'ipv4', addr: '0.0.0.0', port: 5432, public: true, process: 'postgres', pid: 2 },
        { proto: 'tcp', family: 'ipv6', addr: '[::]', port: 5432, public: true, process: 'postgres', pid: 2 },
      ],
    },
    processes: [
      { pid: 50, name: 'hot', cpuPct: 30, memPct: 50, rssBytes: 4 * GIB },
      { pid: 51, name: 'warm', cpuPct: 10, memPct: 10, rssBytes: 500 * MIB },
      { pid: 52, name: 'cool', cpuPct: 5, memPct: 5, rssBytes: 200 * MIB },
      { pid: 53, name: 'idle', cpuPct: 1, memPct: 1, rssBytes: 100 * MIB },
    ],
    dbs: [
      { name: 'shop.sqlite', ok: true, sizeBytes: 120 * MIB, walBytes: 64 * MIB, tables: [{ name: 'orders', rows: 1400000 }, { name: 'items', rows: 1200000 }] },
      { name: 'shop.sqlite', ok: true, sizeBytes: 10 * MIB, walBytes: 40 * MIB, tables: [] },
      { name: 'broken.sqlite', path: '/srv/app/data/broken.sqlite', ok: false, error: 'File not found' },
    ],
    logStats: { errors5m: 30, errorsPrev5m: 4, topErrorSource: 'app' },
  }));
  const before = JSON.stringify(input);
  const out = evaluateChecked(input);
  assert.deepEqual(out.map((i) => i.id), [
    'disk-high',
    'load-high',
    'log-errors',
    'mem-high',
    'cpu-high',
    'port-open-5432',
    'sqlite-error-broken.sqlite',
    'sqlite-wal',
    'swap-high',
    'port-open-80',
    'recent-boot',
    'sqlite-big',
  ]);
  assert.deepEqual(evaluate(input), out);
  assert.equal(JSON.stringify(input), before);
});

test('symbol values in numeric fields are treated as missing instead of throwing', () => {
  const missing = Symbol('missing');
  const input = makeInput({
    system: {
      cpu: { cores: missing, usagePct: missing },
      mem: { usedPct: missing, swapTotalBytes: missing, swapUsedPct: missing },
      load: [missing, missing, missing],
      uptimeSec: missing,
      disks: [{ mount: '/', totalBytes: 100 * GIB, availBytes: 40 * GIB, usedPct: missing }],
    },
    processes: [{ pid: missing, name: 'busy', cpuPct: 99, memPct: 10, rssBytes: 100 * MIB }],
    network: { ports: [{ port: 8080, public: true, addr: missing, process: 'node', pid: missing }] },
    logStats: { errors5m: missing, errorsPrev5m: missing, topErrorSource: missing },
    dbs: [{ name: 'shop.sqlite', ok: true, walBytes: missing, tables: [{ name: 'orders', rows: missing }] }],
  });
  const out = evaluateChecked(input);
  assert.deepEqual(out.map((i) => i.id), ['cpu-high', 'port-open-8080']);
  const cpu = find(out, 'cpu-high');
  assert.equal(cpu.title, 'busy is taking 99% CPU');
  assert.deepEqual(cpu.evidence, ['busy \u2014 99% CPU']);
  assert.equal(cpu.detail, 'One process is taking most of a core (overall CPU not reported). If it stays there, check whether it is expected work or a loop.');
  assert.ok(!cpu.detail.includes('?'));
  const port = find(out, 'port-open-8080');
  assert.deepEqual(port.evidence, ['0.0.0.0:8080 \u2014 node']);
  assert.ok(port.detail.startsWith('node is listening on 0.0.0.0:8080 '));
});

test('numeric strings in snapshot fields are read as numbers at the thresholds', () => {
  const out = evaluateChecked(makeInput({
    system: {
      cpu: { cores: '4', usagePct: '10' },
      mem: { usedPct: '88', swapTotalBytes: '2147483648', swapUsedPct: '60' },
      load: ['8.01', '4', '3'],
      uptimeSec: '120',
      disks: [disk('/', '92')],
    },
    logStats: { errors5m: '25', errorsPrev5m: '4', topErrorSource: 'app' },
    dbs: [{
      name: 'shop.sqlite',
      ok: true,
      sizeBytes: '125829120',
      walBytes: String(32 * MIB),
      tables: [{ name: 'orders', rows: '1000000' }],
    }],
  }));
  assert.equal(find(out, 'disk-high').severity, 'warn');
  assert.equal(find(out, 'mem-high').severity, 'notice');
  assert.equal(find(out, 'swap-high').severity, 'notice');
  assert.equal(find(out, 'load-high').severity, 'warn');
  assert.equal(find(out, 'log-errors').severity, 'warn');
  assert.equal(find(out, 'sqlite-wal').severity, 'notice');
  assert.equal(find(out, 'sqlite-big').severity, 'note');
  assert.equal(find(out, 'recent-boot').severity, 'note');
  assert.equal(find(out, 'cpu-high'), undefined);
  assert.equal(find(out, 'all-clear'), undefined);
  assert.ok(find(out, 'log-errors').detail.includes('(the 5 minutes before had 4)'));
  assert.deepEqual(find(out, 'sqlite-big').evidence, ['shop.sqlite.orders \u2014 1,000,000 rows']);
});

test('mem-high: processes with no measurable memory are left out of the evidence list', () => {
  const processes = [
    { pid: 1, name: 'ghost', memPct: 0, rssBytes: 0, cpuPct: 0 },
    { pid: 2, name: 'blank' },
    { pid: 3, name: 'resident', memPct: 12, rssBytes: 900 * MIB, cpuPct: 0 },
  ];
  const out = evaluateChecked(makeInput({ system: { mem: { usedPct: 88 } }, processes }));
  const ins = find(out, 'mem-high');
  assert.ok(ins);
  assert.equal(ins.severity, 'notice');
  assert.deepEqual(ins.evidence, [
    'used 2.0 GiB \u00b7 available 6.0 GiB \u00b7 total 8.0 GiB',
    'resident (pid 3) \u2014 12% memory, 900 MiB RSS',
  ]);
});

test('_format.fmtDuration: two-digit hours and multi-day durations read naturally', () => {
  const { fmtDuration } = _format;
  assert.equal(fmtDuration(2 * 3600 + 2 * 60), '2 hours 2 minutes');
  assert.equal(fmtDuration(86399.6), '1 day');
  assert.equal(fmtDuration(2 * 86400), '2 days');
  assert.equal(fmtDuration(3 * 86400 + 2 * 3600), '3 days 2 hours');
  assert.equal(fmtDuration(40 * 86400 + 3600), '40 days 1 hour');
});

// ------------------------------------------------------------------ _format

test('_format helpers render percentages, bytes, rows and durations clearly at boundaries', () => {
  const { fmtPct, fmtBytes, fmtRows, fmtDuration } = _format;
  assert.equal(fmtPct(12), '12%');
  assert.equal(fmtPct(12.34), '12.3%');
  assert.equal(fmtPct(null), '0%');
  assert.equal(fmtBytes(512), '512 B');
  assert.equal(fmtBytes(1024), '1.0 KiB');
  assert.equal(fmtBytes(32 * MIB), '32.0 MiB');
  assert.equal(fmtBytes(256 * MIB), '256 MiB');
  assert.equal(fmtBytes(2 * GIB), '2.0 GiB');
  assert.equal(fmtRows(1400000), '1,400,000');
  assert.equal(fmtRows(null), '0');
  assert.equal(fmtDuration(0), '0 seconds');
  assert.equal(fmtDuration(0.1), 'less than a second');
  assert.equal(fmtDuration(1), '1 second');
  assert.equal(fmtDuration(59), '59 seconds');
  assert.equal(fmtDuration(59.9), '1 minute');
  assert.equal(fmtDuration(120), '2 minutes');
  assert.equal(fmtDuration(3599), '1 hour');
  assert.equal(fmtDuration(3600), '1 hour');
  assert.equal(fmtDuration(3660), '1 hour 1 minute');
  assert.equal(fmtDuration(86399), '1 day');
  assert.equal(fmtDuration(90000), '1 day 1 hour');
  assert.equal(fmtDuration(-3), '0 seconds');
});

test('_format.fmtBytes: sizes just under a unit step up instead of reading "1024 KiB/MiB/GiB"', () => {
  const { fmtBytes } = _format;
  // Exact unit edges stay as they were.
  assert.equal(fmtBytes(0), '0 B');
  assert.equal(fmtBytes(1023), '1023 B');
  assert.equal(fmtBytes(1024), '1.0 KiB');
  assert.equal(fmtBytes(10240), '10 KiB');
  assert.equal(fmtBytes(MIB), '1.0 MiB');
  assert.equal(fmtBytes(100 * MIB), '100 MiB');
  assert.equal(fmtBytes(GIB), '1.0 GiB');
  assert.equal(fmtBytes(10 * GIB), '10 GiB');
  assert.equal(fmtBytes(TIB), '1.0 TiB');
  assert.equal(fmtBytes(256 * MIB - 1), '256 MiB');
  // Bytes that round to 1024 move up one unit.
  assert.equal(fmtBytes(1023.6), '1.0 KiB');
  assert.equal(fmtBytes(10 * 1024 - 1), '10.0 KiB');
  assert.equal(fmtBytes(1023.5 * 1024), '1.0 MiB');
  assert.equal(fmtBytes(MIB - 1), '1.0 MiB');
  assert.equal(fmtBytes(10 * MIB - 1), '10.0 MiB');
  assert.equal(fmtBytes(100 * MIB - 1), '100.0 MiB');
  assert.equal(fmtBytes(1023.5 * MIB), '1.0 GiB');
  assert.equal(fmtBytes(GIB - 1), '1.0 GiB');
  assert.equal(fmtBytes(10 * GIB - 1), '10.0 GiB');
  assert.equal(fmtBytes(1023.5 * GIB), '1.0 TiB');
  assert.equal(fmtBytes(TIB - 1), '1.0 TiB');
  assert.equal(fmtBytes(2 * TIB), '2.0 TiB');
  // Just below the rollover the smaller unit is kept.
  assert.equal(fmtBytes(1023.5 * 1024 - 1), '1023 KiB');
  assert.equal(fmtBytes(1023.5 * MIB - 1), '1023 MiB');
  assert.equal(fmtBytes(1023.5 * GIB - 1), '1023 GiB');
  for (const bytes of [MIB - 1, 10 * MIB - 1, 100 * MIB - 1, GIB - 1, TIB - 1, 10 * GIB - 1]) {
    assert.ok(!/^1024(\.0)? /.test(fmtBytes(bytes)), `${bytes} must not render as 1024 of a unit`);
  }
});

test('insights show carried byte sizes in plain units at the rollover boundaries', () => {
  const diskOut = evaluateChecked(makeInput({
    system: { disks: [disk('/', 95, { totalBytes: 100 * GIB, availBytes: MIB - 1 })] },
  }));
  const diskIns = find(diskOut, 'disk-high');
  assert.ok(diskIns.detail.includes('Only 1.0 MiB is free on / (100 GiB total).'));
  assert.equal(diskIns.evidence[0], '/ \u2014 95% used, 1.0 MiB free of 100 GiB');

  const walOut = evaluateChecked(makeInput({
    dbs: [{ name: 'shop.sqlite', ok: true, sizeBytes: GIB - 1, walBytes: 32 * MIB, tables: [] }],
  }));
  const walIns = find(walOut, 'sqlite-wal');
  assert.ok(walIns.detail.includes('next to a 1.0 GiB database file'));
  assert.deepEqual(walIns.evidence, ['shop.sqlite \u2014 WAL 32.0 MiB, database 1.0 GiB']);
});

// ------------------------------------------------------------------ demo snapshots

test('demo snapshots: evaluate stays clean, sorted, unique and never all-clear across ticks', () => {
  const { createDemo } = require('../src/demo.js');
  const TICK_MS = 2000;
  const WINDOW_MS = 5 * 60 * 1000;

  function runDemo(ticks) {
    const demo = createDemo({ intervalMs: TICK_MS });
    const seen = new Set();
    const results = [];
    let errorEvents = [];
    for (let tick = 0; tick < ticks; tick++) {
      const nowMs = tick * TICK_MS;
      // Same collection order the runtime uses: system, network, processes, logs, sqlite.
      const system = demo.system.collect();
      const network = demo.network.collect();
      const processes = demo.processes.collect();
      const logs = demo.logs.collect();
      const dbs = demo.sqlite.collect().dbs;

      for (const line of logs.newLines || []) {
        if (line && line.level === 'error') errorEvents.push({ t: nowMs, source: line.source });
      }
      errorEvents = errorEvents.filter((e) => e.t > nowMs - WINDOW_MS);
      const counts = new Map();
      for (const e of errorEvents) counts.set(e.source, (counts.get(e.source) || 0) + 1);
      const topErrorSource = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;

      // Round-trip through JSON the way the snapshot travels to the API and the page.
      const input = JSON.parse(JSON.stringify({
        system,
        network,
        processes,
        logs,
        dbs,
        logStats: { errors5m: errorEvents.length, errorsPrev5m: 0, topErrorSource },
        mode: 'demo',
        justStarted: tick === 0,
      }));
      const out = evaluateChecked(input);
      assert.equal(out.some((i) => i.id === 'all-clear'), false, `demo tick ${tick} must never be all-clear`);
      assert.equal(new Set(out.map((i) => i.id)).size, out.length, `demo tick ${tick} has unique ids`);
      for (const ins of out) {
        const text = [ins.id, ins.title, ins.detail, ...ins.evidence].join('\n');
        assert.doesNotMatch(text, /\[object|NaN|undefined|Infinity|%%/, `demo tick ${tick} ${ins.id}: ${text}`);
        assert.equal(ins.title, ins.title.trim(), `demo tick ${tick} ${ins.id} title is trimmed`);
        assert.equal(ins.detail, ins.detail.trim(), `demo tick ${tick} ${ins.id} detail is trimmed`);
        for (const line of ins.evidence) {
          assert.ok(!/127\.0\.0\.1|\[::1\]|localhost/.test(line), `demo tick ${tick} ${ins.id} must not list loopback listeners: ${line}`);
        }
      }
      for (const ins of out) seen.add(ins.id);
      results.push(out);
    }
    return { seen, results };
  }

  const first = runDemo(40);
  for (const id of ['disk-high', 'log-errors', 'port-open-22', 'port-open-5432', 'port-open-443', 'port-open-80', 'sqlite-wal', 'sqlite-big']) {
    assert.ok(first.seen.has(id), `demo should surface ${id}`);
  }
  // The demo is deterministic, so the same tick always yields the same observations.
  const second = runDemo(40);
  assert.deepEqual(second.results, first.results, 'two fresh demo runs produce identical observations');

  // Spot-check plain wording on the demo host's recurring findings.
  const tick0 = first.results[0];
  assert.equal(find(tick0, 'port-open-5432').severity, 'notice');
  assert.ok(find(tick0, 'port-open-5432').evidence[0].includes('postgres (pid 1533)'));
  assert.equal(find(tick0, 'port-open-443').severity, 'note');
  assert.equal(find(tick0, 'port-open-80').severity, 'note');
  assert.ok(find(tick0, 'sqlite-big').evidence.some((line) => line.startsWith('shop.sqlite.orders \u2014 1,4')));
  assert.ok(find(tick0, 'sqlite-wal').detail.startsWith('shop.sqlite has a 4'));
  assert.ok(find(tick0, 'log-errors').detail.includes('most of them from nginx-error'));
});

test('exported thresholds and severity order are frozen so one caller cannot change later evaluations', () => {
  assert.ok(Object.isFrozen(THRESHOLDS));
  assert.ok(Object.isFrozen(SEVERITY_ORDER));
  const before = JSON.stringify({ THRESHOLDS, SEVERITY_ORDER });
  try {
    THRESHOLDS.diskNoticePct = 1;
    THRESHOLDS.memWarnPct = 2;
    THRESHOLDS.logErrorsNotice = 0;
    SEVERITY_ORDER.note = 0;
  } catch (_) {
    // strict mode throws on frozen writes; non-strict callers are silently ignored
  }
  assert.equal(JSON.stringify({ THRESHOLDS, SEVERITY_ORDER }), before);

  const out = evaluateChecked(makeInput({ system: { disks: [disk('/', 40)], mem: { usedPct: 25 } } }));
  assert.deepEqual(out.map((i) => i.id), ['all-clear']);
});
