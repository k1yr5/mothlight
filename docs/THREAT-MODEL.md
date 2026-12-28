# mothlight threat model (v0.1)

Status: living document, reviewed against `main` at commit `0ce9be7` (core server, CLI, processes,
logs, SQLite and system collectors, `src/ui/index.html`, `src/ui/app.js`, `src/ui/app.css`,
`src/insights.js`, `src/demo.js` and the packaging files — see [Review status](#review-status)).
The network collector (`src/collectors/network.js`, `src/parse/sockets.js`) is not on `main` yet.
Line numbers refer to the files as of that commit.

mothlight is a read-only window into a single machine: live logs, listening ports and connections,
CPU / memory / disks / network, processes, SQLite databases and plain-language observations. It is
meant to be run by the person who owns the server, for themselves and a few trusted colleagues.
This document states plainly what it protects, what it does not, and which risks remain.

## 1. Assets

What an attacker could learn or damage if they reached the page or the host:

| Asset | Where it appears | Notes |
| --- | --- | --- |
| Log contents | log lines in `/api/logs`, `/api/stream`, the Logs view | Often holds far more than expected: session cookies, `Authorization` headers, API keys and tokens in URLs or error messages, customer data (PII, order details), internal hostnames and IP addresses. |
| Database metadata | `dbs[]` in the snapshot | File paths, sizes, table names, row counts, column counts. No row contents are ever read. |
| Process list | `processes[]` in the snapshot | Command lines frequently contain credentials (`mysql -p…`, `--token=…`, connection strings, signed URLs), plus usernames and the names of everything running on the host. |
| Host identity and topology | `meta`, `system`, `network` | Hostname, OS and kernel, architecture, Node version, uptime, CPU model, disk inventory, interface names and addresses, listening ports, public-facing sockets, top remote peers. |
| The access token | CLI banner, `?token=` URL, `ml_token` cookie, shell history, process table, env | The single shared secret. Whoever holds it sees everything the page shows. |
| Availability of the watch | the Node process and its port | A crash or resource exhaustion blinds the person watching the server. |

The instance itself is **not** modified by viewers: no writes to logs or databases, no state-changing
endpoints. The only writes are the token cookie in the viewer's own browser, plus optional browser
opening at startup.

## 2. Actors

| Actor | Capability |
| --- | --- |
| Random internet client | Can reach the port only if the operator bound a public address or exposed it through a proxy or misconfigured firewall. No token, no session. |
| LAN attacker (shared network, coffee-shop Wi-Fi, neighbouring container/host) | Can reach any non-loopback bind; can sniff plain HTTP on the same segment; can try to guess or brute-force tokens. |
| Malicious or curious local user | Can run processes, read world-readable files, inspect `/proc` and process command lines, and connect to loopback ports. On a machine with untrusted local users the watch is effectively readable by them unless the OS isolates it. |
| Compromised browser tab (XSS or CSRF on another site the viewer visits) | Runs script in a different origin, can send requests to mothlight (including to `127.0.0.1`), can try DNS rebinding to defeat the same-origin check. |
| Viewer's own browser and its extensions | Holds the `ml_token` cookie; browser history holds any URL a token was pasted into unless it was exchanged with the 303 redirect. |
| Reverse-proxy / tunnel mistakes | The operator puts nginx, Caddy, Cloudflare or a tunnel in front of mothlight; the proxy may serve it publicly, log `?token=`, strip headers, cache responses, or forward from loopback so requests appear local. |
| Token leakage | Token copied into chat or tickets, captured in proxy access logs, shell history, terminal scrollback, systemd journal output, or a screenshot of the startup banner; process list from `--token` on the command line. |

## 3. Trust boundaries and controls

### 3.1 Network boundary and authentication

- **Loopback by default.** `--host` defaults to `127.0.0.1` (`src/cli.js:15`). Binding anywhere
  else without `--token` / `MOTHLIGHT_TOKEN` creates a random 24-character token at startup and
  enforces it (`src/cli.js:209-213`). The loopback check fails closed: any address it does not
  recognise as loopback is treated as remote and gets a token.
- **Token mode** is also enforced when a token is given while bound to loopback. Accepted
  credentials: `X-Mothlight-Token` header, `Authorization: Bearer`, `?token=`, or the `ml_token`
  cookie. Four sources are always compared (no early exit) with `crypto.timingSafeEqual`
  (`src/server.js:498-515`, `105-115`).
- **Token exchange.** A valid `?token=` sets the cookie and answers `303` to the same URL with the
  query removed (`src/server.js:607-615`). `Referrer-Policy: no-referrer` keeps the token out of
  outbound referrers.
- **Cookie flags.** `ml_token=<secret>; Path=/; Max-Age=2592000; HttpOnly; SameSite=Strict`
  (`src/server.js:613`). No `Domain` attribute. `Secure` is not set (mothlight does not terminate
  TLS).
- **Remote binds mean full disclosure to token holders.** Anyone with the token sees every log
  line, process command line, database name and port. There is one shared secret, not per-user
  accounts.
- **Missing or wrong token** → `401`; API routes get JSON `{"error":"A token is required."}`, other
  paths get a small token form; neither reveals configuration or whether a token was close.

### 3.2 Browser boundary

- **Everything is served under one strict header set** on every response, including 400/401/404/405
  and SSE (`src/server.js:20-27`, `587-588`): `Content-Security-Policy` with
  `default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self';
  frame-ancestors 'none'; base-uri 'none'; form-action 'self'`, plus `X-Content-Type-Options:
  nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY` and a `Permissions-Policy` that
  disables camera, microphone and geolocation. No CORS headers are ever sent.
- **Log text, process names, table names and error messages are data, never markup.** The contract
  (SPEC §9) requires the client to insert all server strings with `textContent` / DOM APIs and to
  show `<script>` literally. `src/ui/app.js` follows it: nodes are built with `createElement` and
  filled with `textContent`, attributes are only `aria-*` and one numeric `style.width` for bars,
  and there is no `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `eval`, `new Function`, dynamic
  `href`/`src`, `localStorage`, or script access to the cookie or token; the stream is opened as
  `new EventSource("/api/stream")` and authenticates with the HttpOnly cookie. Server-side, the
  only HTML that interpolates a variable is the 401 page error line, which is escaped
  (`src/server.js:85-96`). JSON is served as `application/json; charset=utf-8`, so `nosniff`
  stops HTML sniffing.
- **No inline script, no inline handlers, no `javascript:` URLs, no external origins.** CSP
  `script-src 'self'` and `style-src 'self'` forbid inline code and styles, so a markup injection
  would still have to defeat `textContent` and CSP before it ran. The 401 page's inline `<style>` is
  blocked by that same policy (cosmetic bug, see findings F-07).
- **Clickjacking:** `frame-ancestors 'none'` plus `X-Frame-Options: DENY`.
- **No state-changing requests.** Only `GET` and `HEAD` are allowed; other methods on known paths
  get `405` with `Allow: GET, HEAD`. There are no POST forms, no API writes, no DELETE/PUT. The only
  cookie mutation is the token exchange on a valid `?token=`, which requires knowing the secret;
  `SameSite=Strict` keeps the cookie off cross-site requests anyway.
- **DNS rebinding is the browser-side weak spot.** In loopback mode without a token, any web page
  that can make the viewer's browser resolve its own hostname to `127.0.0.1` becomes same-origin
  with mothlight and can read `/api/snapshot`, `/api/logs` and `/api/stream`. The server does not
  check the `Host` header (`src/server.js:587-616`). See finding F-03.

### 3.3 Read-only guarantees

- **SQLite** (`src/collectors/sqlite.js`): every file is opened read-only (`new DatabaseSync(file, { readOnly: true })`),
  and a missing or non-regular file is reported as `ok:false` without ever being created. On a runtime whose
  `DatabaseSync` rejects the `readOnly` option, the collector falls back to a normal open immediately followed by
  `PRAGMA query_only = ON`; that fallback needs write permission on the file and is selected only when the option
  probe fails. Only metadata is read — page size/count, freelist count, table names from `sqlite_master`, column
  counts and `COUNT(*)` per table (at most 60 tables). Table names are always quoted as identifiers (embedded `"` is
  doubled), no row contents are fetched, and the handle is closed in `finally`. Error text is capped at 200 chars
  and has the full path replaced with the base name. (The synchronous `COUNT(*)` calls run on the event loop; see
  finding F-16 in the working notes.)
- **Logs** (`src/collectors/logs.js`, `src/parse/logline.js`, `src/ring.js`): files are opened `"r"` only, from their
  current end (last 64 KB, at most 200 lines, partial first line dropped), and followed across rotation/truncation.
  Anything that is not a regular file at the moment of `stat` is refused (`not a regular file`), so device nodes,
  directories and FIFOs configured by mistake are skipped instead of blocking. Each line's text goes through
  `truncateText` (4000 characters, no split surrogate pair) on every parse path, including the JSON and fallback
  branches; the ring holds at most 2000 lines. Reads are bounded per poll: at most 1 MiB is read from a growing
  file in one sample (`maxReadBytes`, `logs.js:112`). A larger burst skips the middle of the delta, reads only the
  last 64 KB tail and counts the skipped bytes (`logs.js:157-163`). An unterminated line is capped at 64 KiB
  (`maxPendingBytes`, `logs.js:114`, `91-105`, `195-221`): further bytes are discarded until its newline and
  counted as dropped. The dropped-byte count is kept in memory only and is not shown in the UI in 0.1.
- **Processes and system** (`src/collectors/processes.js`, `src/collectors/system.js`): external commands are called
  through `execFileSync` with fixed argument arrays and no shell — `ps -eo …`, `tasklist /NH`, a constant
  PowerShell `-Command`, and `df -kP` — each with a timeout (1.5–2.5 s) and a bounded `maxBuffer` (4 MB / 1 MB),
  `stdio` stderr ignored, wrapped so any failure yields empty data. `/proc/meminfo` and
  `/sys/class/thermal/thermal_zone*/temp` are read from fixed paths derived from constants (injectable for tests);
  thermal zone names come from `readdir` and must start with `thermal_zone`.
- **Nothing else is writable through the page.** No endpoint accepts a file path, SQL statement, shell command,
  log level change or setting. Collector failures never crash the server: each component runs inside `try/catch`
  and a failing component keeps its previous data (`src/server.js:171-198`, `284-291`, `319-333`).
- **No outbound requests.** The server makes no HTTP/DNS calls. `--open` launches the local browser
  with a loopback URL; nothing else leaves the machine.
- **Demo mode** never calls any collector, shell command or file reader; the same server and token rules apply.

### 3.4 Paths and local arguments

- `--logs`, `--db`, `--token`, `--host`, `--port`, `--interval` and `--history` are local operator
  arguments. They are trusted: the operator already has shell access to the machine and can read
  those files directly. No HTTP parameter ever reaches a filesystem path, a SQL query, a command
  line or a log file list.
- HTTP file serving is a fixed three-entry table of bundled assets (`/assets/app.css`,
  `/assets/app.js`, `/assets/icon.svg`) plus the HTML page held in memory (`src/server.js:530-534`,
  `624-638`). There is no static-file directory, no directory listing, and URL paths are never
  joined to the filesystem. `/assets/../package.json` is a 404.
- The 401 token form submits with `GET` to `/`, so the secret appears in the address bar for one
  request before the 303 strips it; history entries for the form submission may retain it.

### 3.5 SSE and resource bounds

- `GET /api/stream` sends the last 400 buffered log lines and the current snapshot, then one
  `snapshot` per tick and up to 400 log lines per tick. Payloads are single-line JSON. The log ring
  holds at most 2000 lines; history arrays are capped at `--history` (max 2000); component errors
  are deduped and capped at 10 (`src/server.js:13-16`, `153-176`).
- Slow SSE clients are skipped once more than 4 MB is queued for them (`src/server.js:493`);
  disconnected clients are removed on request close/error.
- **Log reads are bounded per line, per poll and per partial line.** The ring holds 2000 lines, each
  line is trimmed to 4000 characters, and at most 400 lines are broadcast per tick. Each poll reads at
  most 1 MiB of new bytes; a bigger burst skips its middle and keeps only the final 64 KB tail, and a
  line without a newline is capped at 64 KiB before extra bytes are dropped until the newline. What
  remains unbounded is frequency: a log that receives 1 MiB every interval is still read and parsed
  on every tick (the synchronous cost lands on the event loop), so keep watched logs rotated and
  size-capped.
- **No cap on the number of SSE clients** and no connection limit on the HTTP server (finding
  F-04). Every connected client holds a socket open indefinitely and receives a snapshot each tick;
  the heartbeat (`: ping` every 15 s) keeps idle connections alive.
- **Collector calls are synchronous.** `ps`, `df`, SQLite `COUNT(*)` and file reads run on the
  event loop; a locked, slow or very large database delays HTTP responses and SSE ticks for every
  viewer (finding F-16). The collectors' timeouts bound the worst case per tick only for `ps`/`df`.

## 4. Explicit non-goals

mothlight 0.1.x is **not**:

- a WAF, reverse proxy or authentication gateway for anything other than its own page;
- a TLS terminator — it speaks plain HTTP. On untrusted networks put it behind an SSH tunnel
  (`ssh -L 4280:127.0.0.1:4280 you@server`) or a TLS reverse proxy;
- a multi-user product: no per-user accounts, roles, sessions, revocation, audit log or "who saw
  what" record. One shared token, one read-only view;
- safe to expose to untrusted viewers: **remote bind (or a proxy in front of a loopback bind) plus
  a shared token means anyone holding the token sees everything** listed in §1, including secrets
  that happen to be in logs or process arguments;
- a redaction engine: log lines and process command lines are shown as-is. Do not point it at logs
  or processes whose contents you would not show to every viewer;
- hardened against a determined denial of service. Flooding the port, opening many connections or
  feeding it pathological logs can slow or stop the watch;
- monitoring, alerting, history storage or tamper-evident logging: there is no persisted history
  beyond the in-memory ring, and nothing is sent anywhere when no one is watching.

## 5. Residual risks the operator accepts by running mothlight

1. **Read access equals full disclosure of the host's current activity.** Logs and process command
   lines routinely contain credentials. Treat the token like a root-equivalent password for
   visibility.
2. **Plain HTTP.** Token, cookie, log lines and process lists cross the network in clear unless
   wrapped in SSH or TLS. A LAN attacker on a remote bind can read the token from the wire.
3. **Token handling.** The banner prints the full URL including the token; `--token` on the command
   line is visible in `ps`; `MOTHLIGHT_TOKEN` is visible to the same user's `/proc/<pid>/environ`
   (and to root). Cookie theft gives 30 days of access; changing the token requires a restart.
4. **Reverse proxies.** Any proxy that forwards to mothlight — especially to a loopback bind with no
   token — publishes the page under its own hostname. Proxy access logs record `?token=` unless
   query strings are redacted. Client-IP-based proxy rules do not apply inside mothlight; it sees
   every proxied request as coming from the proxy.
5. **Query-token exposure.** Before the 303, the token appears in the request line seen by any
   proxy, in the browser's address bar and potentially in history or a bookmark. `?token=` on
   non-page paths (for example `/api/snapshot?token=…`) also answers 303 and sets the cookie.
6. **`--open`** passes the URL, token included, to the platform opener (`cmd /c start`,
   `open`, `xdg-open`), which may briefly expose it to other local observers.
7. **Demo mode** never touches real system state, but the same server and token rules apply to its
   port; anyone reaching it sees the simulated host.

## 6. Security review: what was checked

Reviewed `src/cli.js`, `src/server.js`, `src/collectors/processes.js`, `src/parse/processes.js`,
`src/collectors/logs.js`, `src/parse/logline.js`, `src/ring.js`, `src/collectors/sqlite.js`,
`src/collectors/system.js`, `src/parse/system.js`, `src/collectors/network.js`,
`src/parse/sockets.js`, `src/insights.js`, `src/demo.js`, `src/ui/index.html`, `src/ui/icon.svg`,
`src/ui/app.js`, `src/ui/app.css`, `scripts/build.mjs`, `package.json`, `docs/SPEC.md`,
`Dockerfile`, `docker-compose.yml`, `.dockerignore`, `packaging/mothlight.service`,
`scripts/install.sh`, `.github/workflows/ci.yml`, `.gitignore` and the live probe report. Checked:
XSS in server-rendered HTML and in every dynamic UI path, open redirect on `?token=`, header
injection via `Host` or the redirect target, token comparison timing, cookie flags, CSRF, method
handling, path traversal, command injection in the process, system, network and log collectors,
ReDoS in the process, system, socket and log-line parsers (timed on adversarial 200–350 KB inputs),
SQL identifier quoting and read-only enforcement, SSE and memory limits, CSP and related headers,
cache headers, clickjacking, external references in CSS/HTML, and the container, unit-file,
installer and CI defaults.

Live probes across `0989a52`–`6326259` covered the redirect variants (`/..//evil.example`,
`/%2e%2e//evil.example`, `///evil.example`, `/\evil.example`, `/%5cevil.example`), a bogus `Host`
header, 40 concurrent SSE clients, 401 page headers and cookie attributes, an 8 MB log burst,
4 × 1 MB unterminated lines, default HTTP server timeouts, socket-parser timing inputs, and a
`--demo` HTTP smoke pass (HTML/CSS/JS/SVG/API routes all carry CSP and `nosniff`; the served HTML
has no inline script, inline style or event-handler attribute and only one external URL, the
GitHub link with `rel="noopener noreferrer"`).

Concrete findings are recorded in the working notes (`security-findings.md`, kept outside the
public repository). F-01 (`3954433`), F-14/F-15 (`0ce9be7`) and F-19 (`594b2b8`) are fixed; the
network collector landed at `90f58b9` (F-23 resolved); F-02…F-11, F-16…F-18 and F-20…F-22 remain
open in the table below (F-12/F-13/F-18 are accepted operational notes).

### Review status

| Area | Files | Status |
| --- | --- | --- |
| Core | `src/server.js`, `src/cli.js`, `scripts/build.mjs` | reviewed at `cba82b2`; `server.js` changed only for F-01 at `3954433`, `cli.js` unchanged since `f127ace`. F-01 fixed and re-verified live; F-02…F-11 open (token in banner/journal, DNS rebinding via unchecked `Host`, unbounded SSE clients/timeouts, cookie without `Secure`, token length timing, 401 inline style blocked by CSP, whitespace env host, server-side log text cap, extra headers, cookie-parser hygiene) |
| Processes | `src/collectors/processes.js`, `src/parse/processes.js` | reviewed at `9683583`; `tasklist /NH` and PowerShell fallbacks use fixed arg arrays, 2.5 s / 1.5 s timeouts, 4 MB cap, stderr ignored; the tasklist row regex gained locale/apostrophe/N/A handling and runs only on local OS output; no findings beyond `PATH`-resolved binaries (F-18) |
| Logs | `src/collectors/logs.js`, `src/parse/logline.js`, `src/ring.js` | reviewed at `027a2df` / `6326259`; F-14 / F-15 fixed at `0ce9be7` and re-probed (1 MiB per-poll cap, 64 KB burst tail with dropped-byte count, 64 KiB unterminated-line cap). New nested-JSON flattening in `logline.js` recurses only on 4000-char-capped text and rejects docker wrappers; Apache error regexes are linear; no new findings |
| SQLite | `src/collectors/sqlite.js` | reviewed at `b8c51f2`: name sort is plain code-unit order with path tiebreak; F-16 / F-17 open (synchronous `COUNT(*)` around line 172 blocks the loop; write-capable fallback around lines 61-68 on runtimes without `readOnly`) |
| System | `src/collectors/system.js`, `src/parse/system.js` | reviewed at `f127ace` (unchanged since); `df -kP` via `execFileSync` with fixed args, 1.5 s timeout, 1 MB cap; no findings beyond the info note on `df` resolved via `PATH` |
| Network | `src/collectors/network.js`, `src/parse/sockets.js` | reviewed at `90f58b9`: `ss`/`netstat` via `execFileSync` with fixed arg arrays, no shell, 1.5–2 s timeouts, 4 MB cap, stderr ignored, fixed `/proc/net/dev` path; pure parsers clamp ports to 0..65535 and coerce fields to strings/null; timing probes on 300–350 KB lines were ≤ 2 ms for `ss`/`/proc/net/dev` shapes and ~36 ms for 2000 netstat rows; no findings beyond `PATH`-resolved binaries (F-18) |
| Insights | `src/insights.js` | reviewed at `62b6cfb` (unchanged since): pure, no I/O, bounded loops; titles, details and evidence built from process/database/table/mount/address strings stay plain strings and reach the DOM only through `textContent` and `dataset.id` (never HTML); no findings |
| Demo | `src/demo.js` | reviewed at `0989a52`, updated at `1de645f`: no `require` calls, zero filesystem/process/socket/database/env access, seeded PRNG plus a base clock; tick bookkeeping and log mix changed only; no findings |
| UI shell | `src/ui/index.html`, `src/ui/icon.svg` | reviewed at `2f61673` / `d1c31bf`: one local deferred script, one local stylesheet, inline SVG only (no `<script>` or external references in the icon), no `style=` attributes, no `on*` handlers, no `javascript:`/`data:` URLs, no `<iframe>`/`<object>`/`<embed>`, no external assets; only external URL is the navigational GitHub link with `rel="noopener noreferrer"` |
| UI dynamic | `src/ui/app.js`, `src/ui/app.css` | `app.js` (1440 lines) reviewed at `31133d8` and re-checked at `25a0cf8`: all server strings via `textContent`/`createElement`, no `innerHTML`/`outerHTML`/`insertAdjacentHTML`/`document.write`, no `eval`/`new Function`, no dynamic `href`/`src`, no `localStorage`/`document.cookie`, `EventSource("/api/stream")` carries no token, `JSON.parse` in try/catch — no findings. `app.css` (2905 lines) reviewed at `a00a719`: only `@media` and `@keyframes` at-rules, no `url()`, `@import`, `@font-face`, `expression()`, `behavior:`, CSS-escaped external load or external origin; static `content` strings only — no findings. Bundle rebuilt and `build.mjs --check` passes at `6326259` |
| Packaging | `Dockerfile`, `docker-compose.yml`, `.dockerignore`, `packaging/mothlight.service`, `scripts/install.sh`, `.github/workflows/ci.yml`, `.gitignore` | reviewed at `7f236c4` / `594b2b8` / `6326259`: Docker runs as unprivileged `node`, binds `0.0.0.0` explicitly with token from runtime env, copies only four files; compose publishes on `127.0.0.1`, requires `MOTHLIGHT_TOKEN`, runs `read_only`, `tmpfs /tmp`, `cap_drop: ALL`, `no-new-privileges`; `.dockerignore` excludes `.env`, logs and SQLite files; `.gitignore` now ignores `.env` and `.env.*` (F-19 fixed at `594b2b8`); systemd unit uses `NoNewPrivileges`, `ProtectSystem=strict`, `ProtectHome=read-only`, empty capability set, env-file guidance and no `--token` in `ExecStart`; CI has `permissions: contents: read` and no real secrets. Open: F-20 (installer downloads a mutable ref without checksum/signature and does not validate `VERSION`), F-21 (floating image/action tags), F-22 (healthcheck passes the token on `wget` argv) |
