"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createStore } = require("../../src/trakt-recommendation/store");
const { createClient } = require("../../src/trakt-recommendation/trakt");
const { createDeviceAuthLoop } = require("../../src/trakt-recommendation/device-auth");

const KEY = "test-secret-key-0123456789";
const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "trakt-")), "tok.enc");

function fakeFetch(routes, log = []) {
  return async (url, opts) => {
    const u = new URL(url);
    const p = u.pathname + u.search;
    const wantHost = p.startsWith("/oauth/") ? "auth.trakt.tv" : "api.trakt.tv";
    if (u.protocol !== "https:" || u.host !== wantHost) throw new Error(`wrong host for ${p}: ${u.host}`);
    log.push({ p, opts });
    const key = Object.keys(routes).find((k) => p.startsWith(k));
    const [status, body] = key ? routes[key](opts) : [404, null];
    return { status, text: async () => (body == null ? "" : JSON.stringify(body)) };
  };
}

// Deterministic harness: fake clock + recorded sleeps, no real waiting.
function harness({ routes = {}, store, options = {} } = {}) {
  const s = store || createStore(tmpFile(), KEY);
  const log = [];
  const logs = [];
  const sleeps = [];
  let t = 1_000_000;
  const c = createClient({ clientId: "id", clientSecret: "sec", store: s, now: () => t, fetchImpl: fakeFetch(routes, log) });
  const loop = createDeviceAuthLoop({
    client: c,
    log: (m) => logs.push(m),
    sleep: async (ms) => {
      sleeps.push(ms);
      t += ms;
      // Check if loop was stopped during this sleep (allows stop() to take effect).
      if (loop && loop.status().state === "stopped") throw new Error("stopped");
    },
    now: () => t,
    ...options,
  });
  return { s, c, loop, log, logs, sleeps };
}

function authRoutes(tokenRoutes = {}) {
  return {
    "/oauth/device/code": () => [200, { device_code: "SECRET_DC", user_code: "ABCD-1234", verification_url: "https://trakt.tv/activate", expires_in: 600, interval: 5 }],
    ...tokenRoutes,
  };
}

test("client: pollDeviceFull reports raw http status; unknown status not masked as invalid", async () => {
  const c = createClient({ clientId: "id", clientSecret: "sec", store: createStore(tmpFile(), KEY), fetchImpl: fakeFetch({
    "/oauth/device/token": () => [500, { error: "boom", detail: "internal stuff" }],
  }) });
  const r = await c.pollDeviceFull("dc");
  assert.strictEqual(r.status, "invalid");
  assert.strictEqual(r.httpStatus, 500); // upstream 500 surfaced, not silently indistinguishable
  assert.ok(!JSON.stringify(r).includes("boom")); // body never passes through
});

test("client: pollDevice unchanged for mapped statuses and success", async () => {
  let code = 400;
  const s = createStore(tmpFile(), KEY);
  const c = createClient({ clientId: "id", clientSecret: "sec", store: s, fetchImpl: fakeFetch({
    "/oauth/device/token": () => [code, code === 200 ? { access_token: "a", refresh_token: "r", expires_in: 100 } : null],
  }) });
  assert.strictEqual(await c.pollDevice("dc"), "pending");
  code = 200;
  assert.strictEqual(await c.pollDevice("dc"), "authorized");
  assert.strictEqual(s.load().access_token, "a");
});

test("loop: does nothing when already authorized", async () => {
  const s = createStore(tmpFile(), KEY);
  s.save({ access_token: "a", refresh_token: "r", expires_at: Date.now() + 30 * 86400000 });
  const h = harness({ store: s, routes: authRoutes({ "/oauth/device/token": () => [200, { access_token: "n", refresh_token: "nr", expires_in: 100 }] }) });
  await h.loop.start();
  assert.strictEqual(h.log.filter((l) => l.p === "/oauth/device/code").length, 0);
  assert.strictEqual(h.loop.status().state, "already_authorized");
});

