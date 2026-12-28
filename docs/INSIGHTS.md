# Insights

The Pulse view opens with a short list of observations. They are the first thing mothlight says to you: *here is what looks worth a second look, in plain words, with the numbers behind it.* This page lists every rule, its thresholds and what to do about it.

## How the list is built

Insights are computed fresh on every tick by `evaluate(input)` in `src/insights.js`, a pure function over the current snapshot. Each one is shaped like this:

```json
{
  "id": "log-errors",
  "severity": "notice",
  "title": "Error lines are appearing in the logs",
  "detail": "6 error lines in the last 5 minutes, most of them from nginx-error. Open the Logs view and filter by Error to read them.",
  "evidence": ["error lines in the last 5 minutes: 6", "top source: nginx-error"]
}
```

The `id` and `severity` come from the rule; `title`, `detail` and `evidence` are its own wording, written once in `src/insights.js`. Two rules carry a name or number in the id so each affected thing gets its own line: `port-open-<port>` (for example `port-open-5432`) and `sqlite-error-<name>`. If two unreadable databases share a file name (say `/srv/a/shop.sqlite` and `/srv/b/shop.sqlite`), the later ones get `-2`, `-3` and so on, so every id stays unique.

- **No guesswork.** Every rule is a fixed comparison against a number in the snapshot. The same snapshot always produces the same list, and there is no model, service or external call involved.
- **Severities.** `warn` means look at this now. `notice` means worth knowing and probably worth acting on soon. `note` is context. The list is sorted `warn` → `notice` → `note`, then by `id`.
- **Every rule that applies is reported**, not just the worst one. `all-clear` is the only rule that depends on the others: it fires only when nothing else did.
- **Missing data simply doesn't fire, and is never dressed up as zero.** Load average is `null` on Windows, so `load-high` never triggers there. No databases are configured, so no SQLite rule triggers. A rule that cannot see its number stays quiet instead of guessing, and when a rule does fire, any figure it could not measure reads "not reported".

## Thresholds at a glance

| Rule | Id | Severity | Fires when |
| --- | --- | --- | --- |
| Disk filling | `disk-high` | `notice` / `warn` | Worst disk at ≥ 85% used (`notice`), ≥ 92% (`warn`); evidence lists every disk at ≥ 85% |
| Memory high | `mem-high` | `notice` / `warn` | Memory used ≥ 88% (`notice`), ≥ 95% (`warn`) |
| Swap in use | `swap-high` | `notice` | Swap configured and used ≥ 60% |
| Load above core count | `load-high` | `notice` / `warn` | 1-minute load average > cores (`notice`), > cores × 2 (`warn`) |
| CPU pegged | `cpu-high` | `notice` | Overall CPU ≥ 90%, or the top process ≥ 95% |
| Public listening port | `port-open-<port>` | `note` / `notice` | One per port with a listener reachable from outside the machine, up to 8 ports per tick; `note` for 80 and 443, `notice` for everything else |
| Errors in the logs | `log-errors` | `notice` / `warn` | ≥ 5 error lines in the last five minutes (`notice`), ≥ 25 (`warn`) |
| Large SQLite WAL | `sqlite-wal` | `notice` / `warn` | Largest WAL ≥ 32 MiB (`notice`), ≥ 256 MiB (`warn`) |
| Large table | `sqlite-big` | `note` | One or more tables with ≥ 1,000,000 rows |
| Database unreadable | `sqlite-error-<name>` | `notice` | One per database reported `ok: false`; a second database with the same file name gets a `-2`, `-3` … suffix |
| Recent boot | `recent-boot` | `note` | Uptime under 600 seconds, after the first tick |
| No log sources | `no-logs` | `note` | Zero log files are being followed (live mode only) |
| All quiet | `all-clear` | `note` | Nothing else fired |

## The rules in detail

### `disk-high` — a disk is filling up

**Fires when:** any mounted disk's used percentage is 85% or more. One observation is produced for the fullest disk: `notice` from 85%, `warn` from 92%. Its evidence lists every disk that is at or above 85%, with used percentage, free space and total size.

