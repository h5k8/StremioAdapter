"use strict";
const test = require("node:test");
const assert = require("node:assert");
const { manifest, langCode, toSubtitles, toStreams } = require("../../src/anime/addon");
const { createServer } = require("../../src/anime/server");

const SUBS = [
  { file: "https://s.mysubsplay.com/ara.vtt", label: "Arabic", kind: "captions" },
  { file: "https://s.mysubsplay.com/forced.vtt", label: "English (Forced)", kind: "captions" },
  { file: "https://s.mysubsplay.com/cc.vtt", label: "English (CC)", kind: "captions" },
  { file: "https://s.mysubsplay.com/en.vtt", label: "English", kind: "captions" },
  { file: "https://s.mysubsplay.com/cr.vtt", label: "English (CR English)", kind: "captions" },
  { file: "https://s.mysubsplay.com/pt.vtt", label: "Portuguese (Brazil)", kind: "captions" },
];
const DATA = {
  sub: { sources: [{ url: "https://cdn.example.com/m.m3u8", quality: "auto" }], subtitles: SUBS, headers: { Referer: "https://megaplay.buzz/" } },
  dub: { sources: [{ url: "https://cdn.example.com/d.m3u8", quality: "auto" }], subtitles: [SUBS[1]], headers: { Referer: "https://megaplay.buzz/" } },
};

test("manifest declares subtitles resource with stream types/prefixes", () => {
  assert.ok(manifest.resources.includes("subtitles"));
  assert.ok(manifest.resources.includes("stream"));
});

test("langCode maps provider labels to ISO 639-2", () => {
  const cases = { "English (CR English)": "eng", English: "eng", "English (CC)": "eng", "Portuguese (Brazil)": "por",
    "Spanish (Latin America)": "spa", Arabic: "ara", French: "fra", German: "deu", Italian: "ita", Russian: "rus",
    "Chinese (Simplified)": "zho", Japanese: "jpn", Klingon: "und", "": "und" };
  for (const [k, v] of Object.entries(cases)) assert.strictEqual(langCode(k), v, k);
});

test("toSubtitles: English first (full, CC), forced excluded for SUB, unique stable ids", () => {
  const s = toSubtitles(toStreams(DATA, "megaplay", 1));
  const urls = s.map((x) => x.url.split("/").pop());
  assert.deepStrictEqual(urls.slice(0, 3), ["cr.vtt", "en.vtt", "cc.vtt"]);
  assert.strictEqual(urls[3], "forced.vtt"); // only from DUB, last English entry
  assert.strictEqual(urls.filter((u) => u === "forced.vtt").length, 1);
  assert.ok(s.every((x) => /^[a-z]{3}$/.test(x.lang) && x.id && x.url));
  assert.strictEqual(new Set(s.map((x) => x.id)).size, s.length);
  assert.deepStrictEqual(toSubtitles(toStreams(DATA, "megaplay", 1)).map((x) => x.id), s.map((x) => x.id));
  assert.deepStrictEqual(toSubtitles([]), []);
});

async function withServer(impl, fn) {
  const srv = createServer(impl);
  await new Promise((r) => srv.listen(0, r));
  try { return await fn(`http://127.0.0.1:${srv.address().port}`); } finally { srv.close(); }
}

test("subtitles route: both URL forms, cache shared with stream route", async () => {
  let calls = 0;
  const impl = async () => { calls++; return toStreams(DATA, "megaplay", 1); };
  await withServer(impl, async (b) => {
    const st = await (await fetch(`${b}/stream/series/anilist:21:1.json`)).json();
    assert.ok(st.streams.length);
    const r1 = await fetch(`${b}/subtitles/series/anilist:21:1.json`);
    assert.strictEqual(r1.status, 200);
    const j1 = await r1.json();
    assert.strictEqual(j1.subtitles[0].lang, "eng");
    const r2 = await fetch(`${b}/subtitles/series/anilist:21:1/videoHash=abc&filename=x.mkv.json`);
    assert.strictEqual(r2.status, 200);
    assert.deepStrictEqual(await r2.json(), j1);
    assert.strictEqual(calls, 1);
  });
});

test("subtitles concurrent requests share one in-flight lookup", async () => {
  let calls = 0;
  const impl = async () => { calls++; await new Promise((r) => setTimeout(r, 50)); return toStreams(DATA, "megaplay", 1); };
  await withServer(impl, async (b) => {
    await Promise.all([fetch(`${b}/stream/series/anilist:22:1.json`), fetch(`${b}/subtitles/series/anilist:22:1.json`)]);
    assert.strictEqual(calls, 1);
  });
});

test("subtitles failure path returns 200 with empty list", async () => {
  await withServer(async () => { throw new Error("boom"); }, async (b) => {
    const r = await fetch(`${b}/subtitles/series/anilist:23:1.json`);
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(await r.json(), { subtitles: [] });
  });
});
