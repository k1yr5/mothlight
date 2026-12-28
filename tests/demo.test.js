// Contract tests for the kestrel-vps demo host. See docs/SPEC.md §7 and docs/DEMO.md.

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");
const { performance } = require("node:perf_hooks");

const { createDemo } = require("../src/demo.js");

const KIB = 1024;
const MIB = 1024 * 1024;
const GIB = 1024 * 1024 * 1024;
const FIXED_NOW = Date.UTC(2026, 11, 28, 6, 30, 0);
const LEVELS = new Set(["error", "warn", "info", "debug", "plain"]);
const BURST_TICKS = new Set([8, 9, 10, 11, 12, 20, 21, 22, 23]);

function isIso(v) {
  return typeof v === "string" && !Number.isNaN(Date.parse(v)) && /^\d{4}-\d{2}-\d{2}T/.test(v);
}

// The runtime calls the five components in this order inside one snapshot.
function collectSnapshot(demo) {
  const system = demo.system.collect(null);
  const network = demo.network.collect(null);
  const processes = demo.processes.collect();
  const logs = demo.logs.collect();
  const sqlite = demo.sqlite.collect();
  return { system, network, processes, logs, sqlite };
}

test("createDemo exposes meta and the six component interfaces", () => {
  const demo = createDemo();
  assert.deepEqual(demo.meta, {
    hostname: "kestrel-vps",
    platform: "linux",
    release: "6.8.0-51-generic",
    arch: "x64",
  });
  for (const name of ["system", "network", "processes", "logs", "sqlite"]) {
    assert.equal(typeof demo[name], "object", name + " exists");
    assert.equal(typeof demo[name].collect, "function", name + ".collect is a function");
  }
  assert.equal(createDemo().meta.hostname, "kestrel-vps");
  assert.equal(createDemo({ intervalMs: 500 }).meta.platform, "linux");
});

