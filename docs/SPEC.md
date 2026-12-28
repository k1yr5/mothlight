# mothlight — product & engineering contract (v0.1)

Source of truth for architecture, data shapes, API, UI, build and file ownership while v0.1 is
built. If code and this document disagree, fix one of them in the same commit.

## 1. What mothlight is

**Hold a light up to your server.** A single-file, zero-dependency window into what a machine is
doing right now: live logs, listening ports and connections, CPU / memory / disks / network,
processes, SQLite databases, and a short list of plain-language observations computed by
deterministic rules (no AI, no cloud, no accounts).

- One file you can copy to any server and run: `node mothlight.js` (Node >= 22.5, nothing to
  `npm install`). The repository builds that single file (`mothlight.js` at the repo root) from
  small modules under `src/`.
- Read-only: mothlight never writes to logs or databases. SQLite files are opened read-only.
- Localhost by default (`127.0.0.1:4280`). Binding to a non-loopback address requires a token.
- Calm UI, not a dashboard wall: "night watch" palette, readable numbers, answers the question
  "is anything wrong right now, and if so, where do I look?"
- `--demo` runs a realistic simulated server so anyone can try the UI in one command and tests
  and screenshots never depend on the host machine.

Not a SaaS, not an APM, no agents to install, no metrics database, no sign-up, no telemetry.

## 2. Code layout & ownership (v0.1)

Everything under `src/` is CommonJS (`require` / `module.exports`, relative paths with explicit
`.js`), no npm dependencies, Node >= 22.5. `scripts/build.mjs` is ESM and bundles `src/cli.js`
into the single-file artifact `mothlight.js` at the repo root.

