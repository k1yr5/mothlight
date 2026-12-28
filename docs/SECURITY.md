# Security policy

mothlight holds a light up to a server: it shows live logs, processes, sockets and database
metadata, so its page is as sensitive as the machine it watches. We take reports seriously and
we would rather hear about a problem early than read about it later.

## Report a vulnerability

Please report privately through GitHub Security Advisories on this repository:

1. Open **https://github.com/k1yr5/mothlight/security/advisories/new** (or the repository's
   **Security** tab → **Report a vulnerability**).
2. Describe the issue, the affected version or commit, the steps to reproduce, and what an
   attacker could do with it.
3. Do **not** open a public issue, pull request, discussion or social post for a suspected
   vulnerability before a fix has shipped and this document has been updated.

If GitHub Advisories is unavailable to you, open a minimal public issue asking for a private
contact channel without including any vulnerability details.

## Scope

In scope — security problems in mothlight's own code (the single-file `mothlight.js` bundle and
`src/`):

- bypassing the token gate, cookie handling, the loopback/remote bind rule or the token-less `Host`
  allowlist (the DNS-rebinding guard);
- cross-site scripting, HTML injection, open redirect, header injection or clickjacking in the
  page or the 401 token page;
- command injection or path traversal triggered through HTTP requests;
- unintended writes to logs or SQLite databases;
- outbound network requests the server should not make;
- leaking the token, log contents or database contents to someone who does not have the token;
- denial of service that is cheap to trigger remotely and takes the server down hard.

Out of scope:

- **Only test your own instance.** Do not probe servers, tunnels, demos or containers run by
  someone else, and do not touch machines or accounts you do not own.
- No denial-of-service testing against shared infrastructure, and no high-volume traffic floods.
  A single-request demonstration is enough; describe the rest.
- No public disclosure before a fix is released (see below).
- No social engineering, physical access, spam, or dependency/typosquatting reports unrelated to
  mothlight.
- Findings that require the attacker to already have local shell access as the operator, control
  of the operator's browser extensions, or the ability to edit the operator's own command-line
  arguments (for example `--logs`, `--db`, `--host`, `--token`), since those are trusted local
  inputs.
- Deliberately documented behaviour: one shared token grants full read access to everything the
  page shows; there are no per-user accounts, no audit log, no TLS termination and no log
  redaction. See [docs/THREAT-MODEL.md](THREAT-MODEL.md).
- The 401 page being served in your own browser or proxy logs because you pasted a token into a
  URL — we still welcome a note, but it is a deployment concern; the operational notes below cover
  it.

## What to expect

- **Acknowledgement within 72 hours** on business days (usually sooner).
- An assessment with severity and next steps, and a fix or mitigation plan in the advisory thread.
- Credit in the advisory and changelog if you would like it; tell us how to name you.
- We aim to ship a fix for confirmed issues in the next `0.1.x` patch release and to publish the
  advisory once a patched version is available. We will coordinate the disclosure date with you.
- Please give us a reasonable window before any public write-up (normally up to 90 days, shorter
  if a fix has shipped).

## Supported versions

| Version | Supported |
| --- | --- |
| `0.1.x` | yes — fixes land on `main` and in the next patch release |
| older / unversioned snapshots | no — please reproduce on the latest `main` or release |

mothlight is pre-1.0. Security fixes target the `0.1.x` line; there are no backports to older
commits.

## Running mothlight safely

The defaults are chosen to be safe: bind to `127.0.0.1`, no token needed, no outbound traffic,
read-only data access. If you change the defaults, keep these in mind:

- **Remote access:** prefer an SSH tunnel (`ssh -L 4280:127.0.0.1:4280 you@server`) over binding a
  non-loopback address. If you bind remotely, use a token and put TLS in front (a reverse proxy or
  a private network such as WireGuard/Tailscale). mothlight itself speaks plain HTTP.
- **Tokens:** let mothlight create the random token when you bind remotely (it is printed once in the
  banner, including `?token=...`), or pass `MOTHLIGHT_TOKEN` from the environment or a file only your
  service user can read (mode `0600`) — a token supplied that way is never echoed back. Avoid
  `--token` on the command line: other local users can see it in `ps`. The banner for a
  startup-created token includes the full URL, so it also lands in terminal scrollback, the systemd
  journal and container logs — treat those as secret, or read the token from the environment file
  and skip the journal. The variable is spelled `MOTHLIGHT_TOKEN` exactly (environment names are
  case-sensitive).
- **One token, all access:** anyone with the token (or the `ml_token` cookie, valid 30 days) sees
  every log line and process command line, which often include credentials. Rotate by restarting
  with a new token; that invalidates all cookies. Add `--cookie-secure` / `MOTHLIGHT_COOKIE_SECURE=1`
  behind a TLS proxy so the cookie carries `Secure` as well as `HttpOnly` and `SameSite=Strict`.
  The cookie is scoped to the hostname, not the port: any other web service on the same hostname
  in the same browser profile (for example another app on `127.0.0.1` or `localhost` at a
  different port) is sent the `ml_token` cookie as
  well, so keep untrusted local services out of that browser profile or call the API with
  `X-Mothlight-Token` / `Authorization: Bearer` instead.