test("60 ticks: tick 0 first, every value stays realistic, logs and counters accumulate", () => {
  const intervalMs = 2000;
  const demo = createDemo({ intervalMs, seed: 0x51a7c0de, now: FIXED_NOW });
  const sourceIds = ["nginx-access", "nginx-error", "app"];
  const sourcePaths = {
    "nginx-access": "/var/log/nginx/access.log",
    "nginx-error": "/var/log/nginx/error.log",
    app: "/srv/app/app.log",
  };
  const expectedCounts = {};
  for (const id of sourceIds) expectedCounts[id] = { lineCount: 0, errorCount: 0, warnCount: 0, lastAt: null };
  const lastLineAt = {};
  let prevId = 0;
  let prevEthRx = -1;
  let prevEthTx = -1;
  let prevOrders = null;
  const cpuSeries = [];
  const nodeCpu = [];
  const varPct = [];
  const walMib = [];
  const burstNode = [];

  for (let t = 0; t < 60; t++) {
    const snap = collectSnapshot(demo);
    const { system, network, processes, logs, sqlite } = snap;

    // ---- system: tick 0 is first (uptime), burst 8-12, disk creep, bounds
    assert.equal(system.uptimeSec, 86400 * 9 + (t * intervalMs) / 1000, "uptime is on tick " + t);
    assert.equal(system.cpu.cores, 4);
    assert.equal(system.cpu.perCore.length, system.cpu.cores);
    assert.equal(typeof system.cpu.model, "string");
    assert.ok(system.cpu.usagePct >= 18 && system.cpu.usagePct <= 82.5, `cpu ${system.cpu.usagePct} in bounds at tick ${t}`);
    if (t >= 8 && t <= 12) assert.ok(system.cpu.usagePct >= 50, "burst tick has elevated CPU");
    else assert.ok(system.cpu.usagePct >= 18 && system.cpu.usagePct <= 45, "non-burst CPU is 18-45");
    for (const p of system.cpu.perCore) assert.ok(p >= 0 && p <= 100, "perCore 0..100");
    cpuSeries.push(system.cpu.usagePct);

    const mem = system.mem;
    assert.equal(mem.totalBytes, 8 * GIB);
    assert.ok(mem.usedPct >= 58 && mem.usedPct <= 72, "mem 58-72%");
    assert.equal(mem.usedBytes + mem.availableBytes, mem.totalBytes);
    assert.ok(Math.abs(mem.usedBytes / mem.totalBytes * 100 - mem.usedPct) < 0.02);
    assert.equal(mem.swapTotalBytes, 2 * GIB);
    assert.ok(Math.abs(mem.swapUsedBytes - 0.4 * GIB) <= 1, "swap used 0.4 GiB");
    assert.equal(mem.swapUsedPct, 20);
    assert.equal(system.load.length, 3);
    for (const l of system.load) assert.ok(l >= 0.4 && l <= 2.1, `load ${l} in 0.4-2.1`);

    const byMount = Object.fromEntries(system.disks.map((d) => [d.mount, d]));
    assert.deepEqual(system.disks.map((d) => d.mount), ["/", "/var", "/boot"]);
    assert.equal(byMount["/"].fs, "ext4");
    assert.equal(byMount["/"].totalBytes, 38 * GIB);
    assert.equal(byMount["/"].usedBytes, 14 * GIB);
    assert.ok(Math.abs(byMount["/"].usedPct - 36.84) < 0.05);
    assert.equal(byMount["/var"].fs, "ext4");
    assert.equal(byMount["/var"].totalBytes, 96 * GIB);
    assert.ok(Math.abs(byMount["/var"].usedPct - (86.875 + 0.02 * t)) < 0.02, "/var creep +0.02%/tick");
    assert.equal(byMount["/var"].availBytes, byMount["/var"].totalBytes - byMount["/var"].usedBytes);
    assert.equal(byMount["/boot"].fs, "xfs");
    assert.equal(byMount["/boot"].totalBytes, 1 * GIB);
    assert.ok(Math.abs(byMount["/boot"].usedBytes - 0.2 * GIB) <= 1);
    varPct.push(byMount["/var"].usedPct);
    assert.equal(system.temps.length, 4);
    for (const temp of system.temps) {
      assert.equal(typeof temp.label, "string");
      assert.ok(temp.celsius >= 41 && temp.celsius <= 55, `temp ${temp.celsius} in 41-55`);
    }

    // ---- network: interfaces, spike 16-18, cumulative bytes, ports, connections
    const eth0 = network.interfaces.find((i) => i.name === "eth0");
    const lo = network.interfaces.find((i) => i.name === "lo");
    assert.ok(eth0 && lo, "eth0 and lo exist");
    assert.ok(eth0.addresses.some((a) => a.address === "10.0.0.24" && a.family === "IPv4" && a.internal === false));
    assert.ok(eth0.addresses.some((a) => a.address.startsWith("fe80:") && a.family === "IPv6"));
    assert.ok(lo.addresses.some((a) => a.address === "127.0.0.1" && a.internal === true));
    assert.ok(eth0.rxBytes > prevEthRx && eth0.txBytes > prevEthTx, "eth0 cumulative bytes grow");
    prevEthRx = eth0.rxBytes;
    prevEthTx = eth0.txBytes;
    if (t >= 16 && t <= 18) {
      assert.ok(eth0.rxBps >= 4 * MIB && eth0.rxBps <= 12 * MIB, `spike rx ${eth0.rxBps} in 4-12 MiB/s`);
    } else {
      assert.ok(eth0.rxBps >= 40 * KIB && eth0.rxBps <= 900 * KIB, `normal rx ${eth0.rxBps} in 40-900 KiB/s`);
    }
    assert.ok(eth0.txBps > 0 && lo.rxBps > 0 && lo.txBps > 0);

    assert.equal(network.ports.length, 7);
    for (let i = 1; i < network.ports.length; i++) {
      const a = network.ports[i - 1];
      const b = network.ports[i];
      assert.ok(a.port < b.port || (a.port === b.port && String(a.addr) <= String(b.addr)), "ports sorted by port then addr");
    }
    const port = (p, proto = "tcp") => network.ports.find((x) => x.port === p && x.proto === proto);
    assert.deepEqual([port(22).process, port(22).pid, port(22).public], ["sshd", 812, true]);
    assert.deepEqual([port(80).process, port(80).public, port(80).addr], ["nginx", true, "0.0.0.0"]);
    assert.deepEqual([port(443).process, port(443).public], ["nginx", true]);
    assert.deepEqual([port(5432).process, port(5432).pid, port(5432).public], ["postgres", 1533, true]);
    assert.deepEqual([port(6379).process, port(6379).pid, port(6379).public], ["redis-server", 1477, false]);
    assert.deepEqual([port(3000).process, port(3000).pid, port(3000).public], ["node", 23119, false]);
    const v6 = network.ports.find((x) => x.family === "ipv6" && x.port === 80);
    assert.ok(v6 && v6.proto === "tcp" && v6.process === "nginx" && v6.public === true && v6.addr.includes("::"));
    const c = network.connections;
    assert.ok(c.established >= 23 && c.established <= 41);
    assert.ok(c.tcp >= 26 && c.tcp <= 48 && c.tcp >= c.established);
    assert.equal(c.udp, 6);
    assert.equal(c.total, c.tcp + c.udp);
    const topSum = c.top.reduce((a, x) => a + x.count, 0);
    assert.ok(topSum <= c.established, "top remote counts fit inside established");
    assert.ok(c.top.some((x) => x.remoteAddr === "203.0.113.24" && x.remotePort === 443 && x.count === 9));
    assert.ok(c.top.some((x) => x.remoteAddr === "198.51.100.7" && x.remotePort === 80 && x.count === 5));
    assert.ok(c.top.some((x) => x.remoteAddr === "192.0.2.88" && x.remotePort === 5432 && x.count === 2));

    // ---- processes: 12 rows, sorted, node spike to 96 at ticks 9-11
    assert.equal(processes.length, 12);
    for (let i = 1; i < processes.length; i++) {
      assert.ok(processes[i - 1].cpuPct >= processes[i].cpuPct, "processes sorted by cpuPct desc at tick " + t);
    }
    for (const p of processes) {
      assert.ok(Number.isInteger(p.pid));
      assert.ok(p.cpuPct >= 0 && p.cpuPct <= 100);
      assert.ok(p.memPct >= 0 && p.memPct <= 100);
      assert.ok(p.rssBytes > 0);
      assert.equal(typeof p.elapsed, "string");
    }
    const names = processes.map((p) => p.name);
    for (const want of ["node", "postgres", "nginx", "redis-server", "sshd", "systemd", "dockerd", "fail2ban-server", "cron", "unattended-upgr"]) {
      assert.ok(names.includes(want), "process " + want + " present");
    }
    assert.equal(names.filter((n) => n === "nginx").length, 3, "nginx master + two workers");
    const node = processes.find((p) => p.name === "node");
    assert.equal(processes[0], node, "node is the top process");
    assert.deepEqual([node.pid, node.user, node.command, node.elapsed], [23119, "app", "node /srv/app/server.js", "3-04:12:07"]);
    assert.ok(node.memPct >= 6.2 && node.memPct <= 7.8, "node mem 6.2-7.8%");
    assert.ok(node.rssBytes >= 520 * MIB && node.rssBytes <= 535 * MIB, "node rss ~520 MB");
    if (t >= 9 && t <= 11) {
      assert.equal(node.cpuPct, 96, "node spike at tick " + t);
      burstNode.push(node.cpuPct);
    } else {
      assert.ok(node.cpuPct >= 38 && node.cpuPct <= 72, `node cpu ${node.cpuPct} in 38-72 at tick ${t}`);
    }
    nodeCpu.push(node.cpuPct);

    // ---- logs: 40 backlog, then 2-6 per tick; ids, levels, shapes, counters, bursts
    assert.equal(logs.sources.length, 3);
    assert.deepEqual(logs.sources.map((s) => s.id), sourceIds);
    for (const s of logs.sources) {
      assert.equal(s.name, s.id);
      assert.equal(s.kind, "file");
      assert.equal(s.path, sourcePaths[s.id]);
      assert.equal(typeof s.lineCount, "number");
    }
    if (t === 0) {
      assert.equal(logs.newLines.length, 40, "tick 0 returns the 40-line backlog");
      const backlogErrors = logs.newLines.filter((l) => l.source === "nginx-error").map((l) => Date.parse(l.at));
      const groups = [];
      for (const ts of backlogErrors) {
        const last = groups.length ? groups[groups.length - 1] : null;
        if (!last || ts - last[last.length - 1] > 5000) groups.push([ts]);
        else last.push(ts);
      }
      assert.equal(groups.length, 2, "backlog holds two nginx-error bursts");
      for (const group of groups) assert.equal(group.length, 3, "each backlog burst has three lines");
    } else {
      assert.ok(logs.newLines.length >= 2 && logs.newLines.length <= 6, `tick ${t} returns 2-6 lines (got ${logs.newLines.length})`);
      assert.ok(logs.newLines.some((l) => l.source === "nginx-access"), "tick " + t + " carries an access line");
      assert.ok(logs.newLines.some((l) => l.source === "app"), "tick " + t + " carries an app line");
    }

    for (const line of logs.newLines) {
      assert.ok(Number.isInteger(line.id) && line.id > prevId, "line ids strictly increase");
      prevId = line.id;
      assert.ok(isIso(line.at), "line at is ISO");
      if (t === 0) {
        assert.ok(Date.parse(line.at) < FIXED_NOW, "backlog line sits before the run starts");
      } else {
        const atMs = Date.parse(line.at);
        assert.ok(
          atMs > FIXED_NOW + (t - 1) * intervalMs && atMs <= FIXED_NOW + t * intervalMs,
          `tick ${t} line at ${line.at} lies inside its sampling interval`
        );
      }
      assert.ok(LEVELS.has(line.level), "valid level " + line.level);
      assert.ok(sourceIds.includes(line.source), "line source is a source id");
      assert.equal(line.sourceName, line.source);
      assert.equal(typeof line.text, "string");
      assert.ok(line.text.length > 0 && line.text.length <= 4000);
      assert.ok(!line.text.includes("\n"), "one log event per line");
      const exp = expectedCounts[line.source];
      exp.lineCount += 1;
      if (line.level === "error") exp.errorCount += 1;
      if (line.level === "warn") exp.warnCount += 1;
      lastLineAt[line.source] = line.at;

      if (line.source === "nginx-access") {
        const m = line.text.match(/^(\S+) - - \[[^\]]+\] "([A-Z]+) (\S+) HTTP\/1\.1" (\d{3}) (\d+) "-" "[^"]+"$/);
        assert.ok(m, "nginx access line shape: " + line.text);
        const status = Number(m[4]);
        const expectedLevel = status >= 500 ? "error" : status >= 400 ? "warn" : "info";
        assert.equal(line.level, expectedLevel, "access level follows status " + status);
        if (status === 404) assert.equal(line.level, "warn");
        if (status === 500 || status === 502) assert.equal(line.level, "error");
      } else if (line.source === "nginx-error") {
        assert.equal(line.level, "error");
        assert.match(line.text, /\[error\] \d+#\d+: \*\d+ connect\(\) failed \(111: Connection refused\) while connecting to upstream/);
      } else {
        const obj = JSON.parse(line.text);
        assert.ok(isIso(obj.time), "app JSON time is ISO");
        assert.ok(["info", "warn", "error", "debug"].includes(obj.level));
        assert.equal(obj.level, line.level);
        assert.equal(typeof obj.msg, "string");
        assert.ok(obj.msg.length > 0);
        assert.match(obj.reqId, /^[0-9a-f]{6}$/);
        assert.ok(Number.isInteger(obj.ms) && obj.ms >= 12 && obj.ms <= 180, "app ms 12-180");
      }
    }

    if (t > 0) {
      const errLines = logs.newLines.filter((l) => l.source === "nginx-error");
      if (BURST_TICKS.has(t)) assert.ok(errLines.length >= 1, "nginx-error burst at tick " + t);
      else assert.equal(errLines.length, 0, "no nginx-error outside burst ticks (" + t + ")");
    }

    for (const s of logs.sources) {
      const exp = expectedCounts[s.id];
      assert.equal(s.lineCount, exp.lineCount, `lineCount for ${s.id} at tick ${t}`);
      assert.equal(s.errorCount, exp.errorCount, `errorCount for ${s.id} at tick ${t}`);
      assert.equal(s.warnCount, exp.warnCount, `warnCount for ${s.id} at tick ${t}`);
      assert.equal(s.lastAt, lastLineAt[s.id], `lastAt for ${s.id} at tick ${t}`);
      assert.ok(isIso(s.lastAt));
    }

    // ---- sqlite: same tick as the rest of the snapshot, sorted names, coherent fields
    assert.deepEqual(sqlite.dbs.map((d) => d.name), ["sessions.sqlite", "shop.sqlite"], "dbs sorted by name");
    const shop = sqlite.dbs.find((d) => d.name === "shop.sqlite");
    const sessions = sqlite.dbs.find((d) => d.name === "sessions.sqlite");
    assert.equal(shop.ok, true);
    assert.equal(shop.error, null);
    assert.equal(shop.path, "/srv/app/data/shop.sqlite");
    assert.equal(shop.pageSize, 4096);
    assert.equal(shop.pageCount, 52352 + t, "sqlite shares the snapshot tick " + t);
    assert.equal(shop.sizeBytes, shop.pageSize * shop.pageCount);
    assert.ok(shop.sizeBytes > 214_000_000 && shop.sizeBytes < 215_500_000, "shop ~214 MB");
    assert.ok(shop.walBytes >= 38 * MIB && shop.walBytes <= 46 * MIB, "shop WAL 38-46 MiB");
    assert.ok(shop.walBytes >= 38_000_000 && shop.walBytes <= 46_000_000, "shop WAL also inside 38-46 MB decimal");
    walMib.push(shop.walBytes / MIB);
    assert.equal(shop.shmBytes, 32768);
    assert.equal(shop.freelistCount, 1180);
    assert.equal(shop.tableCount, shop.tables.length);
    const tables = Object.fromEntries(shop.tables.map((x) => [x.name, x]));
    assert.deepEqual(Object.keys(tables), ["orders", "order_items", "products", "customers", "schema_migrations"]);
    assert.equal(tables.orders.columns, 14);
    assert.equal(tables.order_items.rows, 3208441);
    assert.equal(tables.order_items.columns, 9);
    assert.deepEqual([tables.products.rows, tables.products.columns], [412, 11]);
    assert.deepEqual([tables.customers.rows, tables.customers.columns], [48210, 8]);
    assert.deepEqual([tables.schema_migrations.rows, tables.schema_migrations.columns], [31, 2]);
    assert.ok(tables.orders.rows >= 1_412_000 && tables.orders.rows < 1_413_000, "orders 1,412,xxx");
    if (prevOrders !== null) {
      const delta = tables.orders.rows - prevOrders;
      assert.ok(delta >= 3 && delta <= 9, `orders rows grow 3-9/tick (got ${delta})`);
    }
    prevOrders = tables.orders.rows;

    assert.equal(sessions.ok, true);
    assert.equal(sessions.error, null);
    assert.equal(sessions.path, "/srv/app/data/sessions.sqlite");
    assert.equal(sessions.walBytes, 12288);
    assert.equal(sessions.shmBytes, 32768);
    assert.equal(sessions.pageSize, 4096);
    assert.equal(sessions.sizeBytes, sessions.pageSize * sessions.pageCount);
    assert.ok(sessions.sizeBytes > 1.8 * MIB && sessions.sizeBytes < 2.0 * MIB, "sessions ~1.9 MiB");
    assert.equal(sessions.tableCount, sessions.tables.length);
    const stables = Object.fromEntries(sessions.tables.map((x) => [x.name, x]));
    assert.deepEqual([stables.sessions.rows, stables.sessions.columns], [1204, 4]);
    assert.deepEqual([stables.remember_tokens.rows, stables.remember_tokens.columns], [89, 5]);
  }

  assert.equal(prevId, expectedCounts["nginx-access"].lineCount + expectedCounts["nginx-error"].lineCount + expectedCounts.app.lineCount);
  assert.ok(expectedCounts["nginx-error"].errorCount > 0);
  assert.ok(expectedCounts["nginx-access"].errorCount > 0);
  assert.ok(expectedCounts["nginx-access"].warnCount > 0);
  assert.equal(burstNode.length, 3, "node spikes on ticks 9, 10 and 11");
  assert.ok(Math.max(...cpuSeries.slice(8, 13)) >= 80, "CPU burst reaches ~82%");
  assert.ok(Math.max(...cpuSeries.slice(8, 13)) <= 82.5);
  assert.ok(varPct[59] > varPct[0] + 1.0, "/var creeps upward over 60 ticks");
  assert.ok(Math.max(...walMib) >= 43.5 && Math.min(...walMib) <= 38.5, "shop WAL wavering spans 38-43.8 MiB (about 40-46 MB)");
  assert.ok(Math.max(...walMib) <= 43.8001 && Math.min(...walMib) >= 38);
});

test("60-tick run stays well under 300 ms and is safe for repeated calls", () => {
  const demo = createDemo({ intervalMs: 2000, now: FIXED_NOW });
  const started = performance.now();
  for (let t = 0; t < 60; t++) {
    const prev = t === 0 ? null : undefined;
    demo.system.collect(prev);
    demo.network.collect(prev);
    demo.processes.collect();
    demo.logs.collect();
    demo.sqlite.collect();
  }
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 300, `60 ticks took ${elapsed.toFixed(1)} ms (must be < 300 ms)`);

  // Calling sqlite again in the same snapshot must return the same tick, not jump ahead.
  const extra = demo.sqlite.collect();
  assert.equal(extra.dbs.length, 2);
  for (const db of extra.dbs) assert.equal(db.ok, true);
  const extraShop = extra.dbs.find((d) => d.name === "shop.sqlite");
  assert.equal(extraShop.pageCount, 52352 + 59, "repeated sqlite.collect() in one snapshot stays on tick 59");
  assert.equal(demo.system.collect(null).uptimeSec, 86400 * 9 + (60 * 2000) / 1000, "next snapshot starts at tick 60");
  assert.equal(demo.sqlite.collect().dbs.find((d) => d.name === "shop.sqlite").pageCount, 52352 + 60, "sqlite after the next snapshot reads tick 60");
});

