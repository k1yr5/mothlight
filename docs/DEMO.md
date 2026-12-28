# Demo host: kestrel-vps

`--demo` runs mothlight against a simulated Linux server named **kestrel-vps**. Nothing on
the real machine is read: no log files, processes, sockets, interfaces or SQLite databases
are touched. It is the quickest way to try the UI, and it gives screenshots and tests a
stable host that behaves the same on Windows, macOS and Linux.

## Run it

From the repository root:

```sh
node mothlight.js --demo
node src/cli.js --demo          # same behaviour straight from the sources
```

Then open `http://127.0.0.1:4280` (the startup banner prints the exact address). The same
host works with normal flags, for example:

```sh
node mothlight.js --demo --port 0 --no-open
node mothlight.js --demo --interval 1000
node mothlight.js --json --demo
```

`npm run demo` is a shortcut for `node mothlight.js --demo`. If you changed files under
`src/`, run `npm run build` first so `mothlight.js` picks up the changes.

## What the demo host is

kestrel-vps is a small 4-core Linux VPS (`linux`, `x64`, kernel `6.8.0-51-generic`) running
an nginx front end, a Node application server, PostgreSQL, Redis, Docker and the usual
system services. It is a busy but plausible night-shift machine: one disk is creeping
toward full, the database WAL is large, a couple of ports are public, and the application
has short bursts of errors.

Every sample is computed from a seeded mulberry32 PRNG keyed by the tick index, so the same
tick always produces the same numbers and log messages. `createDemo({ intervalMs, seed })`
also accepts an optional `seed` and `now` for tests. Timestamps (`at` and `lastAt`) are
anchored to the base time captured when the demo is created.

## What you should see

**Host and mode.** The header shows `kestrel-vps`, mode `demo`, and the read-only indicator.
The demo never reports "All quiet": `disk-high`, `sqlite-wal`, `sqlite-big` and the public-port
observations (`port-open-22` and `port-open-5432` as notices, `port-open-80` and
`port-open-443` as notes) fire on every snapshot. `log-errors` follows the 5-minute error
window at the default 2 s interval: the 12 backlog errors hold it at a notice (12–23 errors)
through tick 10, then the two error bursts together push the window past 25 errors (peaking
in the 40s), so it turns into a warn from tick 11 until the backlog and bursts age out of the
window at tick 162. After that the light background error rate keeps `log-errors` at a notice
(5–24 errors, around 10–12 on average) on every tick of a 20-minute run; it only drops out
if a window happens to catch fewer than 5 background errors. At a slower interval such as
60 s the two bursts sit 12 minutes apart, so each one produces a short notice streak (7–18
errors) and the 25-error warn level is never reached. `cpu-high` appears only while `node` sits at 96%
(ticks 9–11), because overall CPU peaks near 82% and never reaches 90%. `mem-high`,
`swap-high`, `load-high` and `recent-boot` never fire. `disk-high` is a notice while `/var`
is under 92% (ticks 0–255) and turns into a warn from tick 256, when `/var` rounds to 92%.

**Pulse.** CPU sits around 18–45% and bursts toward 82% around ticks 8–12; the four per-core
readings spread around that total, each core carrying its own load. Memory runs at
58–72% of 8 GiB, swap is steady at 0.4 of 2 GiB, load stays within 0.4–2.1, and the four
core temperatures stay between 41 and 55 °C. Uptime starts at nine days. Disk `/` is 14 of
38 GiB (ext4, about 37%), `/boot` is 0.2 of 1 GiB (xfs), and `/var` starts near 86.9% of
96 GiB (ext4) and creeps upward by 0.02 percentage points per tick until it caps at 94% on
tick 357, which keeps the disk notice lit without ever pretending the disk is completely full.

**Logs.** Three sources are followed:

| Source | Kind | Path |
| --- | --- | --- |
| `nginx-access` | file | `/var/log/nginx/access.log` |
| `nginx-error` | file | `/var/log/nginx/error.log` |
| `app` | file | `/srv/app/app.log` |