test("loop: unauthorized startup starts device flow, logs user code once, stops on success", async () => {
  const h = harness({ routes: authRoutes({
    "/oauth/device/token": () => [200, { access_token: "a", refresh_token: "r", expires_in: 7776000, created_at: 1 }],
  }) });
  await h.loop.start();
  assert.strictEqual(h.loop.status().state, "authorized");
  assert.ok(h.logs.some((m) => m.includes("ABCD-1234") && m.includes("https://trakt.tv/activate")));
  const all = h.logs.join("\n");
  assert.ok(!all.includes("SECRET_DC")); // device_code never logged
  assert.ok(!all.includes("sec")); // client secret never logged
  assert.strictEqual(h.log.filter((l) => l.p === "/oauth/device/code").length, 1);
  // first poll waits the server-provided interval (5s) — rate limits respected
  assert.strictEqual(h.sleeps[0], 5000);
});

test("loop: slow_down increases interval by 5s per Trakt spec", async () => {
  const seq = [400, 429, 400, 200];
  let i = 0;
  const h = harness({ routes: authRoutes({
    "/oauth/device/token": () => { const idx = i++; return [seq[idx], idx === 3 ? { access_token: "a", refresh_token: "r", expires_in: 100 } : null]; },
  }) });
  await h.loop.start();
  assert.strictEqual(h.loop.status().state, "authorized");
  // Sequence: poll@5s(pending), poll@5s(slow_down→interval+5s), poll@10s(pending), poll@10s(authorized)
  assert.deepStrictEqual(h.sleeps, [5000, 5000, 10000, 10000]);
});

test("loop: expired device code regenerates with backoff and logs new user code", async () => {
  let attempts = 0;
  let success = false;
  const h = harness({ routes: {
    "/oauth/device/code": () => [200, { device_code: "SECRET_DC" + (++attempts), user_code: "CODE-" + attempts, verification_url: "https://trakt.tv/activate", expires_in: 60, interval: 5 }],
    "/oauth/device/token": () => {
      // First attempt expires; second succeeds.
      if (attempts === 1) return [410, null];
      success = true;
      return [200, { access_token: "a", refresh_token: "r", expires_in: 100 }];
    },
  } });
  await h.loop.start();
  assert.strictEqual(h.loop.status().state, "authorized");
  assert.strictEqual(h.log.filter((l) => l.p === "/oauth/device/code").length, 2); // initial + 1 regen
  assert.ok(success);
  assert.ok(h.sleeps.filter((ms) => ms >= 30000).length >= 1); // first backoff >= 30s
  assert.ok(h.logs.some((m) => m.includes("CODE-2")));
});

test("loop: denied stops clearly without regenerating", async () => {
  const h = harness({ routes: authRoutes({ "/oauth/device/token": () => [418, null] }) });
  await h.loop.start();
  assert.strictEqual(h.loop.status().state, "stopped");
  assert.strictEqual(h.log.filter((l) => l.p === "/oauth/device/code").length, 1);
  assert.ok(h.logs.some((m) => /denied/i.test(m)));
});

test("loop: unexplained upstream status stops with safe http status, body never logged", async () => {
  let code = 503;
  const h = harness({ routes: authRoutes({
    "/oauth/device/token": () => { const c = code; code = 200; return [c, { error: "boom", detail: "internal" }]; },
  }) });
  await h.loop.start();
  assert.strictEqual(h.loop.status().state, "stopped");
  assert.strictEqual(h.loop.status().lastHttpStatus, 503);
  const msg = h.logs.find((m) => /503/.test(m));
  assert.ok(msg);
  const all = h.logs.join("\n");
  assert.ok(!all.includes("boom"));
  assert.ok(!all.includes("internal"));
});

test("loop: bounded consecutive network errors — backs off then gives up", async () => {
  let calls = 0;
  const h = harness({ routes: authRoutes({
    "/oauth/device/token": () => { calls++; throw new Error("fetch failed"); },
  }), options: { maxConsecutiveErrors: 3 } });
  await h.loop.start();
  assert.strictEqual(h.loop.status().state, "stopped");
  assert.ok(h.logs.some((m) => /fetch failed/.test(m)));
  assert.ok(h.sleeps.some((ms) => ms >= 5000)); // backoff, not a spin
  assert.ok(calls <= 5); // bounded (3 errors + a couple more for safety)
});