test("network cumulative byte deltas match the rate reported at each tick", () => {
  for (const intervalMs of [500, 1500, 2000]) {
    const demo = createDemo({ intervalMs, seed: 42, now: FIXED_NOW });
    let prev = null;
    for (let t = 0; t < 25; t++) {
      const { network } = collectSnapshot(demo);
      const current = {};
      for (const iface of network.interfaces) {
        current[iface.name] = { rxBytes: iface.rxBytes, txBytes: iface.txBytes };
        assert.ok(Number.isSafeInteger(iface.rxBytes) && Number.isSafeInteger(iface.txBytes), "byte counters are safe integers");
        if (prev) {
          const before = prev[iface.name];
          assert.equal(
            iface.rxBytes - before.rxBytes,
            Math.round((iface.rxBps * intervalMs) / 1000),
            `${iface.name} rx delta matches rxBps at tick ${t} (interval ${intervalMs})`
          );
          assert.equal(
            iface.txBytes - before.txBytes,
            Math.round((iface.txBps * intervalMs) / 1000),
            `${iface.name} tx delta matches txBps at tick ${t} (interval ${intervalMs})`
          );
          assert.ok(iface.rxBytes > before.rxBytes && iface.txBytes > before.txBytes, "counters grow every tick");
        }
      }
      prev = current;
    }
  }
});

test("tick contract: sqlite before logs still shares the snapshot tick, and logs.collect() advances it", () => {
  // Runtime order is system, network, processes, logs, sqlite. A caller that reads sqlite
  // just before logs must see the same tick as logs for that snapshot as well.
  const demo = createDemo({ intervalMs: 1000, seed: 7, now: FIXED_NOW });
  for (let t = 0; t < 4; t++) {
    const system = demo.system.collect(null);
    const network = demo.network.collect(null);
    const processes = demo.processes.collect();
    const sqlite = demo.sqlite.collect();
    const logs = demo.logs.collect();
    assert.equal(system.uptimeSec, 86400 * 9 + t, "system on tick " + t);
    assert.equal(sqlite.dbs.find((d) => d.name === "shop.sqlite").pageCount, 52352 + t, "sqlite on tick " + t);
    assert.equal(demo.sqlite.collect().dbs.find((d) => d.name === "shop.sqlite").pageCount, 52352 + t, "sqlite stays on tick " + t);
    // The closing line of tick t sits inside (base + (t-1)*interval, base + t*interval],
    // the interval that ends at the tick-t snapshot; tick 0's backlog ends before base.
    if (t === 0) assert.equal(logs.newLines.length, 40);
    else {
      assert.ok(
        logs.newLines.every((l) => {
          const ms = Date.parse(l.at);
          return ms > FIXED_NOW + (t - 1) * 1000 && ms <= FIXED_NOW + t * 1000;
        }),
        "tick " + t + " lines are timestamped in its interval"
      );
    }
    assert.ok(network.interfaces.length === 2 && processes.length === 12);
  }
  // Two logs.collect() calls in a row each advance the clock by one tick.
  const first = demo.logs.collect();
  const second = demo.logs.collect();
  assert.ok(first.newLines.length >= 2 && second.newLines.length >= 2);
  const lastFirst = Date.parse(first.newLines[first.newLines.length - 1].at);
  const lastSecond = Date.parse(second.newLines[second.newLines.length - 1].at);
  assert.ok(lastSecond > lastFirst, "consecutive logs.collect() calls move to the next tick interval");
  assert.equal(demo.system.collect(null).uptimeSec, 86400 * 9 + 6, "two log calls advanced tick 4 -> 6");
});

test("determinism: same seed gives identical CPU, logs and full snapshot with a fixed base time", () => {
  const opts = { intervalMs: 2000, seed: 0x0badf00d, now: FIXED_NOW };
  const a = createDemo(opts);
  const b = createDemo(opts);
  let snapA = null;
  let snapB = null;
  for (let t = 0; t <= 5; t++) {
    snapA = collectSnapshot(a);
    snapB = collectSnapshot(b);
    assert.deepEqual(
      snapA.logs.newLines.map((l) => l.text),
      snapB.logs.newLines.map((l) => l.text),
      "log texts match at tick " + t
    );
    assert.deepEqual(snapA.system.cpu, snapB.system.cpu, "CPU matches at tick " + t);
  }
  assert.deepEqual(snapA, snapB, "entire snapshot at tick 5 is identical when base time is fixed");

  // Two default instances created at different wall-clock times still share deterministic
  // values and log text (timestamps are the only fields tied to the creation time).
  const c = createDemo({ intervalMs: 2000 });
  const d = createDemo({ intervalMs: 2000 });
  for (let t = 0; t <= 5; t++) {
    const sc = collectSnapshot(c);
    const sd = collectSnapshot(d);
    assert.deepEqual(sc.system.cpu, sd.system.cpu, "default-seed CPU identical at tick " + t);
    assert.deepEqual(sc.processes, sd.processes, "default-seed processes identical at tick " + t);
    assert.deepEqual(sc.logs.newLines.map((l) => l.text), sd.logs.newLines.map((l) => l.text), "default-seed log texts identical at tick " + t);
  }
});

test("default base time is captured at createDemo(): tick-0 timestamps ignore time spent before the first collect", () => {
  const before = Date.now();
  const demo = createDemo({ intervalMs: 2000 });
  const createdAt = Date.now();
  // Sleep past the creation window so a base captured lazily at the first collect() would
  // push the tick-0 timestamps beyond createdAt.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 45);
  const tick0 = collectSnapshot(demo);
  const tick1 = collectSnapshot(demo);
  const latestTick0 = Math.max(...tick0.logs.sources.map((s) => Date.parse(s.lastAt)));
  // The backlog's last line is 6 s before the base time; nginx-access owns it.
  const base = latestTick0 + 6000;
  assert.ok(base >= before && base <= createdAt, `base ${new Date(base).toISOString()} sits between createDemo() start and return`);
  assert.equal(tick0.logs.sources.find((s) => s.id === "nginx-access").lastAt, new Date(base - 6000).toISOString());
  assert.equal(tick0.logs.newLines.length, 40);
  assert.equal(tick0.system.uptimeSec, 86400 * 9, "uptime does not include the delay before the first collect");
  const firstTick1 = Math.min(...tick1.logs.newLines.map((l) => Date.parse(l.at)));
  assert.ok(firstTick1 > base && firstTick1 <= base + 2000, "tick-1 lines sit inside (base, base + interval]");
  assert.equal(demo.system.collect(null).uptimeSec, 86400 * 9 + 4, "tick 2 uptime counts ticks, not wall-clock time");
  const tick2Lines = demo.logs.collect().newLines;
  assert.ok(tick2Lines.every((l) => Date.parse(l.at) > base + 2000 && Date.parse(l.at) <= base + 4000), "tick-2 lines sit inside (base + interval, base + 2 * interval]");
});

