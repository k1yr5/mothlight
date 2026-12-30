# mothlight threat model (v0.1)

Status: living document, reviewed against `main` at commit `059bcc3` (core server, CLI, all five
collectors and parsers, `src/ui/index.html`, `src/ui/app.js`, `src/ui/app.css`, `src/insights.js`,
`src/demo.js`, `scripts/build.mjs` and the packaging files — see [Review status](#review-status)).
A fourteenth pass reviewed every commit between `7ae10fe` and `c6e24fe` (diff `7ae10fe..c6e24fe`,
all `src/` and packaging changes re-read). `57c0b4b` closes F-16: SQLite row counts are cached per
table for 30 s and expired counts are refreshed round-robin, at most 6 per database per tick
(`src/collectors/sqlite.js:23-24,214-281`; first-seen tables and the first tick still count
every table and each `COUNT(*)` still runs synchronously on the event loop). `d62c806` pins the
container base image by digest — `FROM node:24-alpine@sha256:deb5d667…ba6f`, confirmed against
Docker Hub's current `24-alpine` index digest on 2026-12-28 — and drops the `# syntax=` frontend
directive, closing the Dockerfile half of F-21 (the CI half was closed right after this pass at
`0f9d029`; see the fifteenth-pass addendum in §6), and F-20 (installer default `main` trusted
without `SHA256`) is unchanged. `0a8a4d5`
answers unknown `/api/*` paths with 404 JSON for every method while real routes keep 405 +
`Allow: GET, HEAD` (`src/server.js:696-701,741`; live probe: `POST /api/healthz` → 405, `POST
/api/nope` → 404 JSON). New code with no finding: `833b61e` `expandIpv6`/`isPublicAddr`/
`isWildcardAddr` (`src/parse/sockets.js:63-152`; linear, 200 KB adversarial strings ≤ 1.8 ms;
probe: `::ffff:127.0.0.2`, `::ffff:7f00:35`, `[::ffff:127.255.255.255]`, `::127.0.0.53`, `::1`,
`0:0:0:0:0:0:0:1`, `127.0.0.99` → not public; `::`, `::ffff:8.8.8.8`, `128.0.0.1`, `fe80::1%eth0`
→ public), `592df97` `ps` rows with `-` placeholders (`src/parse/processes.js:71,132-151`;
`cpuPct`/`memPct`/`elapsed` become null, `rssBytes` 0, fixed regex still linear), `36e1538`
constant UTF-8 console prefix in the Windows PowerShell command (`src/collectors/processes.js:43-47`;
fixed arg array, no shell), `77785f4` `dedupeDisks` (`src/parse/system.js:246-268`; pure,
`JSON.stringify` of normalized fields), `c04b04e` `fmtBytes` carry and string-only
`topErrorSource` (`src/insights.js:81-99,304`), `73bea60` pause buffers the newest snapshot and
freezes every view (`src/ui/app.js:33-35,411-417,1427-1432`; re-grep: zero HTML sinks, only three
`setAttribute` calls for `aria-*`), and the systemd unit's optional
`EnvironmentFile=-/etc/mothlight/mothlight.env` (`packaging/mothlight.service:41`; read by systemd
as root, so keep it root-owned `0600` — see §5.8). Live probe at `c6e24fe` (Node 26.13.1,
in-process `--demo`, token `tok<&>"'123`): 401 `/` hash-CSP + CORP/COOP/X-Permitted-Cross-Domain-
Policies + `no-store`; 303 cookie without `Secure`; redirect `/..//evil.example` → `/evil.example`;
27 streams → 24 × 200 + 3 × 503; token-less Host guard 200 for `localhost`/`foo.localhost`, 403
for `evil.example`/`localhost.evil.example`; `node scripts/build.mjs --check` OK (16 modules);
targeted suites (`sqlite`, `network`, `processes`, `server`, `cookie-secure`) 177 pass, 1 skipped,
0 fail. Open after this pass: F-20 (installer default `main` trust) and F-21 (CI actions on
floating major tags); F-12, F-13, F-18 and F-26 are informational. Earlier thirteenth-pass header
text follows.

A thirteenth pass reviewed the commits between `6b71f91` and `7ae10fe`: `af36533` and `2fba603`
close F-27 and F-28 (details in §3.3 and the end of §6; probe at `7ae10fe`: `[a` × 10k/80k/500k
chars → 4.0/22.9/164.7 ms, listing after noise 9.7 ms; mapped `127.0.0.0/8` listeners all
`public: false`); `3f3bb79` closes F-05 with an opt-in `--cookie-secure` /
`MOTHLIGHT_COOKIE_SECURE=1` flag that appends `; Secure` to the `ml_token` cookie (live probe:
with the flag `…; HttpOnly; SameSite=Strict; Secure`, without it `…; HttpOnly; SameSite=Strict`;
`1`/`true`/`yes`/`on` enable the env form, anything else leaves it off); `ede9836` adds the BusyBox
`ps` fallback tiers (`src/collectors/processes.js:42-47,100-135`, `parsePsBasic`
`src/parse/processes.js:157-195`; fixed arg arrays, 2 s timeout, 4 MB cap, no retry after a
timeout; 4 MB adversarial local lines ≤ 231 ms) and `90b359c`/`6f94d92` finish the `ps` header and
icon-mark changes; `57aed29` treats empty `ss` output or a zero-row `netstat` result as
unavailable and falls through to `/proc/net`; `20a7aea` joins wrapped BSD `df` names in
`parseDf` (local output, plain strings, linear; wrapped rows pass the same numeric validation);
`2b4214b`, `4ad938f`, `6aa413c`, `e222dac`, `9af3ddf`, `d9e3a8d`, `c7ec4c0` and `7ae10fe`
are UI layout/accessibility, demo, tests and docs. Packaging files (`Dockerfile`,
`docker-compose.yml`, `scripts/install.sh`, `packaging/mothlight.service`, `ci.yml`) and
`src/collectors/sqlite.js` are unchanged since `6b71f91`. Live probe at `7ae10fe` (Node 26.13.1,
in-process `--demo`, token `tok<&>"'123`) re-confirmed the 401 hash-CSP page with `Cache-Control:
no-store`, CORP/COOP/X-Permitted-Cross-Domain-Policies, `POST` → 405, foreign-`Host` token access
and the `Secure` cookie; the redirect, `Host`-guard and SSE-cap code is unchanged since `6b71f91`.
`node scripts/build.mjs --check` is OK (16 modules).
`src/server.js` gained one line at `195` (`cookieSecure`), so every `src/server.js` line number
below that was cited at `6b71f91` is now one higher (`Set-Cookie` is `690`; the 401 response is
`680`). Open after this pass: F-16 (synchronous SQLite `COUNT(*)`), F-20 (default `main` install
still trusted without a checksum) and F-21 (floating `node:24-alpine` and action major tags); F-12,
F-13, F-18 and F-26 are informational.

A twelfth pass re-read the commits between `9a99dfe` and `6b71f91`: `3a4921d`
(`src/collectors/sqlite.js`: the internal-table filter changed from `name NOT LIKE 'sqlite_%'` to
`name NOT GLOB 'sqlite_*'`, so user tables whose names merely begin with those letters (for example
`SQLiteUsers`, `sqliteXlog`, `sqlite3`) are listed again while `sqlite_sequence` and `sqlite_stat1`
stay hidden; the statement is a constant, table names still come only from `sqlite_master`, are
quoted as identifiers and every handle stays read-only — no new finding), `8d64d41`
(`src/insights.js`: load-high evidence prints "not reported" for missing 5m/15m averages, port-open
ignores non-integer or out-of-range ports and lists identical listeners once — pure string
formatting, no I/O, no HTML — no new finding), `3736bb6` (tests only) and `6b71f91` (this
document). `src/server.js`, `src/cli.js`, `src/ui/index.html`, `Dockerfile`, `docker-compose.yml`,
`scripts/install.sh`, `packaging/mothlight.service` and `.github/workflows/ci.yml` are unchanged
since `8a95fde` / `3526e71`. Live re-probe at `6b71f91` (Node 26.13.1, in-process `--demo`, token
`tok<&>"'123`) confirmed every control below; `npm test` passed 376 of 380 with 4 skipped and 0
failures; `node scripts/build.mjs --check` is OK (16 modules). Open at the end of that pass
(superseded by the thirteenth pass above): F-05 (cookie
has no `Secure`), F-16 (synchronous SQLite `COUNT(*)`), F-20 (default `main` install still trusted
without a checksum) and F-21 (floating `node:24-alpine` and action major tags); F-27 and F-28 were
fixed by `af36533` / `2fba603` in late commits (see the end of the twelfth-pass entry below). The eleventh pass at `8a95fde` reviewed the `/proc/net` socket-table
fallback (`cc82303`, which added F-28), the copytruncate fingerprint (`5fcfdf8`), CI action bumps
and the F-10 header fix. The previous full passes were at `f3f1756`, `a29e9c4`, `c05f1e0` and
`8ff4de8`.
Earlier revisions include the loopback `Host` guard, SSE client cap, server timeouts and banner
echo fix (`b414f13`), token digest comparison (`3d3f1a0`), SQLite `mode=ro` fallback (`a1e9d33`),
blank `MOTHLIGHT_HOST` fix (`948bc2a`), `df`/thermal parsing fixes (`f9e10ae`/`31b6e43`), CLI value
parsing and help-example env name fix (`25fefe4`), network/log parser hardening
(`407edc7`/`458d226`), server-side log-line ingestion limits plus cookie-parser hygiene and
dead-code removal (`c05f1e0`), network top-peer grouping by endpoint and state (`5ac4dd8`), the 401
token page style allowed by its exact sha256 hash (`a29e9c4`), the packaging pass (`3526e71`),
`ps`/PowerShell parser hardening (`80a20a8`, `f7e8cba`), insights robustness fixes (`fb77044`,
`32de8ca`, `26851fc`), and HTTP-status level classification plus docker-wrapper flattening in the
log-line parser (`f3f1756`). Line numbers refer to the files as of `6b71f91` unless a paragraph
names an earlier commit.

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
| The access token | `ml_token` cookie, `?token=` URL, shell history, process table, env, startup banner | The single shared secret. Whoever holds it sees everything the page shows. |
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
| Token leakage | Token copied into chat or tickets, captured in proxy access logs, shell history, terminal scrollback, systemd journal or container logs, or a screenshot of the startup banner; process list from `--token` on the command line. |

## 3. Trust boundaries and controls

### 3.1 Network boundary and authentication

- **Loopback by default.** `--host` defaults to `127.0.0.1` (`src/cli.js:15`), and a blank or
  whitespace-only `MOTHLIGHT_HOST` keeps that default (`src/cli.js:113-120`). Binding anywhere else
  without `--token` / `MOTHLIGHT_TOKEN` mints a random 24-character token at startup and enforces it
  (`src/cli.js:223-226`). The loopback check fails closed (`isLoopbackHost`, `src/cli.js:67-70`):
  any address it does not recognise as loopback is treated as remote and gets a token. Value flags
  reject option-looking next arguments (for example `--logs --demo`) so a missing value fails with
  exit code 2 instead of silently consuming another flag (`src/cli.js:122-131`); values that really
  start with `-` can be written inline (`--logs=--odd-name`).
- **Banner.** The startup banner prints the URL with `?token=` only for a token mothlight created at
  startup, and says so ("shown here once"). A token supplied through `--token` or `MOTHLIGHT_TOKEN`
  is never echoed; the banner prints the plain URL and a reminder that a token is required
  (`src/cli.js:258-286`).
- **Token mode** is also enforced when a token is given while bound to loopback. Accepted
  credentials: `X-Mothlight-Token` header, `Authorization: Bearer`, `?token=`, or the `ml_token`
  cookie (`src/server.js:551-568`). All four sources are always compared (no early exit); both sides
  are hashed with SHA-256 to a fixed 32-byte digest and compared with `crypto.timingSafeEqual`, so
  differing lengths take the same path (`src/server.js:162-168`).
- **Token exchange.** A valid `?token=` sets the cookie and answers `303` to the same URL with the
  `token` query parameter removed (`src/server.js:682-692`). The path is rebuilt from the normalised
  pathname with leading slashes collapsed to one, so the `Location` is always a single-slash
  same-origin path (fixed in `3954433`). `Referrer-Policy: no-referrer` keeps the token out of
  outbound referrers and `Cache-Control: no-store` is sent on the exchange.
- **Cookie flags.** `ml_token=<secret>; Path=/; Max-Age=2592000; HttpOnly; SameSite=Strict`, with
  `; Secure` appended when `--cookie-secure` or `MOTHLIGHT_COOKIE_SECURE=1` is set
  (`src/server.js:690`, `src/cli.js:124,209-210`; finding F-05, fixed at `3f3bb79`). No `Domain`
  attribute; the value is URL-encoded so token characters cannot inject attributes. The env form is
  enabled by `1`, `true`, `yes` or `on` (any case, surrounding whitespace ignored) and off for any
  other value; the flag takes no `=value` form. `Secure` is opt-in rather than the default because
  mothlight does not terminate TLS and plain-HTTP loopback or SSH-tunnel use would lose the cookie;
  behind a TLS reverse proxy, enable it. The cookie carries the shared secret itself and lasts 30
  days; changing the token and restarting invalidates every cookie. It is host-scoped, not
  port-scoped (F-26, info).
- **Remote binds mean full disclosure to token holders.** Anyone with the token sees every log
  line, process command line, database name and port. There is one shared secret, not per-user
  accounts.
- **Missing or wrong token** → `401`; API routes get JSON `{"error":"A token is required."}`, other
  paths get a small token form; neither reveals configuration or whether a token was close
  (`src/server.js:673-680`). The only variable text on that page (the "not right" note) is a fixed
  string escaped with `htmlEscape`; the token from the query is never written into the page
  (`src/server.js:125-160`).
- **DNS-rebinding guard (token-less loopback mode).** When no token is configured, every request's
  `Host` header is checked before anything else (`src/server.js:62-84`, `619-627`, `668-671`). Only
  `localhost`, `*.localhost`, `127.x.x.x`, `[::1]` / `::1`, the configured bind address and this
  machine's own hostname are accepted (port stripped, case-folded); anything else — including a
  missing `Host` in HTTP/1.0 — gets `403` (JSON for `/api/*`, plain text otherwise). A page that
  rebinds its own domain to `127.0.0.1` therefore sends `Host: evil.example` and is refused. When a
  token is configured the token is the gate and this check is not applied; a foreign `Host` with a
  valid token is answered normally (verified live). Residual: a rebinding domain whose name equals a
  `*.localhost` name or the machine's hostname would pass, which no public domain can; trailing-dot
  `localhost.` is refused (cosmetic).

### 3.2 Browser boundary

- **Everything is served under one strict header set** on every response, including 400/401/403/404/405
  and SSE (`src/server.js:24-34`, applied at `655`): `Content-Security-Policy` with
  `default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self';
  frame-ancestors 'none'; base-uri 'none'; form-action 'self'`, plus `X-Content-Type-Options:
  nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY` and a `Permissions-Policy` that
  disables camera, microphone and geolocation. The single exception is the 401 `/` token page,
  whose inline `<style>` block is allowed by adding that exact block's sha256 hash to `style-src`
  on that response only (`TOKEN_PAGE_STYLE` / `TOKEN_PAGE_CSP`, `src/server.js:38-43`, `676`);
  `script-src 'self'` and every other directive are unchanged, and no other response gets the
  hash. No CORS headers are ever sent, and no `Access-Control-Allow-Origin` is configured anywhere.
  JSON/SSE/error responses use `Cache-Control: no-store`; HTML and bundled assets use `no-cache`
  (`src/server.js:575-581`, `670`, `676-680`, `687-691`, `697`, `704`, `712`, `733-735`, `739`).
- **Extra hardening headers** (finding F-10, fixed at `8a95fde`): `Cross-Origin-Resource-Policy:
  same-origin`, `Cross-Origin-Opener-Policy: same-origin` and
  `X-Permitted-Cross-Domain-Policies: none` were added to `SECURITY_HEADERS` and SPEC §8, so every
  route — including 400/401/403/404/405, the 401 token page and SSE — now carries them alongside the
  existing headers.
- **Log text, process names, port owners, table names and error messages are data, never markup.**
  The contract (SPEC §9) requires the client to insert all server strings with `textContent` / DOM
  APIs and to show `<script>` literally. `src/ui/app.js` follows it: nodes are built with
  `createElement` and filled with `textContent` (`app.js:154-158`), attributes are only `aria-*`,
  `aria-current`, `aria-pressed`, `aria-hidden`, `data-*` values (plain strings), `classList` states
  and one numeric `style.width` for usage bars; there is no `innerHTML`, `outerHTML`,
  `insertAdjacentHTML`, `document.write`, `createContextualFragment`, `DOMParser`, `eval`,
  `new Function`, dynamic `href`/`src`, `postMessage`, `window.open`, `localStorage`,
  `sessionStorage`, or script access to the cookie or token. `document.title` is assigned a string
  built from the hostname (`app.js:444`) — a text property, not markup. The stream is opened as
  `new EventSource("/api/stream")` and authenticates with the HttpOnly cookie, so no token appears
  in script or URL.
- **Server-side HTML** is limited to the bundled `index.html` and the 401 token page. The only
  variable on the 401 page is the escaped error line; only two fixed strings are ever passed to it
  (`src/server.js:676`). JSON is served as `application/json; charset=utf-8` with `nosniff`
  (`src/server.js:575-581`), so HTML sniffing is stopped.
- **No inline script, no inline handlers, no `javascript:` URLs, no external origins.** The bundled
  HTML has a `referrer` meta tag set to `no-referrer` (`index.html:8`), one local stylesheet
  (`/assets/app.css`, `index.html:12`) and one deferred local script (`/assets/app.js`,
  `index.html:13`); there are no inline `<style>` blocks, `style=` attributes, `on*` handlers,
  `<iframe>`/`<object>`/`<embed>`, `javascript:` or `data:` URLs. The only external URL is the
  navigational GitHub link with `rel="noopener noreferrer"` (`index.html:335`). `src/ui/app.css`
  has no `url()`, `@import`, `@font-face`, `expression()`, `behavior:` or external origin; its
  `content:` values are static labels. CSP `script-src 'self'` and `style-src 'self'` forbid inline
  code and styles as a second layer.
- **401 token page styling is allowed by hash** (finding F-07, fixed at `a29e9c4`): the token
  page embeds a `<style>` block (`src/server.js:156`, built from the `TOKEN_PAGE_STYLE` constant)
  and its response CSP appends `'sha256-25mcFvthhpbyySli8AZv9w2j9AvqJriVKq/iCftwmB8='` to
  `style-src`. The page's only script is none — the form is plain HTML — and the hash cannot be
  reused for any other style because it matches only that constant. Live probe at `a29e9c4`: 401
  `/` carries the hash in CSP, `/` with a valid token and every other route keep the plain
  `style-src 'self'` policy.
- **Clickjacking:** `frame-ancestors 'none'` plus `X-Frame-Options: DENY`.
- **No state-changing requests.** Only `GET` and `HEAD` are allowed; other methods on known paths
  get `405` with `Allow: GET, HEAD`, and unknown paths get `404` (`src/server.js:694-739`). There are
  no POST forms, no API writes, no DELETE/PUT/PATCH, so there is nothing for a cross-site request to
  change. The only cookie mutation is the token exchange on a valid `?token=`, which requires
  knowing the secret; `SameSite=Strict` keeps the cookie off cross-site requests anyway.

### 3.3 Read-only guarantees

- **SQLite** (`src/collectors/sqlite.js`): every file is opened read-only. A missing or non-regular
  file is reported as `ok:false` without ever being created (`200-207`). The primary path uses
  `new DatabaseSync(file, { readOnly: true })` (`75-77`); a one-time probe checks that the runtime
  actually enforces that option (`38-64`). On a runtime that rejects or ignores it, the collector
  opens the file through a `file:` URI with `mode=ro` (`readOnlyUri`, `69-73`), so SQLite itself uses
  `SQLITE_OPEN_READONLY`, and sets `PRAGMA query_only = ON` as a second layer (`75-97`); if that URI
  cannot be opened the file is reported `ok:false`. When a cleanly closed WAL database sits in
  an unwritable directory (no non-empty `-wal`, no rollback journal) and the read-only open fails
  because SQLite cannot create the `-shm` wal-index, the collector retries once through a `file:`
  URI with `mode=ro&immutable=1` (`immutableUri`, `openImmutableForInspection`) and sets
  `PRAGMA query_only = ON`; this path creates no sidecars and never takes locks, and it is skipped
  for BUSY/LOCKED, corrupt and non-database errors. There is no read-write open as a fallback
  (`a1e9d33`). Only metadata is read — page size/count, freelist count, at most 60 table names from
  `sqlite_master` (`14`, `21-23`, `222-229`), column counts and `COUNT(*)` per table (`178-198`). Table
  names are always quoted as identifiers (embedded `"` is doubled, `108-110`, `179`, `183`, `191`); no
  row contents are fetched; the handle is closed in `finally` (`262-270`). Error text is capped at
  200 characters and has the full path replaced with the base name (`132-158`). Row counts are
  cached per table for 30 s and refreshed round-robin, at most 6 expired counts per database per
  `collect()` call, oldest first (`COUNT_TTL_MS = 30000`, `COUNT_REFRESH_PER_COLLECT = 6`; F-16
  fixed at `57c0b4b`). New tables are counted on first sight, dropped tables leave the cache, and
  a failed inspection clears the database's cache (`222`, `299`). Each `COUNT(*)` is still synchronous on the
  event loop, so the first tick after start (which counts every table) and any tick that
  refreshes up to 6 expired counts per database can still pause HTTP/SSE while a slow or locked
  database answers.
- **Logs** (`src/collectors/logs.js`, `src/parse/logline.js`, `src/ring.js`): files are opened `"r"`
  only (`logs.js:164`), from their current end (last 64 KB, at most 200 lines, partial first line
  dropped), and followed across rotation/truncation. Anything that is not a regular file at the
  moment of `stat` is refused (`not a regular file`, `logs.js:140-149`), so device nodes, directories
  and FIFOs configured by mistake are skipped instead of blocking; a path that vanishes and later
  reappears is re-read as a fresh file even if its inode number is recycled (`missed` flag,
  `458d226`). Each line's text goes through `truncateText` (4000 characters, no split surrogate
  pair) on every parse path, including the JSON and fallback branches; the ring holds at most 2000
  lines. Reads are bounded per poll: at most 1 MiB is read from a growing file in one sample
  (`maxReadBytes`, `logs.js:112`); a larger burst skips the middle of the delta, reads only the last
  64 KB tail and counts the skipped bytes (`157-163`). An unterminated line is capped at 64 KiB
  (`maxPendingBytes`, `114`, `90-105`, `195-221`): further bytes are discarded until its newline and
  counted as dropped. The dropped-byte count is kept in memory only and is not shown in the UI in
  0.1. At `5fcfdf8` a copytruncate guard was added: each source keeps the last 64 bytes ending at
  its read offset (`fingerprint`, `logs.js:105`, `129-131`); before a poll the same 64 bytes are
  read again (`169-173`) and a mismatch forces a fresh tail read, so a file truncated and regrown
  past the old offset between polls is no longer skipped. This adds at most 64 + 64 bytes of
  reading per file per poll and creates no new unbounded buffer; the 1 MiB read cap and 64 KiB
  pending cap (F-14/F-15) are unchanged. The log-line parser also accepts leading logfmt fields
  (`key=value`, quoted values may contain spaces; `src/parse/logline.js:407-451`) through a sticky
  regex whose quoted and unquoted branches are disjoint: 1 MB adversarial logfmt lines took
  10–71 ms, and every line's text is still cut to 4000 characters.
- **Server-side log line ingest (`c05f1e0`).** Every collector line is normalised before it reaches
  the ring, SSE batches or `/api/logs`: `text` is coerced to a string and cut to 4000 characters
  without leaving a lone high surrogate (`capLogText`, `src/server.js:135-140`), `sourceName` is
  coerced to a string, and any `level` outside `error | warn | info | debug | plain` becomes `plain`
  (`normalizeLogLine`, `144-149`; applied at `403`). This is defense in depth on top of the
  collectors' own limits (finding F-09, fixed at `c05f1e0`).
- **Processes, system and network** (`src/collectors/processes.js`, `src/collectors/system.js`,
  `src/collectors/network.js`, `src/parse/processes.js`, `src/parse/system.js`,
  `src/parse/sockets.js`): external commands are called through `execFileSync` with fixed argument
  arrays and no shell — `ps -eo … -r`, `ps -eo …` and `ps -o pid,ppid,user,rss,etime,args` (the
  fallback tiers added at `ede9836`), `tasklist /NH`, a constant PowerShell `-Command`, `df -kP`,
  `ss -H -tulpn`, `ss -H -tn state established`, `netstat -an` / `netstat -ano` — each with a
  timeout (1.5–2.5 s; 2 s for `ps`) and a bounded `maxBuffer` (1–4 MB), `stdio` stderr ignored,
  wrapped so any failure yields empty data (`processes.js:42-47`, `59`, `96-135`;
  `system.js:373-378`; `network.js:48-54`, `65-73`, `142-145`). `df` keeps its stdout when it exits non-zero for one
  unreadable mount (`f9e10ae`), still only for a real exit status without a signal; timeouts and
  spawn failures still fall back to `statfs`. Virtual, image-backed and empty placeholder mounts
  are filtered out of the disk list (`parse/system.js` `isStorageDisk`/`filterDisks`). `/proc/meminfo`,
  `/proc/net/dev` and `/sys/class/thermal/thermal_zone*/temp` are read from fixed paths derived from
  constants (injectable for tests); thermal zone names come from `readdir`, must match
  `^thermal_zone(\d+)$` and are sorted numerically. Binaries are resolved through the service's
  `PATH`; whoever can change that `PATH` can already run code as the service user (finding F-18,
  info, accepted).
- **Process and socket fallbacks (`ede9836`, `57aed29`, `6f94d92`).** On unix the collector tries
  `ps -eo pid,ppid,user,pcpu,pmem,rss,etime,args -r`, then the same columns without `-r`, then
  BusyBox's reduced `ps -o pid,ppid,user,rss,etime,args`; all three calls are fixed argument
  arrays with no shell, a 2 s timeout and the 4 MB cap, and a call that timed out is rethrown
  immediately instead of being retried, so a hung `ps` costs at most one timeout (`timedOut`,
  `processes.js:96-98`, `100-135`). `parsePsBasic` (`parse/processes.js:157-195`) fills
  `cpuPct: null`, derives `rssBytes` from KiB (non-negative, finite) and leaves `memPct` to the
  collector's `applyMemPct`, which clamps every percentage to 0..100. `isPsHeader`
  (`parse/processes.js:83-94`) recognises header rows by a fixed token set and resets the column
  edges for repeated headers (`6f94d92`); header-looking and wrapped lines never become separate
  rows. Timing probes on Node 26.13.1 with 4 MB single lines: single token 11 ms, digits+spaces
  231 ms, trailing spaces 16 ms, "PID " repeated 137 ms, user+tail 10–18 ms — linear and local
  stdout only (4 MB cap), never an HTTP parameter. Network `ss` output that is empty, or `netstat`
  output with zero TCP and zero UDP rows, is treated as unavailable and falls through to
  `/proc/net` (`network.js:224-284`); no new input surface or command. `parseDf` (`20a7aea`) now
  remembers a wrapped filesystem-name line and attaches it to the next indented continuation row
  with a capacity column, while orphan continuations, `df:` error lines and non-indented rows are
  skipped; wrapped rows pass the same numeric validation, values stay plain strings, and the input
  is local `df -kP` stdout (1 MB cap).
- **Network parsing specifics.** `ss -tulpn` runs without `-n`, so well-known ports arrive as
  service names (`*:ssh`, `[::]:https`) and are mapped back to numbers locally (`02f8a2e`); no HTTP
  or DNS lookup is made. A transient `/proc/net/dev` read failure keeps the previous rate baseline
  (`10438d8`). Interface family names mirror `os.networkInterfaces()` (`IPv4`/`IPv6`), socket family
  enum stays lowercase, port `0` sockets are dropped (`407edc7`), and all spellings of IPv4-mapped
  loopback (`::ffff:127.*`, expanded `0:0:0:0:0:ffff:127.*`) are classified as non-public
  (`parse/sockets.js:65-83`, `310-322`). Parsers clamp ports to 1..65535, coerce every field to
  string/number/null and never throw; collector failures yield empty arrays and null counts.
  Top remote peers are grouped by endpoint and state (`5ac4dd8`), so lingering `TIME_WAIT` rows do
  not inflate an `ESTABLISHED` peer's count and ties rank `ESTABLISHED` first.
- **Kernel socket-table fallback (finding F-28, fixed at `2fba603`).** When neither `ss` nor
  `netstat` is available (or both return nothing usable, `57aed29`) on Linux,
  `collectProcNetSockets` (`src/collectors/network.js:275-293`, `cc82303`) reads
  the four fixed paths `/proc/net/{tcp,tcp6,udp,udp6}` read-only through the collector's `readFile`,
  with no shell and no HTTP input, and passes them to `parseProcNetSockets`
  (`src/parse/sockets.js:641-802`). The decoder reverses the kernel's per-word byte order for IPv4
  and IPv6, compresses zero runs, accepts only `\d+:` data rows with hex `addr:port` tokens, drops
  invalid addresses and ports, maps TCP states from a fixed table, reports no process or PID (the
  tables carry none) and sends results through the same `sanitizeConnections` / `finalizePorts`
  path as `ss`/`netstat`. Timing probes (Node 26.13.1): 4 MB of socket rows 275 ms, 4 MB single
  adversarial lines 10–22 ms; linear, and the input is kernel-generated `/proc` output, not an HTTP
  parameter. F-28 was that `hexToIpv6` emits hex groups with no dotted-quad tail, so
  `::ffff:127.0.0.2` decodes as `::ffff:7f00:2` and `::ffff:127.1.2.3` as `::ffff:7f01:203`, while
  `isPublicAddr` (`src/parse/sockets.js:70-88`) only recognised dotted `::ffff:127.*` and the
  single hex spelling `7f00:1`, marking mapped loopback listeners in the rest of 127.0.0.0/8
  `public: true` (spurious `port-open` notice, display-only). `2fba603` changes the mapped branch
  to `/^7f[0-9a-f]{2}:[0-9a-f]{1,4}$/`, covering `::ffff:7f00:0` through `::ffff:7fff:ffff`.
  Probe at `7ae10fe`: `parseProcNetSockets` rows for `::ffff:127.0.0.1:53`, `::ffff:127.0.0.2:54`,
  `::ffff:127.0.0.53:55`, `::ffff:127.1.2.3:56` → `public: false`; `::ffff:8.8.8.8:57`, `:::443`
  and `::ffff:0:0:59` → `public: true` (the mapped wildcard `::ffff:0:0` is conservatively
  public); `isPublicAddr` returns false for `::ffff:127.255.255.255`, `::ffff:7fff:ffff`, `::1`
  and true for `::ffff:8000:0`, `::ffff:128.0.0.1`, `::ffff:8.8.8.8`. No other consumer relies on
  dotted-quad rendering for mapped addresses.
- **Windows process-list recovery (finding F-27, fixed at `af36533`).** `parseWindowsProcesses`
  (`src/parse/processes.js`) strips ANSI colour sequences and recovers an embedded JSON listing
  after stray banner text. `scanJsonValue` (`245-272`) now takes a shared `Map` and records the
  closing index of every opener it balances, or `-1` for every opener on its stack when brackets
  mismatch or the text ends; `extractEmbeddedJsonCandidates` (`284-315`) reuses those answers, so
  prose full of stray `[` is walked once and the earlier quadratic retry is gone. Probe at
  `7ae10fe` (Node 26.13.1, `parseWindowsProcesses`): `[a` × 10k/80k/500k chars → 4.0 / 22.9 /
  164.7 ms (previously 0.4 s / 8.4 s / 35+ s); 100 KB of `[a` followed by a valid listing → 9.7 ms
  and both rows parsed; 1 MB of `{`/`[` noise stays linear. The `Map` holds at most one entry per
  bracket opener, so memory is bounded by the 4 MB PowerShell stdout cap. The pre-existing
  truncation guard is unchanged: an unmatched `[` whose next non-space character is `[`, `{`, `"`,
  a digit or `-` ends the candidate search, so a listing placed directly after nested unmatched
  `[` is skipped (artificial input; the guard exists so half a listing is never reported). Input
  is local PowerShell stdout only, never an HTTP parameter.
- **Nothing else is writable through the page.** No endpoint accepts a file path, SQL statement,
  shell command, log level change or setting. Collector failures never crash the server: each
  component runs inside `try/catch` (`runComponent`, `src/server.js:337-344`), and a failing
  component keeps its previous data; errors are deduplicated, capped at 10 and cut to 240 characters
  (`recordError`, `src/server.js:224-230`; `MAX_ERRORS` at `19`).
- **No outbound requests.** The server makes no HTTP/DNS calls and loads no remote assets. `--open`
  launches the local browser with a loopback URL (or the supplied token if one is configured);
  nothing else leaves the machine.
- **Demo mode** never calls any collector, shell command or file reader; the same server and token
  rules apply.

### 3.4 Paths and local arguments

- `--logs`, `--db`, `--token`, `--host`, `--port`, `--interval` and `--history` are local operator
  arguments. They are trusted: the operator already has shell access to the machine and can read
  those files directly. No HTTP parameter ever reaches a filesystem path, a SQL query, a command
  line or a log file list.
- HTTP file serving is a fixed three-entry table of bundled assets (`/assets/app.css`,
  `/assets/app.js`, `/assets/icon.svg`, `/assets/nunito.woff2`) plus the HTML page held in memory (`src/server.js:583-587`,
  `708-714`). There is no static-file directory, no directory listing, and URL paths are never
  joined to the filesystem. `/assets/../package.json` is a 404 once authenticated (the URL parser
  normalises it before the table lookup).
- The 401 token form submits with `GET` to `/`, so the secret appears in the address bar for one
  request before the 303 strips it; history entries for the form submission may retain it.

### 3.5 SSE and resource bounds

- `GET /api/stream` sends the last 400 buffered log lines and the current snapshot, then one
  `snapshot` per tick and up to 400 log lines per tick. Payloads are single-line JSON built with
  `JSON.stringify`, so newlines and other characters in log text cannot break SSE framing
  (`sseWrite`, `src/server.js:533-539`). The log ring holds at most 2000 lines; history arrays are
  capped at `--history` (max 2000); component errors are deduped and capped at 10
  (`src/server.js:13-19`, `423-430`, `476-481`).
- **SSE client cap.** At most 24 concurrent streams (`MAX_SSE_CLIENTS`, `src/server.js:17`,
  `630-632`); the 25th and later answer `503` with `Retry-After: 5` and a JSON error. The count is
  checked and incremented synchronously, and entries are removed on request `close`/`error` and
  response `error` (`src/server.js:646-651`). Live probe: 27 simultaneous connects → 24 × `200`,
  3 × `503`.
- **HTTP server limits.** `server.maxConnections = 256`, `headersTimeout = 20 s`,
  `requestTimeout = 30 s` (`src/server.js:743-745`); `keepAliveTimeout` stays at Node's 5 s default
  and there is no idle-response `server.timeout`.
- Slow SSE clients are skipped once more than 4 MB is queued for them (`src/server.js:540-549`);
  the `: ping` heartbeat is written every 15 s to the capped set of clients (`src/server.js:773-783`).
- **Log reads are bounded per line, per poll and per partial line.** The ring holds 2000 lines, each
  line is trimmed to 4000 characters by the collectors and again at ingest (`src/server.js:135-149`,
  `403`), and at most 400 lines are broadcast per tick. Each poll reads at most 1 MiB of new bytes;
  a bigger burst skips its middle and keeps only the final 64 KB tail, and a line without a newline
  is capped at 64 KiB before extra bytes are dropped until the newline. What remains unbounded is
  frequency: a log that receives 1 MiB every interval is still read and parsed on every tick (the
  synchronous cost lands on the event loop), so keep watched logs rotated and size-capped.
- **Collector calls are synchronous.** `ps`, `ss`/`netstat`, `df`, SQLite `COUNT(*)`/schema
  queries and file reads run on the event loop; a locked, slow or very large database delays HTTP
  responses and SSE ticks for every viewer. Row-count caching (`F-16`, fixed at `57c0b4b`) bounds
  repeated counts to at most 6 expired tables per database per tick, but the first tick still
  counts every table and a slow `COUNT(*)` on a huge table still blocks the tick it runs in. The
  collectors' timeouts bound the worst case per tick only for the external commands.
- **Availability trade-off.** The SSE cap is global, so one authenticated client (or a local
  process in token-less mode) can hold all 24 slots and delay live updates for others; the same
  class of limit applies to `maxConnections`. Token holders are trusted not to do this, and hard
  denial-of-service resistance is a non-goal.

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
- hardened against a determined denial of service. Flooding the port, holding all 24 stream slots,
  opening many connections or feeding it pathological logs can slow or stop the watch;
- monitoring, alerting, history storage or tamper-evident logging: there is no persisted history
  beyond the in-memory ring, and nothing is sent anywhere when no one is watching.

## 5. Residual risks the operator accepts by running mothlight

1. **Read access equals full disclosure of the host's current activity.** Logs and process command
   lines routinely contain credentials. Treat the token like a root-equivalent password for
   visibility.
2. **Plain HTTP.** Token, cookie, log lines and process lists cross the network in clear unless
   wrapped in SSH or TLS. A LAN attacker on a remote bind can read the token from the wire. The
   `ml_token` cookie is `HttpOnly` and `SameSite=Strict` but carries `Secure` only when
   `--cookie-secure` or `MOTHLIGHT_COOKIE_SECURE=1` is set (F-05 fixed at `3f3bb79`): enable it on
   any deployment whose users reach mothlight over HTTPS, keep the backend on loopback, and
   terminate TLS at a proxy or tunnel when the network is not trusted. The cookie is also
   **host-scoped, not
   port-scoped** (finding F-26, info): any other web service on the same hostname in the same
   browser profile — for example another app on `127.0.0.1` or `localhost` at a different port —
   receives the `ml_token` cookie too. Keep the browser profile free of untrusted local services,
   or prefer sending `X-Mothlight-Token` / `Authorization: Bearer` from clients you control.
3. **Token handling.** For a remote bind without a supplied token, the banner prints the full URL
   including the startup-created token, so it lands in terminal scrollback, the systemd journal or
   `docker logs`; a supplied token is not echoed, but `--token` on the command line is visible in
   `ps` and `MOTHLIGHT_TOKEN` is visible to the same user's `/proc/<pid>/environ` (and to root).
   Cookie theft gives 30 days of access; changing the token requires a restart.
4. **Reverse proxies.** Any proxy that forwards to mothlight — especially to a loopback bind with no
   token — publishes the page under its own hostname. Proxy access logs record `?token=` unless
   query strings are redacted. Client-IP-based proxy rules do not apply inside mothlight; it sees
   every proxied request as coming from the proxy. In token-less loopback mode a proxy must forward
   a loopback `Host` header (or is refused with 403).
5. **Query-token exposure.** Before the 303, the token appears in the request line seen by any
   proxy, in the browser's address bar and potentially in history or a bookmark. `?token=` on
   non-page paths (for example `/api/snapshot?token=…`) also answers 303 and sets the cookie.
6. **`--open`** passes the URL, token included when one is configured, to the platform opener
   (`cmd /c start`, `open`, `xdg-open`), which may briefly expose it to other local observers or
   shell history.
7. **Demo mode** never touches real system state, but the same server and token rules apply to its
   port; anyone reaching it sees the simulated host.
8. **Operator-facing packaging notes.** `install.sh` gained an optional `SHA256=<64 hex>` pin that
   is verified before anything runs or is installed, validates `VERSION` to a plain tag/branch
   name, and restricts curl to HTTPS and TLS 1.2 (`3526e71`); without `SHA256` it still downloads
   the mutable `main` ref on trust in the GitHub URL (F-20, open, low). The container base image
   is pinned by digest — `FROM node:24-alpine@sha256:deb5d667…ba6f`, matching Docker Hub's
   `24-alpine` index digest on 2026-12-28 — and the `# syntax=` frontend directive was dropped
   (`d62c806`), closing the Dockerfile half of F-21. The CI half was closed at `0f9d029`: all five
   action references in `ci.yml` are pinned to full commit SHAs (`actions/checkout` at
   `fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09`, v5.1.0; `actions/setup-node` at
   `a0853c24544627f65ddf259abe73b1d18a591444`, v5.0.0), and `059bcc3` adds
   `persist-credentials: false` to every checkout step, so F-21 is fixed and only F-20 (installer)
   remains open in this section. The
   systemd unit reads an optional `EnvironmentFile=-/etc/mothlight/mothlight.env`
   (`packaging/mothlight.service:41`), which systemd parses as root before dropping to the
   `mothlight` user: keep that file root-owned with mode `0600`, because anyone who can edit it
   can set `MOTHLIGHT_TOKEN`/`MOTHLIGHT_HOST` (or `NODE_OPTIONS`) for the service. The container
   health check no longer passes `MOTHLIGHT_TOKEN` on `wget`'s argument list — it treats an
   unauthenticated `401` from `/api/healthz` as proof the listener is up (F-22, fixed at
   `3526e71`).

## 6. Security review: what was checked

Reviewed `docs/SPEC.md`, `src/cli.js`, `src/server.js`, `src/collectors/processes.js`,
`src/parse/processes.js`, `src/collectors/logs.js`, `src/parse/logline.js`, `src/ring.js`,
`src/collectors/sqlite.js`, `src/collectors/system.js`, `src/parse/system.js`,
`src/collectors/network.js`, `src/parse/sockets.js`, `src/insights.js`, `src/demo.js`,
`src/ui/index.html`, `src/ui/icon.svg`, `src/ui/app.js`, `src/ui/app.css`, `scripts/build.mjs`,
`package.json`, `docs/SPEC.md`, and the packaging files (`Dockerfile`, `docker-compose.yml`,
`.dockerignore`, `packaging/mothlight.service`, `scripts/install.sh`, `.github/workflows/ci.yml`,
`.gitignore`). Files that did not change since the previous review were re-checked by diff and
commit history; every file that changed since `011820a` was re-read in full or by complete diff.

Checked: XSS in server-rendered HTML and every dynamic UI path, open redirect on `?token=`, header
injection via `Host` or the redirect target, token comparison timing, cookie flags, CSRF and method
handling, path traversal, command injection in the process, system, network and log collectors,
ReDoS in the process, system, socket and log-line parsers (timed on adversarial 200 KB–4 MB inputs;
the socket parsers took 1.1–8.3 ms on 4 MB `ss`/`netstat` lines and 36 ms on `/proc/net/dev`),
SQL identifier quoting and read-only enforcement, log-line ingest limits, SSE and memory limits,
CSP and related headers, cache headers, clickjacking, external references in CSS/HTML, CLI value
handling, and the container, unit-file, installer and CI defaults.

Live probes across `0989a52`–`c05f1e0` covered: the redirect variants `/..//evil.example`,
`/%2e%2e//evil.example`, `///evil.example`, `/\evil.example`, `/%5cevil.example`,
`/api/healthz?token=…` (single-slash same-origin `Location` values, token removed), the cookie
string and its flags, the 401 page headers/escaping/inline style, wrong-token and missing-token
responses, all four token sources, `POST` → `405` with `Allow: GET, HEAD`, `POST` on an unknown path
→ `404`, 27 simultaneous SSE clients (24 × 200, 3 × 503 with `Retry-After: 5`), server limits
(`maxConnections` 256, `headersTimeout` 20000, `requestTimeout` 30000), the banner output for
startup-created versus supplied tokens, the `MOTHLIGHT_HOST="   "` fallback, Host allowlist probes
in token-less loopback mode (`127.0.0.1`, `localhost`, `foo.localhost`, `127.0.0.2`, `[::1]` → 200;
`evil.example`, `localhost.evil.example`, missing `Host` → 403; foreign `Host` with a valid token
→ normal response), an 8 MB log burst, 4 × 1 MB unterminated lines, socket-parser timing inputs,
and a `--demo` HTTP smoke pass (HTML/CSS/JS/SVG/API routes all carry CSP and `nosniff`; the served
HTML has no inline script, inline style or event-handler attribute and only one external URL, the
GitHub link with `rel="noopener noreferrer"`).

Concrete findings are recorded in the working notes (`security-findings.md`, kept outside the
public repository). Fixed and verified: F-01 (`3954433`), F-03 and F-04 (`b414f13`), F-06
(`3d3f1a0`), F-07 (`a29e9c4`), F-08 (`948bc2a`), F-09, F-11 and F-25 (`c05f1e0`), F-10
(`8a95fde`), F-14/F-15 (`0ce9be7`), F-17 (`a1e9d33`), F-19 (`594b2b8`), F-22 (`3526e71`), F-24
(`25fefe4`), F-23 (network collector landed at `90f58b9`), F-05 (opt-in `Secure` cookie,
`3f3bb79`), F-27 (memoised bracket scans, `af36533`) and F-28 (mapped 127/8 loopback,
`2fba603`). F-02 is fixed for the banner echo: a supplied token is
never echoed (`b414f13`); a startup-created token is still printed once as `/?token=…` for remote
binds without a token and lands in the journal/container logs, and `--token` on argv remains
supported — operational notes remain in §5.3. Partially addressed: F-20 (optional `SHA256` pin
and ref/transport hardening at `3526e71`; the default `main` download is still trusted without a
checksum unless `SHA256` is set). Still open: F-16 (synchronous
SQLite `COUNT(*)`), F-20 (remaining default-trust gap) and F-21 (floating container/action tags).
F-05, F-27 and F-28 were closed in the commits after `6b71f91` and verified in the thirteenth pass
below.
Informational and accepted:
F-12 (query token in proxy logs/history), F-13 (secrets shown verbatim), F-18 (`PATH`-resolved
binaries), F-26 (cookie is host-scoped, so other services on the same hostname receive it).

Live re-probe at `a29e9c4` (fresh clone, Node 26.13.1, in-process `--demo`): 401 `/` carries
`style-src 'self' 'sha256-25mcF…'` and the `<style>` block (no script); `/?token=wrong<script>`
returns 401 without reflecting the probe; the cookie string on 303 is still
`ml_token=…; Path=/; Max-Age=2592000; HttpOnly; SameSite=Strict` (no `Secure`); redirect probes
(`/..//evil.example`, `/%2e%2e//evil.example`, `///evil.example`, `/\evil.example`,
`/api/snapshot`, `/?token=…&view=logs`, `/%0d%0aX-Injected:%201`) all answer 303 with single-slash
same-origin `Location`, token stripped, no injected header; `POST /api/healthz` with token → 405
`Allow: GET, HEAD`, without token → 401; 27 concurrent `/api/stream` → 24 × 200 and 3 × 503 with
`Retry-After: 5`; `maxConnections` 256, `headersTimeout` 20000, `requestTimeout` 30000; Host
allowlist in token-less loopback mode gives 200 for `127.0.0.1`, `localhost`, `foo.localhost`,
`127.0.0.2`, `[::1]` and 403 for `evil.example`, `localhost.evil.example`, `localhost.`,
`127.0.0.1.evil.example` and HTTP/1.0 without a `Host`; supplied tokens are not echoed in the
banner, generated 24-character tokens are; blank `MOTHLIGHT_HOST` keeps `127.0.0.1` without a
token. `Cross-Origin-Resource-Policy`, `Cross-Origin-Opener-Policy` and
`X-Permitted-Cross-Domain-Policies` are still absent (F-10 open). Packaging re-read at `3526e71`:
installer `VERSION`/`SHA256` validation and checksum-before-run order are correct; `FROM
node:24-alpine` and `actions/checkout@v4` / `actions/setup-node@v4` are still floating (F-21
open); the Docker health check uses the unauthenticated 401 fallback (F-22 fixed).

Re-check at `f3f1756` (ninth pass): `src/server.js`, `src/cli.js`, `src/collectors/*`,
`src/ui/*`, `src/demo.js`, `Dockerfile`, `docker-compose.yml`, `packaging/mothlight.service`,
`scripts/install.sh` and `.github/workflows/ci.yml` are unchanged since `a29e9c4`/`3526e71`, so
F-05, F-10, F-16, F-20 (default `main` trust) and F-21 remain open, and F-07/F-22 remain fixed.
Code that changed since `a29e9c4` was re-read by complete diff: `src/parse/logline.js`
(`f3f1756`: `statusFieldLevel` maps 5xx → error, 4xx → warn, else info only for a numeric
100–599 `status*` field, explicit level keys still win, and boolean, non-numeric, out-of-range or
prototype-only values are ignored; a docker wrapper's non-JSON `log` body is flattened through
`parseLogLine`, and nested wrappers recurse only as deep as the line's JSON nesting allows),
`src/parse/processes.js` (`80a20a8`: `columnEdges` keeps wrapped numeric continuations as
arguments with a linear regex; `extractEmbeddedJson` tries `JSON.parse` on a slice only after a
strict parse fails) and `src/insights.js` (`fb77044`: null-entry filtering, non-numeric handling,
base-name database ids, trailing punctuation trimmed from errors — all outputs stay plain data).
No new sinks, regex backtracking, shell calls or I/O. Probe at `f3f1756` (Node 26.13.1): hostile
`<img onerror>`/`<script>` log text, process names, mount names, database names and error text
pass through as literal strings; status cases (200, 500, `"503"`, 418, 99, 600, `true`, `"20x"`)
behave as described; 18-deep docker wrappers (4.4 MB) parse in 67 ms; 1 MB adversarial log lines
complete in 0.6–15 ms; 1 MB stray-bracket PowerShell input takes 72 ms and 0.5 MB of braces
0.3 ms. In-process token-mode re-probe: 401 `/` carries the hash CSP with no script and no
reflection of `/?token=wrong<script>`; 303 sets
`ml_token=…; Path=/; Max-Age=2592000; HttpOnly; SameSite=Strict` (no `Secure`); 200 `/` has the
plain CSP plus all shared headers except CORP/COOP/X-Permitted-Cross-Domain-Policies; raw
redirect probes (`/..//evil.example`, `/%2e%2e//evil.example`, `///evil.example`, `/\evil.example`,
`/%5cevil.example`, `/api/snapshot`, `/%0d%0aX-Injected:%201`) all answer 303 with single-slash
same-origin `Location`, token stripped, no injected header; `POST /api/healthz` → 405/401; 27
concurrent `/api/stream` → 24 × 200 and 3 × 503 with `Retry-After: 5`; loopback `Host` guard →
200 for `127.0.0.1`/`localhost`, 403 for `evil.example`/`localhost.evil.example`.

Re-check at `8ff4de8` (tenth pass): reviewed the complete diff `f3f1756..8ff4de8`. `src/server.js`,
`src/collectors/*`, `src/parse/logline.js`, `src/parse/sockets.js`, `src/parse/system.js`,
`src/insights.js`, `src/ui/app.js`, `src/ui/app.css`, `Dockerfile`, `docker-compose.yml`,
`.dockerignore`, `packaging/mothlight.service` and `scripts/install.sh` are unchanged, so F-05
(cookie has no `Secure`), F-10 (no CORP/COOP/X-Permitted-Cross-Domain-Policies), F-16 (synchronous
SQLite `COUNT(*)`), F-20 (default `main` download still trusted without a checksum) and F-21
(floating `node:24-alpine` and actions `@v4`) remain open. Changed files re-read: `src/cli.js`
(`098c8ba`: `takeValue` takes a space-separated leading `-\d` token only for `--interval` and
`--history`, which still clamp — live: `--interval -5 --history -1` → 500 ms / 10 samples, and
`--logs --demo` still exits 2); `src/demo.js` (`53eec7e`: cumulative byte counters now add
`rate(t+1) * intervalMs / 1000`, simulation data only); `.github/workflows/ci.yml` (`46e3629`:
adds a ShellCheck step and, on pushes to `main` only, an installer end-to-end check into a temp
directory that compares the downloaded bundle with the repository copy and runs `--version`; no
repository secrets, workflow still `permissions: contents: read`, the installer still downloads the
mutable `main` ref in CI exactly as F-20 describes for operators); `src/ui/index.html` (`8ff4de8`:
adds `sr-only` label spans around the observation count and `enterkeyhint="search"` on the search
input — no script, style, handler or external reference added). `src/parse/processes.js`
(`f7e8cba`): `stripAnsi` (CSI and OSC sequences, both linear, 4 MB capped PowerShell output),
`firstCommandToken` keeps quoted paths with spaces for the display name (plain string), and
`extractEmbeddedJson` was rewritten to scan balanced JSON candidates; the new scanner has a
quadratic retry on repeated unmatched `[` (20 KB → 0.4 s, 160 KB → 35 s; F-27, open, low, local
Windows output only). Live probe at `8ff4de8` (in-process `--demo`, token `tok<&>"'123`): 401 `/`
carries the hashed style CSP with `X-Frame-Options: DENY` and CORP/COOP still absent; `303` for
`/..//evil.example?token=…` → `Location: /evil.example` with cookie
`ml_token=tok%3C%26%3E%22'123; Path=/; Max-Age=2592000; HttpOnly; SameSite=Strict` (no `Secure`);
`POST /api/healthz` with cookie → 405 `Allow: GET, HEAD`; foreign `Host: evil.example` → 401
without a token, 200 with a valid `X-Mothlight-Token`; `/api/logs?q=%3Cscript%3E` → 200; `200 /`
keeps the plain `style-src 'self'` CSP and `Cache-Control: no-cache`; 27 concurrent `/api/stream`
→ 24 × 200 and 3 × 503 with `Retry-After: 5`; loopback `Host` guard → 403 for `evil.example`. One commit landed while this pass was being pushed:
`cc82303` (network collector falls back to `/proc/net/{tcp,tcp6,udp,udp6}` when neither `ss` nor
`netstat` exists) — read at collector level only: fixed constant paths, read-only, no shell, no
HTTP input, same sanitising path as the other socket sources; the new `parseProcNetSockets` decoder
is queued for full review next shift and is not covered by the review status table below.

Re-check at `8a95fde` (eleventh pass): reviewed the complete diff `8ff4de8..8a95fde` and re-probed
live (Node 26.13.1, in-process `--demo`, token `tok<&>"'123`). `src/cli.js`,
`src/collectors/system.js`, `src/parse/system.js`, `src/collectors/sqlite.js`,
`src/collectors/processes.js`, `src/ui/app.js`, `src/demo.js`, `Dockerfile`, `docker-compose.yml`,
`.dockerignore`, `packaging/mothlight.service` and `scripts/install.sh` are unchanged, so F-05
(cookie has no `Secure`), F-16 (synchronous SQLite `COUNT(*)`), F-20 (default `main` download still
trusted without a checksum) and F-21 (floating image/action tags) stay open. Changed files re-read:
`src/parse/sockets.js` + `src/collectors/network.js` (`cc82303`: `/proc/net` fallback, linear
timing, one new low finding F-28 — IPv4-mapped loopback listeners other than 127.0.0.1 decoded
from the kernel tables are marked public; 4 MB of rows 275 ms, 4 MB adversarial lines 10–22 ms);
`src/collectors/logs.js` (`5fcfdf8`: 64-byte copytruncate fingerprint, bounded reads preserved);
`src/parse/logline.js` (`5fcfdf8`: leading logfmt timestamps through a linear sticky regex, 1 MB
adversarial inputs 10–71 ms); `src/parse/processes.js` (`6b17a8d`: greedy tasklist image names so
names with spaces/digits stay whole, local OS output only; F-27 unchanged); `src/insights.js`
(`32de8ca`, `26851fc`: plain-text label helpers, bracketed IPv6 addresses, still pure); `src/ui/`
(`55e258b`, `ff79c18`, `a3cbadf`: static scroll hint, layout CSS and static `content:` strings,
refreshed screenshots; `app.js` unchanged); `.github/workflows/ci.yml` (`8c83345`: actions moved
to `@v5`, still major-tag floating — F-21 remains open — and the installer check now pins the
byte comparison to `$GITHUB_SHA` while installing default `main` separately; no secrets,
`permissions: contents: read` unchanged). `8a95fde` fixes F-10: CORP/COOP/X-Permitted-Cross-Domain-Policies
added to `SECURITY_HEADERS` + SPEC §8 + tests. Live probe at `8a95fde`: 401 `/` → 401 with hashed
style CSP, CORP/COOP/X-Permitted present, `Cache-Control: no-store`, probe text not reflected; 200
`/` with cookie → plain CSP, the three headers present, `Cache-Control: no-cache`;
`/..//evil.example?token=…` → 303 `Location: /evil.example`, cookie
`ml_token=tok%3C%26%3E%22'123; Path=/; Max-Age=2592000; HttpOnly; SameSite=Strict` (still no
`Secure`); `POST /api/healthz` with cookie → 405 `Allow: GET, HEAD`; 27 concurrent `/api/stream`
→ 24 × 200 and 3 × 503 with `Retry-After: 5`; loopback no-token Host guard → 200 for `localhost`,
403 for `evil.example`. Build check OK (16 modules, bundle and `mothlight.js` in sync); F-28
fixtures confirmed with `parseProcNetSockets` (`::ffff:127.0.0.2` → `::ffff:7f00:2` and
`::ffff:127.0.0.53` → `::ffff:7f00:35` classified public; `::ffff:127.0.0.1`, `::1`, `::` handled
correctly). Commits landing during the push, re-read by diff after rebase: `4255f04`
(`src/parse/processes.js`: `extractEmbeddedJsonCandidates` returns every balanced JSON object and
`parseWindowsProcesses` takes the first with process rows; the unmatched-`[` path still advances by
one character and retries, re-measured on Node 26.13.1 with `parseWindowsProcesses('[a'.repeat(n/2))`
→ 20 KB 464 ms, 40 KB 2.8 s, 80 KB 9.65 s, so F-27 stays open, low, local Windows output only);
`26e724f` (`src/ui/app.js`: cleared keys move from the unbounded `seenIds` set to a 600-entry
`mutedIds` set, snapshots no longer force-scroll the Logs view, `aria-current` handled for the two
About links and static `title` text on the total pill; re-grep confirms zero HTML sinks, no
`innerHTML`/dynamic `href`/`src`/cookie access added); `03bc9a8` (demo screenshots only) and
`c93ad4c` (qa-api tests only). No new finding.

Re-check at `6b71f91` (twelfth pass): reviewed the complete diff `9a99dfe..6b71f91` and re-probed
live (Node 26.13.1, in-process `--demo` with a supplied token `tok<&>"'123`, then token-less
loopback). Changed source files re-read: `src/collectors/sqlite.js` (`3a4921d`: `TABLE_LIST_SQL`
now uses `name NOT GLOB 'sqlite_*'`; GLOB is case-sensitive and treats `_` and `%` literally, so
only the reserved internal prefix is filtered and user tables such as `SQLiteUsers`, `sqliteXlog`,
`sqlite3` or `sqliteZ` appear again; the query text is a constant, the table name list is still
capped at `LIMIT 60` / `MAX_TABLES`, and each name still passes through `quoteIdent` before
`PRAGMA table_info` and `SELECT COUNT(*)`; read-only opens and `shortError` are unchanged — no
finding, F-16 stays open) and `src/insights.js` (`8d64d41`: `load-high` evidence prints "not
reported" for a missing 5m/15m average via `finiteNum`; `port-open` skips ports that are not whole
numbers in 1..65535 and dedupes identical listener evidence lines with a `Set` — pure, plain
strings, no I/O, no HTML — no finding). `src/server.js`, `src/cli.js`, `src/ui/index.html`,
`src/ui/app.js` (still 1472 lines; re-grep finds zero HTML sinks, `eval`, `new Function`,
`postMessage`, `javascript:`, storage or cookie access; `src/ui/app.css` 3271 lines, only
`overscroll-behavior`/`scroll-behavior` matches for the external-load patterns), `Dockerfile`,
`docker-compose.yml`, `scripts/install.sh`, `packaging/mothlight.service` and
`.github/workflows/ci.yml` are unchanged since the eleventh pass. `node scripts/build.mjs --check`
OK (16 modules); `npm test` 380 tests, 376 pass, 4 skipped, 0 fail. Live probe at `6b71f91`: 401
`/?token=wrong<script>` → 401 with the hashed-style CSP (`style-src 'self'
'sha256-25mcFvthhpbyySli8AZv9w2j9AvqJriVKq/iCftwmB8='`), `script-src 'self'`, CORP/COOP/
X-Permitted-Cross-Domain-Policies present, `Cache-Control: no-store`, probe text not reflected, no
`<script>`; `/..//evil.example?token=…` and `/%2e%2e//evil.example?token=…` → 303 `Location:
/evil.example`; `///evil.example`, `/\evil.example` → 303 `Location: /`; `/%5cevil.example` →
`Location: /%5cevil.example`; `/api/healthz?token=…` → 303 `Location: /api/healthz`;
`/?token=…&view=logs` → 303 `Location: /?view=logs`; `/%0d%0aX-Injected:%201?token=…` → 303
with the CR/LF percent-encoded in `Location` and no injected header; every 303 cookie is
`ml_token=tok%3C%26%3E%22'123; Path=/; Max-Age=2592000; HttpOnly; SameSite=Strict` (still no
`Secure`, F-05 open); validating cookie with a foreign `Host: evil.example` → 200 `/` with the
plain `style-src 'self'` CSP, the three cross-origin headers and `Cache-Control: no-cache`;
`POST /api/healthz` with cookie → 405 `Allow: GET, HEAD`, without cookie → 401; 27 concurrent
`/api/stream` → 24 × 200 and 3 × 503 with `Retry-After: 5`; token-less loopback Host guard → 200
for `127.0.0.1`, `localhost`, `foo.localhost`, `127.0.0.2`, `[::1]` and 403 for `evil.example`,
`localhost.evil.example`, `127.0.0.1.evil.example`, `localhost.`. No new finding this pass.
Late commits landed while this pass was being pushed and were re-read by diff after a rebase:
`af36533` (`src/parse/processes.js`: bracket scans are memoised in a `Map`, so the Windows
process-list recovery is linear — probe on Node 26.13.1: 20 KB 4.8 ms, 80 KB 10.8 ms, 160 KB
25.8 ms, 400 KB 58.5 ms; finding F-27 is fixed, pending a full read of the new scanner next shift),
`2fba603` (`src/parse/sockets.js`: every IPv4-mapped 127/8 loopback form is treated as private —
`parseProcNetSockets` probe now returns `public: false` for `[::ffff:7f00:1]`, `[::ffff:7f00:2]`
and `[::ffff:7f00:35]`; finding F-28 is fixed, pending a full read next shift), `6f94d92`
(`src/parse/processes.js`: repeated `ps` header rows reset the column edges; local OS output only),
`50748a9` and `b398da2` (tests and screenshots only), and `fd86455` (`src/ui/app.js`: both About
shortcuts carry `aria-current`, and navigating to another view calls `window.scrollTo(0, 0)`; no
new HTML sink, script, storage or cookie access — no finding).

Re-check at `7ae10fe` (thirteenth pass): fresh clone, complete diff `6b71f91..7ae10fe` reviewed,
no app code modified by this role. Status: **F-05 fixed at `3f3bb79`** (`src/cli.js:48-49,108,124,
149,209-210`, `src/server.js:195,690`, SPEC §4/§8): the `ml_token` cookie always keeps `Path=/;
Max-Age=2592000; HttpOnly; SameSite=Strict` and gains `; Secure` only with `--cookie-secure` or
`MOTHLIGHT_COOKIE_SECURE` set to `1`/`true`/`yes`/`on` (case-insensitive, trimmed); `--cookie-secure=1`
is rejected like every boolean flag; default stays without `Secure` so plain-HTTP loopback and
SSH-tunnel use keeps working. Live probe at `7ae10fe` (Node 26.13.1, in-process `--demo`, token
`tok<&>"'123`): default 303 → `ml_token=tok%3C%26%3E%22'123; Path=/; Max-Age=2592000; HttpOnly;
SameSite=Strict`, `cookieSecure: true` → the same string plus `; Secure`; `parseArgs` env values
`1`/`true`/`YES`/` on ` → true, `0`/empty/`no` → false. Residual by design: it is opt-in, the cookie
is still the raw shared secret valid 30 days, and it remains host-scoped (F-26). **F-27 fixed at
`af36533`**: `scanJsonValue`/`extractEmbeddedJsonCandidates` (`src/parse/processes.js:245-315`)
share a `Map` of opener → closer or `-1`; probe at `7ae10fe`: `[a` × 10k/80k/500k chars → 4.0 /
22.9 / 164.7 ms, `[a` × 50k + valid listing → 9.7 ms with both rows parsed, `[[[[[[[[[[` + 100 KB
→ 0.7 ms; the guard that stops after an unmatched `[` followed by `[`, `{`, `"`, a digit or `-`
is unchanged and intentional. **F-28 fixed at `2fba603`**: `isPublicAddr` (`src/parse/sockets.js:82`)
treats `/^7f[0-9a-f]{2}:[0-9a-f]{1,4}$/` as loopback; probe at `7ae10fe`: `parseProcNetSockets`
gives `public: false` for `[::ffff:7f00:1]`, `[::ffff:7f00:2]`, `[::ffff:7f00:35]`,
`[::ffff:7f01:203]` and `[::1]`, `public: true` for `[::ffff:808:808]`, `[::]` and
`[::ffff:0:0]`; `isPublicAddr` matches expected values across 127/8 and boundaries. New code
reviewed with no finding: `ede9836` BusyBox `ps` fallback (fixed arrays, no shell, 2 s timeout,
no retry after timeout, `parsePsBasic` linear on 4 MB adversarial lines ≤ 231 ms, `memPct` derived
and clamped 0..100), `57aed29` network fallback on empty tool output (`ss`/`netstat` → `/proc/net`,
fixed paths, no shell), `6f94d92`/`af36533`/`ede9836` parser changes, `90b359c` (icon `role="img"`
+ `aria-labelledby` pointing at its own `<title>`, log empty-state `role="status"`/`aria-live`),
`fd86455`/`4ad938f`/`e222dac`/`9af3ddf` (aria-current, scroll reset, CSS layout only), `2b4214b`
(`setText` skips identical text, filter hint via `textContent`, constant `title` attributes),
`20a7aea` `parseDf` wrapped-name join, `6aa413c` demo error-rate tuning, tests/screenshots/docs.
UI re-grep at `7ae10fe`: `src/ui/app.js` has zero matches for `innerHTML`/`outerHTML`/
`insertAdjacentHTML`/`document.write`/`createContextualFragment`/`DOMParser`/`eval(`/`new Function`/
`srcdoc`/`postMessage`/`javascript:`/`localStorage`/`sessionStorage`/`document.cookie`/`window.open`;
`src/ui/app.css` only `overscroll-behavior`/`scroll-behavior` and static `content:` strings; the
served `index.html` has one deferred local script, no `<style>`, `style=` or `on*` handlers, and
its only external URL is the GitHub link with `rel="noopener noreferrer"`. `node scripts/build.mjs
--check` OK (16 modules). Still open: F-16, F-20 residual, F-21 (files unchanged). Next: verify
F-16/F-20/F-21 when they land; run the real-browser hostile-fixture pass; refresh docs if any
`src/server.js`, `src/cli.js`, packaging or UI sink changes.

Re-check addendum at `059bcc3` (fifteenth pass): four commits landed after the `c6e24fe` pass and
were reviewed by complete diff. **`0f9d029` closes F-21 completely**: all five action references
in `.github/workflows/ci.yml` are now full commit SHAs
(`actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09` # v5.1.0,
`actions/setup-node@a0853c24544627f65ddf259abe73b1d18a591444` # v5.0.0), together with the base
image digest at `d62c806`; **`059bcc3`** adds `persist-credentials: false` to every checkout step
(no job pushes or publishes, so the job token stays out of `.git/config`) and a comment on
refreshing the pins — no secrets, `permissions: contents: read` unchanged. **F-20**
(`scripts/install.sh` default `main` download trusted without `SHA256`) is the only open code or
packaging finding left. **`a964140`** (`src/parse/sockets.js:240-254`) lets `splitAddrPort`
accept an unbracketed IPv6 head carrying a `%zone` suffix before the port (`fe80::1%eth0:8080`)
through the anchored regex `/^[0-9a-fA-F:.]+(?:%[^%:\s]+)?$/`; `::` is still required in the
head, the tail must be numeric, `*` or a service name, and the regex is linear — no finding.
**`eb598b4`** (`src/collectors/processes.js:59-62,113-165`, `src/parse/processes.js:206-258`) adds
a last-resort `ps -o pid,ppid,user,args` tier for BusyBox builds without `rss`/`etime`
(`parsePsMinimal`: `PS_MIN_ROW` `/^\s*(\d+)\s+(\d+)\s+(\S+)(?:\s+(.*))?$/` anchored and linear,
rows use the shared PID/PPID column-edge check so wrapped numeric continuations stay in the
previous command, `cpuPct`/`memPct`/`elapsed` null and `rssBytes` 0, `memPct` is not derived from
a placeholder zero, top 15 kept in ps order) and stops the unix fallback chain on `ENOENT`
(`unrecoverable`, one spawn when `ps` is missing, timeouts still not retried); all tiers keep
fixed argument arrays through `execFileSync`, no shell, 2 s timeout, 4 MB cap — no finding. F-29
(info, display-only IPv6 classification nits: the compatible branch does not require
`groups[0..4] === 0`, so a contrived address such as `1:0:0:0:1:0:7f00:1` is reported non-public,
and the text fallback treats any unparseable string starting `::ffff:127.`/`::ffff:7fxx:` as
loopback) remains informational; no fix required for 0.1. `src/server.js`, `src/cli.js`,
`src/ui/app.js`, `src/ui/index.html`, `src/ui/app.css`, `src/collectors/sqlite.js`,
`src/collectors/system.js`, `src/insights.js`, `Dockerfile`, `scripts/install.sh` and
`packaging/mothlight.service` are unchanged since the commits reviewed above, so the live probe
and UI re-grep results there still apply. Not run this pass: `npm test` at `059bcc3` and the
optional real-browser hostile-fixture pass.

### Review status

| Area | Files | Status |
| --- | --- | --- |
| Core | `src/server.js`, `src/cli.js`, `scripts/build.mjs` | reviewed at `c05f1e0`. F-01 fixed (`3954433`); F-03 fixed (`b414f13`: loopback `Host` guard, live-probed with allowed/forbidden `Host` values and HTTP/1.0); F-04 fixed (`b414f13`: 24-stream cap with 503 + `Retry-After: 5`, `maxConnections` 256, 20 s/30 s timeouts; live 24 × 200 + 3 × 503); F-06 fixed (`3d3f1a0`: SHA-256 both sides then `timingSafeEqual`, no length early-return); F-08 fixed (`948bc2a`: blank `MOTHLIGHT_HOST` keeps `127.0.0.1`); F-09 fixed (`c05f1e0`: `normalizeLogLine`/`capLogText` clamp ingest text to 4000 chars and levels to the five allowed values); F-11 fixed (`c05f1e0`: cookie jar is `Object.create(null)`); F-24 fixed (`25fefe4`: `--help` example now uses `MOTHLIGHT_TOKEN=`, value flags reject option-looking values); F-25 fixed (`c05f1e0`: dead `isLoopbackBind` removed); F-02 banner echo fixed (supplied token never echoed; startup-created token printed once as `/?token=…`; `--token` argv remains an operator choice); F-07 fixed (`a29e9c4`: 401 `/` response only adds the sha256 hash of the constant inline style block to `style-src`; live probe at `a29e9c4` shows the hash on 401 `/` and plain `style-src 'self'` everywhere else). At `8a95fde` F-10 is fixed: `Cross-Origin-Resource-Policy: same-origin`, `Cross-Origin-Opener-Policy: same-origin` and `X-Permitted-Cross-Domain-Policies: none` were added to `SECURITY_HEADERS` (with SPEC §8 and tests); the live probe at `8a95fde` shows all three on the 401 `/` page and on 200 `/`, with the token exchange, `POST` → 405, 24 + 3 SSE and loopback `Host` guard still holding. Open: none in this row; F-16 is tracked in the SQLite row. At `3f3bb79` F-05 is fixed: `--cookie-secure` / `MOTHLIGHT_COOKIE_SECURE=1` appends `; Secure` to the `ml_token` cookie (`server.js:690`, `cli.js:124,209-210`); live probe at `7ae10fe` shows the cookie without `Secure` by default and with `; Secure` when enabled; env accepts `1`/`true`/`yes`/`on`; `--cookie-secure=1` is rejected. `src/server.js` gained one line at `195`, shifting later citations by one. At `c6e24fe` (`0a8a4d5`): unknown `/api/*` paths now answer 404 JSON for every method (`src/server.js:696-701,741`), real routes keep 405 + `Allow: GET, HEAD`; live probe: `POST /api/healthz` → 405, `DELETE /api/stream` → 405, `POST /api/nope` → 404 JSON, `POST /nope` → 404 text; auth and the Host guard still run first. Re-probed at `c6e24fe`: 401 `/` hash-CSP + CORP/COOP/X-Permitted, 303 cookie without `Secure`, redirect `/..//evil.example` → `/evil.example`, 27 streams → 24 × 200 + 3 × 503, token-less Host guard 200/200/403/403. |
| Processes | `src/collectors/processes.js`, `src/parse/processes.js` | reviewed at `3b22522` / `80a20a8` (collector unchanged through `f3f1756`); `ps`, `tasklist /NH` and the constant PowerShell command use fixed arg arrays, timeouts 1.5–2.5 s, 4 MB cap, stderr ignored; the tasklist row regex runs only on local OS output. `80a20a8`: `columnEdges` (`parse/processes.js:55-59`) compares the PID/PPID column widths of each candidate row with the listing and folds mismatched rows into the previous command as wrapped arguments (linear regex); `extractEmbeddedJson` (`162-173`) runs only after a strict `JSON.parse` fails, searches for the first bracket and the last matching closer (linear) and returns `undefined` on a failed parse; 1 MB stray-bracket input took 72 ms, 0.5 MB of braces 0.3 ms; no findings beyond `PATH`-resolved binaries (F-18, info). At `f7e8cba`: `stripAnsi` (CSI/OSC, linear), quoted first-token display names (plain string) and the rewritten `extractEmbeddedJson`; new finding F-27 (fixed at `af36533`, see §3.3). At `6f94d92`/`af36533`: repeated `ps` header rows reset the column edges and unmatched-bracket scans are memoised in a `Map`; probe at `7ae10fe`: `[a` × 10k/80k/500k chars → 4.0 / 22.9 / 164.7 ms, listing after `[a` noise 9.7 ms, linear; the truncation guard (unmatched `[` followed by `[`, `{`, `"`, digit or `-` ends the search) is unchanged. At `ede9836`: unix fallback tiers `ps -eo … -r`, `ps -eo …`, `ps -o pid,ppid,user,rss,etime,args` (`processes.js:42-47`, `96-135`) use fixed arg arrays, no shell, 2 s timeout, 4 MB cap, and a timed-out call is not retried; `parsePsBasic` (`parse/processes.js:157-195`) sets `cpuPct: null`, `memPct` is derived and clamped 0..100 by `applyMemPct`; 4 MB adversarial local lines ≤ 231 ms; no finding beyond `PATH`-resolved binaries (F-18, info). At `592df97`: `PS_ROW` also accepts `-` placeholders in the numeric columns, kept as their own rows with `cpuPct`/`memPct`/`elapsed` null and `rssBytes` 0 (`parse/processes.js:71,132-152`); regex still linear, local `ps` output only. At `36e1538`: the Windows PowerShell command is the constant prefix `try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch {}; ` followed by the unchanged pipeline (`collectors/processes.js:44-48`); fixed arg array, no shell, 2.5 s timeout, 4 MB cap. `sqlite`, `network`, `processes`, `server` and `cookie-secure` suites at `c6e24fe`: 177 pass, 1 skipped, 0 fail |
| Logs | `src/collectors/logs.js`, `src/parse/logline.js`, `src/ring.js` | reviewed at `458d226` / `f3f1756` (changed since `027a2df`: vhost-prefixed access lines, comma-fraction timestamps and corrupt `time` fallback in `logline.js`; `missed` flag re-reads files that vanish and reappear even at the same inode). F-14/F-15 fixed at `0ce9be7` (1 MiB per-poll read cap, 64 KB burst tail with dropped-byte count, 64 KiB unterminated-line cap). New regexes are linear and still run only on 4000-char-capped text where applicable; Unicode/parse branches never produce HTML. `f3f1756`: `statusFieldLevel` (`logline.js:97-108`) reads only fixed key names, accepts only a finite number or a 3-digit numeric string in 100–599 (booleans, other strings and out-of-range values are skipped) and maps 5xx → error, 4xx → warn, else info, with an explicit level field still taking precedence; a docker wrapper's non-JSON `log` body is flattened by calling `parseLogLine` on the captured text, and nested wrappers only recurse one inner object per JSON nesting level (18-deep, 4.4 MB in 67 ms; 1 MB adversarial lines 0.6–15 ms; ingest still caps lines at 4000 chars); at `5fcfdf8`: copytruncate guard compares a 64-byte fingerprint ending at the read offset before each poll (at most 128 bytes read per file per poll, a mismatch forces a fresh tail read; the 1 MiB read cap and 64 KiB pending cap are unchanged), and `parseLogfmt` (`logline.js:407-451`) reads leading logfmt fields with a sticky linear regex (1 MB adversarial inputs 10–71 ms); text is still capped at 4000 chars on every path — no new findings |
| SQLite | `src/collectors/sqlite.js` | reviewed at `a1e9d33` (unchanged since): F-17 fixed — fallback opens through a `file:` URI with `mode=ro` (`readOnlyUri`, `openForInspection`) plus `PRAGMA query_only`, never read-write, and fails closed as `ok:false`; no write-capable fallback remains. F-16 open: synchronous `COUNT(*)` (`191`, up to 60 tables at `222-229`) still runs on the event loop each tick and delays HTTP/SSE while a slow or locked database is counted. At `6b71f91` (`3a4921d`): the table filter is `name NOT GLOB 'sqlite_*'` (case-sensitive literal prefix) instead of `NOT LIKE 'sqlite_%'`, so user tables named `SQLiteUsers`/`sqlite3`/`sqliteZ` are listed again while `sqlite_sequence`/`sqlite_stat1` stay hidden; constant statement, names still from `sqlite_master`, still quoted with `quoteIdent`, still read-only — no new finding. At `57c0b4b` (reviewed at `c6e24fe`): **F-16 fixed** — row counts are cached per table for `COUNT_TTL_MS = 30000` and at most `COUNT_REFRESH_PER_COLLECT = 6` expired counts per database are recounted per `collect()` call, oldest first (`sqlite.js:23-24,248-281`); new tables count immediately, dropped tables and failed inspections leave/clear the cache (`222`, `257`, `299`); cache options are validated (finite `countTtlMs ≥ 0`, integer `countRefreshBudget ≥ 0`, otherwise defaults; `366-382`) and the cache is bounded by `MAX_TABLES` per configured file. Residual: the first tick and each new table still run a synchronous `COUNT(*)`, so up to 6 expired counts per database per tick can still block the event loop on a slow database; no SQL text or table-name source changed, still read-only and quoted |
| System | `src/collectors/system.js`, `src/parse/system.js` | reviewed at `bfc3731` / `407edc7` (unchanged since `bfc3731` except tests): `df -kP` via `execFileSync` with fixed args, 1.5 s timeout, 1 MB cap; stdout retained on a non-zero exit only when there is a numeric status and no signal; non-callable `execFn` falls back to `statfs`; thermal zones matched against `/^thermal_zone\d+$/` and sorted numerically; placeholder/read-only image mounts filtered out of the disk list; at `20a7aea` `parseDf` joins a wrapped filesystem name with its indented numeric continuation row (same numeric validation, orphan continuations and `df:` errors skipped, local 1 MB-capped output, plain strings) — no findings beyond the info note on `df` resolved via `PATH` (F-18). At `77785f4`: `dedupeDisks` collapses duplicate `df` rows with identical filesystem, sizes and percentage (`parse/system.js:235-257`), pure and linear, applied after `filterDisks` (`collectors/system.js:386-389`) — no finding |
| Network | `src/collectors/network.js`, `src/parse/sockets.js` | reviewed at `5ac4dd8` (`90f58b9` + `02f8a2e` + `10438d8` + `407edc7` + `5ac4dd8`): `ss`/`netstat` via `execFileSync` with fixed arg arrays, no shell, 1.5–2 s timeouts, 4 MB cap, stderr ignored, fixed `/proc/net/dev` path; `ss` service names mapped locally to port numbers, state-filtered established rows parsed, rate baseline kept across a failed `/proc/net/dev` read; interface family values mirror `os.networkInterfaces()`, port 0 dropped, expanded `::ffff:127.*` spellings treated as loopback; top remote peers grouped by endpoint and state (`5ac4dd8`); pure parsers clamp ports to 1..65535 and coerce fields to strings/null; timing probes at `011820a` on 4 MB adversarial `ss`/`netstat` lines were 1.1–8.3 ms and 36 ms on `/proc/net/dev`, with the later edits being small comparisons, grouping and regex checks; `cc82303` adds a Linux fallback when both `ss` and `netstat` fail: `collectProcNetSockets` (`network.js:275-293`) reads the fixed `/proc/net/{tcp,tcp6,udp,udp6}` paths read-only (no shell, no HTTP input) and `parseProcNetSockets` (`sockets.js:641-802`) decodes IPv4/IPv6 hex addresses, maps TCP/UDP states from fixed tables, drops malformed rows, reports null process/PID and feeds the same sanitising path (4 MB of rows 275 ms, 4 MB adversarial lines 10–22 ms, linear). F-28 (fixed at `2fba603`): `hexToIpv6` emits hex groups with no dotted-quad tail, so IPv4-mapped loopback addresses decode as `::ffff:7f00:x` (for example `::ffff:127.0.0.2` → `::ffff:7f00:2`, `::ffff:127.0.0.53` → `::ffff:7f00:35`), and `isPublicAddr` (`sockets.js:70-88`) previously only recognised `::ffff:127.*` dotted and the single hex spelling `7f00:1`, marking other mapped 127/8 listeners `public: true` (display-only false alarm). The mapped branch now tests `/^7f[0-9a-f]{2}:[0-9a-f]{1,4}$/` (`sockets.js:82`), covering `::ffff:7f00:0` through `::ffff:7fff:ffff`. Probe at `7ae10fe`: `parseProcNetSockets` gives `public: false` for `[::ffff:7f00:1]` / `[::ffff:7f00:2]` / `[::ffff:7f00:35]` / `[::ffff:7f01:203]` / `[::1]`, `public: true` for `[::ffff:808:808]` / `[::]` / `[::ffff:0:0]`; `isPublicAddr` is false across 127/8 and true for `::ffff:8000:0` / `::ffff:128.0.0.1`. At `57aed29` empty `ss` output is treated as a failure and `netstat` output with zero TCP and zero UDP rows falls through to `/proc/net` (`network.js:224-284`); fixed arg arrays, no shell, no HTTP input — no findings beyond F-18. At `833b61e`: `expandIpv6` (`sockets.js:64-108`) parses every IPv6 spelling to eight 16-bit groups in linear time, and `isWildcardAddr`/`isPublicAddr` (`111-152`) use it: all-zero spellings are wildcard/public, `::1` in any spelling is loopback, IPv4-mapped (`::ffff:a.b.c.d`, hex or dotted) and IPv4-compatible (`::a.b.c.d`) addresses follow the 127/8 rule, plain IPv4 `127.x.x.x` is loopback, unparseable text falls back to the previous mapped-loopback checks. Probe at `c6e24fe`: `::ffff:127.0.0.2`, `::ffff:7f00:35`, `::ffff:127.0.0.1`, `[::ffff:127.255.255.255]`, `::1`, `0:0:0:0:0:0:0:1`, `::127.0.0.53`, `::127.1.2.3`, `::0.0.0.1`, `::ffff:0:127.0.0.1`, `127.0.0.99` → not public; `::`, `::ffff:8.8.8.8`, `128.0.0.1`, `fe80::1%eth0`, `:::`, `1:2:3:4:5:6:7:8:9` → public; `expandIpv6` timing on up to 400 KB adversarial strings 0.03–1.8 ms, linear — no finding |
| Insights | `src/insights.js` | reviewed at `62b6cfb` / `fb77044`: pure, no I/O, bounded loops; titles, details and evidence built from process/database/table/mount/address strings stay plain strings and reach the DOM only through `textContent` and `data-*` values (never HTML). `fb77044` filters null/non-object entries from processes, databases, disks and ports, treats blank, boolean and non-finite numbers as missing rather than 0, derives `sqlite-error` ids from the basename when `name` is empty and trims trailing punctuation from database error text; hostile names/errors such as `<img onerror=1>` or `<script>` stay literal in the returned strings; `32de8ca`/`26851fc`: `cleanText`/`dbLabel`/`diskMount` helpers return trimmed plain strings or fallbacks (finite numbers stringified, symbols dropped), `addrPort` brackets bare IPv6 addresses without double-bracketing, unnamed processes read as "an unknown process" — still pure, no I/O, no HTML, no findings. At `6b71f91` (`8d64d41`): `load-high` evidence prints "not reported" for a missing 5m/15m average (`finiteNum`), `port-open` skips ports that are not whole numbers in 1..65535 and lists identical listener evidence lines once (`Set`) — pure string formatting, plain strings, no I/O, no HTML, no findings. At `c04b04e`: `fmtBytes` steps up to the next unit when rounding would print 1024 (`insights.js:81-99`) and `log-errors` only uses a string `topErrorSource` (`304`); `SEVERITY_ORDER`/`THRESHOLDS` are frozen — still pure, no I/O, no HTML, no finding |
| Demo | `src/demo.js` | reviewed at `1c93c9e` / `011820a` (unchanged since): no `require` calls, zero filesystem/process/socket/database/env access, seeded PRNG plus a base clock; no findings |
| UI shell | `src/ui/index.html`, `src/ui/icon.svg` | reviewed at `8d8c6a9` / `0185628`: one local stylesheet (`index.html:12`), one deferred local script (`13`), `meta name="referrer" content="no-referrer"` (`8`), inline SVG only (no `<script>` or external references in the icon), no `<style>`, `style=` attributes, `on*` handlers, `javascript:`/`data:` URLs, `<iframe>`/`<object>`/`<embed>` or external assets; only external URL is the navigational GitHub link with `rel="noopener noreferrer"` (`335`); later edits were ARIA roles, a scroll hint, icon sizing, and at `8ff4de8` `sr-only` label spans around the observation count plus `enterkeyhint="search"` on the search input (no script, style, handler or external reference added); `55e258b` adds one static `aria-hidden` scroll-hint paragraph with a CSS arrow (`index.html:236`), no script, style, handler or external reference; at `90b359c` the log empty-state paragraph gains `role="status" aria-live="polite" aria-atomic="true"` and `icon.svg` gains `role="img"`/`aria-labelledby` pointing at its own `<title>` (still no script or external reference), and `2b4214b`/`e222dac`/`9af3ddf` are CSS/ARIA text only — no finding |
| UI dynamic | `src/ui/app.js`, `src/ui/app.css` | `app.js` reviewed at `460c5ed` / `78f5512`: pause now snapshots the visible log buffer (`frozenBuf`), new-line counter is capped at 1500, About renders from the first snapshot; still all server strings via `textContent`/`createElement`, no `innerHTML`/`outerHTML`/`insertAdjacentHTML`/`document.write`/`createContextualFragment`/`DOMParser`, no `eval`/`new Function`, no dynamic `href`/`src`, `setAttribute` only `aria-*`/`aria-current`/`aria-pressed`/`aria-hidden`, `style.width` receives a computed percentage and About sets a zero margin, no `localStorage`/`sessionStorage`/`document.cookie`/`window.open`, `EventSource("/api/stream")` carries no token, `JSON.parse` in try/catch, routing reads `location.hash` only to pick a view — no findings. `app.css` reviewed at `a00a719` / `0185628` / `1674754` (now 3112 lines): only `@media` and `@keyframes` at-rules, no `url()`, `@import`, `@font-face`, `expression()`, `behavior:`, `javascript:` or external origin; `content:` values are static labels, arrows and a check mark (`"\2192"`, `"\2713"`) — no findings. `app.js` and `app.css` were unchanged at `a29e9c4` and through `f3f1756`; `f41d8ea` only refreshed the demo PNG captures under `docs/screenshots/`. At `8a95fde` `app.js` is still unchanged: the re-grep again shows zero matches for `innerHTML`/`outerHTML`/`insertAdjacentHTML`/`document.write`/`createContextualFragment`/`DOMParser`/`eval(`/`new Function`/`srcdoc`/`postMessage`/`javascript:`/`localStorage`/`sessionStorage`/`document.cookie`/`window.open`, with `setAttribute` only at lines 390/1155/1340 for `aria-*`; `app.css` at `ff79c18` adds only layout rules and static `content:` strings ("Buffered totals", empty strings) — no `url(`, `@import`, `@font-face`, `expression(`, `behavior:` or external origin. `build.mjs --check` passes at `8a95fde` (16 modules, bundle and `mothlight.js` in sync). At `7ae10fe` (now 1500 lines) the re-grep again finds zero matches for `innerHTML`/`outerHTML`/`insertAdjacentHTML`/`document.write`/`createContextualFragment`/`DOMParser`/`eval(`/`new Function`/`srcdoc`/`postMessage`/`javascript:`/`localStorage`/`sessionStorage`/`document.cookie`/`window.open`; `fd86455` sets `aria-current` on the About rail link and resets scroll on view change, `2b4214b` makes `setText` skip identical values, writes the filter hint ("Showing N of M …") through `textContent` and sets two constant `title` attributes, `90b359c` only touches ARIA in the shell; `app.css` (3400+ lines) still has only `overscroll-behavior`/`scroll-behavior` for the external-load patterns and static `content:` strings; `4ad938f`/`e222dac`/`9af3ddf` are layout CSS — no finding. At `73bea60` (reviewed at `c6e24fe`, 1510 lines): pause keeps the newest snapshot in `pendingSnapshot` and applies it once on resume, so every view stays frozen together (`app.js:33-35,411-417,1427-1432`); re-grep still finds zero `innerHTML`/`outerHTML`/`insertAdjacentHTML`/`document.write`/`createContextualFragment`/`DOMParser`/`eval(`/`new Function`/`srcdoc`/`postMessage`/`javascript:`/`localStorage`/`sessionStorage`/`document.cookie`/`window.open`, `setAttribute` only for `aria-pressed`/`aria-hidden`/`aria-current` (lines 399, 1196, 1388); `app.css` adds layout rules only (2 matches for load patterns: `overscroll-behavior`, `scroll-behavior`) — no finding. Cosmetic nit: the log hint says "Total includes debug and log lines." where the level name is `plain` (text only). |
| Packaging | `Dockerfile`, `docker-compose.yml`, `.dockerignore`, `packaging/mothlight.service`, `scripts/install.sh`, `.github/workflows/ci.yml`, `.gitignore` | reviewed at `7f236c4` / `594b2b8` / `35d978c` / `3526e71`: Docker runs as unprivileged `node`, binds `0.0.0.0` explicitly with the token from runtime env, copies only four files; compose publishes on `127.0.0.1`, requires `MOTHLIGHT_TOKEN`, runs `read_only`, `tmpfs /tmp`, `cap_drop: ALL`, `no-new-privileges`, quotes the token value and tells operators to `chmod 600 .env`; CI adds a check that compose refuses to resolve without `MOTHLIGHT_TOKEN` and `concurrency` cancellation; `.dockerignore` excludes `.env`, logs and SQLite files; `.gitignore` ignores `.env` and `.env.*` (F-19 fixed at `594b2b8`); systemd unit uses `NoNewPrivileges`, `ProtectSystem=strict`, `ProtectHome=read-only`, empty capability set, env-file guidance and no `--token` in `ExecStart`; CI has `permissions: contents: read`, uses placeholder tokens only, and its container smoke check accepts both banner URL spellings (`35d978c`). F-22 fixed at `3526e71`: the Docker health check no longer sends `${MOTHLIGHT_TOKEN}` to `wget`, it accepts an unauthenticated 401 from `/api/healthz` as proof the listener is up. F-20 partially addressed at `3526e71`: `VERSION` is validated to `[A-Za-z0-9._-]` with no `.`/`..`, curl is limited to `https` on redirects with TLS 1.2, and an optional `SHA256=<64 hex>` pin is checked after download and before the bundle is run, moved or chmod-ed; without `SHA256` the default still fetches mutable `main` on trust in the GitHub URL (open, low; `scripts/install.sh:35-36`, `61-84`, `143-180`). F-21 open: floating `node:24-alpine` tag at `Dockerfile:18`; GitHub Actions moved from `@v4` to `@v5` at `8c83345` and are still floating major tags (`ci.yml:19`, `22`, `78`, `81`, `141`). `46e3629` added a ShellCheck lint step and an installer end-to-end job on pushes to `main`; `8c83345` pins the byte-for-byte comparison run to `VERSION=$GITHUB_SHA` and separately installs and runs the documented default (`VERSION=main`) in a temp directory; no secrets are used and `permissions: contents: read` is unchanged. Packaging files were unchanged through `7ae10fe`. At `c6e24fe`: `d62c806` pins the base image to `node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f` (`Dockerfile:20`, verified against Docker Hub's `24-alpine` index digest on 2026-12-28) and drops the `# syntax=` frontend directive (no external frontend image fetch; no BuildKit-only syntax used); `actions/checkout@v5` / `actions/setup-node@v5` remain floating major tags (`ci.yml:19,22,78,81,141`; `d62c806` briefly moved to `@v4`, reverted by `1de8e65`), so F-21 is fixed for the Dockerfile and open for CI actions. `packaging/mothlight.service:41` adds `EnvironmentFile=-/etc/mothlight/mothlight.env` (optional; comment gives `install -d`, `printf`, `chown root:root`, `chmod 600` guidance; keys `MOTHLIGHT_TOKEN`, `MOTHLIGHT_HOST`, `MOTHLIGHT_PORT`, `MOTHLIGHT_COOKIE_SECURE`), `ExecStart` stays loopback-only with no token on argv — keep that env file root-owned `0600` (systemd reads it as root; an editor can set `NODE_OPTIONS` for the service). `scripts/install.sh` is unchanged since `3526e71`. At `0f9d029` all five action references in `ci.yml` are pinned to full commit SHAs (`actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09`, v5.1.0; `actions/setup-node@a0853c24544627f65ddf259abe73b1d18a591444`, v5.0.0) and `059bcc3` adds `persist-credentials: false` to every checkout step (no job pushes or publishes), closing the CI half of F-21 (F-21 fully fixed, with the base image digest at `d62c806`); `permissions: contents: read` and the placeholder tokens are unchanged. F-20 residual (default `main` without `SHA256`) remains the only open item |