test("loop: stop() cancels a run without starting a new cycle", async () => {
  let n = 0;
  const h = harness({ routes: authRoutes({ "/oauth/device/token": () => { n++; return [n >= 3 ? 418 : 400, null]; } }) });
  const run = h.loop.start();
  await new Promise((r) => setTimeout(r, 10)); // let a few polls happen
  h.loop.stop();
  await run;
  assert.strictEqual(h.loop.status().state, "stopped");
  const polls = h.log.filter((l) => l.p === "/oauth/device/token").length;
  assert.ok(polls >= 1 && polls < 10); // bounded, not runaway
});

test("loop: corrupt token store fails closed — run stops with clear error, file untouched", async () => {
  const f = tmpFile();
  const s = createStore(f, KEY);
  s.save({ access_token: "a", refresh_token: "r", expires_at: 1 });
  fs.writeFileSync(f, "garbage");
  let codeCalls = 0;
  const h = harness({ store: s, routes: {
    "/oauth/device/code": () => { codeCalls++; return [200, { device_code: "dc", user_code: "UC", verification_url: "u", expires_in: 600, interval: 5 }]; },
    "/oauth/device/token": () => [400, null],
  } });
  await h.loop.start();
  assert.strictEqual(h.loop.status().state, "stopped");
  assert.ok(h.logs.some((m) => /token|store|failed/i.test(m)));
  assert.strictEqual(fs.readFileSync(f, "utf8"), "garbage"); // never silently overwritten
  assert.strictEqual(codeCalls, 0); // fails closed before any network call
});

test("loop: status() before start reports idle; second start() is a no-op", async () => {
  const h = harness({ routes: authRoutes({ "/oauth/device/token": () => [200, { access_token: "a", refresh_token: "r", expires_in: 100 }] }) });
  assert.strictEqual(h.loop.status().state, "idle");
  const a = h.loop.start();
  const b = h.loop.start(); // concurrent start does not double-run
  await Promise.all([a, b]);
  assert.strictEqual(h.log.filter((l) => l.p === "/oauth/device/code").length, 1);
});
test("loop: local expiry (no 410) counts toward maxRegenerations and backs off", async () => {
  let codes = 0;
  const h = harness({ routes: {
    "/oauth/device/code": () => [200, { device_code: "SECRET_DC", user_code: "UC-" + (++codes), verification_url: "https://trakt.tv/activate", expires_in: 10, interval: 5 }],
    "/oauth/device/token": () => [400, null], // always pending; code expires locally
  }, options: { maxRegenerations: 2 } });
  await h.loop.start();
  assert.strictEqual(h.loop.status().state, "stopped");
  assert.strictEqual(codes, 2); // bounded, not forever
  assert.ok(h.sleeps.includes(30000)); // regen backoff applied
  assert.ok(h.logs.some((m) => /giving up/.test(m)));
});

test("loop: re-checks hasTokens before requesting a new code and stops if authorized", async () => {
  let codes = 0;
  const s = createStore(tmpFile(), KEY);
  const h = harness({ store: s, routes: {
    "/oauth/device/code": () => [200, { device_code: "SECRET_DC", user_code: "UC-" + (++codes), verification_url: "https://trakt.tv/activate", expires_in: 600, interval: 5 }],
    "/oauth/device/token": () => {
      s.save({ access_token: "a", refresh_token: "r", expires_at: Date.now() + 86400000 }); // authorized elsewhere
      return [410, null];
    },
  } });
  await h.loop.start();
  assert.strictEqual(codes, 1);
  assert.strictEqual(h.loop.status().state, "already_authorized");
});

test("loop: onAuthorized listeners fire on success; status reports running", async () => {
  const h = harness({ routes: authRoutes({ "/oauth/device/token": () => [200, { access_token: "a", refresh_token: "r", expires_in: 100 }] }) });
  let fired = 0;
  h.loop.onAuthorized(() => fired++);
  const run = h.loop.start();
  assert.strictEqual(h.loop.status().running, true);
  await run;
  assert.strictEqual(h.loop.status().running, false);
  assert.strictEqual(fired, 1);
});