- **Reverse proxies:** a proxy in front of a loopback bind exposes mothlight to everyone who can
  reach the proxy. Always set a token when proxying, redact `?token=` from proxy access logs, and
  forward `X-Mothlight-Token` or rely on the cookie. Do not cache responses. The `ml_token` cookie
  is HttpOnly and SameSite=Strict; add `--cookie-secure` (or set `MOTHLIGHT_COOKIE_SECURE=1` in an
  environment file) when a TLS proxy terminates HTTPS in front of mothlight, so the cookie is also
  marked `Secure` and is never sent over plain HTTP. The flag is off by default because plain-HTTP
  loopback and SSH-tunnel use would lose the cookie; without it the cookie has no `Secure` flag, so
  keep the backend on loopback and terminate TLS at the proxy or tunnel whenever the network is not
  trusted. The cookie is scoped to the hostname, not the port (see above).
- **DNS rebinding:** in no-token loopback mode the server only answers requests whose `Host` header
  names `localhost`, a `*.localhost` name, a `127.x.x.x` address, `[::1]`, the bind address or this
  machine's hostname; anything else (including a missing `Host`) gets `403`, which stops a page that
  rebinds its own domain to `127.0.0.1`. A reverse proxy in front of a token-less loopback bind must
  forward a loopback `Host` header. When a token is set, the token is the gate and the `Host` check
  does not apply, so set a token on shared machines or browsers you do not fully trust.
- **Read-only data access:** logs are opened read-only from their current end. SQLite files are
  opened with `{ readOnly: true }`; on a runtime that rejects that option the collector falls back
  to a SQLite `mode=ro` URI instead of a read-write handle. If a cleanly closed WAL database sits in an unwritable directory (no non-empty `-wal`, no rollback journal) and SQLite cannot create the `-shm` wal-index, the collector retries once through a `mode=ro&immutable=1` URI, which creates no sidecars and takes no locks; a database that still cannot be opened read-only is reported as an error. Error text is capped and stripped of directory paths. Row
  counts are `COUNT(*)` queries cached per table for 30 seconds and refreshed a few at a time
  (at most 6 expired counts per database per sample, oldest first), so a 60-table database is
  fully recounted roughly every 30-50 seconds instead of every tick; tables seen for the first
  time (and the first sample after start) are still counted immediately, and each count runs
  synchronously, so a very slow or locked database can still delay the tick it runs in.
- **What not to expose:** mothlight shows log lines and process arguments as-is. Do not point it
  at logs or processes whose contents you would not show to every viewer of the page.
- **Keep watched logs modest:** each poll reads at most 1 MiB of new log bytes (a larger burst
  keeps only its last 64 KB, and a line without a newline is capped at 64 KiB before extra bytes
  are dropped until the newline), and every line is cut to 4000 characters on ingest, but a log
  that grows by 1 MiB every sample still costs that much parsing on every tick, so rotate and
  size-limit the files you follow.
- **Container images / packages:** never bake a token into an image or unit file; pass it at run
  time through the environment. If you put `MOTHLIGHT_TOKEN` in a `.env` file next to
  `docker-compose.yml`, keep it out of version control: `.gitignore` ignores `.env` and `.env.*`,
  so never force-add it, and keep the file out of backups and shared archives.
- **Installer downloads:** `scripts/install.sh` fetches `mothlight.js` from GitHub over HTTPS
  (curl is restricted to HTTPS on redirects with TLS 1.2) and accepts an optional
  `SHA256=<64 hex digits>` pin that is verified after download and before the bundle is run,
  moved or made executable. Without `SHA256` it trusts the URL and the default `main` branch, so
  for a verifiable install pass the checksum from a trusted checkout (`sha256sum mothlight.js`) or
  release notes, set `VERSION` to a release tag instead of `main`, and save and read the script
  before running it.
- **Container and service packaging:** the Docker base image is pinned by digest
  (`node:24-alpine@sha256:deb5d667…ba6f`), so rebuilds use the same bytes until the pin is
  refreshed deliberately; CI action versions stay on major tags. The systemd unit reads an
  optional `/etc/mothlight/mothlight.env` (`MOTHLIGHT_TOKEN`, `MOTHLIGHT_HOST`, `MOTHLIGHT_PORT`,
  `MOTHLIGHT_COOKIE_SECURE`). systemd parses that file as root before dropping to the `mothlight`
  user, so keep it root-owned with mode `0600` and never group- or world-writable; put no `--token`
  on `ExecStart`.

The full model — assets, actors, controls, non-goals and residual risks — is in
[docs/THREAT-MODEL.md](THREAT-MODEL.md).
