# Frequently asked questions

Short, honest answers. If something here turns out to be wrong, open an issue and it gets fixed.

### Is it safe to expose mothlight to the internet?

Not directly, no. By default it listens only on `127.0.0.1:4280`, so nothing outside the machine can reach it. If you bind another address (`--host 0.0.0.0`, for example), a token is required: your own with `--token` or `MOTHLIGHT_TOKEN`, or one mothlight creates and prints in the startup banner. The token is checked on every request, and a token you supply is never printed back. In the default token-less loopback mode, requests whose `Host` header is not a loopback name or this machine's hostname get a `403`, so a web page on the same machine cannot reach mothlight through a rebound DNS name.

What mothlight does **not** have is TLS. The page and the token travel as plain HTTP. So on any network you do not fully trust, do one of two things: keep the loopback bind and reach it through an SSH tunnel (`ssh -L 4280:127.0.0.1:4280 you@server`), or bind with a token and put a TLS reverse proxy in front of it (add `--cookie-secure` there so the cookie travels only over HTTPS). Both setups are written out in [USAGE.md](USAGE.md#remote-mode). And remember that anyone who gets in sees your logs, process names and database table names, so guard it like any other window into production.

### Does it write anything to my server?

No. mothlight reads and shows. It never writes to your log files, never writes to your databases (SQLite files are opened read-only: `{ readOnly: true }` where the runtime honours that option, and otherwise through a SQLite `mode=ro` URI with `PRAGMA query_only = ON` as a second layer — a read-write handle is never opened), never edits configuration, never restarts a process and never creates files of its own on disk. There is no cache directory, no state file and no config file. The one thing it stores is a cookie in your own browser (`ml_token`), and only when you use a token.

One SQLite detail worth knowing: when mothlight opens a WAL-mode database, SQLite itself may create or rebuild the `-wal` and `-shm` sidecar files next to it, if the directory is writable. That is how SQLite opens a WAL database read-only; the database file's contents are never changed. On a directory that cannot be written to, a cleanly closed WAL database (no pending `-wal` frames and no rollback journal) is read through `mode=ro&immutable=1`, which never creates or needs sidecars; one with pending sidecar data it cannot access is reported as unavailable rather than opened writable.

### Does it collect metrics history?

Only in memory, and only for the sparklines. Each tick mothlight appends CPU, memory and network rates to a small ring buffer — 150 samples by default, configurable with `--history` between 10 and 2000 — and draws the little charts on Pulse from it. When you stop mothlight, that is gone. Nothing is written down, so there is no history to browse from last week or last night. If you need retention and long-range graphs, use a tool built for that.

### Where do the observations come from?

They are computed on the machine itself from a fixed list of rules with explicit thresholds, in `src/insights.js`. The same snapshot always produces the same list, every time. Nothing is guessed, nothing is sent anywhere, and there is no external service or network call involved. Every rule, its numbers and what to do about it are documented in [INSIGHTS.md](INSIGHTS.md).

### Does it phone home or include telemetry?

No. mothlight makes no outbound network connections of any kind: no update checks, no usage statistics, no crash reports, no fonts or images fetched from anywhere. The page loads only its own bundled CSS, JS and icon, and ships a Content-Security-Policy that forbids everything else.

### Which platforms does it support?

Linux, macOS, Windows, and anything else that runs Node.js 22.5 or newer. Linux is the best-served: interface traffic comes from `/proc/net/dev`, listening sockets from `ss` (with `netstat -an` and then the kernel's `/proc/net` socket tables as fallbacks when `ss` is missing; the `/proc/net` fallback also fills in the owning process and PID from `/proc/<pid>/fd` for the processes your user can inspect), temperatures from `/sys/class/thermal`, and the usual `/var/log` files are followed when no `--logs` is given. macOS works with best-effort network details. On Windows, processes come from PowerShell (falling back to `tasklist` when PowerShell is unavailable or returns nothing usable), sockets and connections from `netstat -ano`, and there are no default log files, so you pass `--logs` yourself. On a minimal Linux system whose `ps` rejects the full column set, mothlight falls back to a plain `ps` listing and then to BusyBox's reduced columns, ordered by memory when CPU percentage is not available. Fields a platform cannot provide show as "—" — load average on Windows, for instance — rather than a misleading zero.

### Why Node.js 22.5 or newer?

For the built-in SQLite module, `node:sqlite`, which arrived in Node 22.5. It lets mothlight read SQLite files without a single npm dependency. Nothing else in the tool needs a recent feature; that is the line.

### Can one mothlight watch several servers?

No. One mothlight watches the machine it runs on, which keeps the model simple and the footprint small. If you have five servers, run one on each — over SSH that is five small commands — or put a TLS reverse proxy in front of each instance. There is no central aggregation and no plan to add one; that is what full monitoring platforms are for.

### How much memory and CPU does it use?

The footprint of a small Node.js process, and what it keeps is bounded on purpose. As a rough guide, `node mothlight.js --demo` settled at about 67 MB of working set after ten seconds on Node 26 (Windows), and a short `--json` run is smaller still. Expect tens of megabytes, not single digits, and expect the figure to move with your Node version and how much log traffic you have. The history ring holds at most `--history` samples of four series (150 by default). Process data is the top 15 processes. Log lines live in a bounded in-memory buffer. Sampling happens once per interval, every 2 seconds by default, and failed collectors keep their last good data instead of retrying harder. If you want the number for your own host, watch the mothlight process itself.

### Is it safe to run --demo in front of people?

Yes. `--demo` never touches the real system. It runs a simulated host named `kestrel-vps` with fictional logs, fictional processes, fictional sockets and two fictional SQLite files, all driven by a fixed seed. It is deterministic and looks realistic enough to show what the tool does — including a disk slowly filling, a public database port and occasional 502s. The screenshots in the README are real captures of `--demo`.

### Does it need root?

No. Running as an ordinary user is the intended way. It needs read access to the log files you point it at, and read access to the SQLite file and its directory (for the `-wal` and `-shm` siblings). Without root you will still see every listening port, but Linux may withhold the owning process name for sockets owned by other users, and `hidepid` setups may hide other users' processes. Those are operating-system limits, not secrets. Details are in [USAGE.md](USAGE.md#permissions).

### Which log files does it read by default?

On Linux and macOS, whichever of these exist: `/var/log/syslog`, `/var/log/messages`, `/var/log/auth.log`, `/var/log/nginx/error.log`, `/var/log/nginx/access.log`. On Windows, none. Pass `--logs` (comma-separated, or repeated, `--log` works too) to choose your own. Files are followed from their current end, starting with up to 200 lines from the last 64 KB, and following survives rotation and truncation.

### Can it show my Docker logs or JSON logs?

Yes, as long as they are files on disk you can pass to `--logs`. JSON lines with `time`, `ts`, `level`, `msg`, `message`, `log` or `severity` fields (among a few close variants) are parsed, and Docker's `-json.log` format is flattened to the message. A JSON access log without a level field but with a numeric HTTP status (`status`, `status_code`, `statusCode` and similar) is levelled by that status: 5xx counts as an error, 4xx as a warning. A docker-wrapped line that is not JSON itself is flattened and parsed like any other log line, so wrapped nginx records keep their timestamps and levels. Logfmt lines — leading `key=value` fields such as `ts=2026-12-28T04:12:03Z level=error msg="boom"` — are understood too: the timestamp comes from `time`, `ts`, `timestamp` or `@timestamp`, the level from `level`, `severity`, `lvl`, `levelName`, `log.level` or `priority`, and the line is shown as written. A logfmt line without a usable time field is treated like plain text. The Docker container itself is not required; mothlight just reads the file you give it.

### How does it decide whether a log line is an error or a warning?

Structured formats speak for themselves first: an explicit level field in a JSON or logfmt line, the level token in an nginx error line, the syslog priority, or the HTTP status in an access line (5xx is an error, 4xx a warning, anything else info). When none of those applies, the words in the line are the fallback. Error words are checked before warning words, then info, then debug: `error`, `fatal`, `panic`, `exception`, `traceback`, `refused`, `fail`, `failed`, `failing`, `failure`, `failures`, `critical`, `uncaught`, `unhandled`, `segfault`, `timeout` and a few close forms count as errors; `warn`, `warnings` and `deprecated` as warnings; `info` and `notice` as info; `debug`, `trace` and `verbose` as debug. Counts that report nothing wrong, such as `no errors`, `0 warnings` or `without exceptions`, are set aside so they do not raise a level. A line with none of these and no other rule is shown as plain. It is a reading aid, not a verdict: a plain line that happens to say `failed` somewhere will be marked as an error even if nothing is actually wrong. The complete list is under "What it reads" in [USAGE.md](USAGE.md#what-it-reads).

### What do the counts above the log list mean?

The pills show Errors, Warns, Info and Total for the whole buffer mothlight holds in memory for the page (the newest 2,000 lines from the files it follows), not just the rows your current filter lets through. Total also includes debug and plain lines, which have no pill of their own. While a level, source or text filter is active, the line beside the pills reads "Showing N of M buffered lines" so you can see how much is filtered out. These are counts of what is buffered right now, not lifetime totals for the files.

### How fresh are the SQLite row counts?

Each count is a real `SELECT COUNT(*)`, but it is cached for 30 seconds and expired counts are refreshed a few tables at a time (at most six per database per sample, oldest-first), so a big table does not make every two-second sample wait. In practice a row count can be up to about half a minute behind, a brand-new table is counted immediately, and a table that no longer exists drops out of the list. File sizes, WAL sizes and page counters are read fresh on every sample.

### Can it change or repair my database?

No, never. It reads SQLite headers and counts rows. It cannot checkpoint a WAL, run a query you choose, or modify a row. When an observation suggests something to do about a database, you do it yourself with your own tools, outside mothlight.

### How do I put it behind nginx or Caddy?

Keep mothlight on loopback with a token, add `--cookie-secure` (or `MOTHLIGHT_COOKIE_SECURE=1`) so the token cookie is only ever sent over HTTPS, and have the proxy forward to `127.0.0.1:4280`, with response buffering off so live updates arrive as they happen. Complete examples are in [USAGE.md](USAGE.md#reverse-proxy). Then open `https://your-host/?token=<secret>` once; the token is exchanged for a cookie and removed from the address bar.

### How do I uninstall it?

Stop it with Ctrl+C, then delete `mothlight.js`. That is everything. There is no uninstall script, no package to remove, no service left running, no config directory, no database and no files in your home directory. If you added a systemd unit or a container around it, remove those as you would any other — then delete the file. (If you enabled the browser cookie, clearing cookies for the host clears that too.)

### How do I install it, and how do I upgrade it?

Pick whichever fits. All three end with the same single file:

- **Download it.** Grab `mothlight.js` from the [latest release](https://github.com/k1yr5/mothlight/releases/latest) and copy it to the server, for example `scp mothlight.js you@server:/opt/mothlight/`.
- **Use the installer script.** `scripts/install.sh` downloads `mothlight.js` from the repository, checks that Node.js 22.5 or newer is present, and puts the file in place. `DEST=/opt/mothlight` installs for the shipped systemd unit, `VERSION=v0.1.0` picks a tag or branch (default `main`), and `SHA256=<64 hex digits>` makes the script refuse anything whose checksum does not match. Save the script and read it first; the steps are written out in [USAGE.md](USAGE.md#systemd).
- **Clone the repository.** `git clone https://github.com/k1yr5/mothlight.git`, then run `node mothlight.js` or `node scripts/build.mjs` from the checkout.

Upgrading is replacing that one file and restarting: download the new `mothlight.js` over the old one (or re-run the installer with a newer `VERSION`), then `sudo systemctl restart mothlight` if you run the unit, or stop and start the container if you use Docker. There is no package database, no lockfile and no migration. The release notes list the SHA-256 of the bundled file so you can check what you got.

### Why is it called mothlight?

A mothlight is a small lamp you hold up at night to see what is in front of you. That is all this is: something light, carried to where you need it, that shows you what is there and then goes out again.

### Is it a monitoring platform or a security scanner?

Neither. It is not an APM, it does not alert or notify, it keeps no long-term storage, and it does not audit what is listening. It is a viewer for the present moment on one machine. The README's "What it does not do" list is meant literally; if you need one of those things, pick a tool that focuses on it.