**What it means:** one of the filesystems on this machine is close to full. When it reaches 100%, services that write to it start failing — databases refuse writes, logs vanish, deploys break. Growth is often slow and boring: logs, old packages, caches, backups, a forgotten download.

**What to do:** look at the disk that fired and find out what grew. `du -xh --max-depth=1 /var | sort -h | tail` is a good start for `/var`. Usual fixes: rotate or compress logs, clear old package caches, remove stale backups or containers, set a retention policy. If it is just a small volume, grow it. Then watch the number come down on Pulse.

### `mem-high` — memory is nearly used up

**Fires when:** memory used is 88% or more (`notice`) or 95% or more (`warn`). Evidence lists used, available and total memory, followed by the three processes holding the most memory (when that data is available).

**What it means:** the machine is running out of headroom. Linux makes good use of spare memory for caches, so a high number by itself is not always bad — but above these lines the kernel starts reclaiming aggressively and then killing processes. Look at the Processes tab to see who is holding it.

**What to do:** identify the largest resident processes and decide whether their size is expected. A process that grows steadily over days is usually a leak; give it a restart and a look at its config. If the machine is simply sized too small for its workload, add memory. Also check whether swap is being used heavily.

### `swap-high` — the machine is leaning on swap

**Fires when:** swap used is 60% or more (`notice`). Needs swap to be configured (`swapTotalBytes` above zero); a machine without swap never fires this.

**What it means:** memory pressure has pushed pages out to disk. A little swap use after a long uptime is normal; a lot of it means the working set no longer fits in RAM, and everything gets slower. It is frequently a companion to `mem-high`.

**What to do:** treat it as a memory warning even if `mem-high` has not crossed its line yet. Check which processes are large, look for a recent change or a leak, and plan for more memory if the workload genuinely needs it.

### `load-high` — more work is runnable than the machine has cores

**Fires when:** the 1-minute load average is greater than the number of CPU cores (`notice`) or more than twice the core count (`warn`). Not available on Windows, where load average is `null`.

**What it means:** processes are waiting for CPU time (or waiting in uninterruptible I/O, which also counts toward load). At twice the core count, everything on the box feels slow, including ssh.

**What to do:** open Processes and see what is on top. If one process is at the top, that is your story: a runaway job, a stuck worker pool, a build. If nothing shows high CPU, the wait is probably disk I/O — check whether a backup, database checkpoint or log rotation is running. The observation's evidence shows the 5- and 15-minute load averages next to the 1-minute figure, which helps tell a spike from a trend; `--json` and `/api/snapshot` report the same numbers.

### `cpu-high` — the processor is pegged

**Fires when:** overall CPU usage is 90% or more, or the busiest process is at 95% or more (`notice` in either case). Evidence lists the three processes using the most CPU, with their PIDs and CPU shares; a process whose CPU share was not measured reads "CPU share not reported" rather than 0%. When one process is at 95% or more the detail names it and gives the overall CPU reading alongside it; a missing overall reading or core count is written as "not reported", never as 0%.

**What it means:** there is no spare processing power at this moment. That is expected during a build or a batch job, and a problem when it lasts and requests start queueing. Because the check runs on the sampled snapshot, a brief spike can trigger it; look at the CPU sparkline to see whether it is a spike or a plateau.

**What to do:** look at the top processes on Pulse or the full top 15 on the Processes tab. If it is a job you started, let it finish or renice it. If it is a service you run, check whether it is busy because of real traffic (good problem, scale it) or spinning on something (a loop, a retry storm, a stuck query).

### `port-open-<port>` — something is listening where the world can reach it

