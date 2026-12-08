"use strict";
const test = require("node:test");
const assert = require("node:assert");
const http = require("node:http");
const relay = require("../../src/anime/relay");
const { toStreams } = require("../../src/anime/addon");
const { createServer } = require("../../src/anime/server");

const REF = "https://megaplay.buzz/";
const SUB = "https://s.mysubsplay.com/x/en.vtt";

function mockRes() {
  const r = { status: 0, headers: {}, body: "" };
  r.writeHead = (s, h = {}) => { r.status = s; Object.assign(r.headers, Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v]))); };
  r.end = (b) => { if (b) r.body += b; };
  return r;
}
const okFetch = (body, ct = "text/vtt", calls = []) => async (url, opts) => { calls.push({ url, opts }); return new Response(body, { status: 200, headers: { "content-type": ct } }); };

test("subRelayUrl: signed relay URL, extension preserved, token is subtitle-kind only", () => {
  const u = relay.subRelayUrl("http://h:7000/", SUB, REF);
  const m = /^http:\/\/h:7000\/relay\/([^/]+)\/sub\.vtt$/.exec(u);
  assert.ok(m);
  assert.match(relay.subRelayUrl("http://h:7000", "https://s.mysubsplay.com/a.srt", REF), /\/sub\.srt$/);
  const v = relay.verify(m[1], Date.now(), "sub");
  assert.strictEqual(v.url, SUB); assert.strictEqual(v.referer, REF);
  assert.strictEqual(relay.verify(m[1]), null, "subtitle token not usable on stream relay");
  assert.strictEqual(relay.verify(relay.sign("https://cdn.example.com/a.m3u8", REF), Date.now(), "sub"), null, "stream token not usable on sub relay");
  assert.strictEqual(relay.subRelayUrl("http://h", "https://evil.example.com/a.vtt", REF), null, "non-allowlisted host not signed");
});

test("handleSub: sends Referer/Origin/UA upstream, sets Content-Type, passes body", async () => {
  const calls = [], tok = /\/relay\/([^/]+)\//.exec(relay.subRelayUrl("http://h", SUB, REF))[1];
  const res = mockRes();
  await relay.handleSub({ headers: {} }, res, tok, "sub.vtt", { fetchImpl: okFetch("WEBVTT\n\n1\n00:00.000 --> 00:01.000\nhi", "text/html", calls) });
  assert.strictEqual(res.status, 200);
  assert.match(res.headers["content-type"], /^text\/vtt/);
  assert.ok(res.body.startsWith("WEBVTT"));
  assert.strictEqual(calls[0].url, SUB);
  assert.strictEqual(calls[0].opts.headers.Referer, REF);
  assert.strictEqual(calls[0].opts.headers.Origin, "https://megaplay.buzz");
  assert.match(calls[0].opts.headers["User-Agent"], /Mozilla/);
  assert.ok(calls[0].opts.signal);
  const tok2 = /\/relay\/([^/]+)\//.exec(relay.subRelayUrl("http://h", "https://s.mysubsplay.com/a.srt", REF))[1];
  const r2 = mockRes();
  await relay.handleSub({ headers: {} }, r2, tok2, "sub.srt", { fetchImpl: okFetch("1\n00:00:00,000 --> 00:00:01,000\nhi") });
  assert.match(r2.headers["content-type"], /^application\/x-subrip/);
});

test("handleSub: rejects bad/expired/wrong-kind signatures and non-allowlisted hosts without fetching", async () => {
  const calls = [], f = okFetch("WEBVTT", "text/vtt", calls);
  const good = /\/relay\/([^/]+)\//.exec(relay.subRelayUrl("http://h", SUB, REF))[1];
  const [p] = good.split(".");
  const bad = [`${p}.${"A".repeat(43)}`, relay.sign(SUB, REF, Date.now() - 7 * 3600e3, "sub"), relay.sign(SUB, REF),
    relay.sign("https://evil.example.com/a.vtt", REF, Date.now(), "sub"), relay.sign("https://mysubsplay.com.evil.io/a.vtt", REF, Date.now(), "sub")];
  for (const t of bad) { const r = mockRes(); await relay.handleSub({ headers: {} }, r, t, "sub.vtt", { fetchImpl: f }); assert.strictEqual(r.status, 403); }
  assert.strictEqual(calls.length, 0);
});

test("handleSub: enforces size cap and maps upstream errors to 502", async () => {
  const tok = /\/relay\/([^/]+)\//.exec(relay.subRelayUrl("http://h", SUB, REF))[1];
  const r = mockRes();
  await relay.handleSub({ headers: {} }, r, tok, "sub.vtt", { fetchImpl: okFetch("WEBVTT\n" + "x".repeat(relay.MAX_SUB + 10)) });
  assert.strictEqual(r.status, 502);
  const r2 = mockRes();
  await relay.handleSub({ headers: {} }, r2, tok, "sub.vtt", { fetchImpl: async () => new Response("<html>cf</html>", { status: 403 }) });
  assert.strictEqual(r2.status, 502);
  const r3 = mockRes();
  await relay.handleSub({ headers: {} }, r3, tok, "sub.vtt", { fetchImpl: async () => { throw new Error("timeout"); } });
  assert.strictEqual(r3.status, 502);
});

test("server: /subtitles and stream subtitles arrays are rewritten to signed relay URLs", async () => {
  const data = { sub: { sources: [{ url: "https://cdn.example.com/m.m3u8" }], headers: { Referer: REF },
    subtitles: [{ file: SUB, label: "English", kind: "captions" }, { file: "https://evil.example.com/e.vtt", label: "Arabic", kind: "captions" }] } };
  const srv = createServer(async () => toStreams(data, "megaplay", 1), { publicUrl: "http://h:7000" });
  await new Promise((r) => srv.listen(0, r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const subs = (await (await fetch(`${base}/subtitles/series/anilist%3A1%3A1.json`)).json()).subtitles;
  assert.strictEqual(subs.length, 1, "non-allowlisted subtitle host dropped");
  const m = /^http:\/\/h:7000\/relay\/([^/]+)\/sub\.vtt$/.exec(subs[0].url);
  assert.ok(m); assert.strictEqual(relay.verify(m[1], Date.now(), "sub").url, SUB);
  assert.strictEqual(subs[0].lang, "eng");
  const st = (await (await fetch(`${base}/stream/series/anilist%3A1%3A1.json`)).json()).streams[0];
  assert.match(st.url, /\/relay\/[^/]+\/index\.m3u8$/);
  assert.strictEqual(st.subtitles.length, 1);
  assert.match(st.subtitles[0].url, /^http:\/\/h:7000\/relay\/[^/]+\/sub\.vtt$/);
  // route accepts sub.srt / sub.vtt and rejects forged tokens with 403
  assert.strictEqual((await fetch(`${base}/relay/${"A".repeat(30)}.${"B".repeat(43)}/sub.srt`)).status, 403);
  srv.close();
});
