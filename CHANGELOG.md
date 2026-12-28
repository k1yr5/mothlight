# Changelog

All notable changes to mothlight are recorded in this file. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [0.1.0] - 2026-12-28

The first release: one file, no dependencies, Node.js 22.5 or newer.

### Added

- **Single-file build.** `mothlight.js` at the repository root, bundled from small CommonJS modules under `src/` by `scripts/build.mjs`. `--check` rebuilds in memory and fails if the files on disk are stale; `--emit-only` writes just the page bundle.
- **Command line.** `--port`, `--host`, `--token`, `--demo`, `--logs` (alias `--log`, comma-separated and repeatable), `--db` (comma-separated and repeatable), `--interval`, `--history`, `--open` / `--no-open`, `--json`, `--version`, `--help`. Environment variables `MOTHLIGHT_PORT`, `MOTHLIGHT_HOST` and `MOTHLIGHT_TOKEN`. `--json` prints one snapshot and exits; `--port 0` picks a free port.
- **HTTP server.** The page and its three bundled assets, `/api/healthz`, `/api/snapshot`, `/api/insights`, `/api/logs` with `limit`, `level`, `source` and `q` filters, and `/api/stream`: Server-Sent Events that push each new snapshot and any new log lines. Security headers, including a Content-Security-Policy, on every response.
- **Token gate.** A non-loopback bind requires a token, and one is created and printed in the banner when you don't supply it. Accepted as `?token=` (exchanged for an HttpOnly, SameSite=Strict cookie), `X-Mothlight-Token`, `Authorization: Bearer`, or the cookie. A set token is enforced everywhere, including loopback.
- **System collector.** CPU usage overall and per core, memory and swap, load average, uptime, disks (via `df` on unix, `statfs` elsewhere) and temperatures where Linux exposes them.
- **Network collector.** Interfaces with addresses and receive/transmit rates, listening TCP and UDP sockets with process and pid and a public/loopback flag, a TCP connection summary and the top remote peers.
- **Process collector.** The top 15 processes by CPU: pid, parent, user, name, command, CPU %, memory %, resident memory and elapsed time. Uses `ps` on unix and PowerShell on Windows.
- **Log collector.** Follows files from their current end, survives rotation and truncation, and keeps a bounded ring buffer. Parses JSON lines, Docker `-json.log` files, nginx error and access lines, syslog priority and keyword levels.
- **SQLite collector.** Opens each `--db` file read-only, reports file, WAL and SHM sizes, page size and counts, free pages, and each table's row and column counts. Never creates a missing file; reports unreadable ones with the reason.
- **Insights.** Thirteen deterministic rules with plain-language details and evidence: `disk-high`, `mem-high`, `swap-high`, `load-high`, `cpu-high`, `port-open`, `log-errors`, `sqlite-wal`, `sqlite-big`, `sqlite-error`, `recent-boot`, `no-logs` and `all-clear`.
- **Demo mode.** `--demo` runs the simulated host `kestrel-vps` with three log sources and two SQLite databases. Used by tests and screenshots; never touches the real system.
- **The page.** Five views — Pulse, Logs, Network, Processes, Databases — plus About. Night-watch palette, sparklines, live updates over SSE, pause control, level/source/search filters, responsive layout from desktop down to 360 px wide, visible keyboard focus and reduced-motion support.
- **Documentation.** README, [WHY](docs/WHY.md), [USAGE](docs/USAGE.md), [INSIGHTS](docs/INSIGHTS.md), [FAQ](docs/FAQ.md), CONTRIBUTING, CODE_OF_CONDUCT, issue forms, a pull request template, and the engineering contract in [docs/SPEC.md](docs/SPEC.md).
- **Tests.** `node --test` suites for parsers, collectors, insights, the server, the build and end-to-end runs.

### Not included yet

- Dockerfile, systemd unit, installer script and continuous integration workflow. They are being prepared; [docs/USAGE.md](docs/USAGE.md#once-packaging-lands) shows the intended usage.
