"use strict";
const test = require("node:test");
const assert = require("node:assert");
const { parseId, safeUrl, upstreamUrl, toStreams, getStreams } = require("../../src/anime/addon");
const { createServer } = require("../../src/anime/server");

const MEGA = { sub: { sources: [{ url: "https://cdn.example.com/a/master.m3u8?token=x", quality: "auto", isM3U8: true }],
  subtitles: [{ file: "https://subs.example.com/eng.vtt", label: "English", kind: "captions" }, { file: "https://x.example.com/t.vtt", kind: "thumbnails" }],
  headers: { Referer: "https://megaplay.buzz/" } } };
const GG = { sub: { sources: [{ url: "https://www.animegg.org/play/1/video.mp4", quality: "720p", isM3U8: false },
  { url: "http://127.0.0.1/evil", quality: "1080p" }, { url: "file:///etc/passwd" }], headers: { Referer: "https://www.animegg.org/" } } };

test("parseId accepts only explicit anilist ids", () => {
  assert.deepStrictEqual(parseId("anilist:21:5"), { anilistId: 21, episode: 5 });
  assert.deepStrictEqual(parseId("anilist:21"), { anilistId: 21, episode: 1 });
  for (const bad of ["tt0388629:1:1", "kitsu:1:1", "anilist:0:1", "anilist:21:1:2", "anilist:21/../x:1", "anilist:abc:1", "anilist:21:0"])
    assert.strictEqual(parseId(bad), null, bad);
});

test("upstream url fixed host and provider enum", () => {
  assert.strictEqual(upstreamUrl(21, 1, "megaplay"), "https://core.justanime.to/api/watch/21/episode/1/megaplay");
  assert.throws(() => upstreamUrl(21, 1, "../../x"));
});

test("safeUrl blocks private/non-https", () => {
  for (const u of ["http://a.com/x", "https://127.0.0.1/", "https://10.0.0.5/", "https://192.168.1.1/", "https://[::1]/",
    "https://localhost/", "https://169.254.169.254/", "https://u:p@a.com/", "https://a.com:8080/", "javascript:alert(1)"])
    assert.strictEqual(safeUrl(u), null, u);
  assert.ok(safeUrl("https://www.animegg.org/play/1/video.mp4"));
});

test("toStreams maps and filters", () => {
  const m = toStreams(MEGA, "megaplay");
  assert.strictEqual(m.length, 1);
  assert.deepStrictEqual(m[0].behaviorHints.proxyHeaders, { request: { Referer: "https://megaplay.buzz/" } });
  assert.strictEqual(m[0].subtitles.length, 1);
  const g = toStreams(GG, "animegg");
  assert.strictEqual(g.length, 1);
  assert.strictEqual(toStreams(null, "x").length, 0);
});

test("getStreams uses headers, no redirects, rejects bad ids without fetch", async () => {
  const calls = [];
  const fake = async (url, opts) => { calls.push({ url, opts });
    return { ok: true, text: async () => JSON.stringify(url.endsWith("megaplay") ? MEGA : GG) }; };
  const s = await getStreams("anilist:21:1", fake);
  assert.strictEqual(s.length, 2);
  assert.strictEqual(calls[0].opts.headers.Origin, "https://justanime.to");
  assert.strictEqual(calls[0].opts.redirect, "error");
  calls.length = 0;
  assert.deepStrictEqual(await getStreams("bogus:1:1", fake), []);
  assert.strictEqual(calls.length, 0);
});