**Fires when:** a listening TCP or UDP socket is bound to an address that is not loopback. Loopback means `127.*`, `::1`, `::ffff:127.*` or `localhost`; everything else is treated as public, including `0.0.0.0` and `::`. Listeners are grouped by port, so a port bound on both IPv4 and IPv6 produces one observation, with id `port-open-<port>` (for example `port-open-5432`). Ports 80 and 443 are reported as a `note`, since they are public by design; every other port is a `notice`. Up to 8 ports are reported per tick, non-web ports first in port order. The evidence has one line per listener: address and port, process name and PID (or "an unknown process" when the owner cannot be seen).

**What it means:** this is the most useful thing a small tool can tell you, and it is not a vulnerability report. A database on `0.0.0.0:5432`, a debug server on `:9229`, a dashboard on `:8080` — if you did not mean to expose it, a firewall somewhere else may be the only thing standing between it and the internet. If the process name is missing, see [Permissions](USAGE.md#permissions).

**What to do:** for each one, decide whether you expected it. If yes, nothing to do; if the port is 80 or 443, that is why it is only a note. If no, either make the service listen on `127.0.0.1`, or close the port in your firewall or cloud security group. Then confirm with `ss -tulpn` on the host that it is gone.

### `log-errors` — errors are piling up in a log

**Fires when:** mothlight has seen 5 or more error-level log lines in the last five minutes (`notice`) or 25 or more (`warn`). The evidence shows the count in the last five minutes, the count in the five minutes before that when there was one, and the source id with the most errors. Because mothlight follows files from their current end, only lines it has seen since starting count.

**What it means:** something is failing repeatedly, and one of the files you asked mothlight to follow is where it is saying so. A steady trickle can be background noise; a jump usually is not. Only lines from the last five minutes are counted, and the observation clears on its own once the burst falls out of the window.

**What to do:** open the Logs tab, set the level filter to `error`, and read the newest lines. They usually name the failing component and often the reason. Fix that, then watch the count stop growing. If the errors were a brief burst that has already stopped, the observation clears on its own once the window passes.

### `sqlite-wal` — a SQLite write-ahead log has grown large

**Fires when:** a database's `-wal` file is 32 MiB or more (`notice`) or 256 MiB or more (`warn`). One observation is produced for the database with the largest WAL; its evidence lists every database at or above 32 MiB with its WAL size and database file size.

**What it means:** in WAL mode, SQLite appends changes to `-wal` and folds them back into the main file at a checkpoint. Usually the WAL stays small. When it grows, something is stopping checkpoints from finishing: a long-lived reader holding an old snapshot, a transaction left open, a burst of writes, or checkpointing not keeping up with a busy application. Until the WAL shrinks, it will keep taking disk space and read performance can suffer.

**What to do:** make sure nothing in your application holds a read transaction or a database handle open indefinitely. If the app is simply busy, a checkpoint will usually happen on its own once the burst passes. In a maintenance window you can ask for one directly with the `sqlite3` tool (`PRAGMA wal_checkpoint(TRUNCATE);`) — outside mothlight, which never writes. Do not delete a `-wal` file by hand while anything has the database open.

### `sqlite-big` — a table has a million rows or more

**Fires when:** any table in an inspected database has 1,000,000 rows or more (`note`). One observation covers them all: it names the largest table and its row count, and its evidence lists up to five tables with their database name and row count. mothlight inspects up to 60 tables per database, in name order; a table beyond that limit is not counted or listed.

Row counts are refreshed gradually rather than on every sample: each table's `COUNT(*)` is cached for 30 seconds, and once a count expires at most six expired counts per database are redone per sample, oldest first. New tables are counted straight away. The row figure here is the cached count, so it can be up to half a minute behind the live table — which is the point, since it keeps a large database from slowing every sample down.

**What it means:** this is context, not a fault. A large table is perfectly healthy. It is noted because it explains slower `COUNT(*)`, longer backups and queries that need the right index. On the demo host, `orders` in `shop.sqlite` is the example.

**What to do:** nothing, unless it is a surprise. If queries against it are slow, check the indexes and whether old rows can be archived. If the number keeps climbing far faster than you expect, look at what is writing to it.

### `sqlite-error-<name>` — a database could not be read

**Fires when:** a file passed with `--db` comes back `ok: false` (`notice`). Each unreadable database gets its own observation, with id `sqlite-error-<name>`, where `<name>` is the database's label: its name if it has one, otherwise the file's base name. When two unreadable databases share that label (for example `/srv/a/shop.sqlite` and `/srv/b/shop.sqlite`), the later ones get `-2`, `-3` and so on so every id is unique. The detail names the path and the short error reported by the database layer (the error text is capped at 200 characters and has directory paths reduced to the file name), and the evidence is the path itself.

**What it means:** mothlight could not inspect that file. Common reasons: the path is wrong, the user running mothlight lacks read permission, the file is not a SQLite database, or it is locked in a way that blocks even a read-only open. mothlight never creates a missing file and never runs a write against a database: the file is opened with `{ readOnly: true }`, and on a runtime that rejects or ignores that option it is opened through a SQLite `mode=ro` URI with `PRAGMA query_only = ON` as a second layer — never a read-write handle. If a cleanly closed WAL database sits in an unwritable directory (no pending `-wal` frames and no rollback journal), it is opened as `mode=ro&immutable=1` so SQLite creates no sidecars; if the read-only open still fails, that error is reported instead.

**What to do:** check the path and the permissions from [Permissions](USAGE.md#permissions), and try reading the file as the same user with a tool like `sqlite3`. If the file lives in a directory mothlight cannot enter, it will report this error too.

### `recent-boot` — the machine booted less than ten minutes ago

**Fires when:** uptime is under 600 seconds (`note`). It fires only when uptime is above zero and is suppressed on mothlight's first tick (`justStarted`), so you are not told the server "just booted" when really you only just started watching.

**What it means:** everything on this machine is fresh: caches are cold, services may still be coming up, and log files may have just rotated. Sometimes that is a planned reboot. Sometimes it means the machine crashed or was reset, which is worth knowing even if everything looks fine now.

**What to do:** if you did not expect a reboot, find out why — check `last reboot`, your provider's event log, or kernel messages at the top of `dmesg`. If it was planned, give the services a minute. The observation clears by itself once uptime passes ten minutes.

### `no-logs` — no log files are being followed

**Fires when:** zero log sources are on the list in live mode (`note`). It never fires in `--demo`, which always has simulated logs.

**What it means:** mothlight has nothing to read for the Logs view or for `log-errors`. This is normal on Windows, where there are no default log files, or on a minimal Linux host with none of the usual ones in `/var/log`.

**What to do:** pass the files you care about: `node mothlight.js --logs /var/log/nginx/error.log,/srv/app/app.log`. Paths are comma-separated and the flag can be repeated. A path that is not there yet still counts as a source: it is checked on every tick and read from its tail once the file appears. A path that stays unreadable simply shows no lines, and the other sources keep working.

### `all-clear` — nothing above fired

**Fires when:** no other rule produced an observation (`note`). Its title is **All quiet** and its detail is one plain sentence with the current CPU percentage, memory percentage and the fullest disk. A figure mothlight could not measure is written as "not reported" — "CPU usage not reported", "memory usage not reported" — or "disk usage not measured" when there are no disk numbers, never as 0%.

**What it means:** against every threshold on this page, the machine looks unremarkable right now. Remember what that does and does not cover: mothlight only knows about the numbers it can read and the files you pointed it at. It is a calm reading, not a guarantee.

**What to do:** nothing. If you are here because something feels wrong anyway, open the views themselves — a service can be broken while every threshold is green.

## Reading insights from a script

The same list is available outside the page:

```bash
# Just the ids and severities
curl -s http://127.0.0.1:4280/api/insights | jq -r '.insights[] | "\(.severity)\t\(.id)"'

# One snapshot, insights included, with no server running
node mothlight.js --json --db /srv/app/data/shop.sqlite | jq '.insights'
```

The API reference is in [USAGE.md](USAGE.md#http-endpoints), and the source of every threshold and message is `src/insights.js` in the repository.
