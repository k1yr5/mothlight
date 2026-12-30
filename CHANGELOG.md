# Changelog

All notable changes to mothlight are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Changed

- **Soft dusk redesign.** The page moves from the ruled night-watch logbook to soft, borderless panels in dusk tones with pastel signals, rounded type and smooth sparklines. Pulse opens on a lamp that doubles as a status light: the moth circles while something wants a look, settles when all is calm, and the lamp dims when the connection drops. Navigation floats beside the page on desktop and above the bottom edge on phones. Log warnings are now amber instead of sharing the error colour.
- **Built-in typeface.** Nunito (SIL OFL 1.1) is bundled into `mothlight.js` and served from `/assets/nunito.woff2`; nothing is loaded from other sites.

## [0.1.1] — 2026-12-28

### Changed

- **README images and links on package registries.** Replaced relative image and documentation paths in `README.md` with absolute GitHub URLs so the hero artwork, screenshots and doc links render on GitHub Packages (`github.com/k1yr5/mothlight/pkgs/npm/mothlight`), `npmjs.org`, GHCR and Docker Hub.
- **Multi-registry publishing.** Extended `.github/workflows/publish.yml` to publish `@k1yr5/mothlight` to both GitHub Packages and `registry.npmjs.org` (`--access public --provenance`) and container images to both `ghcr.io` and Docker Hub, and normalized `package.json` (`publishConfig.access = "public"`, `bin.mothlight = "mothlight.js"`).

## [0.1.0] — 2026-12-28

The first release. One file, one page, read-only.

### Added