test("demo module performs no filesystem, OS, process, socket or SQLite access", () => {
  const demoPath = require.resolve("../src/demo.js");
  const source = fs.readFileSync(demoPath, "utf8");
  assert.doesNotMatch(source, /require\s*\(\s*["'](?:node:)?(?:fs|os|child_process|net|http|https|dns|tls|worker_threads|sqlite|process)["']\s*\)/);
  assert.doesNotMatch(source, /\bprocess\.(?:platform|version|arch|cwd|env|binding|memoryUsage)\b/);
  assert.doesNotMatch(source, /\b(?:readFile|writeFile|execSync|spawnSync|statSync|readdirSync|DatabaseSync|fetch\s*\()/);

  // Load a fresh copy and confirm it never asks Node for a built-in module or package.
  const originalLoad = Module._load;
  const requested = [];
  delete require.cache[demoPath];
  let fresh;
  try {
    Module._load = function hookedLoad(request, parent, isMain) {
      if (parent && parent.filename === demoPath) requested.push(request);
      return originalLoad.apply(this, arguments);
    };
    fresh = require(demoPath);
    const demo = fresh.createDemo({ intervalMs: 500 });
    for (let t = 0; t < 10; t++) collectSnapshot(demo);
  } finally {
    Module._load = originalLoad;
    // Restore the normal cached module for any test that runs later.
    delete require.cache[demoPath];
    require(demoPath);
  }
  assert.deepEqual(requested, [], "demo.js requested no modules while loading or collecting");
  assert.ok(fresh && typeof fresh.createDemo === "function");
});

test("documented seed option changes PRNG output and intervalMs drives uptime and log spacing", () => {
  const a = createDemo({ intervalMs: 500, seed: 1, now: FIXED_NOW });
  const b = createDemo({ intervalMs: 500, seed: 2, now: FIXED_NOW });
  const sa = collectSnapshot(a);
  const sb = collectSnapshot(b);
  assert.equal(sa.system.uptimeSec, 86400 * 9);
  assert.equal(sb.system.uptimeSec, 86400 * 9);
  assert.notDeepEqual(sa.system.cpu, sb.system.cpu, "different seeds give different CPU samples");
  const nextA = a.system.collect(sa.system);
  assert.equal(nextA.uptimeSec, 86400 * 9 + 0.5, "uptime follows intervalMs");
  a.logs.collect();
  assert.equal(a.sqlite.collect().dbs.find((d) => d.name === "shop.sqlite").pageCount, 52352 + 1, "tick advances after logs");
});

test("createDemo defaults and option fallbacks: no args, bad interval, string seed", () => {
  const bare = createDemo();
  assert.equal(bare.meta.hostname, "kestrel-vps");
  const s0 = bare.system.collect(null);
  assert.equal(s0.uptimeSec, 86400 * 9, "first collect is tick 0");
  bare.logs.collect(); // closes tick 0
  bare.logs.collect(); // closes tick 1
  assert.equal(bare.system.collect(null).uptimeSec, 86400 * 9 + 4, "default intervalMs is 2000");

  for (const bad of [0, -100, NaN, Infinity, "fast", null]) {
    const d = createDemo({ intervalMs: bad, now: FIXED_NOW });
    d.logs.collect();
    assert.equal(d.system.collect(null).uptimeSec, 86400 * 9 + 2, `intervalMs ${String(bad)} falls back to 2000`);
  }
  const numeric = createDemo({ intervalMs: "1000", seed: "123", now: FIXED_NOW });
  const ref = createDemo({ intervalMs: 1000, seed: 123, now: FIXED_NOW });
  numeric.logs.collect();
  ref.logs.collect();
  assert.equal(numeric.system.collect(null).uptimeSec, 86400 * 9 + 1, "numeric strings are accepted");
  assert.deepEqual(collectSnapshot(numeric).system.cpu, collectSnapshot(ref).system.cpu, "string seed matches numeric seed");
});

test("logs-only driver: 60 logs.collect() calls keep the clock, ids and counters coherent", () => {
  const intervalMs = 2000;
  const demo = createDemo({ intervalMs, seed: 42, now: FIXED_NOW });
  const totals = { "nginx-access": { lineCount: 0, errorCount: 0, warnCount: 0, lastAt: null }, "nginx-error": { lineCount: 0, errorCount: 0, warnCount: 0, lastAt: null }, app: { lineCount: 0, errorCount: 0, warnCount: 0, lastAt: null } };
  let prevId = 0;
  let prevAt = -Infinity;
  let totalLines = 0;
  for (let t = 0; t < 60; t++) {
    const { sources, newLines } = demo.logs.collect();
    if (t === 0) assert.equal(newLines.length, 40);
    else assert.ok(newLines.length >= 2 && newLines.length <= 6, `logs-only tick ${t} yields 2-6 lines`);
    for (const line of newLines) {
      assert.equal(line.id, prevId + 1, "ids are contiguous as well as monotonic");
      prevId = line.id;
      const at = Date.parse(line.at);
      assert.ok(at > prevAt, "lines arrive in timestamp order");
      prevAt = at;
      totals[line.source].lineCount += 1;
      if (line.level === "error") totals[line.source].errorCount += 1;
      if (line.level === "warn") totals[line.source].warnCount += 1;
      totals[line.source].lastAt = line.at;
      totalLines += 1;
    }
    assert.equal(sources.length, 3);
    for (const s of sources) assert.deepEqual(
      { lineCount: s.lineCount, errorCount: s.errorCount, warnCount: s.warnCount, lastAt: s.lastAt },
      totals[s.id],
      `counter match for ${s.id} at logs-only tick ${t}`
    );
    assert.ok(prevAt <= FIXED_NOW + t * intervalMs, "no log line sits after the tick it was returned in");
  }
  assert.equal(prevId, totalLines);
  // 60 logs.collect() calls leave the clock at tick 60.
  const sys = demo.system.collect(null);
  assert.equal(sys.uptimeSec, 86400 * 9 + (60 * intervalMs) / 1000);
  assert.equal(demo.sqlite.collect().dbs.find((d) => d.name === "shop.sqlite").pageCount, 52352 + 60);
  // The tick-60 line batch falls just before base + 60 * interval, never in the future.
  const next = demo.logs.collect();
  for (const line of next.newLines) {
    const at = Date.parse(line.at);
    assert.ok(at > FIXED_NOW + 59 * intervalMs && at <= FIXED_NOW + 60 * intervalMs);
  }
});

test("every seed keeps the documented bounds over 30 ticks (24 seeds)", () => {
  const seeds = [0, 1, 2, 3, 7, 42, 99, 123, 255, 1024, 4096, 65535, 0x12345678, 0x51a7c0de, 0x7fffffff, 0x80000000, 0x9e3779b9, 0xbadf00d, 0xdeadbeef, 0xfeedface, 0xc0ffee, 0xabcdef01, 0xfffffffe, 0xffffffff];
  for (const seed of seeds) {
    const intervalMs = 1000;
    const demo = createDemo({ intervalMs, seed, now: FIXED_NOW });
    let prevRx = -1;
    let prevTx = -1;
    let prevOrders = null;
    let prevId = 0;
    for (let t = 0; t < 30; t++) {
      const { system, network, processes, logs, sqlite } = collectSnapshot(demo);
      assert.equal(system.uptimeSec, 86400 * 9 + t, `seed ${seed} tick ${t} uptime`);
      const cpu = system.cpu.usagePct;
      if (t >= 8 && t <= 12) assert.ok(cpu >= 52 && cpu <= 82, `seed ${seed} tick ${t} burst cpu ${cpu}`);
      else assert.ok(cpu >= 18 && cpu <= 45, `seed ${seed} tick ${t} cpu ${cpu}`);
      assert.equal(cpu, system.cpu.usagePct);
      assert.ok(system.mem.usedPct >= 58 && system.mem.usedPct <= 72, `seed ${seed} mem`);
      for (const l of system.load) assert.ok(l >= 0.4 && l <= 2.1, `seed ${seed} load`);
      const diskVar = system.disks.find((d) => d.mount === "/var");
      assert.ok(Math.abs(diskVar.usedPct - (86.875 + 0.02 * t)) < 0.02, `seed ${seed} /var creep`);
      assert.ok(diskVar.usedPct >= 86.8 && diskVar.usedPct < 95, `seed ${seed} /var stays under 95%`);
      for (const temp of system.temps) assert.ok(temp.celsius >= 41 && temp.celsius <= 55, `seed ${seed} temp`);

      const eth0 = network.interfaces.find((i) => i.name === "eth0");
      assert.ok(eth0.rxBytes > prevRx && eth0.txBytes > prevTx, `seed ${seed} tick ${t} cumulative bytes grow`);
      prevRx = eth0.rxBytes;
      prevTx = eth0.txBytes;
      if (t >= 16 && t <= 18) assert.ok(eth0.rxBps >= 4 * MIB && eth0.rxBps <= 12 * MIB, `seed ${seed} spike`);
      else assert.ok(eth0.rxBps >= 40 * KIB && eth0.rxBps <= 900 * KIB, `seed ${seed} rx ${eth0.rxBps}`);
      const conns = network.connections;
      assert.ok(conns.established >= 23 && conns.established <= 41, `seed ${seed} established`);
      assert.ok(conns.tcp >= 26 && conns.tcp <= 48 && conns.tcp >= conns.established, `seed ${seed} tcp`);
      assert.equal(conns.udp, 6);

      assert.equal(processes.length, 12);
      const node = processes[0];
      assert.equal(node.name, "node");
      assert.ok(node.memPct >= 6.2 && node.memPct <= 7.8, `seed ${seed} node mem`);
      assert.ok(node.rssBytes >= 520 * MIB && node.rssBytes <= 535 * MIB, `seed ${seed} node rss`);
      if (t >= 9 && t <= 11) assert.equal(node.cpuPct, 96, `seed ${seed} tick ${t} node spike`);
      else assert.ok(node.cpuPct >= 38 && node.cpuPct <= 72, `seed ${seed} tick ${t} node cpu ${node.cpuPct}`);
      for (let i = 1; i < processes.length; i++) assert.ok(processes[i - 1].cpuPct >= processes[i].cpuPct, `seed ${seed} sorted`);

      if (t === 0) assert.equal(logs.newLines.length, 40);
      else assert.ok(logs.newLines.length >= 2 && logs.newLines.length <= 6, `seed ${seed} tick ${t} lines ${logs.newLines.length}`);
      for (const line of logs.newLines) {
        assert.ok(line.id > prevId, `seed ${seed} ids increase`);
        prevId = line.id;
        assert.ok(LEVELS.has(line.level) && line.text.length > 0 && line.text.length <= 4000, `seed ${seed} line shape`);
      }
      const errLines = logs.newLines.filter((l) => l.source === "nginx-error");
      if (t > 0 && BURST_TICKS.has(t)) assert.ok(errLines.length >= 1, `seed ${seed} tick ${t} error burst`);
      else if (t > 0) assert.equal(errLines.length, 0, `seed ${seed} tick ${t} has no error burst`);

      const shop = sqlite.dbs.find((d) => d.name === "shop.sqlite");
      assert.ok(shop.walBytes >= 38 * MIB && shop.walBytes <= 46 * MIB, `seed ${seed} wal`);
      const orders = shop.tables.find((x) => x.name === "orders").rows;
      if (prevOrders !== null) assert.ok(orders - prevOrders >= 3 && orders - prevOrders <= 9, `seed ${seed} orders growth`);
      prevOrders = orders;
    }
  }
});

test("collected objects are fresh copies: mutating one snapshot never leaks into the next", () => {
  const opts = { intervalMs: 2000, seed: 0x5eed, now: FIXED_NOW };
  const dirty = createDemo(opts);
  const clean = createDemo(opts);
  const a = collectSnapshot(dirty); // both instances move to tick 1
  const b = collectSnapshot(clean);
  const pristine = collectSnapshot(createDemo(opts)); // independent instance at tick 1
  assert.deepEqual(a, b);
  assert.deepEqual(b, pristine);
  // Vandalise everything the first instance returned, including nested arrays and rows.
  a.system.cpu.perCore[0] = -1;
  a.system.cpu.usagePct = -1;
  a.system.mem.usedPct = -1;
  a.system.disks[1].usedPct = -1;
  a.system.disks.length = 0;
  a.system.temps[0].celsius = -1;
  a.network.interfaces[0].addresses[0].address = "x";
  a.network.interfaces.length = 0;
  a.network.ports[0].port = -1;
  a.network.ports.length = 0;
  a.network.connections.top[0].count = -1;
  a.network.connections.top.length = 0;
  a.processes[0].cpuPct = -1;
  a.processes.length = 0;
  a.logs.sources[0].lineCount = -1;
  a.logs.sources.length = 0;
  a.logs.newLines[0].text = "tampered";
  a.logs.newLines.length = 0;
  a.sqlite.dbs[1].walBytes = -1;
  a.sqlite.dbs[1].tables[0].rows = -1;
  a.sqlite.dbs.length = 0;

  // The clean instance's tick-1 snapshot is untouched by the vandalism.
  assert.deepEqual(b, pristine, "vandalising one instance's snapshot leaves another instance untouched");

  // Advance both instances and compare the later ticks as well.
  let nextDirty = null;
  let nextClean = null;
  for (let t = 0; t < 3; t++) {
    nextDirty = collectSnapshot(dirty);
    nextClean = collectSnapshot(clean);
    assert.deepEqual(nextDirty, nextClean, "tick " + (t + 2) + " matches after mutating earlier return values");
  }
  assert.equal(nextClean.system.cpu.cores, 4);
  assert.equal(nextClean.network.ports.length, 7);
  assert.equal(nextClean.processes.length, 12);
  assert.equal(nextClean.sqlite.dbs.length, 2);
  // JSON round-trip works and mutating the round-tripped copy is isolated too.
  const clone = JSON.parse(JSON.stringify(nextDirty));
  assert.deepEqual(clone, nextClean);
  clone.system.cpu.usagePct = 999;
  const againDirty = collectSnapshot(dirty);
  const againClean = collectSnapshot(clean);
  assert.deepEqual(againDirty, againClean);
  assert.notEqual(againDirty.system.cpu.usagePct, 999);
});

test("long run (2,000 ticks): no drift, finite values, /var caps at 94%, twin instances stay identical", () => {
  const intervalMs = 2000;
  const opts = { intervalMs, seed: 0x51a7c0de, now: FIXED_NOW };
  const demo = createDemo(opts);
  const twin = createDemo(opts);
  const sourceIds = ["nginx-access", "nginx-error", "app"];
  const totals = {};
  for (const id of sourceIds) totals[id] = { lineCount: 0, errorCount: 0, warnCount: 0, lastAt: null };
  let prevId = 0;
  let prevAt = -Infinity;
  let prevRx = -1;
  let prevTx = -1;
  let prevOrders = null;
  let ordersGrowth = 0;
  let prevVarUsed = -1;
  let capTick = null;
  let minSpread = Infinity;
  let minCore = Infinity;
  let maxCore = -Infinity;
  let varAt356 = null;
  let varAt0 = null;
  let ownSnapAt600 = null;
  let twinSnapAt600 = null;
  let lastSnap = null;

  const started = performance.now();
  for (let t = 0; t < 2000; t++) {
    const snap = collectSnapshot(demo);
    lastSnap = snap;
    if (t <= 600) {
      const twinSnap = collectSnapshot(twin);
      if (t === 600) {
        ownSnapAt600 = snap;
        twinSnapAt600 = twinSnap;
      }
      // Cheap identity check on every early tick; the full deep check is done at tick 600.
      assert.deepEqual(snap.system.cpu, twinSnap.system.cpu, "twin CPU matches at tick " + t);
    }
    const { system, network, processes, logs, sqlite } = snap;

    // system
    assert.equal(system.uptimeSec, 86400 * 9 + t * 2);
    assert.equal(system.cpu.cores, 4);
    assert.ok(Number.isFinite(system.cpu.usagePct));
    if (t >= 8 && t <= 12) assert.ok(system.cpu.usagePct >= 52 && system.cpu.usagePct <= 82, "burst cpu at tick " + t);
    else assert.ok(system.cpu.usagePct >= 18 && system.cpu.usagePct <= 45, "normal cpu at tick " + t);
    assert.equal(system.cpu.perCore.length, 4);
    const spread = Math.max(...system.cpu.perCore) - Math.min(...system.cpu.perCore);
    minSpread = Math.min(minSpread, spread);
    for (const p of system.cpu.perCore) {
      assert.ok(Number.isFinite(p) && p >= 0 && p <= 100, "perCore in 0..100 at tick " + t);
      if (p < minCore) minCore = p;
      if (p > maxCore) maxCore = p;
    }
    assert.ok(system.mem.usedPct >= 58 && system.mem.usedPct <= 72);
    assert.equal(system.mem.usedBytes + system.mem.availableBytes, system.mem.totalBytes);
    for (const l of system.load) assert.ok(Number.isFinite(l) && l >= 0.4 && l <= 2.1);
    assert.equal(system.temps.length, 4);
    for (const temp of system.temps) assert.ok(temp.celsius >= 41 && temp.celsius <= 55);
    const [, varDisk, bootDisk] = system.disks;
    assert.equal(system.disks[1].mount, "/var");
    if (t === 0) varAt0 = varDisk.usedPct;
    if (t === 356) varAt356 = varDisk.usedPct;
    if (varDisk.usedPct >= 94 && capTick === null) capTick = t;
    const expectedVarPct = Math.min(94, 86.875 + 0.02 * t);
    assert.ok(Math.abs(varDisk.usedPct - expectedVarPct) < 0.02, `var % at tick ${t}: ${varDisk.usedPct} vs ${expectedVarPct}`);
    assert.ok(varDisk.usedPct <= 94, "/var never exceeds its 94% cap");
    assert.ok(varDisk.usedBytes >= prevVarUsed, "/var used never shrinks");
    assert.ok(varDisk.availBytes > 0 && varDisk.availBytes === varDisk.totalBytes - varDisk.usedBytes, "/var shrinks toward full, never past it");
    prevVarUsed = varDisk.usedBytes;
    assert.equal(bootDisk.usedBytes, Math.round(0.2 * GIB));

    // network
    const eth0 = network.interfaces.find((i) => i.name === "eth0");
    assert.ok(Number.isSafeInteger(eth0.rxBytes) && Number.isSafeInteger(eth0.txBytes), "cumulative counters stay exact integers");
    assert.ok(eth0.rxBytes > prevRx && eth0.txBytes > prevTx, "cumulative bytes grow at tick " + t);
    prevRx = eth0.rxBytes;
    prevTx = eth0.txBytes;
    if (t >= 16 && t <= 18) assert.ok(eth0.rxBps >= 4 * MIB && eth0.rxBps <= 12 * MIB, "spike at tick " + t);
    else assert.ok(eth0.rxBps >= 40 * KIB && eth0.rxBps <= 900 * KIB, "normal rx at tick " + t);
    assert.ok(eth0.txBps > 0);
    const c = network.connections;
    assert.ok(c.established >= 23 && c.established <= 41 && c.tcp >= 26 && c.tcp <= 48 && c.udp === 6);

    // processes
    assert.equal(processes.length, 12);
    const node = processes[0];
    assert.equal(node.name, "node");
    if (t >= 9 && t <= 11) assert.equal(node.cpuPct, 96);
    else assert.ok(node.cpuPct >= 38 && node.cpuPct <= 72, "node cpu at tick " + t);
    for (let i = 1; i < processes.length; i++) assert.ok(processes[i - 1].cpuPct >= processes[i].cpuPct);

    // logs
    if (t === 0) assert.equal(logs.newLines.length, 40);
    else assert.ok(logs.newLines.length >= 2 && logs.newLines.length <= 6, `tick ${t} yields 2-6 lines`);
    for (const line of logs.newLines) {
      assert.ok(line.id > prevId, "ids keep increasing at tick " + t);
      prevId = line.id;
      assert.ok(LEVELS.has(line.level));
      const at = Date.parse(line.at);
      assert.ok(at > prevAt, "log timestamps stay ordered at tick " + t);
      prevAt = at;
      if (t === 0) assert.ok(at < FIXED_NOW);
      else assert.ok(at > FIXED_NOW + (t - 1) * intervalMs && at <= FIXED_NOW + t * intervalMs, `tick ${t} line inside its interval`);
      const tot = totals[line.source];
      tot.lineCount += 1;
      if (line.level === "error") tot.errorCount += 1;
      if (line.level === "warn") tot.warnCount += 1;
      tot.lastAt = line.at;
    }
    if (t > 0) {
      const errLines = logs.newLines.filter((l) => l.source === "nginx-error").length;
      if (BURST_TICKS.has(t)) assert.ok(errLines >= 1, "burst at tick " + t);
      else assert.equal(errLines, 0, "no error burst at tick " + t);
    }
    for (const s of logs.sources) {
      const tot = totals[s.id];
      assert.equal(s.lineCount, tot.lineCount);
      assert.equal(s.errorCount, tot.errorCount);
      assert.equal(s.warnCount, tot.warnCount);
      assert.equal(s.lastAt, tot.lastAt);
    }

    // sqlite
    const [sessions, shop] = sqlite.dbs;
    assert.equal(sessions.name, "sessions.sqlite");
    assert.equal(sessions.pageCount, 487);
    assert.equal(shop.name, "shop.sqlite");
    assert.equal(shop.pageCount, 52352 + t, "pageCount tracks tick " + t);
    assert.equal(shop.sizeBytes, shop.pageSize * shop.pageCount);
    assert.ok(shop.walBytes >= 38 * MIB && shop.walBytes <= 46 * MIB, "WAL stays in band at tick " + t);
    const orders = shop.tables[0].rows;
    assert.equal(shop.tables[0].name, "orders");
    if (prevOrders !== null) {
      const delta = orders - prevOrders;
      assert.ok(delta >= 3 && delta <= 9, `orders delta ${delta} at tick ${t}`);
      ordersGrowth += delta;
    }
    prevOrders = orders;
  }
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 3000, `2,000 ticks (two instances for the first 601) took ${elapsed.toFixed(1)} ms`);

  // /var creeps +0.02%/tick and reaches its 94% cap at tick 357, then holds.
  assert.ok(varAt0 < 87 && varAt0 > 86.8);
  assert.ok(varAt356 > varAt0 + 7.0 && varAt356 < 94);
  assert.equal(capTick, 357, "/var reaches its 94% cap at tick 357");
  assert.equal(lastSnap.system.disks[1].usedPct, 94);

  // Per-core CPU values genuinely vary around the aggregate and across the run.
  assert.ok(minSpread > 0, "every tick spreads load across cores");
  assert.ok(minCore < 15 && maxCore > 90, `perCore spans a wide range (${minCore}..${maxCore})`);
  assert.ok(ordersGrowth >= 3 * 1999 && ordersGrowth <= 9 * 1999, "orders grow 3-9 rows on every tick");
  assert.ok(prevOrders > 1_424_000 && prevOrders < 1_425_000, "orders reach ~1.424M rows after 2,000 ticks");
  assert.equal(prevId, totals["nginx-access"].lineCount + totals["nginx-error"].lineCount + totals.app.lineCount);
  assert.ok(totals.app.lineCount > 1000 && totals["nginx-access"].lineCount > 1000);

  // No NaN/Infinity/undefined can hide in a late snapshot: JSON round-trip is lossless.
  assert.deepEqual(JSON.parse(JSON.stringify(lastSnap)), lastSnap, "tick-1999 snapshot survives JSON round-trip");
  assert.deepEqual(lastSnap, JSON.parse(JSON.stringify(lastSnap)));

  // Two instances with the same options are identical at tick 600, long after the burst windows.
  assert.equal(ownSnapAt600.sqlite.dbs[1].pageCount, 52352 + 600);
  assert.ok(ownSnapAt600.logs.newLines.length >= 2 && ownSnapAt600.logs.newLines.length <= 6);
  assert.deepEqual(twinSnapAt600, ownSnapAt600, "tick-600 snapshots of twin instances match exactly");
  assert.deepEqual(JSON.parse(JSON.stringify(twinSnapAt600)), twinSnapAt600, "tick-600 snapshot survives JSON round-trip");
});

test("large interval (600 ticks at 60 s): uptime, log spacing and insight rules stay stable", () => {
  const { evaluate } = require("../src/insights.js");
  const intervalMs = 60000;
  const seed = 0x51a7c0de;
  const demo = createDemo({ intervalMs, seed, now: FIXED_NOW });
  const twin = createDemo({ intervalMs: 2000, seed, now: FIXED_NOW });
  const sourceIds = ["nginx-access", "nginx-error", "app"];
  const totals = {};
  for (const id of sourceIds) totals[id] = { lineCount: 0, errorCount: 0, warnCount: 0, lastAt: null };
  const errorEvents = [];
  const RANK = { warn: 0, notice: 1, note: 2 };
  const ALWAYS = ["disk-high", "port-open-22", "port-open-5432", "port-open-80", "port-open-443", "sqlite-wal", "sqlite-big"];
  const NEVER = ["mem-high", "swap-high", "load-high", "recent-boot", "no-logs", "sqlite-error-shop.sqlite", "sqlite-error-sessions.sqlite", "all-clear"];
  const insightCounts = { warn: 0, notice: 0, note: 0 };
  let logErrorTicks = 0;
  let logErrorAbsentTicks = 0;
  let prevId = 0;
  let prevAt = -Infinity;
  let prevRx = -1;
  let prevTx = -1;
  let prevOrders = null;
  let prevVar = -1;
  let capTick = null;
  let maxErrors5m = 0;

  const started = performance.now();
  for (let t = 0; t < 600; t++) {
    const snap = collectSnapshot(demo);
    const { system, network, processes, logs, sqlite } = snap;
    const nowMs = FIXED_NOW + t * intervalMs;

    // system: one minute per tick, so uptime advances 60 s per tick.
    assert.equal(system.uptimeSec, 86400 * 9 + t * 60, "uptime at tick " + t);
    if (t >= 8 && t <= 12) assert.ok(system.cpu.usagePct >= 52 && system.cpu.usagePct <= 82, "burst cpu at tick " + t);
    else assert.ok(system.cpu.usagePct >= 18 && system.cpu.usagePct <= 45, "normal cpu at tick " + t);
    assert.ok(system.mem.usedPct >= 58 && system.mem.usedPct <= 72);
    for (const l of system.load) assert.ok(l >= 0.4 && l <= 2.1);
    for (const temp of system.temps) assert.ok(temp.celsius >= 41 && temp.celsius <= 55);
    const varDisk = system.disks[1];
    assert.equal(varDisk.mount, "/var");
    assert.ok(varDisk.usedPct >= prevVar, "/var usage never shrinks at tick " + t);
    prevVar = varDisk.usedPct;
    if (varDisk.usedPct >= 94 && capTick === null) capTick = t;
    assert.ok(varDisk.usedPct <= 94 && varDisk.availBytes === varDisk.totalBytes - varDisk.usedBytes);
    assert.equal(system.disks[2].mount, "/boot");
    assert.ok(Math.abs(system.disks[2].usedPct - 20) < 0.01);

    // network
    const eth0 = network.interfaces.find((i) => i.name === "eth0");
    assert.ok(Number.isSafeInteger(eth0.rxBytes) && eth0.rxBytes > prevRx, "rx grows at tick " + t);
    assert.ok(Number.isSafeInteger(eth0.txBytes) && eth0.txBytes > prevTx, "tx grows at tick " + t);
    prevRx = eth0.rxBytes;
    prevTx = eth0.txBytes;
    if (t >= 16 && t <= 18) assert.ok(eth0.rxBps >= 4 * MIB && eth0.rxBps <= 12 * MIB, "spike at tick " + t);
    else assert.ok(eth0.rxBps >= 40 * KIB && eth0.rxBps <= 900 * KIB, "normal rx at tick " + t);
    assert.equal(network.ports.length, 7);
    const c = network.connections;
    assert.ok(c.established >= 23 && c.established <= 41 && c.tcp >= 26 && c.tcp <= 48 && c.udp === 6 && c.total === c.tcp + c.udp);

    // processes
    assert.equal(processes.length, 12);
    assert.equal(processes[0].name, "node");
    if (t >= 9 && t <= 11) assert.equal(processes[0].cpuPct, 96);
    else assert.ok(processes[0].cpuPct >= 38 && processes[0].cpuPct <= 72);

    // logs: contiguous ids, 60 s spacing inside each tick's interval, counters, bursts
    if (t === 0) assert.equal(logs.newLines.length, 40);
    else assert.ok(logs.newLines.length >= 2 && logs.newLines.length <= 6, `tick ${t} yields 2-6 lines`);
    const seenAt = new Set();
    for (const line of logs.newLines) {
      assert.equal(line.id, prevId + 1, "contiguous ids at tick " + t);
      prevId = line.id;
      const at = Date.parse(line.at);
      assert.ok(at > prevAt, "log timestamps keep moving forward at tick " + t);
      prevAt = at;
      if (t === 0) assert.ok(at < FIXED_NOW, "backlog sits before the run starts");
      else {
        assert.ok(at > FIXED_NOW + (t - 1) * intervalMs && at <= FIXED_NOW + t * intervalMs, `tick ${t} line sits in its 60 s interval`);
        seenAt.add(at);
      }
      assert.ok(LEVELS.has(line.level) && typeof line.text === "string" && line.text.length > 0);
      const tot = totals[line.source];
      tot.lineCount += 1;
      if (line.level === "error") tot.errorCount += 1;
      if (line.level === "warn") tot.warnCount += 1;
      tot.lastAt = line.at;
      if (line.level === "error") errorEvents.push({ t: nowMs, source: line.source });
    }
    if (t > 0) {
      assert.ok(seenAt.size >= 2, "lines within one tick are spread across its interval");
      const errLines = logs.newLines.filter((l) => l.source === "nginx-error").length;
      if (BURST_TICKS.has(t)) assert.ok(errLines >= 1, "nginx-error burst at tick " + t);
      else assert.equal(errLines, 0, "no nginx-error outside burst ticks (tick " + t + ")");
    }
    for (const s of logs.sources) {
      const tot = totals[s.id];
      assert.deepEqual(
        { lineCount: s.lineCount, errorCount: s.errorCount, warnCount: s.warnCount, lastAt: s.lastAt },
        tot,
        `counters for ${s.id} at tick ${t}`
      );
    }
    assert.ok(prevAt <= nowMs, "no log line is dated past its snapshot");

    // sqlite
    const [sessions, shop] = sqlite.dbs;
    assert.equal(sessions.name, "sessions.sqlite");
    assert.equal(shop.name, "shop.sqlite");
    assert.equal(shop.pageCount, 52352 + t, "pageCount tracks tick " + t);
    assert.ok(shop.walBytes >= 38 * MIB && shop.walBytes <= 46 * MIB, "WAL in band at tick " + t);
    const orders = shop.tables[0].rows;
    if (prevOrders !== null) {
      const delta = orders - prevOrders;
      assert.ok(delta >= 3 && delta <= 9, `orders grow 3-9 rows per tick (tick ${t}: ${delta})`);
    }
    prevOrders = orders;

    // insights: mirror the server's 5-minute error window over the same snapshot.
    const windowMs = 5 * 60 * 1000;
    while (errorEvents.length && errorEvents[0].t < nowMs - 2 * windowMs) errorEvents.shift();
    let errors5m = 0;
    let errorsPrev5m = 0;
    const bySource = new Map();
    for (const ev of errorEvents) {
      if (ev.t >= nowMs - windowMs) {
        errors5m += 1;
        bySource.set(ev.source, (bySource.get(ev.source) || 0) + 1);
      } else if (ev.t >= nowMs - 2 * windowMs) errorsPrev5m += 1;
    }
    let topErrorSource = null;
    let topCount = 0;
    for (const [src, n] of bySource) {
      if (n > topCount) {
        topCount = n;
        topErrorSource = src;
      }
    }
    if (errors5m > maxErrors5m) maxErrors5m = errors5m;

    const insights = evaluate({
      system,
      network,
      processes,
      logs,
      dbs: sqlite.dbs,
      logStats: { errors5m, errorsPrev5m, topErrorSource },
      mode: "demo",
      justStarted: t === 0,
    });
    assert.ok(Array.isArray(insights) && insights.length > 0, "insights returned at tick " + t);
    const ids = insights.map((i) => i.id);
    for (const id of ALWAYS) assert.ok(ids.includes(id), `${id} present at tick ${t}`);
    for (const id of NEVER) assert.ok(!ids.includes(id), `${id} absent at tick ${t}`);
    for (let i = 1; i < insights.length; i++) {
      const a = insights[i - 1];
      const b = insights[i];
      assert.ok(RANK[a.severity] <= RANK[b.severity], "severity order warn -> notice -> note at tick " + t);
      if (a.severity === b.severity) assert.ok(String(a.id).localeCompare(String(b.id)) <= 0, "ids sorted within a severity at tick " + t);
    }
    for (const ins of insights) {
      insightCounts[ins.severity] += 1;
      assert.ok(typeof ins.title === "string" && ins.title.length > 0 && typeof ins.detail === "string" && ins.detail.length > 0);
      assert.ok(Array.isArray(ins.evidence));
    }

    // disk-high: notice while /var is under 92%, warn once it rounds to 92% (tick 256).
    const diskInsight = insights.find((i) => i.id === "disk-high");
    assert.equal(diskInsight.severity, varDisk.usedPct >= 92 ? "warn" : "notice", "disk-high severity at tick " + t);
    if (t === 255) assert.equal(diskInsight.severity, "notice", "tick 255 is still a notice");
    if (t === 256) assert.equal(diskInsight.severity, "warn", "tick 256 reaches 92% and becomes a warn");
    assert.ok(diskInsight.evidence.some((e) => e.includes("/var")));

    // cpu-high: only when node spikes to 96% on ticks 9-11; overall CPU never reaches 90%.
    assert.ok(system.cpu.usagePct < 90);
    assert.equal(ids.includes("cpu-high"), t >= 9 && t <= 11, "cpu-high at tick " + t);

    // log-errors: follows the 5-minute window and never reaches the 25-error warn level here,
    // because at a 60 s interval the two bursts sit 12 minutes apart.
    const logErrors = insights.find((i) => i.id === "log-errors");
    if (errors5m >= 5) {
      assert.ok(logErrors, "log-errors present at tick " + t);
      assert.equal(logErrors.severity, errors5m >= 25 ? "warn" : "notice", "log-errors severity at tick " + t);
      assert.ok(logErrors.evidence.some((e) => e.startsWith("error lines in the last 5 minutes: ")));
      logErrorTicks += 1;
      if (t === 13) assert.ok(errors5m >= 15, "the tail of the first burst window has 15+ errors");
      if (t === 11 || t === 13 || t === 22 || t === 24) assert.ok(errors5m >= 5, "the bursts raise log-errors at tick " + t);
    } else {
      assert.equal(logErrors, undefined, "log-errors absent at tick " + t);
      logErrorAbsentTicks += 1;
      if (t === 6 || t === 8) assert.ok(errors5m < 5, "the quiet gaps between backlog and bursts stay below 5 errors (tick " + t + ")");
    }

    // port-open: non-web public ports are notices, 80/443 are notes; WAL is a notice, big table a note.
    for (const p of [22, 5432]) assert.equal(insights.find((i) => i.id === "port-open-" + p).severity, "notice");
    for (const p of [80, 443]) assert.equal(insights.find((i) => i.id === "port-open-" + p).severity, "note");
    assert.equal(insights.find((i) => i.id === "sqlite-wal").severity, "notice");
    assert.equal(insights.find((i) => i.id === "sqlite-big").severity, "note");

    // Values depend on the tick index, not on the sampling interval.
    if (t <= 25) {
      const other = collectSnapshot(twin);
      assert.deepEqual(system.cpu, other.system.cpu, "cpu at tick " + t + " is independent of intervalMs");
      assert.deepEqual(processes, other.processes, "processes at tick " + t + " are independent of intervalMs");
      // Line text carries the tick timestamp (which follows intervalMs), so compare content without it.
      const content = (line) => {
        if (line.source === "app") {
          const o = JSON.parse(line.text);
          return [o.level, o.msg, o.reqId, o.ms].join("|");
        }
        return line.text.replace(/\[[^\]]+\]/, "[time]").replace(/^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2}/, "time");
      };
      assert.deepEqual(logs.newLines.map(content), other.logs.newLines.map(content), "log content at tick " + t + " is independent of intervalMs");
      if (t > 0) assert.notEqual(logs.newLines[0].text, other.logs.newLines[0].text, "log timestamps follow intervalMs at tick " + t);
    }
  }
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 3000, `600 ticks at 60 s took ${elapsed.toFixed(1)} ms`);

  assert.equal(capTick, 357, "/var reaches its 94% cap at tick 357");
  assert.equal(prevId, totals["nginx-access"].lineCount + totals["nginx-error"].lineCount + totals.app.lineCount);
  assert.equal(totals["nginx-error"].lineCount, 6 + 2 * 9, "two backlog bursts plus two nginx-error lines on each of the nine burst ticks");
  assert.ok(maxErrors5m >= 5 && maxErrors5m < 25, `5-minute error count stays in the notice band (max ${maxErrors5m})`);
  assert.ok(logErrorTicks >= 15, `log-errors appears across the run (${logErrorTicks} ticks)`);
  assert.ok(logErrorAbsentTicks >= 500, "a 5-minute window at a 60 s interval mostly holds fewer than 5 errors");
  // Warn insights: only disk-high from tick 256 on (344 ticks). Notices: disk-high on ticks
  // 0-255, port-open-22, port-open-5432 and sqlite-wal every tick, cpu-high on ticks 9-11,
  // and log-errors. Notes: port-open-80, port-open-443 and sqlite-big on every tick.
  assert.equal(insightCounts.warn, 599 - 256 + 1, "warn insights are exactly the 344 disk-high warnings from tick 256 on");
  assert.equal(insightCounts.notice, 256 + 600 * 3 + 3 + logErrorTicks, "notice insights add up");
  assert.equal(insightCounts.note, 600 * 3, "three note insights fire on every tick");
  assert.ok(insightCounts.warn > 0 && insightCounts.notice > 0 && insightCounts.note > 0, "all three severities occur over the run");
});