The first snapshot carries a 40-line backlog with normal access traffic, 404s, a few 500
and 502 responses, two upstream error bursts of three lines each, and JSON application
lines. After that each tick adds 2–6 new lines, including at least one access line and one
application line. Access lines are mostly 200, 204 and 304 (about 58% / 12% / 15% of
background traffic) with occasional 301 redirects (5%), 404 warnings (9%) and rare 500/502
errors (1.5%). `nginx-error` reports
`connect() failed (111: Connection refused) while connecting to upstream` bursts at ticks
8–12 and 20–23. Application lines are JSON objects with `time`, `level`, `msg`, `reqId`
and `ms` (12–180): roughly half `info`, a quarter `debug`, the rest mostly `warn` (for
example `sqlite busy, retrying (1)` and slow-query lines) with only about 2.5% `error`
outside the bursts, so error lines cluster on the burst ticks instead of drowning them out.

Line ids increase monotonically, levels are one of `info`, `warn`, `error` and `debug`, and
each source's `lineCount`, `warnCount`, `errorCount` and `lastAt` reflect everything
delivered so far. The 40 backlog lines are timestamped in the few minutes before the run
starts; the 2–6 new lines returned for tick `t` (t ≥ 1) fall between `base + (t-1) ×
interval` and `base + t × interval`, the interval that ends at the tick-`t` snapshot, so a
line is never dated later than the sample that reports it. Line text uses a fixed simulated
clock so two runs produce identical messages; the `at` and `lastAt` fields use the run's own
base time. The wording is the same shape real services write: the live line parser
(`src/parse/logline.js`) reads every demo line back to the same level, splits access lines
into method, path and status, pulls `time`, `level`, `msg`, `reqId` and `ms` out of the
application JSON, and extracts a timestamp from the bracketed or leading date in nginx lines.
The dates printed inside the text follow the fixed simulated clock, so they advance with the
tick and interval but do not match the `at` field on a run that started at a different time.

**Network.** `eth0` has `10.0.0.24` (a `/24` host address on `10.0.0.0/24`) and a `fe80::`
link-local address; `lo` has the loopback addresses. Receive rates are 40–900 KB/s with a
4–12 MB/s spike around ticks 16–18, and
cumulative byte counters grow with every tick. Tick 0 is the baseline total; from tick 1 on,
each interface's counter increases by exactly its reported rate × the sampling interval, so
the delta between two samples divided by `intervalMs` matches the `rxBps` / `txBps` shown on
the later sample (including the receive spike on ticks 16–18). Listening ports are `0.0.0.0:22` (sshd,
pid 812), `0.0.0.0:80` and `0.0.0.0:443` (nginx, pid 1204), `[::]:80` (nginx),
`0.0.0.0:5432` (postgres, pid 1533, public), `127.0.0.1:6379` (redis-server, pid 1477) and
`127.0.0.1:3000` (node, pid 23119). Connections vary between 23 and 41 established inside
26–48 TCP sockets, plus 6 UDP sockets, with top remotes such as `203.0.113.24:443` (9) and
`198.51.100.7:80` (5).

**Processes.** Twelve rows are shown, highest CPU first. `node` (pid 23119, user `app`,
`node /srv/app/server.js`) is always on top: 38–72% CPU, 6.2–7.8% memory, about 520 MB RSS,
elapsed `3-04:12:07`, with a 96% spike at ticks 9–11. The rest of the list holds postgres,
three nginx rows (master and two workers), redis-server, sshd, systemd, dockerd,
fail2ban-server, cron and unattended-upgr.

**Databases.** Two SQLite files are listed by name:

- `sessions.sqlite` — `/srv/app/data/sessions.sqlite`, about 1.9 MB, 12 KB WAL, tables
  `sessions` (1,204 rows, 4 columns) and `remember_tokens` (89 rows, 5 columns).
- `shop.sqlite` — `/srv/app/data/shop.sqlite`, about 214 MB and growing slightly, 4 KiB
  pages (52,352 pages at the first tick, one more per tick), WAL wavering between 38 and
  44 MiB (about 40–46 MB), 32 KB shared memory, tables `orders` (1,412,xxx rows, 14 columns,
  growing 3–9 rows per tick), `order_items`, `products`, `customers` and `schema_migrations`.

## Ticks and snapshots