- **Single-file program.** `mothlight.js` at the repository root is the whole of mothlight: CLI, collectors, HTTP/SSE server and an inlined web page, built from `src/` by `node scripts/build.mjs`. No runtime dependencies; requires Node.js 22.5 or newer.
- **Command line.** `--port`, `--host`, `--token`, `--demo`, `--logs` (alias `--log`, repeatable, comma-separated), `--db`, `--interval`, `--history`, `--open`/`--no-open`, `--cookie-secure`, `--json`, `--version`, `--help`, plus the `MOTHLIGHT_PORT`, `MOTHLIGHT_HOST`, `MOTHLIGHT_TOKEN`, `MOTHLIGHT_COOKIE_SECURE` and `MOTHLIGHT_NO_OPEN` environment variables (and `CI`, which like `MOTHLIGHT_NO_OPEN` keeps the browser from opening). Startup banner lists the URL, mode, log files and database count.
- **Pulse view.** A one-line headline, CPU, memory, disk and network tiles with in-memory sparklines, the insight list, and a quick look at public ports, busiest processes and databases.
- **Logs view.** Follows log files from their current end after a short tail, survives rotation and truncation (including copytruncate-style truncation that regrows past the old position between polls), parses plain text, JSON lines (including access-style JSON levelled by its numeric HTTP status: 5xx error, 4xx warn, else info), leading logfmt `key=value` lines with a timestamp (level from `level`, `severity` and close variants), Docker JSON logs (with wrapped non-JSON lines flattened and parsed like any other line), nginx error and access logs and syslog priority prefixes into `error`, `warn`, `info`, `debug` and `plain` levels. The plain-text keyword fallback recognises plural and verb forms (`failures`, `fails`, `failing`, `exceptions`, `tracebacks`, `timeouts`, `segfaults`) while leaving negated counts such as `no errors` or `0 warnings` plain, and reads ISO timestamps wrapped in square brackets. Filter by level and source, search text, clear the view, watch running counts: the four pills are whole-buffer totals (total also includes debug and plain lines), and when a filter narrows the list the hint beside them says how many buffered lines are showing.
- **Network view.** Interfaces with addresses and live receive/transmit rates; listening TCP and UDP sockets with address, port, public/loopback flag and owning process; TCP/UDP connection counts and the busiest remote endpoints, grouped by address, port and connection state. Linux reads listeners from `ss` (falling back to `netstat -an`, and then to the kernel's `/proc/net` socket tables, where the owning process and PID are resolved from `/proc/<pid>/fd` and `/proc/<pid>/comm` for the processes the user can inspect); Windows uses `netstat -ano`.
- **Processes view.** Top 15 processes by CPU with pid, parent pid, user, command, CPU and memory percentages, resident memory and elapsed time. On minimal unix hosts mothlight falls back to `ps` without `-r` and then to BusyBox's reduced columns (ordered by resident memory, no CPU percentage); on Windows it falls back from PowerShell `Get-Process` to `tasklist /NH` the same way.
- **Databases view.** Read-only SQLite inspection: file size, WAL and shared-memory size, page size and count, free pages, table count, and up to 60 tables per database with column and row counts. Row counts are cached per table for 30 seconds and expired ones are refreshed round-robin (at most six per database per sample, oldest first, new tables counted immediately), so a large database never stalls every sample. Files are opened with `{ readOnly: true }`, falling back to a SQLite `mode=ro` URI with `PRAGMA query_only = ON`; when a cleanly closed WAL database sits in an unwritable directory or read-only mount (no pending `-wal` frames, no rollback journal) and the read-only open fails because SQLite cannot create the `-shm` wal-index, it is read through `mode=ro&immutable=1` instead. A read-write handle is never opened. Unreadable or missing files are reported, never created.
- **Insights.** Deterministic observations with published thresholds: `disk-high`, `mem-high`, `swap-high`, `load-high`, `cpu-high`, `port-open-<port>` (one per public port), `log-errors`, `sqlite-wal`, `sqlite-big`, `sqlite-error-<name>` (one per unreadable database, with a `-2`, `-3` … suffix if two share a file name), `recent-boot`, `no-logs` and `all-clear`. Sorted by severity, written in plain sentences, with evidence. Missing CPU or memory readings are written as "not reported", never as 0%. See [docs/INSIGHTS.md](docs/INSIGHTS.md).
- **HTTP API and live stream.** `GET /api/healthz`, `/api/snapshot`, `/api/insights`, `/api/logs` with `limit`, `level`, `source` and `q`, and `GET /api/stream` as server-sent events carrying snapshot and log events with a keep-alive ping.
- **Localhost by default, token gate for remote mode.** Binding beyond loopback requires a token; a random one is created and printed if none is supplied. Tokens are accepted as `?token=` (exchanged for an HttpOnly, SameSite=Strict cookie that gains `; Secure` when `--cookie-secure` or `MOTHLIGHT_COOKIE_SECURE=1` is set for TLS proxy deployments), `X-Mothlight-Token`, `Authorization: Bearer` or the cookie, and compared in constant time. Responses carry a strict Content-Security-Policy and the usual anti-sniffing, anti-framing and referrer headers.
- **Demo mode.** `--demo` runs a simulated host, `kestrel-vps`, with evolving CPU, memory, disk and traffic, three log sources, two SQLite databases and a handful of insights, without touching the real machine.
- **Night-watch design.** A calm dark palette, serif display numbers and monospace logs, a desktop sidebar layout, a compact rail on medium screens and a top bar with a bottom tab bar on phones; accessible landmarks, focus rings, reduced-motion support and text-labelled level chips.
- **Resilience.** Each collector runs inside its own error boundary; a failing component keeps its previous data, adds an entry to `errors`, and never takes the server down.
- **Tests.** `node --test` suites for parsers, collectors, the server, the bundle and end-to-end behaviour.
- **Packaging.** `Dockerfile` (Node 24 Alpine, unprivileged `node` user, only the single-file bundle), `docker-compose.yml` (read-only root filesystem, loopback-only published port, token required from the environment), `packaging/mothlight.service` (unprivileged `mothlight` user, loopback bind, hardened systemd sandbox, optional `/etc/mothlight/mothlight.env` for token, bind host, port and cookie-secure overrides) and `scripts/install.sh` (downloads the single file, optionally straight into `/opt/mothlight` for the unit, with an optional `SHA256=` pin it verifies before anything is run or installed; afterwards it prints the installed file's SHA-256 and, for an unpinned download, a ready-to-copy pinned command). A GitHub Actions workflow runs the build check, the test suite, installer syntax and ShellCheck checks, installer and container smoke tests and a check that Compose refuses to start without a token.
- **GitHub Packages.** [`.github/workflows/publish.yml`](.github/workflows/publish.yml) publishes each release from the same commit as its tag: the npm package `@k1yr5/mothlight` to GitHub Packages and the multi-arch (`linux/amd64`, `linux/arm64`) container image `ghcr.io/k1yr5/mothlight`, tagged `0.1.0`, `0.1`, `latest` and `sha-<short>`. The npm tarball carries `mothlight.js`, README, changelog and the README images; the image is the hardened Dockerfile build. Publishing runs on a published GitHub Release or by manual dispatch, and verifies the tag matches `package.json` before either package leaves the runner.
- **Documentation.** README, [Why mothlight](docs/WHY.md), [Usage](docs/USAGE.md), [Insights](docs/INSIGHTS.md), [FAQ](docs/FAQ.md), [Contributing](CONTRIBUTING.md), [Code of Conduct](CODE_OF_CONDUCT.md), [Security](docs/SECURITY.md), [Threat model](docs/THREAT-MODEL.md) and the engineering [spec](docs/SPEC.md).

### Known limits

- No TLS termination. Use an SSH tunnel or a reverse proxy in front of remote mode.
- No alerts, notifications or long-term storage; history is in memory only.
- No log redaction: anyone who can open the page sees log lines and process arguments as they are.

[0.1.1]: https://github.com/k1yr5/mothlight/releases/tag/v0.1.1
[0.1.0]: https://github.com/k1yr5/mothlight/releases/tag/v0.1.0
