"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createStore } = require("../../src/trakt-recommendation/store");
const { createClient } = require("../../src/trakt-recommendation/trakt");
const { createServer } = require("../../src/trakt-recommendation/server");

const KEY = "test-secret-key-0123456789";
const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "trakt-")), "tok.enc");

function fakeFetch(routes, log = []) {
  return async (url, opts) => {
    const u = new URL(url);
    const p = u.pathname + u.search;
    // OAuth endpoints live on auth.trakt.tv; data endpoints on api.trakt.tv.
    const wantHost = p.startsWith("/oauth/") ? "auth.trakt.tv" : "api.trakt.tv";
    if (u.protocol !== "https:" || u.host !== wantHost) throw new Error(`wrong host for ${p}: ${u.host}`);
    log.push({ p, opts });
    const key = Object.keys(routes).find((k) => p.startsWith(k));
    const [status, body] = key ? routes[key](opts) : [404, null];
    return { status, text: async () => (body == null ? "" : JSON.stringify(body)) };
  };
}

test("store encrypts at rest, 0600, rejects tamper and wrong key", () => {
  const f = tmpFile();
  const s = createStore(f, KEY);
  assert.strictEqual(s.load(), null);
  s.save({ access_token: "SECRET_ACCESS", refresh_token: "SECRET_REFRESH", expires_at: 1 });
  const raw = fs.readFileSync(f, "utf8");
  assert.ok(!raw.includes("SECRET"));
  assert.strictEqual(fs.statSync(f).mode & 0o777, 0o600);
  assert.strictEqual(s.load().access_token, "SECRET_ACCESS");
  assert.throws(() => createStore(f, "another-wrong-key-xyz").load());
  const j = JSON.parse(raw); j.ct = Buffer.from("x" + Buffer.from(j.ct, "base64").toString("latin1"), "latin1").toString("base64");
  fs.writeFileSync(f, JSON.stringify(j));
  assert.throws(() => s.load());
  assert.throws(() => createStore(f, "short"));
});

test("device flow saves tokens; poll statuses mapped", async () => {
  const s = createStore(tmpFile(), KEY);
  let code = 400;
  const c = createClient({ clientId: "id", clientSecret: "sec", store: s, fetchImpl: fakeFetch({
    "/oauth/device/code": () => [200, { device_code: "dc", user_code: "UC", verification_url: "https://trakt.tv/activate", expires_in: 600, interval: 5 }],
    "/oauth/device/token": () => [code, code === 200 ? { access_token: "a", refresh_token: "r", expires_in: 7776000, created_at: Math.floor(Date.now() / 1000) } : null],
  }) });
  assert.strictEqual((await c.startDevice()).user_code, "UC");
  assert.strictEqual(await c.pollDevice("dc"), "pending");
  code = 429; assert.strictEqual(await c.pollDevice("dc"), "slow_down");
  code = 418; assert.strictEqual(await c.pollDevice("dc"), "denied");
  code = 200; assert.strictEqual(await c.pollDevice("dc"), "authorized");
  assert.strictEqual(s.load().access_token, "a");
  assert.strictEqual(await c.accessToken(), "a");
});

test("public client device authorization and refresh omit client secret", async () => {
  const s = createStore(tmpFile(), KEY);
  const log = [];
  const c = createClient({ clientId: "id", store: s, now: () => 1000000, fetchImpl: fakeFetch({
    "/oauth/device/code": () => [200, { device_code: "dc" }],
    "/oauth/device/token": () => [200, { access_token: "a", refresh_token: "r", expires_in: 1 }],
    "/oauth/token": () => [200, { access_token: "new", refresh_token: "r2", expires_in: 100000 }],
  }, log) });
  await c.startDevice();
  assert.strictEqual(await c.pollDevice("dc"), "authorized");
  assert.strictEqual(await c.accessToken(), "new");
  assert.deepStrictEqual(JSON.parse(log[0].opts.body), { client_id: "id" });
  assert.deepStrictEqual(JSON.parse(log[1].opts.body), { code: "dc", client_id: "id" });
  assert.deepStrictEqual(JSON.parse(log[2].opts.body), { refresh_token: "r", client_id: "id", redirect_uri: "urn:ietf:wg:oauth:2.0:oob", grant_type: "refresh_token" });
  assert.strictEqual(s.load().refresh_token, "r2");
});

test("near-expiry token is refreshed", async () => {
  const s = createStore(tmpFile(), KEY);
  s.save({ access_token: "old", refresh_token: "r", expires_at: Date.now() + 1000 });
  const c = createClient({ clientId: "id", clientSecret: "sec", store: s, fetchImpl: fakeFetch({
    "/oauth/token": (o) => { assert.strictEqual(JSON.parse(o.body).grant_type, "refresh_token"); return [200, { access_token: "new", refresh_token: "r2", expires_in: 7776000 }]; },
  }) });
  assert.strictEqual(await c.accessToken(), "new");
  assert.strictEqual(s.load().refresh_token, "r2");
});

