"use strict";
const test = require("node:test");
const assert = require("node:assert");
const relay = require("../../src/anime/relay");

test("sign/verify round-trip, tamper and expiry rejected", () => {
  const t = relay.sign("https://cdn.example.com/a.m3u8", "https://megaplay.buzz/");
  assert.deepStrictEqual(relay.verify(t), { url: "https://cdn.example.com/a.m3u8", referer: "https://megaplay.buzz/" });
  const [p, m] = t.split(".");
  const forged = Buffer.from(JSON.stringify({ u: "https://evil.example.com/", r: null, e: Date.now() + 1e6 })).toString("base64url");
  assert.strictEqual(relay.verify(`${forged}.${m}`), null);
  assert.strictEqual(relay.verify(`${p}.${"A".repeat(43)}`), null);
  assert.strictEqual(relay.verify(relay.sign("https://a.example.com/x", null, Date.now() - 7 * 3600e3)), null);
  assert.strictEqual(relay.verify(relay.sign("http://10.0.0.1/x", null)), null);
  assert.strictEqual(relay.verify("garbage"), null);
});

test("relayUrl picks extension, playlist rewrite signs every URI and drops private ones", () => {
  assert.match(relay.relayUrl("http://h:7000", "https://c.example.com/p/master.m3u8?t=1", "r"), /^http:\/\/h:7000\/relay\/[^/]+\/index\.m3u8$/);
  assert.match(relay.relayUrl("http://h:7000", "https://c.example.com/v.mp4", "r"), /\/media\.mp4$/);
  assert.match(relay.relayUrl("http://h:7000", "https://c.example.com/s/abc.jpg", "r", "segment"), /\/seg\.ts$/);
  assert.match(relay.relayUrl("http://h:7000", "https://c.example.com/s/abc.m4s", "r", "segment"), /\/seg\.m4s$/);
  const pl = "#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"key.bin\"\n#EXTINF:4,\nseg1.ts\nhttps://other.example.com/seg2.ts\nhttp://192.168.1.1/x.ts\n";
  const out = relay.rewritePlaylist(pl, "https://c.example.com/p/index.m3u8", "https://megaplay.buzz/", "http://h:7000").split("\n");
  const urls = out.filter((l) => l.startsWith("http://h:7000/relay/"));
  assert.strictEqual(urls.length, 2);
  assert.ok(out[1].includes('URI="http://h:7000/relay/') && out[1].includes('/key.bin"'));
  assert.ok(urls[0].endsWith("/seg.ts"));
  assert.strictEqual(out[5], "#blocked");
  const tok = urls[0].split("/")[4];
  assert.deepStrictEqual(relay.verify(tok), { url: "https://c.example.com/p/seg1.ts", referer: "https://megaplay.buzz/" });
});

test("safeLookup refuses private answers", async () => {
  await assert.rejects(new Promise((res, rej) => relay.safeLookup("localhost", {}, (e, a) => (e ? rej(e) : res(a)))));
});

test("redirect targets: https public on high ports ok, private/low/db ports blocked", () => {
  assert.ok(relay.safeRedirect("https://s188.vidcache.net:8166/v.mp4"));
  for (const u of ["http://a.example.com:8166/", "https://127.0.0.1:8166/", "https://192.168.1.10:8443/", "https://a.example.com:22/", "https://a.example.com:6379/", "https://u:p@a.example.com/"])
    assert.strictEqual(relay.safeRedirect(u), null, u);
});
