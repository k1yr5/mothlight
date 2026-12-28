// Regression tests for the opt-in Secure cookie attribute (security finding F-05).
// The ml_token cookie set by the ?token= exchange never carries `Secure` by default
// (plain-HTTP loopback must keep working) and gains it only with --cookie-secure /
// MOTHLIGHT_COOKIE_SECURE=1, meant for deployments behind a TLS reverse proxy.

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { parseArgs } = require("../src/cli.js");
const { createMothlight } = require("../src/server.js");

const TOKEN = "cookie-secure-token-123";

test("parseArgs: --cookie-secure and MOTHLIGHT_COOKIE_SECURE enable the Secure cookie, default stays off", () => {
  assert.equal(parseArgs([], {}).cookieSecure, false, "default off");
  assert.equal(parseArgs(["--cookie-secure"], {}).cookieSecure, true, "flag enables");
  assert.equal(parseArgs([], { MOTHLIGHT_COOKIE_SECURE: "1" }).cookieSecure, true, "env 1 enables");
  for (const v of ["true", "TRUE", "yes", "on", " 1 "]) {
    assert.equal(parseArgs([], { MOTHLIGHT_COOKIE_SECURE: v }).cookieSecure, true, `env ${JSON.stringify(v)} enables`);
  }
  for (const v of ["", "0", "false", "no", "off", "maybe"]) {
    assert.equal(parseArgs([], { MOTHLIGHT_COOKIE_SECURE: v }).cookieSecure, false, `env ${JSON.stringify(v)} stays off`);
  }
  assert.throws(() => parseArgs(["--cookie-secure=1"], {}), /does not take a value/, "inline value is rejected");
});

test("token exchange: Set-Cookie gains '; Secure' only when cookieSecure is configured", async () => {
  for (const cookieSecure of [false, true]) {
    const rt = createMothlight({ demo: true, port: 0, host: "127.0.0.1", intervalMs: 60000, history: 30, token: TOKEN, cookieSecure });
    try {
      const info = await rt.start();
      const res = await fetch(`${info.url}/?token=${encodeURIComponent(TOKEN)}`, { redirect: "manual" });
      assert.equal(res.status, 303, "token exchange redirects");
      const sc = res.headers.get("set-cookie") || "";
      assert.match(sc, /^ml_token=cookie-secure-token-123; Path=\/; Max-Age=2592000; HttpOnly; SameSite=Strict/, "base cookie attributes stay intact");
      if (cookieSecure) {
        assert.match(sc, /; SameSite=Strict; Secure$/, "Secure appended when enabled");
      } else {
        assert.ok(!/;\s*Secure/i.test(sc), "no Secure attribute by default");
      }
      // A plain 401 never sets a cookie in either mode.
      const bare = await fetch(`${info.url}/api/healthz`, { redirect: "manual" });
      assert.equal(bare.status, 401);
      assert.equal(bare.headers.get("set-cookie"), null, "401 sets no cookie");
    } finally {
      await rt.stop();
    }
  }
});
