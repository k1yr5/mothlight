// Single-file bundle tests: build --check, copied mothlight.js --demo --json, copied server
// on an ephemeral port, CLI flag errors. See docs/SPEC.md §3, §4.
// Run with: node --test tests/build.test.js

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { ROOT, PKG, DEMO_SKIP, waitFor, httpGet, hasInsight, assertSnapshotShape } = require("./helpers.js");

const BUILD_SCRIPT = path.join(ROOT, "scripts", "build.mjs");
const BUNDLE = path.join(ROOT, "mothlight.js");
const NO_BUILD = fs.existsSync(BUILD_SCRIPT) ? false : "scripts/build.mjs is not on this branch yet";
const NO_BUNDLE = NO_BUILD || (fs.existsSync(BUNDLE) ? false : "mothlight.js is not on this branch yet");
// Demo bundle tests need src/demo.js in the tree (otherwise the single-file artifact has no
// simulated host to run) and a committed bundle to copy.
const NO_DEMO_BUNDLE = DEMO_SKIP || NO_BUNDLE;
const CHECK = { timeout: 20000, skip: NO_BUILD };
const BUNDLE_TEST = { timeout: 20000, skip: NO_BUNDLE };
const DEMO_BUNDLE_TEST = { timeout: 20000, skip: NO_DEMO_BUNDLE };

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Copy ONLY mothlight.js into a fresh temp directory: the single file must stand on its own.
function copyBundleToTemp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mothlight-test-"));
  const bundle = path.join(dir, "mothlight.js");
  fs.copyFileSync(BUNDLE, bundle);
  return {
    dir,
    bundle,
    cleanup() {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Windows can hold the directory briefly; the OS temp cleaner will pick it up.
      }
    },
  };
}

// Run node to completion with a hard timeout; resolves { code, signal, stdout, stderr, timedOut }.
function runNode(args, { cwd, timeoutMs = 15000, env } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, {
      cwd,
      env: env || process.env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    const timer = setTimeout(() => {
      timedOut = true;
      killChild(child);
    }, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: null, signal: null, stdout, stderr, timedOut, error: err });
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr, timedOut });
    });
  });
}

function killChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.kill("SIGTERM");
  } catch {
    // already gone
  }
  const hard = setTimeout(() => {
    try {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    } catch {
      // already gone
    }
  }, 500);
  if (typeof hard.unref === "function") hard.unref();
}

