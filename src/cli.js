// mothlight CLI. See docs/SPEC.md §4.
// parseArgs(argv, env) -> config (throws UsageError on bad input, exit code 2).
// main(argv, deps) -> Promise<exit code>. Auto-runs only when executed directly
// (the bundle footer calls main() itself).

"use strict";

const crypto = require("node:crypto");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const VERSION = "0.1.0";
const DEFAULT_PORT = 4280;
const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_INTERVAL = 2000;
const DEFAULT_HISTORY = 150;
const MIN_INTERVAL = 500;
const MAX_INTERVAL = 60000;
const MIN_HISTORY = 10;
const MAX_HISTORY = 2000;

class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = "UsageError";
    this.exitCode = 2;
  }
}

const HELP = `mothlight ${VERSION} — hold a light up to your server.

Usage
  node mothlight.js [options]

Options
  --port <n>          HTTP port, 0 picks a free port           (default ${DEFAULT_PORT}, env MOTHLIGHT_PORT)
  --host <addr>       Bind address                              (default ${DEFAULT_HOST}, env MOTHLIGHT_HOST)
  --token <secret>    Shared secret; enforced always when set   (env MOTHLIGHT_TOKEN)
                      Generated automatically when --host is not loopback
  --demo              Run the simulated host "kestrel-vps" (no real system calls)
  --logs <paths>      Comma-separated log files to follow (repeatable; alias --log)
  --db <paths>        Comma-separated SQLite files to inspect read-only (repeatable)
  --interval <ms>     Sampling interval, ${MIN_INTERVAL}..${MAX_INTERVAL}              (default ${DEFAULT_INTERVAL})
  --history <n>       Samples kept for sparklines, ${MIN_HISTORY}..${MAX_HISTORY}          (default ${DEFAULT_HISTORY})
  --open              Open the browser on start
  --no-open           Never open the browser
  --cookie-secure     Add "; Secure" to the token cookie (behind a TLS proxy;
                      env MOTHLIGHT_COOKIE_SECURE=1)
  --json              Print one snapshot as JSON and exit (no server, no browser)
  -v, --version       Print the version and exit
  -h, --help          Show this help and exit

Examples
  node mothlight.js --demo
  node mothlight.js --logs /var/log/nginx/error.log,/var/log/nginx/access.log
  node mothlight.js --db /srv/app/data/shop.sqlite --port 8080
  ssh -L ${DEFAULT_PORT}:127.0.0.1:${DEFAULT_PORT} you@server    # then open http://127.0.0.1:${DEFAULT_PORT}
  MOTHLIGHT_TOKEN="$(openssl rand -hex 16)" node mothlight.js --host 0.0.0.0   # env, not argv

Security
  mothlight is read-only: it never writes to your logs or databases, opens SQLite
  files read-only and makes no outbound network requests. It listens on 127.0.0.1
  by default. Binding to any other address requires a token, and the page is sent
  without TLS — put it behind an SSH tunnel or a TLS reverse proxy on untrusted
  networks. Log lines and process names are shown to anyone who can open the page.
`;