test("http server routes", async () => {
  const srv = createServer(async (id) => (id === "anilist:21:1" ? [{ url: "https://a.com/x" }] : []));
  await new Promise((r) => srv.listen(0, r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const man = await (await fetch(`${base}/manifest.json`)).json();
  assert.ok(man.idPrefixes.includes("tt") && man.idPrefixes.includes("anilist:"));
  const st = await (await fetch(`${base}/stream/series/anilist%3A21%3A1.json`)).json();
  assert.strictEqual(st.streams.length, 1);
  assert.strictEqual((await fetch(`${base}/proxy?url=http://x`)).status, 404);
  assert.strictEqual((await fetch(`${base}/manifest.json`, { method: "POST" })).status, 405);
  for (const n of ["index.m3u8", "media.mp4", "seg.ts", "seg.m4s", "key.bin"])  // relay disabled in tests (no PUBLIC_URL) -> route exists, 404 JSON
    assert.strictEqual((await (await fetch(`${base}/relay/${"A".repeat(30)}.${"B".repeat(43)}/${n}`)).json()).error, "relay disabled", n);
  assert.strictEqual((await fetch(`${base}/relay/${"A".repeat(30)}.${"B".repeat(43)}/evil.sh`)).status, 404);
  srv.close();
});

const { maxResolution, heightLabel, probeResolution, _resCache } = require("../../src/anime/addon");
const MASTER = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360\nlow.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080\nhi.m3u8\n";

test("maxResolution parses master playlist heights", () => {
  assert.strictEqual(maxResolution(MASTER), "1080p");
  assert.strictEqual(maxResolution("#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=1280x720\na\n"), "720p");
  assert.strictEqual(maxResolution("#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=3840x2160\na\n"), "2160p");
  assert.strictEqual(maxResolution("#EXTM3U\nseg.ts\n"), null);
  assert.strictEqual(maxResolution(null), null);
  assert.strictEqual(heightLabel(1080), "1080p"); assert.strictEqual(heightLabel(1440), "1440p");
  assert.strictEqual(heightLabel(576), "576p"); assert.strictEqual(heightLabel(480), "480p"); assert.strictEqual(heightLabel(360), "360p");
});

test("probeResolution caches and falls back without throwing", async () => {
  _resCache.clear();
  let n = 0;
  const ok = async () => { n++; return { ok: true, text: async () => MASTER }; };
  assert.strictEqual(await probeResolution("https://cdn.example.com/m.m3u8", null, ok), "1080p");
  assert.strictEqual(await probeResolution("https://cdn.example.com/m.m3u8", null, ok), "1080p");
  assert.strictEqual(n, 1);
  assert.strictEqual(await probeResolution("https://cdn.example.com/x.m3u8", null, async () => { throw new Error("net"); }), null);
  assert.strictEqual(await probeResolution("https://cdn.example.com/y.m3u8", null, async () => ({ ok: false })), null);
});

test("stream labels carry resolution, subtitle and dub tokens", async () => {
  _resCache.clear();
  const data = { sub: MEGA.sub, dub: { sources: [{ url: "https://cdn.example.com/d/master.m3u8", quality: "auto", isM3U8: true }], subtitles: MEGA.sub.subtitles } };
  const gg = { sub: { sources: [{ url: "https://www.animegg.org/play/1/video.mp4", quality: "360p", isM3U8: false }] } };
  const fake = async (url) => url.includes("justanime")
    ? { ok: true, text: async () => JSON.stringify(url.endsWith("megaplay") ? data : gg) }
    : { ok: true, text: async () => MASTER };
  const s = await getStreams("anilist:21:3", fake);
  assert.strictEqual(s.length, 3);
  for (const st of s) { assert.match(st.name, /E03/); assert.strictEqual(st.title, st.description); }
  const [sub, dub, g] = s;
  for (const f of [sub.name, sub.title]) { assert.match(f, /1080p/); assert.match(f, /ESub/); assert.match(f, /English Sub/); }
  for (const f of [dub.name, dub.title]) { assert.match(f, /1080p/); assert.match(f, /Dubbed/); assert.match(f, /ESub/); }
  for (const f of [g.name, g.title]) { assert.match(f, /360p/); assert.match(f, /ESub/); assert.doesNotMatch(f, /Dub/); }
  assert.strictEqual(sub.behaviorHints.bingeGroup, "anibee-megaplay-sub-auto");
  assert.strictEqual(sub.subtitles.length, 1); assert.ok(!g.subtitles);
});

test("unreachable playlist falls back to provider label", async () => {
  _resCache.clear();
  const fake = async (url) => url.includes("justanime")
    ? { ok: true, text: async () => JSON.stringify(url.endsWith("megaplay") ? MEGA : null) }
    : (() => { throw new Error("down"); })();
  const s = await getStreams("anilist:21:1", fake);
  assert.strictEqual(s.length, 1);
  assert.match(s[0].name, /\bauto\b|1080p/);
});