const RECS = [
  { title: "Watched", year: 2000, ids: { trakt: 1, imdb: "tt0000001" } },
  { title: "Fresh", year: 2010, overview: "o", genres: ["drama"], ids: { trakt: 2, imdb: "tt0000002" } },
  { title: "NoImdb", ids: { trakt: 3, imdb: null } },
];

function authedClient(watchedStatus = 200) {
  const s = createStore(tmpFile(), KEY);
  s.save({ access_token: "a", refresh_token: "r", expires_at: Date.now() + 30 * 86400000 });
  const log = [];
  const c = createClient({ clientId: "id", clientSecret: "sec", store: s, fetchImpl: fakeFetch({
    "/recommendations/movies": () => [200, RECS],
    "/sync/watched/movies": () => [watchedStatus, [{ movie: { ids: { trakt: 1 } } }]],
  }, log) });
  return { c, log };
}

test("recommendations exclude watched and non-imdb items", async () => {
  const { c, log } = authedClient();
  const r = await c.recommendations("movie", 10);
  assert.deepStrictEqual(r.map((i) => i.title), ["Fresh"]);
  assert.strictEqual(log[0].opts.headers.Authorization, "Bearer a");
  await assert.rejects(() => c.recommendations("anime"));
});

test("fails closed if watched history unavailable", async () => {
  await assert.rejects(() => authedClient(500).c.recommendations("movie"));
});

test("unauthorized client returns null", async () => {
  const c = createClient({ clientId: "id", clientSecret: "sec", store: createStore(tmpFile(), KEY), fetchImpl: fakeFetch({}) });
  assert.strictEqual(await c.recommendations("movie"), null);
});

async function withServer(opts, fn) {
  const srv = createServer(opts).listen(0);
  await new Promise((r) => srv.once("listening", r));
  try { await fn(`http://127.0.0.1:${srv.address().port}`); } finally { srv.close(); }
}

test("server: manifest, catalog, auth guard", async () => {
  const { c } = authedClient();
  await withServer({ client: c, adminToken: "admintoken123" }, async (base) => {
    const man = await (await fetch(`${base}/manifest.json`)).json();
    assert.deepStrictEqual(man.resources, ["catalog"]);
    const cat = await (await fetch(`${base}/catalog/movie/trakt-recommendations-movie.json`)).json();
    assert.deepStrictEqual(cat.metas.map((m) => m.id), ["tt0000002"]);
    assert.strictEqual(cat.metas[0].type, "movie");
    assert.strictEqual((await fetch(`${base}/catalog/series/trakt-recommendations-movie.json`)).status, 404);
    assert.strictEqual((await fetch(`${base}/auth/start`, { method: "POST" })).status, 401);
    assert.strictEqual((await fetch(`${base}/auth/start`, { method: "POST", headers: { Authorization: "Bearer wrong" } })).status, 401);
    assert.strictEqual((await fetch(`${base}/auth/start`)).status, 405);
    const poll = await fetch(`${base}/auth/poll`, { method: "POST", headers: { Authorization: "Bearer admintoken123" } });
    assert.strictEqual(poll.status, 409);
  });
});

test("server: auth disabled without ADMIN_TOKEN; device_code never exposed", async () => {
  const s = createStore(tmpFile(), KEY);
  const c = createClient({ clientId: "id", clientSecret: "sec", store: s, fetchImpl: fakeFetch({
    "/oauth/device/code": () => [200, { device_code: "SECRET_DC", user_code: "UC", verification_url: "u", expires_in: 600, interval: 5 }],
    "/oauth/device/token": () => [400, null],
  }) });
  await withServer({ client: c }, async (base) => {
    assert.strictEqual((await fetch(`${base}/auth/start`, { method: "POST", headers: { Authorization: "Bearer " } })).status, 401);
  });
  await withServer({ client: c, adminToken: "adm" }, async (base) => {
    const H = { method: "POST", headers: { Authorization: "Bearer adm" } };
    const txt = await (await fetch(`${base}/auth/start`, H)).text();
    assert.ok(txt.includes("UC") && !txt.includes("SECRET_DC"));
    assert.deepStrictEqual(await (await fetch(`${base}/auth/poll`, H)).json(), { status: "pending" });
    const cat = await (await fetch(`${base}/catalog/movie/trakt-recommendations-movie.json`)).json();
    assert.deepStrictEqual(cat.metas, []);
  });
});

