# mothlight threat model (v0.1)

Status: living document, reviewed against `main` at commit `c290717` (core server, CLI, processes
collector; UI, log/network/system/SQLite collectors and packaging files were not on `main` yet —
see [Review status](#review-status)). Line numbers refer to that commit.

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
  show `<script>` literally. Server-side, the only HTML that interpolates a variable is the 401
  page error line, which is escaped (`src/server.js:85-96`). JSON is served as
  `application/json; charset=utf-8`, so `nosniff` stops HTML sniffing.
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

- SQLite files are opened read-only (`{ readOnly: true }`, with `PRAGMA query_only = ON` as the
  fallback) and closed immediately. Logs are opened for reading from their current end. No
  endpoint accepts a file path, SQL statement, shell command, log level change or setting.
- Collector failures never crash the server: each component runs inside `try/catch` and a failing
  component keeps its previous data (`src/server.js:171-198`, `284-291`, `319-333`).
- The process collector calls `ps` / `powershell` with fixed argument arrays through
  `execFileSync` — no shell, no user-controlled arguments, with a timeout and a 4 MB output cap
  (`src/collectors/processes.js:26-33`, `40-83`). Network and system collectors must follow the same
  rule when they land.
- **No outbound requests.** The server makes no HTTP/DNS calls. `--open` launches the local browser
  with a loopback URL; nothing else leaves the machine.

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
- **No cap on the number of SSE clients** and no connection limit on the HTTP server (finding
  F-04). Every connected client holds a socket open indefinitely and receives a snapshot each tick;
  the heartbeat (`: ping` every 15 s) keeps idle connections alive.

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
`scripts/build.mjs`, `package.json`, `docs/SPEC.md` and the live probe report. Checked: XSS in
server-rendered HTML, open redirect on `?token=`, header injection via `Host` or the redirect target,
token comparison timing, cookie flags, CSRF, method handling, path traversal, command injection in
the process collector, ReDoS in the process parsers, SSE and memory limits, CSP and related headers,
cache headers, and clickjacking. Concrete findings are recorded in
`research/mothlight/security-findings.md` (working notes, outside the public repository; summaries
land in `docs/SECURITY.md` and here when fixed).

### Review status

| Area | Files | Status |
| --- | --- | --- |
| Core | `src/server.js`, `src/cli.js`, `scripts/build.mjs` | reviewed at `c290717` |
| Processes | `src/collectors/processes.js`, `src/parse/processes.js` | reviewed at `c290717` |
| Logs | `src/collectors/logs.js`, `src/parse/logline.js`, `src/ring.js` | awaiting merge |
| Network / system | `src/collectors/network.js`, `src/parse/sockets.js`, `src/collectors/system.js`, `src/parse/system.js` | awaiting merge |
| SQLite / insights / demo | `src/collectors/sqlite.js`, `src/insights.js`, `src/demo.js` | awaiting merge |
| UI | `src/ui/index.html`, `src/ui/app.js`, `src/ui/app.css`, `src/ui/icon.svg` | awaiting merge; must verify no `innerHTML` with server data, no `javascript:` or remote URLs, no inline scripts/styles/handlers under CSP, and that all dynamic strings use `textContent` |
| Packaging | `Dockerfile`, `docker-compose.yml`, `packaging/mothlight.service`, `scripts/install.sh`, workflow | awaiting merge; verify token is not baked into images, env files are 0600, journal banner exposure is documented, container binds explicitly |