function waitForExit(child, timeoutMs = 5000) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return resolve(true);
    const timer = setTimeout(() => {
      killChild(child);
      resolve(false);
    }, timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

// ---------------------------------------------------------------------------

test("node scripts/build.mjs --check exits 0 (bundle.js and mothlight.js are up to date)", CHECK, () => {
  const r = spawnSync(process.execPath, [BUILD_SCRIPT, "--check"], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 15000,
    windowsHide: true,
  });
  assert.equal(r.error, undefined, `spawn error: ${r.error && r.error.message}`);
  assert.equal(r.status, 0, `build --check failed:\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
  assert.match(r.stdout, /OK/);
});

test("build --check works from any working directory (paths resolve from the script location)", CHECK, () => {
  const r = spawnSync(process.execPath, [BUILD_SCRIPT, "--check"], {
    cwd: os.tmpdir(),
    encoding: "utf8",
    timeout: 15000,
    windowsHide: true,
  });
  assert.equal(r.error, undefined, `spawn error: ${r.error && r.error.message}`);
  assert.equal(r.status, 0, `build --check from another cwd failed:\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
  assert.match(r.stdout, /OK/);
});

test("a copied mothlight.js --demo --json prints one demo snapshot and exits 0", DEMO_BUNDLE_TEST, async () => {
  const tmp = copyBundleToTemp();
  try {
    const r = await runNode([tmp.bundle, "--demo", "--json"], { cwd: tmp.dir, timeoutMs: 15000 });
    assert.equal(r.timedOut, false, "--json exits on its own");
    assert.equal(r.error, undefined);
    assert.equal(r.code, 0, `exit code ${r.code}, stderr: ${r.stderr}`);
    assert.equal(r.stderr.trim(), "", `no stderr noise (got ${JSON.stringify(r.stderr)})`);
    let snap;
    try {
      snap = JSON.parse(r.stdout);
    } catch (err) {
      assert.fail(`stdout is not a single JSON document: ${err.message}\nfirst 300 chars: ${r.stdout.slice(0, 300)}`);
    }
    assertSnapshotShape(snap, { demo: true, token: false, intervalMs: 2000, history: 150 });
    assert.equal(snap.meta.mode, "demo");
    assert.equal(snap.meta.hostname, "kestrel-vps");
    assert.equal(snap.meta.platform, "linux");
    assert.equal(snap.meta.name, "mothlight");
    assert.equal(snap.meta.version, PKG.version);
    assert.deepEqual(snap.errors, [], "the single file bundles every demo dependency");
    assert.equal(snap.history.cpu.length, 1, "one sample per printed snapshot");
    assert.ok(snap.insights.length >= 1, "first demo tick already yields observations");
    assert.ok(snap.insights.every((i) => i.id !== "all-clear"), "demo is never all-clear");
    assert.ok(hasInsight(snap.insights, "port-open") || hasInsight(snap.insights, "disk-high") || hasInsight(snap.insights, "sqlite-wal"));
    assert.ok(snap.logs.sources.length >= 3, "demo log sources are bundled");
    assert.ok(snap.dbs.length >= 2, "demo databases are bundled");
  } finally {
    tmp.cleanup();
  }
});

test("a copied mothlight.js --demo --no-open --port 0 serves /api/healthz on the printed URL", DEMO_BUNDLE_TEST, async () => {
  const tmp = copyBundleToTemp();
  let child = null;
  try {
    const env = { ...process.env, CI: "1", MOTHLIGHT_PORT: "", MOTHLIGHT_HOST: "", MOTHLIGHT_TOKEN: "", MOTHLIGHT_NO_OPEN: "1" };
    child = spawn(process.execPath, [tmp.bundle, "--demo", "--no-open", "--port", "0"], {
      cwd: tmp.dir,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    let spawnError = null;
    child.on("error", (err) => {
      spawnError = err;
    });

    let printed = null;
    try {
      printed = await waitFor(
        () => {
          if (spawnError) throw spawnError;
          const m = stdout.match(/http:\/\/127\.0\.0\.1:(\d+)/);
          return m ? { url: m[0], port: Number(m[1]) } : null;
        },
        { timeoutMs: 8000, intervalMs: 40, label: "startup banner with the actual URL" }
      );
    } catch (err) {
      assert.fail(`${err.message}\nstdout: ${JSON.stringify(stdout)}\nstderr: ${JSON.stringify(stderr)}`);
    }
    const { url, port } = printed;
    assert.ok(Number.isInteger(port) && port > 0 && port < 65536, `ephemeral port printed (got ${port})`);
    assert.match(stdout, /mothlight \d+\.\d+\.\d+/, "banner names the program and version");
    assert.match(stdout, /mode\s+demo/, "banner reports demo mode");
    assert.match(stdout, /mode\s+demo \(simulated host kestrel-vps/, "banner names the demo host");
    assert.equal(stderr, "", "nothing on stderr during a clean start");

    const health = await httpGet(url + "/api/healthz");
    assert.equal(health.status, 200);
    assert.match(health.headers.get("content-type"), /^application\/json/);
    assert.deepEqual(health.json, { ok: true, name: "mothlight", version: PKG.version });

    const snap = await httpGet(url + "/api/snapshot");
    assert.equal(snap.status, 200);
    assert.equal(snap.json.meta.mode, "demo");
    assert.equal(snap.json.meta.hostname, "kestrel-vps");
    assert.deepEqual(snap.json.errors, []);

    const page = await httpGet(url + "/");
    assert.equal(page.status, 200);
    assert.equal(page.headers.get("content-type"), "text/html; charset=utf-8");
    assert.match(page.headers.get("content-security-policy"), /^default-src 'self'/);

    // The child is still running until we stop it.
    assert.equal(child.exitCode, null, "server child is still alive while serving");
  } finally {
    if (child) {
      killChild(child);
      const exited = await waitForExit(child, 5000);
      if (!exited) {
        try {
          child.kill("SIGKILL");
        } catch {
          // already gone
        }
        await waitForExit(child, 2000);
      }
    }
    await sleep(50);
    tmp.cleanup();
  }
});

test("a copied mothlight.js --demo --no-open --port 0 --token enforces the token and never echoes it in the banner", DEMO_BUNDLE_TEST, async () => {
  const tmp = copyBundleToTemp();
  const TOKEN = "s3cret-token";
  let child = null;
  try {
    const env = { ...process.env, CI: "1", MOTHLIGHT_PORT: "", MOTHLIGHT_HOST: "", MOTHLIGHT_TOKEN: "", MOTHLIGHT_NO_OPEN: "1" };
    child = spawn(process.execPath, [tmp.bundle, "--demo", "--no-open", "--port", "0", "--token", TOKEN], {
      cwd: tmp.dir,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    let spawnError = null;
    child.on("error", (err) => {
      spawnError = err;
    });

    let url = null;
    try {
      url = await waitFor(
        () => {
          if (spawnError) throw spawnError;
          const m = stdout.match(/http:\/\/127\.0\.0\.1:(\d+)/);
          return m ? m[0] : null;
        },
        { timeoutMs: 8000, intervalMs: 40, label: "token-mode startup banner with the actual URL" }
      );
    } catch (err) {
      assert.fail(`${err.message}\nstdout: ${JSON.stringify(stdout)}\nstderr: ${JSON.stringify(stderr)}`);
    }
    // A caller-supplied token is never printed back; the banner only says one is required.
    assert.ok(!stdout.includes(TOKEN), "banner never echoes a supplied token");
    assert.ok(!/local\s+http:\/\/\S*\?token=/.test(stdout), "banner local URL has no token query for a supplied token");
    assert.match(stdout, /token required/i, "banner reminds the operator a token is required");
    assert.match(stdout, /mode\s+demo/, "banner reports demo mode");
    assert.equal(stderr, "", "nothing on stderr during a clean start");

    const bare = await httpGet(url + "/api/snapshot");
    assert.equal(bare.status, 401, "/api/snapshot without a token is 401");
    assert.deepEqual(bare.json, { error: "A token is required." });

    const viaHeader = await httpGet(url + "/api/snapshot", { headers: { "X-Mothlight-Token": TOKEN } });
    assert.equal(viaHeader.status, 200);
    assert.equal(viaHeader.json.meta.remote, true);
    assert.equal(viaHeader.json.meta.hostname, "kestrel-vps");
    assert.deepEqual(viaHeader.json.errors, []);

    const wrong = await httpGet(url + "/api/snapshot", { headers: { "X-Mothlight-Token": "wrong" } });
    assert.equal(wrong.status, 401, "a wrong token is rejected");
    assert.ok(!wrong.text.includes(TOKEN), "401 body never echoes the configured token");

    const rootNoToken = await httpGet(url + "/");
    assert.equal(rootNoToken.status, 401, "/ without a token is the token page");
    assert.match(rootNoToken.headers.get("content-type"), /^text\/html/);
    assert.match(rootNoToken.text, /name="token"/, "token page carries the form input");

    const exchange = await httpGet(url + "/?token=" + encodeURIComponent(TOKEN));
    assert.equal(exchange.status, 303, "?token= redirects");
    assert.equal(exchange.headers.get("location"), "/", "redirect strips the token query");
    const setCookie = exchange.headers.get("set-cookie");
    assert.ok(setCookie && setCookie.startsWith(`ml_token=${TOKEN};`), "303 sets the ml_token cookie");
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Strict/i);

    const withCookie = await httpGet(url + "/api/snapshot", { headers: { Cookie: setCookie.split(";")[0] } });
    assert.equal(withCookie.status, 200, "the exchanged cookie authenticates /api/snapshot");
    assert.equal(withCookie.json.meta.remote, true);
    assert.equal(child.exitCode, null, "token-mode server child is still alive while serving");
  } finally {
    if (child) {
      killChild(child);
      await waitForExit(child, 5000);
    }
    await sleep(50);
    tmp.cleanup();
  }
});

test("unknown flag and missing flag value exit 2 with an error and short usage on stderr", BUNDLE_TEST, () => {
  const tmp = copyBundleToTemp();
  try {
    const cases = [
      ["--definitely-not-a-flag"],
      ["--demo", "--bogus"],
      ["--port"],
      ["--host"],
      ["--interval"],
      ["positional"],
      ["--port", "70000"],
      ["--port", "-1"],
      ["--port", "abc"],
      ["--interval", "abc"],
      ["--history", "1.5"],
      ["--logs", "--demo"],
      ["--db", "--demo"],
      ["--token"],
      ["--token", "--demo"],
      ["--host", "--demo"],
      ["--demo=1"],
      ["--no-open=1"],
      ["-x"],
    ];
    for (const args of cases) {
      const r = spawnSync(process.execPath, [tmp.bundle, ...args], {
        cwd: tmp.dir,
        encoding: "utf8",
        timeout: 15000,
        windowsHide: true,
      });
      assert.equal(r.error, undefined, `${args.join(" ")}: spawn error ${r.error && r.error.message}`);
      assert.equal(r.status, 2, `${args.join(" ")} → exit 2 (got ${r.status}, stderr: ${r.stderr})`);
      assert.match(r.stderr, /mothlight:/, `${args.join(" ")}: error line on stderr`);
      assert.match(r.stderr, /usage/i, `${args.join(" ")}: short usage hint on stderr`);
      assert.equal(r.stdout, "", `${args.join(" ")}: nothing printed to stdout`);
    }
  } finally {
    tmp.cleanup();
  }
});

test("--version and --help exit 0 and print the documented flags", BUNDLE_TEST, () => {
  const tmp = copyBundleToTemp();
  try {
    const v = spawnSync(process.execPath, [tmp.bundle, "--version"], { cwd: tmp.dir, encoding: "utf8", timeout: 15000, windowsHide: true });
    assert.equal(v.status, 0);
    assert.equal(v.stdout.trim(), `mothlight ${PKG.version}`);
    const vShort = spawnSync(process.execPath, [tmp.bundle, "-v"], { cwd: tmp.dir, encoding: "utf8", timeout: 15000, windowsHide: true });
    assert.equal(vShort.status, 0);
    assert.equal(vShort.stdout.trim(), `mothlight ${PKG.version}`);

    const h = spawnSync(process.execPath, [tmp.bundle, "--help"], { cwd: tmp.dir, encoding: "utf8", timeout: 15000, windowsHide: true });
    assert.equal(h.status, 0, `--help exit code (stderr: ${h.stderr})`);
    for (const flag of ["--port", "--host", "--token", "--demo", "--logs", "--db", "--interval", "--history", "--open", "--no-open", "--json", "--version", "--help"]) {
      assert.ok(h.stdout.includes(flag), `help mentions ${flag}`);
    }
    assert.match(h.stdout, /Security/, "help includes the security note");
    assert.equal(h.stderr, "", "--help prints nothing to stderr");
  } finally {
    tmp.cleanup();
  }
});

// ---------------------------------------------------------------------------
// bundle structure and src/cli.js parity (docs/SPEC.md §3, §4)
// ---------------------------------------------------------------------------

function walkJs(dir, base, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkJs(full, base, out);
    else if (entry.name.endsWith(".js")) out.push(path.relative(base, full).split(path.sep).join("/"));
  }
  return out;
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

test("mothlight.js is a shebang bundle that registers every src/ module and ends with the CLI entry", BUNDLE_TEST, () => {
  const source = fs.readFileSync(BUNDLE, "utf8");
  const lines = source.split("\n");
  assert.equal(lines[0], "#!/usr/bin/env node", "shebang is the first line");
  assert.match(source.slice(0, 600), /Generated by scripts\/build\.mjs/, "generated-file header comment");
  assert.match(source, /\n"use strict";\n/, "top-level use strict");
  assert.ok(!/^\s*import\s/m.test(source), "bundle is plain CommonJS with no ESM imports");

  // Every .js file under src/ (including the generated ui/bundle.js) is in the registry,
  // keyed by its posix path relative to src/ and wrapped as function (module, exports, require).
  const keys = walkJs(path.join(ROOT, "src"), path.join(ROOT, "src"), []).sort();
  for (const required of ["cli.js", "server.js", "insights.js", "ring.js", "ui/bundle.js", "collectors/system.js", "collectors/network.js", "collectors/processes.js", "collectors/logs.js", "collectors/sqlite.js"]) {
    assert.ok(keys.includes(required), `src/${required} exists to be bundled`);
  }
  for (const key of keys) {
    const re = new RegExp(escapeRegExp(JSON.stringify(key)) + "\\s*\\]?\\s*[:=]\\s*function \\(module, exports, require\\) \\{");
    assert.match(source, re, `module ${key} is registered as function (module, exports, require)`);
  }

  // The footer calls the CLI entry, guarded by require.main === module.
  const tail = source.slice(-800);
  assert.match(tail, /if \(require\.main === module\)/, "CLI entry is guarded by require.main === module");
  assert.ok(tail.includes('__require("cli.js").main(process.argv.slice(2))'), "bundle ends by calling the CLI entry main(argv)");
  assert.ok(tail.includes(".catch("), "CLI entry failure is caught and turned into a non-zero exit code");
});

test("node src/cli.js --demo --json produces the same snapshot as the bundled mothlight.js --demo --json", DEMO_BUNDLE_TEST, async () => {
  const env = { ...process.env, MOTHLIGHT_PORT: "", MOTHLIGHT_HOST: "", MOTHLIGHT_TOKEN: "", MOTHLIGHT_COOKIE_SECURE: "", MOTHLIGHT_NO_OPEN: "" };
  const [cli, bundle] = await Promise.all([
    runNode([path.join(ROOT, "src", "cli.js"), "--demo", "--json"], { cwd: ROOT, timeoutMs: 15000, env }),
    runNode([BUNDLE, "--demo", "--json"], { cwd: ROOT, timeoutMs: 15000, env }),
  ]);
  for (const [label, r] of [["src/cli.js", cli], ["mothlight.js", bundle]]) {
    assert.equal(r.timedOut, false, `${label}: --json exits on its own`);
    assert.equal(r.code, 0, `${label}: exit code ${r.code}, stderr: ${r.stderr}`);
    assert.equal(r.stderr.trim(), "", `${label}: no stderr noise`);
  }
  let a;
  let b;
  assert.doesNotThrow(() => {
    a = JSON.parse(cli.stdout);
    b = JSON.parse(bundle.stdout);
  }, "both invocations print a single JSON document");
  assertSnapshotShape(a, { demo: true, token: false, intervalMs: 2000, history: 150 });
  assertSnapshotShape(b, { demo: true, token: false, intervalMs: 2000, history: 150 });

  // The demo host is simulated and deterministic for tick 0, so both entries agree.
  for (const key of ["mode", "hostname", "platform", "version", "name", "readOnly", "remote", "intervalMs", "historySize"]) {
    assert.deepEqual(a.meta[key], b.meta[key], `meta.${key} matches between src/cli.js and the bundle`);
  }
  assert.equal(a.meta.mode, "demo");
  assert.equal(a.meta.hostname, "kestrel-vps");
  assert.equal(a.meta.platform, "linux");
  assert.deepEqual(a.errors, []);
  assert.deepEqual(b.errors, []);
  assert.deepEqual(a.logs.sources.map((s) => s.id).sort(), ["app", "nginx-access", "nginx-error"]);
  assert.deepEqual(a.logs.sources.map((s) => s.id).sort(), b.logs.sources.map((s) => s.id).sort(), "same log sources");
  assert.deepEqual(a.dbs.map((d) => d.name), ["sessions.sqlite", "shop.sqlite"]);
  assert.deepEqual(a.dbs.map((d) => d.name), b.dbs.map((d) => d.name), "same databases");
  assert.deepEqual(a.network.ports.map((p) => p.port), b.network.ports.map((p) => p.port), "same listening ports");
  assert.deepEqual(a.insights.map((i) => i.id), b.insights.map((i) => i.id), "same insights on the first tick");
  assert.ok(a.insights.length >= 1 && !a.insights.some((i) => i.id === "all-clear"), "demo is never all-clear");
  assert.equal(a.history.cpu.length, 1, "one history sample per printed snapshot (src/cli.js)");
  assert.equal(b.history.cpu.length, 1, "one history sample per printed snapshot (bundle)");
});

// ---------------------------------------------------------------------------
// graceful shutdown (docs/SPEC.md §4: main() resolves 0 on SIGINT/SIGTERM)
// ---------------------------------------------------------------------------

// Runs main() in a fresh child process so the real SIGINT/SIGTERM listeners are exercised
// without touching this test runner. Signals are delivered with process.emit() because
// process.kill(pid, "SIGINT") terminates unconditionally on Windows.
const SHUTDOWN_PROBE = `
const { main } = require(process.argv[1]);
const signal = process.argv[2];
const chunks = [];
let deliverUrl = null;
const urlPromise = new Promise((resolve) => { deliverUrl = resolve; });
const stdout = {
  write(s) {
    chunks.push(String(s));
    const m = chunks.join("").match(/http:\\/\\/127\\.0\\.0\\.1:(\\d+)/);
    if (m && deliverUrl) { const resolve = deliverUrl; deliverUrl = null; resolve(m[0]); }
    return true;
  },
};
const errChunks = [];
const stderr = { write(s) { errChunks.push(String(s)); return true; } };
let opened = 0;
const run = main(["--demo", "--no-open", "--port", "0"], {
  stdout,
  stderr,
  env: {},
  openBrowser() { opened += 1; },
});
(async () => {
  const url = await urlPromise;
  const healthRes = await fetch(url + "/api/healthz");
  const health = await healthRes.json();
  const snap = await (await fetch(url + "/api/snapshot")).json();
  const signalledAt = Date.now();
  process.emit(signal);
  const code = await run;
  const stopMs = Date.now() - signalledAt;
  let refused = false;
  try { await fetch(url + "/api/healthz"); } catch { refused = true; }
  process.stdout.write(JSON.stringify({
    code, url, health, opened, refused, stopMs,
    mode: snap.meta.mode, hostname: snap.meta.hostname,
    banner: chunks.join(""), stderr: errChunks.join(""),
  }));
})().catch((err) => {
  process.stderr.write(String((err && err.stack) || err));
  process.exit(1);
});
`;

for (const signal of ["SIGINT", "SIGTERM"]) {
  test(`main() on a demo server resolves with exit code 0 after ${signal}, closes the listener and prints the startup banner`, DEMO_BUNDLE_TEST, async () => {
    const env = { ...process.env, CI: "1", MOTHLIGHT_PORT: "", MOTHLIGHT_HOST: "", MOTHLIGHT_TOKEN: "", MOTHLIGHT_NO_OPEN: "" };
    const r = await runNode(["-e", SHUTDOWN_PROBE, path.join(ROOT, "src", "cli.js"), signal], { cwd: ROOT, timeoutMs: 15000, env });
    assert.equal(r.timedOut, false, `${signal}: the process exits on its own (stdout: ${r.stdout}, stderr: ${r.stderr})`);
    assert.equal(r.code, 0, `${signal}: probe exit code ${r.code}, stderr: ${r.stderr}`);
    assert.equal(r.stderr, "", `${signal}: no stderr noise (got ${JSON.stringify(r.stderr)})`);
    let out;
    assert.doesNotThrow(() => {
      out = JSON.parse(r.stdout);
    }, `${signal}: probe prints a JSON summary (got ${r.stdout.slice(0, 200)})`);
    assert.equal(out.opened, 0, `${signal}: --no-open never launches a browser`);
    assert.deepEqual(out.health, { ok: true, name: "mothlight", version: PKG.version });
    assert.equal(out.mode, "demo");
    assert.equal(out.hostname, "kestrel-vps");
    assert.equal(out.code, 0, `${signal}: main() resolves with 0 on ${signal}`);
    assert.match(out.url, /^http:\/\/127\.0\.0\.1:\d+$/, `${signal}: an ephemeral loopback URL was printed`);
    assert.equal(out.refused, true, `${signal}: the listener is closed by the time main() resolves`);
    assert.ok(out.stopMs < 5000, `${signal}: shutdown finishes promptly (${out.stopMs} ms)`);
    assert.match(out.banner, /^mothlight \d+\.\d+\.\d+ — hold a light up to your server/, `${signal}: banner first line`);
    assert.ok(out.banner.includes(`  local     ${out.url}`), `${signal}: banner prints the actual local URL`);
    assert.match(out.banner, /mode\s+demo/, `${signal}: banner reports demo mode`);
    assert.match(out.banner, /read-only/, `${signal}: banner reminds that mothlight is read-only`);
    assert.match(out.banner, /Ctrl\+C to stop/, `${signal}: banner mentions Ctrl+C`);
    assert.equal(out.stderr, "", `${signal}: nothing on stderr during a clean start and shutdown`);
  });
}