function isLoopbackHost(host) {
  const h = String(host || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "::1" || h === "::ffff:127.0.0.1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

function parseIntInRange(raw, name, min, max) {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    throw new UsageError(`${name} needs a number.`);
  }
  const s = String(raw).trim();
  if (!/^-?\d+$/.test(s)) throw new UsageError(`${name} must be a whole number, got "${raw}".`);
  const n = Number(s);
  if (!Number.isSafeInteger(n)) throw new UsageError(`${name} must be a whole number, got "${raw}".`);
  return Math.min(max, Math.max(min, n));
}

function splitList(value) {
  return String(value)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseArgs(argv, env = process.env) {
  const args = Array.isArray(argv) ? argv : [];
  const cfg = {
    port: DEFAULT_PORT,
    host: DEFAULT_HOST,
    token: null,
    demo: false,
    logs: [],
    dbs: [],
    intervalMs: DEFAULT_INTERVAL,
    history: DEFAULT_HISTORY,
    open: null,
    json: false,
    help: false,
    version: false,
    tokenGenerated: false,
    cookieSecure: false,
  };

  if (env && env.MOTHLIGHT_PORT !== undefined && env.MOTHLIGHT_PORT !== "") {
    const s = String(env.MOTHLIGHT_PORT).trim();
    if (!/^\d+$/.test(s) || Number(s) > 65535) throw new UsageError(`MOTHLIGHT_PORT must be 0..65535, got "${env.MOTHLIGHT_PORT}".`);
    cfg.port = Number(s);
  }
  if (env && env.MOTHLIGHT_HOST) {
    // A blank or whitespace-only value keeps the loopback default instead of
    // producing an empty host (which would look remote, mint a token, and
    // print a URL with no address).
    const envHost = String(env.MOTHLIGHT_HOST).trim();
    if (envHost) cfg.host = envHost;
  }
  if (env && env.MOTHLIGHT_TOKEN) cfg.token = String(env.MOTHLIGHT_TOKEN);
  if (env && /^(1|true|yes|on)$/i.test(String(env.MOTHLIGHT_COOKIE_SECURE || "").trim())) cfg.cookieSecure = true;

  const takeValue = (flag, i, allowNegativeNumber = false) => {
    if (i + 1 >= args.length) throw new UsageError(`${flag} needs a value.`);
    const value = args[i + 1];
    // An option-looking token (e.g. `--logs --demo`) means the value is missing,
    // not a path or address that happens to start with a dash. Values that really
    // begin with `-` can be written inline: `--logs=--odd-name`. Numeric options
    // also take a space-separated negative number (`--interval -5`) so out-of-range
    // values clamp to their minimum instead of looking like a missing value.
    if (typeof value === "string" && value.length > 1 && value.startsWith("-")) {
      const negativeNumber = allowNegativeNumber && /^-\d/.test(value);
      if (!negativeNumber) throw new UsageError(`${flag} needs a value.`);
    }
    return value;
  };

  for (let i = 0; i < args.length; i++) {
    let arg = args[i];
    let inline = null;
    if (arg.startsWith("--") && arg.includes("=")) {
      const eq = arg.indexOf("=");
      inline = arg.slice(eq + 1);
      arg = arg.slice(0, eq);
    }
    const boolFlag = ["--demo", "--open", "--no-open", "--cookie-secure", "--json", "--help", "--version", "-h", "-v"].includes(arg);
    if (inline !== null && boolFlag) throw new UsageError(`${arg} does not take a value.`);
    switch (arg) {
      case "--port": {
        const v = inline !== null ? inline : takeValue(arg, i++);
        const s = String(v).trim();
        if (!/^\d+$/.test(s)) throw new UsageError(`--port must be a whole number between 0 and 65535, got "${v}".`);
        const n = Number(s);
        if (!Number.isSafeInteger(n) || n < 0 || n > 65535) {
          throw new UsageError(`--port must be between 0 and 65535, got "${v}".`);
        }
        cfg.port = n;
        break;
      }
      case "--host": {
        const v = inline !== null ? inline : takeValue(arg, i++);
        if (!String(v).trim()) throw new UsageError("--host needs an address.");
        cfg.host = String(v).trim();
        break;
      }
      case "--token": {
        const v = inline !== null ? inline : takeValue(arg, i++);
        if (!String(v).length) throw new UsageError("--token needs a value.");
        cfg.token = String(v);
        break;
      }
      case "--logs":
      case "--log": {
        const v = inline !== null ? inline : takeValue(arg, i++);
        const items = splitList(v);
        if (!items.length) throw new UsageError(`${arg} needs at least one file path.`);
        cfg.logs.push(...items);
        break;
      }
      case "--db": {
        const v = inline !== null ? inline : takeValue(arg, i++);
        const items = splitList(v);
        if (!items.length) throw new UsageError("--db needs at least one file path.");
        cfg.dbs.push(...items);
        break;
      }
      case "--interval": {
        const v = inline !== null ? inline : takeValue(arg, i++, true);
        cfg.intervalMs = parseIntInRange(v, "--interval", MIN_INTERVAL, MAX_INTERVAL);
        break;
      }
      case "--history": {
        const v = inline !== null ? inline : takeValue(arg, i++, true);
        cfg.history = parseIntInRange(v, "--history", MIN_HISTORY, MAX_HISTORY);
        break;
      }
      case "--demo":
        cfg.demo = true;
        break;
      case "--open":
        cfg.open = true;
        break;
      case "--no-open":
        cfg.open = false;
        break;
      case "--cookie-secure":
        cfg.cookieSecure = true;
        break;
      case "--json":
        cfg.json = true;
        break;
      case "--version":
      case "-v":
        cfg.version = true;
        break;
      case "--help":
      case "-h":
        cfg.help = true;
        break;
      default:
        if (arg.startsWith("-")) throw new UsageError(`Unknown option: ${arg}`);
        throw new UsageError(`Unexpected argument: ${arg}`);
    }
  }

  cfg.logs = [...new Set(cfg.logs)];
  cfg.dbs = [...new Set(cfg.dbs)];

  // Remote bind without a token: generate one and force auth.
  if (!cfg.token && !isLoopbackHost(cfg.host)) {
    cfg.token = crypto.randomBytes(18).toString("base64url");
    cfg.tokenGenerated = true;
  }
  // Normalise the hostname shown in the banner.
  cfg.bindHost = cfg.host;
  return cfg;
}

function browserCommand(url, platform = process.platform) {
  if (platform === "win32") return { cmd: "cmd", args: ["/c", "start", "", url] };
  if (platform === "darwin") return { cmd: "open", args: [url] };
  return { cmd: "xdg-open", args: [url] };
}

function defaultOpenBrowser(url) {
  try {
    const { cmd, args } = browserCommand(url);
    const child = spawn(cmd, args, { detached: true, stdio: "ignore", windowsHide: true });
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

function shouldOpenBrowser(cfg, env, stdout = process.stdout) {
  if (cfg.json) return false;
  if (cfg.open === true) return true;
  if (cfg.open === false) return false;
  if (env && (env.CI || env.MOTHLIGHT_NO_OPEN)) return false;
  return Boolean(stdout && stdout.isTTY);
}

function formatBanner(cfg, info) {
  const shownHost = cfg.host === "0.0.0.0" || cfg.host === "::" ? "127.0.0.1" : cfg.host;
  const displayHost = shownHost.includes(":") && !shownHost.startsWith("[") ? `[${shownHost}]` : shownHost;
  const plainUrl = `http://${displayHost}:${info.port}`;
  // Only the auto-generated token is echoed (once, so the operator can open the page).
  // A token supplied via --token/MOTHLIGHT_TOKEN is never printed back.
  const showToken = Boolean(cfg.token && cfg.tokenGenerated);
  const tokenQuery = showToken ? `/?token=${encodeURIComponent(cfg.token)}` : "";
  const fullUrl = plainUrl + tokenQuery;
  const lines = [];
  lines.push(`mothlight ${VERSION} — hold a light up to your server`);
  lines.push(`  local     ${fullUrl}`);
  if (showToken) lines.push("            (token generated because the bind address is not loopback; it is shown here once)");
  if (cfg.token && !showToken) lines.push("            (token required: send it as ?token=..., the ml_token cookie, X-Mothlight-Token, or Authorization: Bearer)");
  lines.push(`  bind      ${cfg.host}:${info.port}`);
  lines.push(`  mode      ${cfg.demo ? "demo (simulated host kestrel-vps — no real system calls)" : "live"}`);
  if (cfg.demo) {
    lines.push("  logs      3 simulated sources (nginx-access, nginx-error, app)");
    lines.push("  databases 2 simulated SQLite files");
  } else {
    const src = info.logSources && info.logSources.length ? info.logSources.join(", ") : "none — pass --logs <file>";
    const dbs = info.dbCount ? `${info.dbCount} SQLite file${info.dbCount === 1 ? "" : "s"}` : "none — pass --db <file>";
    lines.push(`  logs      ${src}`);
    lines.push(`  databases ${dbs}`);
  }
  lines.push(`  security  ${cfg.token ? "token required" : "loopback only (no token needed)"}`);
  lines.push(`  read-only · sampled every ${cfg.intervalMs} ms · Ctrl+C to stop`);
  return lines.join("\n") + "\n";
}

async function main(argv = process.argv.slice(2), deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const env = deps.env || process.env;
  const openBrowser = deps.openBrowser || defaultOpenBrowser;

  let cfg;
  try {
    cfg = parseArgs(argv, env);
  } catch (err) {
    if (err instanceof UsageError) {
      stderr.write(`mothlight: ${err.message}\nTry "mothlight --help" for usage.\n`);
      return 2;
    }
    throw err;
  }

  if (cfg.help) {
    stdout.write(HELP);
    return 0;
  }
  if (cfg.version) {
    stdout.write(`mothlight ${VERSION}\n`);
    return 0;
  }

  let serverMod;
  try {
    serverMod = require("./server.js");
  } catch (err) {
    stderr.write(`mothlight: could not load the server module (${err && err.message ? err.message : err}).\n`);
    return 1;
  }

  // --json: one snapshot to stdout, nothing else, then exit.
  if (cfg.json) {
    const rt = serverMod.createMothlight(cfg);
    try {
      await rt.tickNow();
      const snap = rt.snapshot();
      stdout.write(JSON.stringify(snap, null, 2) + "\n");
      return 0;
    } finally {
      try {
        await rt.stop();
      } catch {
        // nothing was started
      }
    }
  }

  const rt = serverMod.createMothlight(cfg);
  let info;
  try {
    info = await rt.start();
  } catch (err) {
    const code = err && err.code;
    if (code === "EADDRINUSE") {
      stderr.write(`mothlight: port ${cfg.port} on ${cfg.host} is already in use. Try --port <other>.\n`);
    } else if (code === "EACCES") {
      stderr.write(`mothlight: not allowed to bind ${cfg.host}:${cfg.port} (permission denied). Try a port above 1024.\n`);
    } else if (code === "EADDRNOTAVAIL") {
      stderr.write(`mothlight: address ${cfg.host} is not available on this machine.\n`);
    } else {
      stderr.write(`mothlight: could not start: ${err && err.message ? err.message : err}\n`);
    }
    return 1;
  }

  stdout.write(formatBanner(cfg, info));
  if (shouldOpenBrowser(cfg, env, stdout)) {
    const shownHost = cfg.host === "0.0.0.0" || cfg.host === "::" ? "127.0.0.1" : cfg.host;
    const displayHost = shownHost.includes(":") && !shownHost.startsWith("[") ? `[${shownHost}]` : shownHost;
    const url = `http://${displayHost}:${info.port}${cfg.token ? `?token=${encodeURIComponent(cfg.token)}` : ""}`;
    openBrowser(url);
  }

  await new Promise((resolve) => {
    let stopping = false;
    const finish = () => {
      if (stopping) return;
      stopping = true;
      Promise.resolve()
        .then(() => rt.stop())
        .catch(() => {})
        .then(() => resolve());
    };
    if (deps.signals === false) return;
    process.once("SIGINT", finish);
    process.once("SIGTERM", finish);
    if (rt.closed && typeof rt.closed.then === "function") rt.closed.then(finish);
  });
  return 0;
}

module.exports = {
  VERSION,
  HELP,
  DEFAULT_PORT,
  DEFAULT_HOST,
  DEFAULT_INTERVAL,
  DEFAULT_HISTORY,
  UsageError,
  parseArgs,
  isLoopbackHost,
  shouldOpenBrowser,
  formatBanner,
  browserCommand,
  main,
};

if (require.main === module) {
  main(process.argv.slice(2))
    .then((code) => {
      if (typeof code === "number" && code !== 0) process.exitCode = code;
    })
    .catch((err) => {
      process.stderr.write(`mothlight: ${err && err.stack ? err.stack : err}\n`);
      process.exitCode = 1;
    });
}
