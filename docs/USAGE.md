# Using mothlight

mothlight is one file and one command. This page covers every flag and environment variable, how to run it on a remote server without leaving the door open, what access it needs, and how to keep it running under systemd or Docker.

- [Quick start](#quick-start)
- [Command line](#command-line)
- [Environment variables](#environment-variables)
- [Examples](#examples)
- [What it reads](#what-it-reads)
- [Remote mode](#remote-mode)
- [SSH tunnel](#ssh-tunnel)
- [Reverse proxy](#reverse-proxy)
- [Permissions](#permissions)
- [systemd](#systemd)
- [Docker](#docker)
- [HTTP endpoints](#http-endpoints)
- [Exit codes](#exit-codes)

## Quick start

```bash
node mothlight.js --demo                  # simulated host, nothing real is touched
node mothlight.js                         # watch this machine, loopback only
node mothlight.js --logs /var/log/nginx/error.log --db /srv/app/data/shop.sqlite
```

The single file is `mothlight.js` at the repository root. Copy it anywhere on the target machine; it needs Node.js 22.5 or newer and nothing else. `node src/cli.js` accepts the same options when you are working from a checkout.

On start, mothlight prints a banner:

```
mothlight 0.1.0 — hold a light up to your server
  local     http://127.0.0.1:4280
  bind      127.0.0.1:4280
  mode      live
  logs      /var/log/nginx/error.log, /var/log/nginx/access.log
  databases 1 SQLite file
  security  loopback only (no token needed)
  read-only · sampled every 2000 ms · Ctrl+C to stop
```

If the port is taken, mothlight says so and exits; pick another with `--port`, or pass `--port 0` to let the system choose a free one (the banner prints the real port).

## Command line

Value flags accept both `--flag value` and `--flag=value`. Options on the command line override environment variables.

| Flag | Default | Meaning |
| --- | --- | --- |
| `--port <n>` | `4280` | HTTP port, `0`–`65535`. `0` picks a free port and prints the actual URL. |
| `--host <addr>` | `127.0.0.1` | Bind address. Anything other than a loopback address requires a token. |
| `--token <secret>` | none | Shared secret. When set it is enforced everywhere, including on loopback. If the bind address is not loopback and no token is given, one is created for you. |
| `--demo` | off | Run the simulated host `kestrel-vps` from `src/demo.js`. No real logs, processes, sockets or databases are read. |
| `--logs <paths>` | auto | Comma-separated log files to follow. Repeatable (`--logs a.log --logs b.log`). Alias: `--log`. |
| `--db <paths>` | none | Comma-separated SQLite files to inspect read-only. Repeatable (`--db a.sqlite --db b.sqlite`). |
| `--interval <ms>` | `2000` | Sampling interval in milliseconds, clamped to `500`–`60000`. |
| `--history <n>` | `150` | Number of samples kept in memory for the sparklines, clamped to `10`–`2000`. |
| `--open` / `--no-open` | auto | Open the browser on start. Auto opens only in an interactive terminal, and never when `CI` or `MOTHLIGHT_NO_OPEN` is set. An explicit `--open` opens the browser regardless. |
| `--cookie-secure` | off | Add `; Secure` to the `ml_token` cookie, so the browser sends it only over HTTPS. Off by default because plain-HTTP loopback and SSH tunnels need the cookie to work without TLS; turn it on when mothlight sits behind a TLS reverse proxy. |
| `--json` | off | Collect one snapshot, print it as JSON to stdout and exit. No server, no browser. |
| `--version`, `-v` | | Print `mothlight <version>` and exit. |
| `--help`, `-h` | | Print the help text (all flags, examples, security note) and exit. |

Notes:

- `--interval` and `--history` clamp out-of-range numbers (for example `--interval 100` becomes `500`). A value that is not a whole number is an error.
- Duplicate paths in `--logs` and `--db` are ignored.
- An unknown flag, an unexpected positional argument, or a missing value prints an error and a short usage line to stderr, and exits with code `2`.
- `--demo` ignores `--logs` and `--db`; the simulated host always has its own three log sources and two SQLite files.

## Environment variables

| Variable | Used for | Notes |
| --- | --- | --- |
| `MOTHLIGHT_PORT` | Same as `--port` | Must be a whole number `0`–`65535`; anything else is a usage error (exit `2`). Overridden by `--port`. |
| `MOTHLIGHT_HOST` | Same as `--host` | Overridden by `--host`. |
| `MOTHLIGHT_TOKEN` | Same as `--token` | Overridden by `--token`. Prefer this over the flag on shared machines, where command lines are visible in `ps`. When the bind address is not loopback and no token is set here or on the command line, a random token is created. |
| `MOTHLIGHT_COOKIE_SECURE` | Same as `--cookie-secure` | `1`, `true`, `yes` or `on` (any case) turns it on; any other value leaves it off. Handy in a systemd `EnvironmentFile` or Compose `.env`. |
| `MOTHLIGHT_NO_OPEN` | Browser auto-open | Any non-empty value stops the browser from opening when `--open` / `--no-open` are not given. |
| `CI` | Browser auto-open | Any non-empty value stops the browser from opening. |

## Examples

```bash
# Look around with the simulated host
node mothlight.js --demo --no-open

# Follow two nginx logs and one application log, watching a SQLite database
node mothlight.js \
  --logs /var/log/nginx/error.log,/var/log/nginx/access.log,/srv/app/app.log \
  --db /srv/app/data/shop.sqlite

# Repeatable flags work the same way
node mothlight.js --log /var/log/syslog --log /var/log/auth.log --db /srv/app/data/shop.sqlite --db /srv/app/data/sessions.sqlite

# Sample every second and keep about ten minutes of sparklines
node mothlight.js --interval 1000 --history 600

# Pick a free port, don't open a browser
node mothlight.js --port 0 --no-open

# One snapshot as JSON for a script or a cron job
node mothlight.js --json --logs /var/log/nginx/error.log | jq '.insights'

# Demo snapshot, no server involved
node mothlight.js --demo --json | jq '.system.mem'

# Check the version or the options
node mothlight.js --version
node mothlight.js --help
```

`--json` prints the same snapshot object the page receives on every tick (see [HTTP endpoints](#http-endpoints)), with `insights` already evaluated. It is a good fit for `jq`, a cron mail, or a quick check from a script.

## What it reads

**Logs.** On Linux and macOS, when `--logs` is not given, mothlight follows whichever of these files exist: `/var/log/syslog`, `/var/log/messages`, `/var/log/auth.log`, `/var/log/nginx/error.log`, `/var/log/nginx/access.log`. On Windows there are no default log files; pass `--logs`. Each file is followed from its current end: the initial read is the last 64 KB, up to 200 lines. Following survives rotation and truncation, including copytruncate-style truncation where the file regrows quickly past its old position. Lines are parsed for timestamps and levels — plain text, JSON lines, leading `key=value` (logfmt) fields, Docker `-json.log` files, nginx error and access lines, syslog priority, and a plain keyword fallback — and kept in a bounded in-memory buffer sent to the browser. A logfmt line (one that starts with fields such as `ts=... level=...`) takes its timestamp from `time`, `ts`, `timestamp` or `@timestamp` and its level from `level`, `severity`, `lvl`, `levelName`, `log.level` or `priority`, then falls back to keyword detection; a logfmt line with no usable time field is treated like plain text. A JSON line without an explicit level but with a numeric HTTP status field (`status`, `status_code`, `statusCode`, `response_status`, `responseStatus`, `http_status`, `httpStatus`) takes its level from the status: 5xx is `error`, 4xx is `warn`, anything else is `info`. A line wrapped by Docker's JSON log format that is not itself JSON (an nginx access line, for example) is flattened and then parsed like any other log line. When no structured level and no nginx, access or syslog rule applies, the words in a line decide: error is checked first, then warning, info and debug. Error words include `err`, `errors`, `fatal`, `panic`, `exception`, `traceback`, `stack trace`, `refused`, `fail` and its forms `fails`, `failed`, `failing`, `failure` and `failures`, plus `critical`, `crit`, `emerg`, `uncaught`, `unhandled`, `segfault`, `econnrefused`, `econnreset`, `timeout` and `timed out`. Warnings cover `warn`, `warning`, `warnings` and `deprecated`; info covers `info` and `notice`; debug covers `debug`, `trace` and `verbose`, with plurals where they make sense. Counts that report nothing wrong — `no errors`, `zero warnings`, `0 failures`, `without exceptions` and similar — are set aside before the words are checked. A leading ISO timestamp is also read when it sits inside square brackets. The server keeps the newest 2,000 lines in memory for the page and the API; the count pills are totals over that buffer, and while a level, source or text filter is active the hint beside them reads `Showing N of M buffered lines`.

**Databases.** Only files you list with `--db` are inspected. Each is opened read-only, and mothlight never creates a file that does not exist. It reads the page size, page count and free-page count, lists the application tables (internal tables whose names start with `sqlite_` are skipped; up to 60 tables, in name order), and for each listed table reads the column count and, from `SELECT COUNT(*)`, the row count. Row counts are cached rather than recounted on every sample: a table is counted at most once every 30 seconds, and once a count is older than that at most six expired counts per database are redone in one sample, oldest first. A table seen for the first time is counted straight away. On a database with 60 tables a full pass therefore spreads over about ten samples (roughly 20 seconds at the default interval), so the number shown can be that old and a newly written row may take a moment to appear. The connection is closed straight away. A file that is missing, locked or unreadable is shown with `ok: false` and a short reason (the error text is capped and has directory paths reduced to the file name), and the rest keep working.

**Processes.** On Linux and macOS, mothlight asks `ps` for the top 15 processes by CPU with pid, parent pid, user, command, CPU and memory percentages, resident memory and elapsed time. If `ps` rejects the `-r` sort flag, the same columns are read without it; if it still fails, or the system has BusyBox's `ps`, a reduced column set is read instead. Those rows carry no CPU percentage and are ordered by resident memory, so you still get a useful list on minimal hosts. On Windows the PowerShell query is tried first, then `tasklist /NH` as a memory-ordered fallback.

**Everything else.** CPU, memory, swap, load, uptime, disks and temperatures; interfaces with receive/transmit rates; listening sockets and TCP connections. A collector that fails on your platform keeps its previous data and reports the error in the snapshot's `errors` list instead of crashing the server. Fields a platform cannot provide are `null` and are shown as "—".

## Remote mode

mothlight sends the page over plain HTTP and has no TLS of its own. That is fine, because by default it only listens on `127.0.0.1` and nothing outside the machine can reach it. There are two ways to look from somewhere else: keep the loopback bind and carry it over SSH, or bind a reachable address with a token and put TLS in front of it.

Binding to any non-loopback address turns on the token requirement. If you don't pass one, mothlight creates a random token and prints the full URL, token included, in the banner:

```bash
node mothlight.js --host 0.0.0.0
# local     http://127.0.0.1:4280/?token=...   (shown with the token it created)
```

The banner shows the loopback form of the URL; replace `127.0.0.1` with the server's address or tunnel port when you open it from another machine. To choose your own token, use a long random value without shell-special characters, and keep it in a variable so you still know it after the banner has scrolled by:

```bash
TOKEN="$(openssl rand -hex 16)"
node mothlight.js --host 0.0.0.0 --token "$TOKEN"
# then open http://<server>:4280/?token=$TOKEN once
```

Or keep it out of the process list with `MOTHLIGHT_TOKEN`, exported in the shell or set in an environment file. When a token is set, it is required even on loopback. A token you supply yourself is never echoed: the banner shows the plain URL and a reminder that a token is required. Only a token mothlight created for you is printed, once, so you can open the page.

How the token is accepted, once, when you open the page:

- Open `http://host:4280/?token=<secret>`. mothlight sets an HttpOnly, SameSite=Strict cookie named `ml_token` for 30 days and redirects to the same URL without the token. The cookie carries the `Secure` attribute only when `--cookie-secure` (or `MOTHLIGHT_COOKIE_SECURE=1`) is set, so leave it off for plain-HTTP tunnels and turn it on behind a TLS reverse proxy.
- For scripts, send `X-Mothlight-Token: <secret>` or `Authorization: Bearer <secret>` on API requests.
- Requests without a valid token get `401` (a JSON error for `/api/*`, a small page with a token form for `/`). Your browser will already have the cookie after the first visit.

Anyone who can open the page sees log lines, process names and database table names, so treat the token like a password to your logs. Also remember:

- No TLS is built in. Do not leave `--host 0.0.0.0` on an untrusted network without a TLS reverse proxy or a firewall in front of it.
- There is no CORS support: the page must be served from the same origin that serves the API.
- In token-less loopback mode (the default), requests whose `Host` header names anything other than `localhost`, a `*.localhost` name, a `127.x.x.x` address, `[::1]`, the bound address or this machine's hostname are refused with `403`. That closes the DNS-rebinding door on a browser running on the same machine. Once a token is configured, the token is the gate and this check does not apply.

## SSH tunnel

The simplest safe setup, and the one we recommend. On the server, leave the default loopback bind:

```bash
node mothlight.js --no-open --logs /var/log/nginx/error.log --db /srv/app/data/shop.sqlite
```

On your own machine:

```bash
ssh -N -L 4280:127.0.0.1:4280 you@server
```

Then open <http://127.0.0.1:4280> in your browser. Everything travels inside SSH; there is nothing new to expose, no certificate to manage and no token to remember. If port 4280 is busy locally, use another local port: `-L 9000:127.0.0.1:4280`, then open <http://127.0.0.1:9000>. If you run mothlight on a different remote port with `--port`, use it on the right-hand side of the tunnel.

## Reverse proxy

If you want a stable address such as `https://watch.example.com` with a real certificate, keep mothlight on loopback with a token and let a reverse proxy terminate TLS. Because the page and the API are same-origin, the proxy just forwards everything to `127.0.0.1:4280`. The one thing to get right is response buffering: the page uses Server-Sent Events, so the proxy must pass events through as they arrive. mothlight sends `X-Accel-Buffering: no` to help with that.

Run mothlight:

```bash
TOKEN="$(openssl rand -hex 16)"
MOTHLIGHT_TOKEN="$TOKEN" node mothlight.js --no-open --host 127.0.0.1 --port 4280 --cookie-secure
```

`--cookie-secure` adds `; Secure` to the `ml_token` cookie so the browser never sends it over plain HTTP; it is optional, but it is the right choice when the address users see is HTTPS. (`MOTHLIGHT_COOKIE_SECURE=1` does the same if you keep settings in an environment file.)

Replace `watch.example.com` in the snippets below with your own name, then open `https://watch.example.com/?token=$TOKEN` once.

nginx:

```nginx
server {
    listen 443 ssl;
    server_name watch.example.com;

    ssl_certificate     /etc/letsencrypt/live/watch.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/watch.example.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:4280;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_buffering off;
        proxy_read_timeout 1h;
    }
}
```

Caddy takes care of the certificate and streams responses without extra configuration:

```caddyfile
watch.example.com {
    reverse_proxy 127.0.0.1:4280
}
```

Open `https://watch.example.com/?token=<your token>` once. The token is exchanged for the cookie, the address bar is cleaned, and from then on the address alone is enough. Keep the token out of access logs where you can: some proxies log query strings by default.

Whichever route you choose, put the proxy in front of mothlight rather than beside it, and don't expose the mothlight port directly as well.

## Permissions

mothlight needs no special privileges and never needs root to run.

- **Logs:** read access to each file you pass with `--logs` (or to the default ones it picks up). On Debian and Ubuntu, `/var/log/nginx` is often readable only by `www-data` and group `adm`; either run mothlight as a user in the right group, add a small group-readable ACL, or run `--logs` against files you can read.
- **Databases:** read access to the SQLite file and to its directory, so the sibling `-wal` and `-shm` files can be read when the database is in WAL mode. No write permission is needed. On Node.js 22.5 and newer the file is opened with `{ readOnly: true }` where the runtime honours that option; if a runtime rejects or ignores it, mothlight opens the file through a SQLite `mode=ro` URI and sets `PRAGMA query_only = ON` as a second layer. A read-write handle is never opened; if the file is missing, locked or unreadable, or the read-only open fails, it is listed as unavailable with the reason. One honest detail: for a WAL-mode database, SQLite itself can create or rebuild the `-wal` and `-shm` sidecars when the directory is writable. The database file is never changed. On a read-only directory or mount, a cleanly closed WAL database (no pending `-wal` frames, no rollback journal) is opened through a `mode=ro&immutable=1` URI, so SQLite neither needs nor creates `-shm` or `-wal` files; if a pending sidecar cannot be read or rebuilt, the database is reported as unavailable.
- **Listening sockets:** on Linux, mothlight runs `ss -H -tulpn`, which shows which process owns a socket only when your user can see that process's file descriptors. As an unprivileged user you will see every port, but the process name may be missing for sockets owned by other users; running as root fills those in. Addresses and ports are always shown. If `ss` is not installed, mothlight falls back to `netstat -an`, and if that is missing too it reads the kernel's socket tables in `/proc/net` directly. In that last fallback it also matches each listener's socket inode against `/proc/<pid>/fd`, reading the process name from `/proc/<pid>/comm`, so the owning process and PID are filled in for the processes your user is allowed to inspect and left blank for the rest.
- **Processes:** `ps` shows the command lines of other users' processes on most systems; on hardened setups with `hidepid` you will only see your own. That is the system's rule, and mothlight reports what it is given.
- **Nothing else:** no writing to disk, no outbound connections, no systemd or Docker socket access, no kernel modules, no extra capabilities.

On Windows, processes come from PowerShell's `Get-Process`, with `tasklist /NH` as a memory-ordered fallback when PowerShell is unavailable or returns nothing usable; CPU percentage per process may not be available there and is shown as "—". Listening sockets and connections come from `netstat -ano`.

## systemd

The repository ships `packaging/mothlight.service` and a small installer, `scripts/install.sh`, which downloads the single `mothlight.js` file from GitHub. Neither runs as root: the unit uses an unprivileged `mothlight` user, a port above 1024 and read-only paths.

```bash
# 1. create the service user and directory
sudo useradd --system --user-group --no-create-home --shell /usr/sbin/nologin mothlight
sudo install -d -m 0755 /opt/mothlight

# 2. put the single file where the unit expects it
#    /opt/mothlight was just created as root, so run the installer with sudo
sudo DEST=/opt/mothlight sh scripts/install.sh
#    ...or simply: sudo install -m 0644 mothlight.js /opt/mothlight/mothlight.js

# 3. make sure the service user can read what you want to watch
#    (on Debian/Ubuntu, nginx logs are usually root:adm 0640)
sudo usermod -aG adm mothlight

# 4. edit the --logs / --db paths in a drop-in, then enable the unit
sudo cp packaging/mothlight.service /etc/systemd/system/mothlight.service
sudo systemctl edit mothlight          # override ExecStart= with your paths, see below
sudo systemctl daemon-reload
sudo systemctl enable --now mothlight
journalctl -u mothlight -n 20          # prints the local URL: http://127.0.0.1:4280
```

`scripts/install.sh` is a plain POSIX shell script; save it and read it rather than piping it from `curl`. With no variables it installs `/usr/local/bin/mothlight` when that directory is writable, and otherwise leaves `./mothlight.js` in the current directory. `DEST=/opt/mothlight` puts it where the unit expects it (prefix with `sudo` when the directory belongs to root), and `VERSION=v0.1.0` (or a branch name) chooses what is downloaded; the default is `main`.

Before it moves anything into place, the script checks that Node.js 22.5 or newer is on `PATH` and that the downloaded file answers `mothlight --version`. To pin the download to an exact file, pass its SHA-256; when given, the checksum is verified first and nothing is run or installed unless it matches:

```bash
# install a specific tag and refuse anything whose checksum does not match
sudo DEST=/opt/mothlight VERSION=v0.1.0 SHA256=<64 hex digits> sh scripts/install.sh
```

Take the checksum from the release notes for that tag, or from a trusted checkout of the same revision with `sha256sum mothlight.js` (or `shasum -a 256 mothlight.js`). With `SHA256=` set, a mismatch stops the script before anything is installed. Without it, the script trusts the GitHub URL it downloads from. Either way, once the file is in place the script prints its SHA-256; for an unpinned download it also prints a ready-to-use `VERSION=<tag> SHA256=<hex> sh install.sh` line so you can pin the same bytes on your other machines. Upgrading later is the same command with a newer `VERSION`, followed by `sudo systemctl restart mothlight` if you run the unit.

The shipped `ExecStart=` is:

```
/usr/bin/node /opt/mothlight/mothlight.js --logs /var/log/nginx/error.log --db /srv/app/data/shop.sqlite --no-open
```

Adjust the paths (and `/usr/bin/node` if Node.js lives elsewhere) to match your host. The cleanest way is a drop-in rather than editing the unit in place: `systemctl edit mothlight` creates `/etc/systemd/system/mothlight.service.d/override.conf`. An empty `ExecStart=` first clears the shipped command:

```ini
[Service]
ExecStart=
ExecStart=/usr/bin/node /opt/mothlight/mothlight.js --no-open --logs /var/log/nginx/error.log,/var/log/nginx/access.log --db /srv/app/data/shop.sqlite,/srv/app/data/sessions.sqlite
# Only needed if the files you watch live in /home, /root or /run/user:
ProtectHome=false
```

The unit listens on loopback only (`127.0.0.1:4280`), so reach it with an SSH tunnel as described above. Read the comments at the top of `packaging/mothlight.service` for the full notes. In short:

- `ProtectSystem=strict` makes the filesystem read-only for the service, which costs mothlight nothing. `ReadOnlyPaths=` lists `/opt/mothlight`, `/var/log/nginx` and `/srv/app/data`; if your logs or databases live elsewhere, add those directories in your drop-in (prefix an optional path with `-` so a missing directory is not fatal).
- `ProtectHome=read-only` hides `/home`, `/root` and `/run/user`; set `ProtectHome=false` in the drop-in if you watch files there.
- The unit reads optional overrides from `/etc/mothlight/mothlight.env` (`EnvironmentFile=-/etc/mothlight/mothlight.env`; systemd skips the file when it does not exist, so nothing is needed there for a loopback setup). The keys it understands are `MOTHLIGHT_TOKEN`, `MOTHLIGHT_HOST`, `MOTHLIGHT_PORT` and `MOTHLIGHT_COOKIE_SECURE=1`. Because the file holds the token, keep it root-owned and readable only by root:

  ```bash
  sudo install -d -m 0755 /etc/mothlight
  printf 'MOTHLIGHT_TOKEN=%s\n' "$(openssl rand -hex 24)" | sudo tee /etc/mothlight/mothlight.env >/dev/null
  sudo chown root:root /etc/mothlight/mothlight.env && sudo chmod 600 /etc/mothlight/mothlight.env
  ```

  To bind a wider address, put both `MOTHLIGHT_HOST=0.0.0.0` and `MOTHLIGHT_TOKEN=<long random secret>` in that file rather than putting `--host` or the secret on `ExecStart`'s command line, where other local users could read it from the process list, then `sudo systemctl restart mothlight`. A token supplied through the environment is never printed: the journal shows only that a token is required. If you set `MOTHLIGHT_HOST` to a non-loopback address without a token, mothlight creates one and writes the full URL to the journal once; treat the journal accordingly. Behind a TLS reverse proxy, add `MOTHLIGHT_COOKIE_SECURE=1` to the same file.
- The comments in the unit explain what is deliberately left unset: `ProtectProc=` / `ProcSubset=` would hide other users' processes, and `MemoryDenyWriteExecute=` would stop Node.js from running.

## Docker

The repository ships a `Dockerfile` (on `node:24-alpine`, running as the unprivileged `node` user and containing only the single-file bundle — no `npm install`, no `node_modules`) and a `docker-compose.yml`. The container binds `0.0.0.0`, so a token is always required, and the published port is loopback-only.

### With Compose

```bash
# 1. put the token in a .env file next to docker-compose.yml (never commit it)
printf 'MOTHLIGHT_TOKEN=%s\n' "$(openssl rand -hex 24)" > .env

# 2. build and start
docker compose up -d --build

# 3. open the URL once to receive the cookie
#    http://127.0.0.1:4280/?token=<the token from .env>
```

Compose has no default token: if `MOTHLIGHT_TOKEN` is missing, `docker compose up` stops with a message instead of starting without a secret. The service runs with a read-only root filesystem, no capabilities, `no-new-privileges`, a `tmpfs` for `/tmp` and `restart: unless-stopped`.

### With docker run

```bash
docker build -t mothlight .
TOKEN="$(openssl rand -hex 16)"
docker run --rm -p 127.0.0.1:4280:4280 \
  -e MOTHLIGHT_TOKEN="$TOKEN" \
  mothlight
# open http://127.0.0.1:4280/?token=$TOKEN
```

If you leave out `-e MOTHLIGHT_TOKEN`, the CLI creates a token at startup and prints the full URL in the container logs: `docker logs <container>`.

### With the published image

[GitHub Container Registry](https://github.com/k1yr5/mothlight/pkgs/container/mothlight) carries the release image for `linux/amd64` and `linux/arm64`, tagged `0.1.0`, `0.1`, `latest` and `sha-<short>`:

```bash
TOKEN="$(openssl rand -hex 16)"
docker run --rm -p 127.0.0.1:4280:4280 \
  -e MOTHLIGHT_TOKEN="$TOKEN" \
  ghcr.io/k1yr5/mothlight:0.1.0
# open http://127.0.0.1:4280/?token=$TOKEN
```

`0.1` and `latest` move with each release; pin `0.1.0` (or a `sha-<short>` tag) when you want one exact build.

### Watching host logs and databases from the container

The container sees host paths only through mounted directories, so mount them read-only and name them as they appear inside the container. Add `--logs` / `--db` flags after the image name, or uncomment the `volumes:` and `command:` blocks in `docker-compose.yml`:

```bash
TOKEN="$(openssl rand -hex 16)"
docker run --rm -p 127.0.0.1:4280:4280 \
  -e MOTHLIGHT_TOKEN="$TOKEN" \
  -v /var/log/nginx:/host/logs/nginx:ro \
  -v /srv/app/data:/host/data:ro \
  mothlight --no-open --logs /host/logs/nginx/error.log,/host/logs/nginx/access.log --db /host/data/shop.sqlite,/host/data/sessions.sqlite
# open http://127.0.0.1:4280/?token=$TOKEN
```

Notes that apply to any container setup:

- Keep the host-side publish on loopback (`-p 127.0.0.1:4280:4280`) and reach it through an SSH tunnel, or put a TLS reverse proxy in front. Do not publish the port on all interfaces without TLS.
- Mount logs and databases read-only (`:ro`). SQLite databases in WAL mode need their `-wal` and `-shm` siblings readable next to the database file, which a directory mount gives you.
- Never bake the token into an image or compose file. Pass it at run time through the environment.
- In containers without a readable `/proc` or `ss`, some Network or Processes details will be empty; the rest of the page keeps working.

### With npm (GitHub Packages)

The same release is also on GitHub Packages as `@k1yr5/mothlight`, with `mothlight.js` as the `mothlight` binary and no dependencies. GitHub's npm registry asks for a token with `read:packages` even on public packages; put it in `~/.npmrc` once:

```ini
@k1yr5:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${GITHUB_TOKEN}
```

```bash
npm install -g @k1yr5/mothlight --registry=https://npm.pkg.github.com
mothlight --demo --no-open --port 4280
```

Both packages are built and pushed by `.github/workflows/publish.yml` when a GitHub Release is published. To publish the version currently in `package.json` by hand, run `gh workflow run publish.yml --ref main` and watch it with `gh run watch`.

## HTTP endpoints

The page uses these, and they are handy from scripts. All of them are same-origin and carry the token requirements described under [Remote mode](#remote-mode).

| Endpoint | Returns |
| --- | --- |
| `GET /` | The page. |
| `GET /api/healthz` | `{ "ok": true, "name": "mothlight", "version": "0.1.0" }`. |
| `GET /api/snapshot` | The latest snapshot: `meta`, `system`, `network`, `processes`, `logs`, `dbs`, `insights`, `history`, `errors`. |
| `GET /api/insights` | `{ "insights": [ ... ] }`, the current observations, sorted by severity then id. |
| `GET /api/logs` | `{ "lines": [ ... ], "total": n }`, newest last. Query: `limit` (default 300, clamped to 1–2000; a non-numeric value gets `400`), `level` (exact: `error`, `warn`, `info`, `debug`, `plain`), `source` (exact source id), `q` (case-insensitive substring of the text). |
| `GET /api/stream` | Server-Sent Events. On connect: the last few hundred log lines as `event: logs`, then `event: snapshot`; then a `logs` event whenever new lines arrive and a `snapshot` event every tick. `: ping` comments keep the connection alive. At most 24 live streams are served at once; the next one gets `503` with `Retry-After: 5`. |

The server accepts at most 256 open connections, with a 20-second header timeout and a 30-second request timeout. Every response carries `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, a restrictive `Permissions-Policy` and a Content-Security-Policy that allows only the page's own assets. There are no CORS headers, no directory listing and no file serving beyond the page's own bundled assets. The one addition to that policy is on the `401` token form for `/`: its single inline `<style>` block is allowed by its SHA-256 hash so the form is readable, while scripts stay restricted to the page's own asset and every other response keeps the stricter policy.

Everything the server answers is read-only. `GET` and `HEAD` work on every route, and `HEAD` returns the same headers with an empty body (including for `/api/stream`, which does not hold a stream slot). Any other method (`POST`, `PUT`, `PATCH`, `DELETE`, `OPTIONS`, and so on) on a known route gets `405` with a JSON error and `Allow: GET, HEAD`; unknown paths get `404` (JSON under `/api/*`, plain text otherwise) whatever the method. When a token is configured it is checked before the method, so an unauthenticated request gets `401` even on a `POST`. All JSON and error responses carry `Cache-Control: no-store`.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Clean shutdown on Ctrl+C or `SIGTERM`; also `--help`, `--version` and `--json`. |
| `1` | Could not start: for example the port is already in use, binding was not permitted, or the address is not available. The reason is printed to stderr. |
| `2` | Bad usage: unknown option, missing value, or an invalid environment variable. |