test("default 2 s interval: backlog and bursts drive log-errors to warn, background traffic settles into notices", () => {
  const { evaluate } = require("../src/insights.js");
  const intervalMs = 2000;
  const seed = 0x51a7c0de;
  const demo = createDemo({ intervalMs, seed, now: FIXED_NOW });
  const windowMs = 5 * 60 * 1000;
  const errorEvents = [];
  const appLevels = { info: 0, debug: 0, warn: 0, error: 0 };
  const statuses = {};
  let appTotal = 0;
  let accessTotal = 0;
  let firstWarnTick = null;
  let lastWarnTick = null;
  let steadyNotice = 0;
  let steadyAbsent = 0;
  let steadyWarn = 0;
  let maxSteady = 0;

  for (let t = 0; t < 600; t++) {
    const snap = collectSnapshot(demo);
    const nowMs = FIXED_NOW + t * intervalMs;
    for (const line of snap.logs.newLines) {
      if (line.level === "error") errorEvents.push({ t: nowMs, source: line.source });
      if (t === 0) continue;
      if (line.source === "app") {
        const obj = JSON.parse(line.text);
        appLevels[obj.level] += 1;
        appTotal += 1;
      } else if (line.source === "nginx-access") {
        const status = Number(line.text.match(/" (\d{3}) /)[1]);
        statuses[status] = (statuses[status] || 0) + 1;
        accessTotal += 1;
      }
    }
    while (errorEvents.length && errorEvents[0].t < nowMs - windowMs) errorEvents.shift();
    let errors5m = 0;
    const bySource = new Map();
    for (const ev of errorEvents) {
      errors5m += 1;
      bySource.set(ev.source, (bySource.get(ev.source) || 0) + 1);
    }
    let topErrorSource = null;
    let topCount = 0;
    for (const [src, n] of bySource) {
      if (n > topCount) {
        topCount = n;
        topErrorSource = src;
      }
    }
    const insights = evaluate({
      system: snap.system,
      network: snap.network,
      processes: snap.processes,
      logs: snap.logs,
      dbs: snap.sqlite.dbs,
      logStats: { errors5m, errorsPrev5m: 0, topErrorSource },
      mode: "demo",
      justStarted: t === 0,
    });
    const logErrors = insights.find((i) => i.id === "log-errors");
    if (errors5m >= 25) {
      if (firstWarnTick === null) firstWarnTick = t;
      lastWarnTick = t;
      assert.ok(logErrors, "log-errors present at warn tick " + t);
      assert.equal(logErrors.severity, "warn", "log-errors is a warn at tick " + t);
    } else if (errors5m >= 5) {
      assert.ok(logErrors, "log-errors present at notice tick " + t);
      assert.equal(logErrors.severity, "notice", "log-errors is a notice at tick " + t);
    } else {
      assert.equal(logErrors, undefined, "log-errors absent below 5 errors at tick " + t);
    }

    // Backlog alone (ticks 0-7) is a notice; the two bursts (ticks 8-12 and 20-23) push the
    // 5-minute window over 25 errors, which keeps log-errors at warn well after the last burst.
    if (t < 8) assert.ok(errors5m >= 12 && errors5m < 25, `backlog-only window at tick ${t} holds 12-24 errors (got ${errors5m})`);
    if (t >= 11 && t <= 150) assert.ok(errors5m >= 25, `burst window keeps errors5m >= 25 at tick ${t} (got ${errors5m})`);
    if (t >= 175) {
      if (errors5m >= 25) steadyWarn += 1;
      else if (errors5m >= 5) steadyNotice += 1;
      else steadyAbsent += 1;
      if (errors5m > maxSteady) maxSteady = errors5m;
    }
  }

  // The warn arrives with the first burst and leaves once the bursts age out of the window.
  assert.equal(firstWarnTick, 11, "log-errors turns warn on tick 11");
  assert.ok(lastWarnTick >= 150 && lastWarnTick <= 175, `warn ends shortly after tick 150 (last warn tick ${lastWarnTick})`);
  // Steady state (ticks 175-599): background errors keep log-errors in the notice band, never warn.
  assert.equal(steadyWarn, 0, "background traffic never reaches the 25-error warn level after the bursts");
  assert.ok(steadyNotice >= 400, `log-errors is a notice on at least 400 of 425 steady-state ticks (got ${steadyNotice})`);
  assert.ok(steadyAbsent <= 10, `log-errors is absent on at most 10 steady-state ticks (got ${steadyAbsent})`);
  assert.ok(maxSteady >= 5 && maxSteady < 25, `steady-state 5-minute errors stay in 5-24 (max ${maxSteady})`);

  // Background traffic mix (ticks 1-599): mostly healthy, with occasional warns and rare errors.
  assert.ok(appLevels.info > appLevels.debug && appLevels.debug > appLevels.warn && appLevels.warn > appLevels.error, "app level mix is info > debug > warn > error");
  assert.ok(appLevels.error / appTotal >= 0.01 && appLevels.error / appTotal <= 0.06, `app errors are rare (${appLevels.error}/${appTotal})`);
  assert.ok((appLevels.info + appLevels.debug) / appTotal >= 0.75, "app info + debug lines dominate");
  const okish = (statuses[200] || 0) + (statuses[204] || 0) + (statuses[304] || 0);
  const accessErrors = (statuses[500] || 0) + (statuses[502] || 0);
  assert.ok(okish / accessTotal >= 0.78, `200/204/304 dominate access traffic (${okish}/${accessTotal})`);
  assert.ok(accessErrors / accessTotal >= 0.005 && accessErrors / accessTotal <= 0.04, `500/502 are rare outside bursts (${accessErrors}/${accessTotal})`);
  for (const status of [200, 204, 301, 304, 404, 500, 502]) assert.ok((statuses[status] || 0) > 0, `status ${status} occurs in background traffic`);
  assert.ok((statuses[404] || 0) > accessErrors, "404 warnings outnumber 500/502 errors");
});

test("default seed (what the runtime uses): log-errors warn window and steady-state notices at 2 s", () => {
  const { evaluate } = require("../src/insights.js");
  const intervalMs = 2000;
  const demo = createDemo({ intervalMs, now: FIXED_NOW }); // no seed option: runtime default
  const windowMs = 5 * 60 * 1000;
  const errorEvents = [];
  const appLevels = { info: 0, debug: 0, warn: 0, error: 0 };
  const statuses = {};
  let appTotal = 0;
  let accessTotal = 0;
  let firstWarnTick = null;
  let lastWarnTick = null;
  let steady = { notice: 0, absent: 0, warn: 0 };

  for (let t = 0; t < 600; t++) {
    const { system, network, processes, logs, sqlite } = collectSnapshot(demo);
    const nowMs = FIXED_NOW + t * intervalMs;
    for (const line of logs.newLines) {
      if (line.level === "error") errorEvents.push({ t: nowMs, source: line.source });
      if (t === 0) continue;
      if (line.source === "app") {
        appLevels[JSON.parse(line.text).level] += 1;
        appTotal += 1;
      } else if (line.source === "nginx-access") {
        const status = Number(line.text.match(/" (\d{3}) /)[1]);
        statuses[status] = (statuses[status] || 0) + 1;
        accessTotal += 1;
      }
    }
    while (errorEvents.length && errorEvents[0].t < nowMs - windowMs) errorEvents.shift();
    const errors5m = errorEvents.length;
    const insights = evaluate({
      system,
      network,
      processes,
      logs,
      dbs: sqlite.dbs,
      logStats: { errors5m, errorsPrev5m: 0, topErrorSource: null },
      mode: "demo",
      justStarted: t === 0,
    });
    const light = insights.find((i) => i.id === "log-errors");
    assert.ok(!insights.some((i) => i.id === "all-clear"), "never all-clear at tick " + t);
    if (errors5m >= 25) {
      if (firstWarnTick === null) firstWarnTick = t;
      lastWarnTick = t;
      assert.equal(light && light.severity, "warn", "log-errors warn at tick " + t);
    } else if (errors5m >= 5) {
      assert.equal(light && light.severity, "notice", "log-errors notice at tick " + t);
    } else {
      assert.equal(light, undefined, "log-errors absent below 5 errors at tick " + t);
    }
    if (t >= 175) {
      if (errors5m >= 25) steady.warn += 1;
      else if (errors5m >= 5) steady.notice += 1;
      else steady.absent += 1;
    }
  }

  // Same story as the documented seed: the backlog holds a notice, the bursts push the
  // 5-minute window past 25 errors, and steady-state background traffic settles into notices.
  assert.equal(firstWarnTick, 10, "log-errors turns warn on tick 10");
  assert.equal(lastWarnTick, 168, "the warn ends once the bursts leave the 5-minute window");
  assert.equal(steady.warn, 0, "steady state (ticks 175-599) never reaches warn");
  assert.equal(steady.notice, 425, "steady state stays in the 5-24 notice band on all 425 ticks");
  assert.equal(steady.absent, 0, "steady state never drops log-errors completely");

  assert.ok(appLevels.info > appLevels.debug && appLevels.debug > appLevels.warn && appLevels.warn > appLevels.error, "app level mix is info > debug > warn > error");
  assert.ok(appLevels.error / appTotal >= 0.01 && appLevels.error / appTotal <= 0.06, `app errors are rare (${appLevels.error}/${appTotal})`);
  const okish = (statuses[200] || 0) + (statuses[204] || 0) + (statuses[304] || 0);
  const accessErrors = (statuses[500] || 0) + (statuses[502] || 0);
  assert.ok(okish / accessTotal >= 0.78, `200/204/304 dominate access traffic (${okish}/${accessTotal})`);
  assert.ok(accessErrors / accessTotal >= 0.005 && accessErrors / accessTotal <= 0.04, `500/502 are rare outside bursts (${accessErrors}/${accessTotal})`);
  assert.ok((statuses[404] || 0) > accessErrors, "404 warnings outnumber 500/502 errors");
});

test("runtime integration: createMothlight in demo mode keeps every component on the same tick", async () => {
  const { createMothlight } = require("../src/server.js");
  const intervalMs = 2000;
  const rt = createMothlight({ demo: true, intervalMs, history: 40, port: 0, host: "127.0.0.1" });
  // Directly driven demo with the same options: the runtime must report exactly these
  // tick-keyed values, so any change in how the runtime orders or repeats collect() calls
  // shows up here as a cross-component tick mismatch.
  const ref = createDemo({ intervalMs });
  try {
    let prevTotal = 0;
    let prevNginxError = 0;
    let prevIds = 0;
    const lastAtBySource = {};
    for (let t = 0; t < 14; t++) {
      const snap = await rt.tickNow();
      const expected = collectSnapshot(ref);
      const { system, network, processes, logs, meta } = snap;
      const dbs = snap.dbs;

      assert.equal(meta.mode, "demo", "runtime reports demo mode at tick " + t);
      assert.equal(meta.hostname, "kestrel-vps");
      assert.equal(meta.platform, "linux");
      assert.deepEqual(snap.errors, [], "no component errors at tick " + t);

      // Every component lines up with tick t of an independently driven demo.
      assert.equal(system.uptimeSec, 86400 * 9 + t * 2, "runtime system is on tick " + t);
      assert.deepEqual(system.cpu, expected.system.cpu, "runtime CPU matches tick " + t);
      assert.deepEqual(system.disks, expected.system.disks, "runtime disks match tick " + t);
      assert.deepEqual(network, expected.network, "runtime network matches tick " + t);
      assert.deepEqual(processes, expected.processes, "runtime processes match tick " + t);
      assert.deepEqual(dbs, expected.sqlite.dbs, "runtime sqlite matches tick " + t);
      assert.equal(dbs.find((d) => d.name === "shop.sqlite").pageCount, 52352 + t, "sqlite shares the runtime tick " + t);
      if (t >= 9 && t <= 11) assert.equal(processes[0].cpuPct, 96, "node spike reaches the runtime at tick " + t);

      // Log counters in the snapshot advance by the same batch sizes as the demo's lines.
      assert.deepEqual(logs.sources.map((s) => s.id), ["nginx-access", "nginx-error", "app"]);
      const total = logs.sources.reduce((sum, s) => sum + s.lineCount, 0);
      const batch = expected.logs.newLines.length;
      assert.equal(total, prevTotal + batch, "runtime log counters advance by the batch size at tick " + t);
      if (t === 0) assert.equal(total, 40, "first runtime snapshot carries the 40-line backlog");
      else assert.ok(batch >= 2 && batch <= 6, "runtime tick " + t + " adds 2-6 lines");
      const nginxError = logs.sources.find((s) => s.id === "nginx-error").errorCount;
      const burstAdds = expected.logs.newLines.filter((l) => l.source === "nginx-error").length;
      assert.equal(nginxError, prevNginxError + burstAdds, "nginx-error counter advances only on burst ticks (" + t + ")");
      if (BURST_TICKS.has(t)) assert.equal(burstAdds, 2, "burst tick " + t + " adds two upstream errors");
      else if (t > 0) assert.equal(burstAdds, 0, "non-burst tick " + t + " adds no upstream errors");
      for (const line of expected.logs.newLines) assert.ok(line.id > prevIds, "demo ids increase");
      prevIds += batch;
      assert.equal(prevIds, total);
      for (const s of logs.sources) {
        const fresh = expected.logs.newLines.some((l) => l.source === s.id);
        assert.ok(isIso(s.lastAt), "source lastAt is ISO (" + s.id + ")");
        assert.ok(s.lineCount > 0);
        if (t === 0) {
          assert.ok(Date.parse(s.lastAt) < Date.parse(meta.startedAt), "backlog lastAt sits before the run started (" + s.id + ")");
        } else if (fresh) {
          assert.ok(Date.parse(s.lastAt) > Date.parse(lastAtBySource[s.id]), "lastAt moves forward when lines arrive (" + s.id + " at tick " + t + ")");
        } else {
          assert.equal(s.lastAt, lastAtBySource[s.id], "lastAt stays put when no lines arrive (" + s.id + " at tick " + t + ")");
        }
        lastAtBySource[s.id] = s.lastAt;
      }
      prevTotal = total;
      prevNginxError = nginxError;

      // History grows one sample per runtime tick; insights stay in their demo shape.
      assert.equal(snap.history.cpu.length, t + 1, "history has one CPU sample per tick");
      assert.equal(snap.history.rxBps.length, t + 1);
      assert.equal(snap.history.cpu[t], Math.round(system.cpu.usagePct * 10) / 10);
      const ids = snap.insights.map((i) => i.id);
      for (const want of ["disk-high", "sqlite-wal", "sqlite-big", "port-open-22", "port-open-5432", "port-open-80", "port-open-443"]) {
        assert.ok(ids.includes(want), want + " present in the runtime snapshot at tick " + t);
      }
      assert.ok(!ids.includes("all-clear"), "demo runtime is never all-clear");
      assert.ok(ids.includes("log-errors"), "log-errors present at the default 2 s interval (tick " + t + ")");

      // rt.snapshot() returns the same tick as a detached copy.
      const copy = rt.snapshot();
      assert.deepEqual(copy, JSON.parse(JSON.stringify(snap)), "snapshot() mirrors the last tick");
    }
  } finally {
    await rt.stop();
  }
});

test("demo log text agrees with the real line parser: levels, timestamps and shapes", () => {
  const { parseLogLine } = require("../src/parse/logline.js");
  const demo = createDemo({ intervalMs: 2000, now: FIXED_NOW });
  const seen = { "nginx-access": 0, "nginx-error": 0, app: 0 };
  const statuses = new Set();

  for (let t = 0; t < 60; t++) {
    const { newLines } = demo.logs.collect();
    for (const line of newLines) {
      const parsed = parseLogLine(line.text, { sourceId: line.source, sourceName: line.sourceName });
      assert.equal(parsed.level, line.level, `${line.source} level agrees with the parser at tick ${t}: ${line.text.slice(0, 120)}`);
      assert.ok(isIso(parsed.at), `${line.source} text carries a parseable timestamp at tick ${t}`);
      assert.equal(typeof parsed.text, "string");
      assert.ok(parsed.text.length > 0, "parser keeps the message text");
      seen[line.source] += 1;

      if (line.source === "app") {
        const obj = JSON.parse(line.text);
        assert.deepEqual(Object.keys(obj), ["time", "level", "msg", "reqId", "ms"], "app JSON keys");
        assert.equal(parsed.at, obj.time, "parser returns the JSON time field");
        assert.equal(obj.level, line.level, "JSON level matches the line level");
        assert.match(obj.reqId, /^[0-9a-f]{6}$/);
        assert.ok(Number.isInteger(obj.ms) && obj.ms >= 12 && obj.ms <= 180, "ms in 12..180");
        assert.ok(parsed.text.startsWith(obj.msg), "parsed text starts with the JSON msg");
        assert.ok(parsed.text.includes("reqId=" + obj.reqId) && parsed.text.includes("ms=" + obj.ms), "reqId and ms survive parsing");
      } else if (line.source === "nginx-access") {
        const m = line.text.match(/^(\S+) - - \[(\d{2})\/([A-Z][a-z]{2})\/(\d{4}):(\d{2}):(\d{2}):(\d{2}) \+0000\] "([A-Z]+) (\S+) HTTP\/1\.1" (\d{3}) (\d+) "-" "[^"]+"$/);
        assert.ok(m, "access line parses as combined log format at tick " + t);
        const status = Number(m[10]);
        statuses.add(status);
        assert.equal(line.level, status >= 500 ? "error" : status >= 400 ? "warn" : "info", "access level follows the status code");
        const stamp = Date.UTC(Number(m[4]), ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"].indexOf(m[3]), Number(m[2]), Number(m[5]), Number(m[6]), Number(m[7]));
        assert.equal(Date.parse(parsed.at), stamp, "parser reads the access timestamp from the text");
        assert.ok(parsed.text.includes(m[8] + " " + m[9] + " HTTP/1.1"), "parser keeps method and path");
      } else {
        assert.equal(line.source, "nginx-error");
        assert.ok(line.text.includes("[error]"), "nginx error lines carry the [error] tag");
        assert.ok(line.text.includes("connect() failed (111: Connection refused) while connecting to upstream"), "upstream error wording");
        const m = line.text.match(/^(\d{4})\/(\d{2})\/(\d{2}) (\d{2}):(\d{2}):(\d{2}) /);
        assert.ok(m, "nginx error timestamp shape");
        assert.equal(Date.parse(parsed.at), Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])), "parser reads the nginx error timestamp");
        assert.equal(line.level, "error");
      }
    }
  }

  assert.equal(seen["nginx-access"], 158, "access lines over 60 ticks");
  assert.equal(seen.app, 120, "app lines over 60 ticks");
  assert.equal(seen["nginx-error"], 24, "six backlog errors plus two on each of the nine burst ticks");
  for (const status of [200, 204, 304, 301, 404, 500, 502]) assert.ok(statuses.has(status), "access log includes status " + status);
});

test("runtime integration: a fresh runtime without ticks still reports the demo host identity", async () => {
  const { createMothlight } = require("../src/server.js");
  const rt = createMothlight({ demo: true, intervalMs: 2000, history: 30, port: 0, host: "127.0.0.1" });
  try {
    const before = rt.snapshot();
    assert.equal(before.meta.mode, "demo");
    assert.equal(before.meta.hostname, "kestrel-vps");
    assert.equal(before.meta.platform, "linux");
    assert.deepEqual(before.errors, []);
    // The first tick after construction is still tick 0 for the demo clock.
    const first = await rt.tickNow();
    assert.equal(first.system.uptimeSec, 86400 * 9, "first runtime tick is tick 0");
    assert.equal(first.dbs.find((d) => d.name === "shop.sqlite").pageCount, 52352, "sqlite starts at tick 0");
    assert.equal(first.logs.sources.reduce((sum, s) => sum + s.lineCount, 0), 40, "first tick is the backlog");
  } finally {
    await rt.stop();
  }
});