There is one shared internal tick, starting at 0. Every component's `collect()` reads the
current tick. `logs.collect()` returns the lines for the current tick and then advances the
clock. The runtime calls `system`, `network`, `processes`, `logs` and `sqlite` in order,
so the `sqlite.collect()` calls that follow `logs.collect()` still belong to the tick the logs
just closed, and repeating `sqlite.collect()` in the same snapshot returns the same tick. The
next `logs.collect()`, or a call to any other component, starts the following tick. The first
snapshot is therefore tick 0 for all five components, and later snapshots move forward
together: for example, /var usage, orders row count, WAL size, node CPU and the log batch in
one snapshot all correspond to the same tick. Calling `sqlite.collect()` before `logs.collect()`
in a snapshot is fine too: both see the same tick. Log lines delivered for tick `t` (t ≥ 1)
are timestamped inside `(base + (t-1) × interval, base + t × interval]`, the interval that
tick `t`'s sample covers; the 40-line tick-0 backlog is timestamped just before `base`.

## Notes for tests

`tests/demo.test.js` covers the interface, 60 ticks of realistic values, log ids, levels
and counters, database fields, determinism across two instances and the absence of any
filesystem, OS or module access. A parser check feeds the first 60 ticks through the live
line parser (`src/parse/logline.js`) and asserts that every line keeps its level, that access
text carries a readable method, path, status and timestamp, that nginx errors mention
`connect() failed (111: Connection refused) while connecting to upstream`, and that application
JSON holds the documented keys, a six-character hex `reqId` and an `ms` between 12 and 180.
It also checks the documented bounds across 24 seeds,
drives the host through `logs.collect()` alone (60 calls, clock, ids and counters), checks
that a missing or invalid `intervalMs` falls back to 2000, and confirms every `collect()`
returns fresh copies so mutating a snapshot cannot leak into the next one. A dedicated check
confirms that the default base time is captured when `createDemo()` runs (not lazily at the
first collect), so sleeping before the first call never shifts the tick-0 timestamps and
tick-1 lines still fall inside `(base, base + interval]`. Another check
confirms that each tick's cumulative interface byte deltas equal the reported rates times the
interval for `eth0` and `lo` at 500 ms, 1500 ms and 2000 ms. A 2,000-tick
long run checks for drift: bounds hold, log ids and timestamps keep moving forward, `/var`
reaches its 94% cap on tick 357 and stays there, cumulative byte counters stay exact
integers, WAL and memory waves never wander, late snapshots survive a JSON round-trip, and
two instances with the same options are still identical at tick 600. A 600-tick run at a
60 s interval checks uptime (+60 s per tick), log lines spaced inside 60 s intervals, and the
observation rules over time: no all-clear, `disk-high` a notice through tick 255 and a warn
from tick 256, `cpu-high` only on ticks 9–11, `log-errors` following the 5-minute error
window (notice-only streaks around each burst, never warn at 60 s), exact insight counts per
severity, and CPU, processes and log content that depend on the tick index rather than the
interval. A 600-tick run at the default 2 s interval checks the error story and traffic mix:
the backlog alone holds `log-errors` at a notice through tick 10, the bursts turn it into a
warn from tick 11, steady-state background traffic (ticks 175–599) keeps it in the notice
band with no warn ticks and at most a handful of absent ticks, app levels run
info > debug > warn > error with errors under 6%, and 200/204/304 dominate access traffic
while 500/502 stay rare outside the bursts. The default seed (the one the runtime uses when no
seed is passed) goes through the same 600-tick check: `log-errors` turns warn on tick 10, the
warn ends at tick 168, and all 425 steady-state ticks (175–599) stay in the notice band with
no absent ticks. Two runtime integration checks drive `createMothlight`
from `src/server.js` in demo mode through `tickNow()` without timers or sockets: the first
confirms that a freshly built runtime reports `kestrel-vps` and that its first tick is tick 0
with the 40-line backlog, and the second runs 14 ticks and asserts that the runtime's
`system`, `network`, `processes`, `logs`, `dbs`, history and insights match an independently
driven demo tick for tick — CPU, disks, interfaces, ports, processes and database values are
identical, log counters advance by the batch size, `nginx-error` only moves on burst ticks,
`lastAt` moves only for sources that received lines, and `snapshot()` mirrors the last tick.
A 60-tick run takes only a few milliseconds, and the long runs finish in well under a second.