test("concurrent accessToken calls share a single refresh", async () => {
  const s = createStore(tmpFile(), KEY);
  s.save({ access_token: "old", refresh_token: "r", expires_at: Date.now() + 1000 });
  let refreshes = 0;
  const c = createClient({ clientId: "id", clientSecret: "sec", store: s, fetchImpl: fakeFetch({
    "/oauth/token": () => { refreshes++; return [200, { access_token: "new" + refreshes, refresh_token: "r" + refreshes, expires_in: 7776000 }]; },
  }) });
  const got = await Promise.all([c.accessToken(), c.accessToken(), c.accessToken()]);
  assert.strictEqual(refreshes, 1);
  assert.deepStrictEqual(got, ["new1", "new1", "new1"]);
  // after settling, a later call does not reuse a stale in-flight promise
  assert.strictEqual(await c.accessToken(), "new1");
  assert.strictEqual(refreshes, 1);
});

test("corrupt token file fails closed and is not silently overwritten", async () => {
  const f = tmpFile();
  const s = createStore(f, KEY);
  s.save({ access_token: "a", refresh_token: "r", expires_at: 1 });
  fs.writeFileSync(f, "garbage");
  const c = createClient({ clientId: "id", clientSecret: "sec", store: s, fetchImpl: fakeFetch({
    "/oauth/device/token": () => [200, { access_token: "n", refresh_token: "nr", expires_in: 100 }],
  }) });
  await assert.rejects(() => c.recommendations("movie"));
  await assert.rejects(() => c.pollDevice("dc"));
  assert.strictEqual(fs.readFileSync(f, "utf8"), "garbage");
});

test("server enforces device polling interval and slow_down backoff", async () => {
  const s = createStore(tmpFile(), KEY);
  let polls = 0, code = 400;
  const c = createClient({ clientId: "id", clientSecret: "sec", store: s, fetchImpl: fakeFetch({
    "/oauth/device/code": () => [200, { device_code: "dc", user_code: "UC", verification_url: "u", expires_in: 600, interval: 5 }],
    "/oauth/device/token": () => { polls++; return [code, null]; },
  }) });
  let t = 1_000_000;
  await withServer({ client: c, adminToken: "adm", now: () => t }, async (base) => {
    const H = { method: "POST", headers: { Authorization: "Bearer adm" } };
    await fetch(`${base}/auth/start`, H);
    const first = await fetch(`${base}/auth/poll`, H);
    assert.deepStrictEqual(await first.json(), { status: "pending" });
    t += 1000; // too early
    const early = await fetch(`${base}/auth/poll`, H);
    assert.strictEqual(early.status, 429);
    assert.ok(Number(early.headers.get("retry-after")) >= 4);
    assert.strictEqual(polls, 1);
    t += 4000; code = 429;
    assert.deepStrictEqual(await (await fetch(`${base}/auth/poll`, H)).json(), { status: "slow_down" });
    assert.strictEqual(polls, 2);
    t += 5000; // interval grew to 10s after slow_down
    assert.strictEqual((await fetch(`${base}/auth/poll`, H)).status, 429);
    t += 5000; code = 400;
    assert.deepStrictEqual(await (await fetch(`${base}/auth/poll`, H)).json(), { status: "pending" });
    assert.strictEqual(polls, 3);
  });
});

test("server: /auth/start returns 409 while background loop runs; loop success clears cache", async () => {
  let starts = 0;
  let recs = [{ title: "A", year: 1, ids: { imdb: "tt0000001" } }];
  const client = { startDevice: async () => { starts++; return { device_code: "dc", user_code: "U", verification_url: "v", expires_in: 600, interval: 5 }; },
    recommendations: async () => recs };
  let running = true;
  const listeners = [];
  const authLoop = { status: () => ({ state: "idle", running }), onAuthorized: (fn) => listeners.push(fn) };
  await withServer({ client, adminToken: "admintoken123", authLoop }, async (base) => {
    const r = await fetch(`${base}/auth/start`, { method: "POST", headers: { Authorization: "Bearer admintoken123" } });
    assert.strictEqual(r.status, 409);
    assert.strictEqual(starts, 0);
    const first = await (await fetch(`${base}/catalog/movie/trakt-recommendations-movie.json`)).json();
    recs = [{ title: "B", year: 2, ids: { imdb: "tt0000002" } }];
    listeners.forEach((f) => f());
    const second = await (await fetch(`${base}/catalog/movie/trakt-recommendations-movie.json`)).json();
    assert.notDeepStrictEqual(first.metas.map((m) => m.id), second.metas.map((m) => m.id));
    running = false;
    const ok = await fetch(`${base}/auth/start`, { method: "POST", headers: { Authorization: "Bearer admintoken123" } });
    assert.strictEqual(ok.status, 200);
    assert.strictEqual(starts, 1);
  });
});