| Path | Owner | Purpose |
| --- | --- | --- |
| `package.json`, `scripts/build.mjs`, `src/cli.js`, `src/server.js`, `docs/SPEC.md` | spark | CLI, HTTP/SSE server, orchestrator, single-file build |
| `src/ui/index.html`, `src/ui/icon.svg` | web-shell | page structure, all view containers/ids, inline SVG mark |
| `src/ui/app.css` | web-css | design system, layout, responsive, motion, print-free |
| `src/ui/app.js` | web-app | client app: SSE, rendering, sparklines, filters, routing |
| `src/collectors/system.js`, `src/parse/system.js` | col-system | CPU/mem/load/uptime/disks/temps + parsers |
| `src/collectors/network.js`, `src/parse/sockets.js` | col-net | interfaces + traffic, listening ports, connections + parsers |
| `src/collectors/processes.js`, `src/parse/processes.js` | col-proc | process list + parsers |
| `src/collectors/logs.js`, `src/parse/logline.js`, `src/ring.js` | col-logs | log following, ring buffer, level/format parsing |
| `src/collectors/sqlite.js` | col-sqlite | read-only SQLite inspection |
| `src/insights.js` | insights | deterministic observation rules |
| `src/demo.js` | demo-sim | simulated host for `--demo` and docs/screenshots |
| `tests/*.test.js` (module-specific names below) | module owners | `node --test` suites |
| `tests/server.test.js`, `tests/integration.test.js`, `tests/build.test.js`, `tests/helpers.js` | test-writer | server, end-to-end, bundle tests |
| `tests/qa-api.test.js` | qa-api | regression tests from live probing |
| `docs/screenshots/*.png` | qa-web | real screenshots of the running app |
| `docs/assets/*.png`, `docs/assets/illustrations/*.png` | visual-director (accepts), visual-producer (generates in inbox) | hero, social card, illustrations |
| `README.md`, `docs/WHY.md`, `docs/USAGE.md`, `docs/INSIGHTS.md`, `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, `CHANGELOG.md`, `docs/FAQ.md`, `.github/ISSUE_TEMPLATE/*`, `.github/PULL_REQUEST_TEMPLATE.md` | docs-readme | documentation and community files |
| `docs/THREAT-MODEL.md`, `docs/SECURITY.md`, `SECURITY.md` | security-review | honest security posture |
| `Dockerfile`, `docker-compose.yml`, `.dockerignore`, `.github/workflows/ci.yml`, `packaging/mothlight.service`, `scripts/install.sh` | packaging | container, CI, systemd unit, installer |
| `src/ui/bundle.js` (generated), `mothlight.js` (generated) | build (anyone runs `npm run build`) | generated artifacts; never hand-edit |

Rules: only edit files you own (or new files inside your module's scope). Always
`git pull --rebase origin main` before pushing; never force-push; never delete another member's
work. Every module must keep `npm run build` and `npm test` working. Never mention AI, agents,
bots or automation in commits, code, docs or public text. Zero npm dependencies, no CDN, no
external fonts or images in the UI.

## 3. Build system (`scripts/build.mjs`)

1. Read `src/ui/index.html`, `src/ui/app.css`, `src/ui/app.js`, `src/ui/icon.svg` (missing files
   are treated as empty strings) and write `src/ui/bundle.js`:
   `module.exports = { html, css, js, icon };` (JSON-stringified strings).
2. Bundle every `.js` file under `src/` (including `src/ui/bundle.js`) into `mothlight.js`:
   shebang `#!/usr/bin/env node`, a module registry keyed by posix path relative to `src/`
   (`"cli.js"`, `"collectors/logs.js"`, ...), each module wrapped in
   `function (module, exports, require) { <source> }`; `require("./x.js")` / `require("../y.js")`
   resolve relative to the requiring module's directory (posix normalisation), other requires
   (Node built-ins like `node:fs`) pass through to the real `require`. The bundle ends by
   calling the CLI entry: `__require("cli.js").main(process.argv.slice(2)).catch(...)`.
   Top-level `"use strict";` and a generated-file header comment.
3. `node scripts/build.mjs --check` rebuilds in memory and exits 1 if `mothlight.js` or
   `src/ui/bundle.js` on disk would change (used by CI).
4. `node scripts/build.mjs --emit-only` (optional) only writes `src/ui/bundle.js`.

## 4. CLI contract (`src/cli.js`)

`node mothlight.js [options]` and `node src/cli.js [options]` behave the same. Exports from
`src/cli.js`: `parseArgs(argv, env)` → config object, `main(argv, deps?)` → Promise<number> exit
code. Auto-run only when `require.main === module`.

| Flag | Env | Default | Meaning |
| --- | --- | --- | --- |
| `--port <n>` | `MOTHLIGHT_PORT` | `4280` | HTTP port; `0` picks a free port (print actual URL) |
| `--host <addr>` | `MOTHLIGHT_HOST` | `127.0.0.1` | Bind address. Non-loopback requires a token |
| `--token <secret>` | `MOTHLIGHT_TOKEN` | none | Shared secret for remote mode (also enforced if given on loopback) |
| `--demo` | | off | Use the simulated host from `src/demo.js`; no real system calls |
| `--logs <paths>` | | auto | Comma-separated log files to follow (repeatable flag allowed), plus `--log` alias |
| `--db <paths>` | | auto | Comma-separated SQLite files to inspect (repeatable flag allowed) |
| `--interval <ms>` | | `2000` | Sampling interval, clamped to 500..60000 |
| `--history <n>` | | `150` | Number of samples kept for sparklines, clamped 10..2000 |
| `--open` / `--no-open` | | auto | Open the browser on start. Auto: only when loopback, interactive TTY, not CI |
| `--cookie-secure` | `MOTHLIGHT_COOKIE_SECURE=1` | off | Append `; Secure` to the `ml_token` cookie set by the `?token=` exchange. Off by default so plain-HTTP loopback keeps working; turn it on when mothlight sits behind a TLS reverse proxy (`1`/`true`/`yes`/`on` enable the env form) |
| `--json` | | off | Collect one snapshot, print JSON to stdout, exit 0 (no server, no browser) |
| `--version`, `-v` | | | Print `mothlight <version>` and exit 0 |
| `--help`, `-h` | | | Print help text (all flags, examples, security note) and exit 0 |

Unknown flag or missing value → print error + short usage to stderr, exit 2. In remote mode
without `--token`/env token: generate `crypto.randomBytes(18).toString("base64url")`, print the
full URL including `?token=...` in the startup banner. A token supplied with `--token` or
`MOTHLIGHT_TOKEN` is never echoed in the banner (the banner prints the plain URL and a reminder
that a token is required). Startup banner (stdout):
```
mothlight 0.1.0 — hold a light up to your server
  local     http://127.0.0.1:4280
  mode      live (or demo)
  logs      /var/log/nginx/access.log, /var/log/nginx/error.log   (or: none — pass --logs <file>)
  databases 2 SQLite files
  read-only · Ctrl+C to stop
```
`main()` resolves with exit code 0 on SIGINT/SIGTERM clean shutdown.

## 5. Runtime orchestrator (`src/server.js`)

Exports `createMothlight(config)` → `{ server, start() → Promise<{url, port, host}>, stop(),
snapshot(), tickNow() }`. `start()` binds and starts the sampling loop; `stop()` closes SSE
clients, timers and the HTTP server. The loop: every `intervalMs` call `tickNow()` which:

1. Runs each component (`system`, `network`, `processes`, `logs`, `sqlite`, or the demo
   equivalent) inside try/catch; a failing component keeps its previous data and adds
   `errors: [{ component, message }]` to the snapshot (deduped, max 10). A failing component
   never crashes the server.
2. Appends rate samples to the history ring (`history`: `{ cpu, mem, rxBps, txBps }` arrays,
   oldest → newest, max `config.history` entries).
3. Computes `insights` via `src/insights.js`.
4. Builds the snapshot (§6), broadcasts SSE `snapshot`, and broadcasts new log lines as
   SSE `logs` (max 400 per tick).

Demo mode (`config.demo === true`) never touches real logs, processes, sockets or databases: it
calls `require("./demo.js").createDemo({ intervalMs })` which returns the same component
interfaces as the real collectors (`system.collect(prev)`, `network.collect(prev)`,
`processes.collect()`, `logs.collect()` → `{ sources, newLines }`, `sqlite.collect()`, plus
`meta` overrides).

## 6. Snapshot JSON (`GET /api/snapshot` and SSE `snapshot`)

All byte counts are numbers (bytes, not rounded). Percentages are numbers 0..100, except
`processes[].cpuPct`: that is `ps`'s per-core percentage on unix and can exceed 100 when a
multi-threaded process uses more than one core. `null` means "not available on this platform"
and the UI must render "—". Times are ISO-8601 UTC strings.

```
snapshot = {
  meta: {
    name: "mothlight", version: "0.1.0", hostname, platform, release, arch, node,
    startedAt, now, mode: "live" | "demo", intervalMs, historySize, readOnly: true,
    remote: boolean            // true when a token is enforced
  },
  system: {
    cpu: { model, cores, usagePct, perCore: [pct, ...] },
    mem: { totalBytes, usedBytes, availableBytes, usedPct,
           swapTotalBytes, swapUsedBytes, swapUsedPct },
    load: [l1, l5, l15] | null,
    uptimeSec,
    disks: [ { mount, fs, totalBytes, usedBytes, availBytes, usedPct } ],
    temps: [ { label, celsius } ]
  },
  network: {
    interfaces: [ { name, addresses: [{ family, address, internal }],
                    rxBytes, txBytes, rxBps, txBps } ],      // bytes/rates may be null
    ports: [ { proto: "tcp" | "udp", family: "ipv4" | "ipv6", addr, port,
               public: boolean, process, pid } ],            // listening sockets
    connections: { tcp, udp, established, total,
                   top: [ { remoteAddr, remotePort, state, count } ] }
  },
  processes: [ { pid, ppid, user, name, command, cpuPct, memPct, rssBytes, elapsed } ],
  logs: { sources: [ { id, name, kind, path, lineCount, errorCount, warnCount, lastAt } ] },
  dbs: [ { id, name, path, sizeBytes, walBytes, shmBytes, pageSize, pageCount, freelistCount,
           tableCount, tables: [ { name, rows, columns } ], ok, error } ],
  insights: [ { id, severity: "warn" | "notice" | "note", title, detail, evidence: [str] } ],
  history: { cpu: [pct, ...], mem: [pct, ...], rxBps: [n, ...], txBps: [n, ...] },
  errors: [ { component, message } ]
}
```

Ordering: `insights` sorted by severity (warn → notice → note) then id; `processes` top 15 by
cpuPct desc; `ports` sorted by port asc then addr; `dbs` sorted by name; `history` arrays
oldest → newest, equal length.

Log line object (SSE `logs` batch and `GET /api/logs`):
`{ id: <monotonic int>, at: <ISO or null>, source: <sourceId>, sourceName, level:
"error" | "warn" | "info" | "debug" | "plain", text: <string, <= 4000 chars> }`.

## 7. Component interfaces

Each real collector lives in `src/collectors/<name>.js` and exports a `create...Collector(opts)`
factory returning `{ collect(prevData) }`. Parsers live in `src/parse/*.js` as pure functions
(string/fixture → structured data) and are unit-tested without touching the host OS.

- **system** (`createSystemCollector({ platform, hostProc, readFile, statfs, cpus, ... } = {})`,
  every dependency injectable): `collect(prev)` → §6 `system`. CPU % from deltas of
  `os.cpus()` times between calls (first call: usage from total/idle since boot; per-core same).
  Disks: `df -kP` when available on unix (parse `src/parse/system.js: parseDf`), else
  `fs.statfsSync` on `/` (unix) or existing drive letters `C:`..`Z:` (win32). `load`: null on
  win32 (zeros) else `os.loadavg()`. Temps: Linux `/sys/class/thermal/thermal_zone*/temp`
  (millidegrees) best-effort, `[]` otherwise.
- **network** (`createNetworkCollector({ platform, readFile, exec, interfaces } = {})`):
  interfaces from `os.networkInterfaces()`; rx/tx totals from `/proc/net/dev` on Linux (sum of
  non-loopback and loopback separately kept per interface name; rates = delta bytes / delta
  seconds, null on first sample). Listening sockets & TCP connection counts: Linux `ss -H -tulpn`
  (parse `src/parse/sockets.js: parseSs`, `ss -H -tn state established`), macOS/other `netstat -anv`
  best-effort, Windows `netstat -ano` (parse `parseNetstat`). `public` is true when addr is not a
  loopback address (`127.*`, `::1`, `::ffff:127.*`, `localhost`). Failures → empty arrays and
  null counts, never throw.
- **processes** (`createProcessCollector({ platform, exec } = {})`): unix `ps -eo
  pid,ppid,user,pcpu,pmem,rss,etime,args -r` (parse `src/parse/processes.js: parsePs`), Windows
  PowerShell `Get-Process | Sort-Object CPU -Descending | Select-Object -First 15 Id,ProcessName,CPU,WorkingSet64`
  → JSON (parse `parseWindowsProcesses`, cpuPct may be null). Top 15; `name` = basename of
  command; `elapsed` string or null. Unix `cpuPct` stays raw (`pcpu`, per core) and may exceed
  100 on multi-core hosts; `memPct` is always clamped to 0..100.
- **logs** (`createLogCollector({ files, commands } = {})`): follows files from their current end
  (initial tail: last 64 KB, up to 200 lines) and survives rotation/truncation. `src/ring.js`
  exports `createRing(capacity)` with `push(item)`, `toArray()` (oldest → newest), `filter(fn)`,
  `size`. `src/parse/logline.js` exports `parseLogLine(raw, { sourceId, sourceName, hint })` →
  `{ at, level, text }` (JSON lines with `time`/`ts`/`level`/`msg`/`message`/`log`/`severity`,
  docker `-json.log` flattening, nginx error/access status heuristics, syslog priority,
  keyword fallback) and `detectLevel(text, hint)`. Default files on posix (only those that
  exist): `/var/log/syslog`, `/var/log/messages`, `/var/log/auth.log`,
  `/var/log/nginx/error.log`, `/var/log/nginx/access.log`. Default on win32: none.
- **sqlite** (`createSqliteCollector({ files } = {})`): opens each file read-only via
  `node:sqlite` `DatabaseSync` (`{ readOnly: true }`; fall back to URI-free open + `PRAGMA
  query_only = ON` if the option is rejected), reads `PRAGMA page_size`, `PRAGMA page_count`,
  `PRAGMA freelist_count`, lists tables from `sqlite_master` (type='table', name NOT LIKE
  'sqlite_%'), per table `PRAGMA table_info` (column count) and `SELECT COUNT(*)` (skip on error,
  rows null). Closes immediately. Never creates a file that does not exist; `ok:false` +
  `error` on missing/locked/unreadable. Default files: none (only from `--db`).
- **insights** (`src/insights.js`): exports `evaluate(input)` (pure) → array of insight objects.
  `input = { system, network, processes, logs, dbs, logStats: { errors5m, errorsPrev5m, topErrorSource }, mode, justStarted }`.
  Rules (id → condition → severity): `disk-high` ≥85 notice, ≥92 warn; `mem-high` ≥88 notice,
  ≥95 warn; `swap-high` swapUsedPct ≥60 notice; `load-high` load[0] > cores notice, >
  cores*2 warn; `cpu-high` system.cpu.usagePct ≥90 or top process cpuPct ≥ 95 notice; `port-open`
  one insight per public listener whose port is not 80/443 (note for 80/443, notice otherwise;
  evidence lists addr:port, process, pid; cap 8); `log-errors` errors5m ≥ 5 notice, ≥ 25 warn
  (evidence: top source); `sqlite-wal` walBytes ≥ 32 MiB notice, ≥ 256 MiB warn; `sqlite-big`
  table rows ≥ 1,000,000 note; `sqlite-error` db ok=false notice; `recent-boot` uptimeSec < 600
  note; `no-logs` zero sources note (live mode only, not demo); `all-clear` only when nothing
  else fired: severity note, title "All quiet", detail one plain sentence with cpu, mem and disk
  numbers. `justStarted` suppresses `recent-boot`. Every insight's `detail` is one or two plain
  sentences a non-sysadmin understands.
- **demo** (`src/demo.js`): exports `createDemo({ intervalMs } = {})` returning the same six
  component methods plus `meta` (`hostname: "kestrel-vps"`, `platform: "linux"`). Deterministic
  given tick index (seeded PRNG), realistic evolving values (CPU/mem/rx/tx waves, a slow disk
  creep on `/var` to ~87%, public port 5432 owned by `postgres`, a `node` process around 40–95%,
  SQLite `shop.sqlite` with `orders` 1.4M rows and WAL 41 MB, `sessions.sqlite` small), three
  log sources (`nginx-access` info lines with a few 502s, `nginx-error` error bursts of 502s,
  `app` JSON lines with warn/info/debug/error mix), 2–6 new log lines per tick. First collect
  returns ~40 lines of backlog. Demo must never be all-clear: disk-high, port-open, sqlite-wal
  and log-errors should appear once there are enough samples.

## 8. HTTP API (`src/server.js`)

- `GET /` → 200 `text/html; charset=utf-8` from `ui.bundle.html`; CSP and headers below.
- `GET /assets/app.css`, `GET /assets/app.js`, `GET /assets/icon.svg` → from bundle; `Cache-Control: no-cache`.
- `GET /api/healthz` → `{ ok: true, name: "mothlight", version }`.
- `GET /api/snapshot` → snapshot JSON.
- `GET /api/insights` → `{ insights: [...] }`.
- `GET /api/logs?limit=&level=&source=&q=` → `{ lines: [...], total }` newest-last, `limit` default 300, max 2000; a finite numeric `limit` is floored to an integer and clamped to 1..2000 (`0`, `-1`, `0.5` → 1; `1.5` → 1; `99999` → 2000; empty/omitted → 300), a non-numeric `limit` → 400 `{ error }`; `level` exact match; `source` exact source id; `q` case-insensitive substring on text.
- `GET /api/stream` → SSE (`text/event-stream`, `Cache-Control: no-store, no-transform`, `Connection: keep-alive`, `X-Accel-Buffering: no`; `no-transform` asks reverse proxies not to buffer or recompress the stream). On connect: `event: logs` (last ≤400 buffered lines) then `event: snapshot`; then per tick `event: logs` (only when there are new lines) and `event: snapshot`. Comment `: ping` every 15 s. Event payloads are single-line JSON in `data:`.
- JSON responses (`/api/healthz`, `/api/snapshot`, `/api/insights`, `/api/logs`) and error responses carry `Cache-Control: no-store`.
- Unknown `/api/*` → 404 `{ error }`. Unknown other path → 404 `text/plain`.
- Any other method (`POST`, `PUT`, `PATCH`, `DELETE`, `OPTIONS`, …) on a known route (the four assets, `/`, `/index.html`, `/favicon.ico`, and the five `/api/*` routes) → 405 JSON `{ error }` with `Allow: GET, HEAD` and `Cache-Control: no-store`, API and non-API paths alike; unknown paths keep the 404 above whatever the method. `HEAD` is accepted wherever `GET` is and returns the same headers with an empty body. In token mode the token is checked first, so an unauthenticated request gets 401 even on a non-GET method.
- Every response: `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`,
  `X-Frame-Options: DENY`, `Permissions-Policy: camera=(), microphone=(), geolocation=()`,
  `Cross-Origin-Resource-Policy: same-origin`, `Cross-Origin-Opener-Policy: same-origin`,
  `X-Permitted-Cross-Domain-Policies: none`,
  `Content-Security-Policy: default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`.
  No CORS headers. No directory listing, no file serving from disk beyond the four bundled assets.
  The 401 `/` token form is the one exception to the exact CSP: its inline `<style>` block is
  allowed by adding that block's sha256 hash to `style-src` on the 401 `/` response only;
  `script-src 'self'` and every other directive stay as shown.
- DNS-rebinding guard (token-less mode, i.e. loopback default): requests whose `Host` header
  names anything other than `localhost`, a `*.localhost` name, a `127.x.x.x` address, `[::1]`,
  the bound loopback host or this machine's hostname get 403 (JSON for `/api/*`, text otherwise).
  When a token is configured the token is the gate and this check does not apply.
- Resource limits: at most 24 concurrent SSE clients (503 `{ error }` + `Retry-After: 5` beyond
  that), `server.maxConnections = 256`, `headersTimeout = 20 s`, `requestTimeout = 30 s`.
- Tokens (only when `config.token` is set): accept `?token=<secret>` (sets HttpOnly,
  SameSite=Strict cookie `ml_token` for 30 days and redirects 303 to the same URL without the
  query), `X-Mothlight-Token` header, `Authorization: Bearer <secret>`, or the cookie. The cookie is
  always `Path=/; Max-Age=2592000; HttpOnly; SameSite=Strict` and gains `; Secure` only when
  `--cookie-secure` or `MOTHLIGHT_COOKIE_SECURE=1` is set (TLS reverse proxy deployments). Missing or
  wrong token → 401 (JSON `{ error: "A token is required." }` for `/api/*`, tiny HTML page with a
  token form for `/`). Compare with `crypto.timingSafeEqual` on equal-length buffers. 404 pages
  never reveal config.

## 9. Visual language (web-shell, web-css, web-app, visual roles)

- "Night watch": deep ink background `#0E1116`, surface `#151A21`, raised `#1B222B`, hairline
  `#232B36`, text `#ECE6DA`, muted `#98A1AE`, faint `#677180`; lamplight amber `#F2B13C` (brand,
  active nav, live dot), moss `#84BE8F` (ok/info), coral `#E2725B` (errors/warn), sky `#7FB3D5`
  (warn icon/links) — no purple, no neon glow, no gradients except a faint radial warmth behind
  the brand mark.
- Type: display serif stack `"Iowan Old Style", "Palatino Linotype", Palatino, Georgia, serif`
  for big numbers, view titles, brand word; body `ui-sans-serif, system-ui, "Segoe UI", Roboto,
  Arial, sans-serif`; mono `ui-monospace, "Cascadia Mono", Consolas, "SF Mono", monospace` for
  logs, hashes, paths. Tabular numerals for all counters.
- Feels like a calm night-duty logbook: generous spacing, hairline rules, small-caps labels,
  one clear focal tile per view, restrained motion (the live dot breathes; values update without
  flashing). No emoji; inline SVG icons only; no external resources of any kind.
- Layout: desktop ≥ 1024 px sidebar rail (220 px) + main; 720–1023 px compact rail (icons or
  short labels); < 720 px top bar + bottom tab bar (5 primary tabs: Pulse, Logs, Network,
  Processes, Databases; About reachable from header). Works at 360 px wide.
- Accessibility: landmarks (`nav`, `main`, `header`), `aria-current="page"` on active nav,
  visible `:focus-visible` rings (amber), contrast ≥ 4.5:1, `aria-live="polite"` status region
  for connection state, buttons are real `<button>`s, reduced-motion respected, logs are
  `<ol>`/`<li>` text with `overflow-wrap:anywhere`, colour never the only signal (level chips
  carry text).
- Required DOM ids (web-shell provides, web-app uses): `#app`, `#brand-mark`, `#host-chip`,
  `#mode-chip`, `#live-indicator` (contains `#live-dot`, `#live-label`), `#updated-at`,
  `#btn-pause`, `#conn-banner`, `#nav` (links `a[data-view="pulse|logs|network|processes|databases|about"]`),
  views `#view-pulse`, `#view-logs`, `#view-network`, `#view-processes`, `#view-databases`,
  `#view-about` (each `.view`, hidden when inactive); Pulse: `#headline`, `#headline-sub`,
  `#stat-cpu`, `#stat-mem`, `#stat-disk`, `#stat-net` (each tile contains `.stat-value`,
  `.stat-sub`, and a `<canvas class="spark">`), `#insight-list`, `#insight-count`,
  `#pulse-ports`, `#pulse-processes`, `#pulse-dbs`; Logs: `#log-list`, `#log-empty`,
  `#log-filter-level`, `#log-filter-source`, `#log-search`, `#log-clear`, `#log-counts`
  (contains `#count-error`, `#count-warn`, `#count-info`, `#count-total`); Network:
  `#net-ifaces`, `#net-ports`, `#net-conn-summary`, `#net-remotes`; Processes: `#proc-table`
  (tbody `#proc-rows`), `#proc-note`; Databases: `#db-list`, `#db-empty`; About: `#about-content`
  (web-app may fill), `#version-text`; template `#tpl-empty` optional. All dynamic text is
  inserted with `textContent` / DOM APIs (never `innerHTML` with server data).
- Server-provided strings may contain `<script>`; the UI must show them literally.

## 10. Demo host & screenshots

`--demo` host: `kestrel-vps` (Linux-like), fictional logs under `/var/log/nginx/…` and
`/srv/app/app.log`, SQLite files `/srv/app/data/shop.sqlite` and `/srv/app/data/sessions.sqlite`.
Screenshots in `docs/screenshots/` are real captures of `node mothlight.js --demo` at
1440×900 (desktop-<view>.png) and 390×844 (mobile-<view>.png) for pulse, logs, network,
processes, databases (and about if useful). Generated art (hero, social card, illustrations)
lives in `docs/assets/` and is never used as a screenshot.
