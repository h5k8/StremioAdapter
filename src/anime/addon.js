"use strict";
// Core logic: ID parsing, upstream fetch, response sanitisation. No dependencies.
const net = require("node:net");
const mapping = require("./mapping");

const UPSTREAM_BASE = "https://core.justanime.to/api/watch";
const PROVIDERS = ["megaplay", "animegg"];
const UPSTREAM_HEADERS = {
  Origin: "https://justanime.to",
  Referer: "https://justanime.to/",
  "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36",
  Accept: "application/json",
};
const MAX_BODY = 256 * 1024;
const TIMEOUT_MS = 10000;

const manifest = {
  id: "community.anibee.justanime",
  version: "0.3.1",
  name: "Anime (JustAnime)",
  description: "Streams from JustAnime MegaPlay/AnimeGG. Accepts IMDb, TMDB, Kitsu, MAL and AniList IDs (anime only).",
  resources: ["stream", "subtitles"],
  types: ["series", "movie", "anime"],
  idPrefixes: ["tt", "tmdb:", "kitsu:", "mal:", "anilist:"],
  catalogs: [],
  behaviorHints: { configurable: false },
};

// Accept only anilist:<id>:<ep> (or anilist:<id> = episode 1, for movies). No season guessing.
function parseId(id) {
  const m = /^anilist:([1-9]\d{0,8})(?::([1-9]\d{0,4}))?$/.exec(String(id));
  if (!m) return null;
  return { anilistId: Number(m[1]), episode: m[2] ? Number(m[2]) : 1 };
}

function isPrivateHost(host) {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) return true;
  const v = net.isIP(h);
  if (v === 4) {
    const [a, b] = h.split(".").map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  if (v === 6) return true; // reject all IPv6 literals; upstream uses hostnames
  return false;
}

// Only pass through public https URLs. Prevents handing clients internal/odd-scheme URLs.
function safeUrl(u) {
  try {
    const url = new URL(u);
    if (url.protocol !== "https:" || url.username || url.password) return null;
    if (url.port && url.port !== "443") return null;
    if (isPrivateHost(url.hostname)) return null;
    return url.toString();
  } catch { return null; }
}

function safeHeaderValue(v) {
  return typeof v === "string" && v.length < 300 && /^[\x20-\x7e]+$/.test(v) ? v : null;
}

function upstreamUrl(anilistId, episode, provider) {
  if (!PROVIDERS.includes(provider)) throw new Error("bad provider");
  // All components are validated integers / fixed enum; host is constant (no SSRF surface).
  return `${UPSTREAM_BASE}/${anilistId}/episode/${episode}/${provider}`;
}

async function fetchProvider(anilistId, episode, provider, fetchImpl = fetch) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const res = await fetchImpl(upstreamUrl(anilistId, episode, provider), {
      headers: UPSTREAM_HEADERS, redirect: "error", signal: ctl.signal,
    });
    if (!res.ok) return null;
    const text = await res.text();
    if (text.length > MAX_BODY) return null;
    return JSON.parse(text);
  } catch { return null; } finally { clearTimeout(t); }
}

// --- Max-resolution probe for HLS master playlists (cached, short timeout, never throws) ---
const RES_TIMEOUT_MS = 2500, RES_TTL_MS = 6 * 3600 * 1000, RES_CACHE_MAX = 500, RES_MAX_BODY = 256 * 1024;
const _resCache = new Map();
function heightLabel(h) {
  for (const x of [2160, 1440, 1080, 720, 576, 480, 360]) if (h >= x * 0.9) return `${x}p`;
  return h > 0 ? `${h}p` : null;
}
function maxResolution(text) {
  if (typeof text !== "string") return null;
  let max = 0;
  for (const m of text.matchAll(/RESOLUTION=(\d{2,5})x(\d{2,5})/g)) max = Math.max(max, Number(m[2]));
  return max ? heightLabel(max) : null;
}
function cacheKey(url) { try { const u = new URL(url); return u.origin + u.pathname; } catch { return url; } }
async function probeResolution(url, referer, fetchImpl = fetch) {
  const key = cacheKey(url), hit = _resCache.get(key);
  if (hit && hit.exp > Date.now()) return hit.v;
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), RES_TIMEOUT_MS);
  let v = null;
  try {
    if (!safeUrl(url)) return null;
    const headers = { "User-Agent": UPSTREAM_HEADERS["User-Agent"] || "Mozilla/5.0" };
    if (referer) headers.Referer = referer;
    const res = await fetchImpl(url, { headers, redirect: "follow", signal: ctl.signal });
    if (res && res.ok) { const text = await res.text(); if (text.length <= RES_MAX_BODY) v = maxResolution(text); }
  } catch { v = null; } finally { clearTimeout(t); }
  if (_resCache.size >= RES_CACHE_MAX) _resCache.delete(_resCache.keys().next().value);
  _resCache.set(key, { v, exp: Date.now() + (v ? RES_TTL_MS : 5 * 60 * 1000) });
  return v;
}

// Release-style label so filename parsers (AIOStreams/PTT) pick up resolution, language and subs.
// English-sub claim: MegaPlay attaches an English captions track; SUB sources (incl. AnimeGG) are
// hardsubbed English releases, so SUB implies English subtitles. DUB without an English track gets no ESub.
function releaseLabel({ provider, lang, res, episode, hasEngTrack, hls }) {
  const prov = provider === "megaplay" ? "MegaPlay" : "AnimeGG";
  const ep = Number.isInteger(episode) ? ` E${String(episode).padStart(2, "0")}` : "";
  const tags = [res, "WEB-DL", hls ? "HLS" : "MP4", "AAC"];
  if (lang === "sub") tags.push("[SUB]", "Japanese");
  else tags.push("[DUB]", "Dubbed", "English");
  if (lang === "sub" || hasEngTrack) tags.push("ESub", "English Sub");
  return `[${prov}] Anime${ep} ${tags.filter(Boolean).join(" ")}`;
}

function toStreams(data, provider, episode) {
  const out = [];
  if (!data || typeof data !== "object") return out;
  for (const lang of ["sub", "dub"]) {
    const block = data[lang];
    if (!block || !Array.isArray(block.sources)) continue;
    const referer = safeHeaderValue(block.headers && block.headers.Referer);
    const subtitles = (Array.isArray(block.subtitles) ? block.subtitles : [])
      .filter((s) => s && s.kind === "captions")
      .map((s, i) => ({ id: `${provider}-${lang}-${i}`, url: safeUrl(s.file), lang: String(s.label || "unknown").slice(0, 40) }))
      .filter((s) => s.url);
    for (const src of block.sources.slice(0, 10)) {
      const url = src && safeUrl(src.url);
      if (!url) continue;
      const quality = String(src.quality || "auto").replace(/[^\w ]/g, "").slice(0, 12);
      const hasEngTrack = subtitles.some((x) => /^(en|eng|english)\b/i.test(x.lang));
      const label = releaseLabel({ provider, lang, res: quality, episode, hasEngTrack, hls: !!src.isM3U8 });
      const stream = {
        name: label,
        title: label,
        description: label,
        url,
        behaviorHints: { notWebReady: true, bingeGroup: `anibee-${provider}-${lang}-${quality}` },
      };
      if (referer) stream.behaviorHints.proxyHeaders = { request: { Referer: referer } };
      if (subtitles.length) stream.subtitles = subtitles;
      Object.defineProperty(stream, "_meta", { value: { provider, lang, episode, hasEngTrack, hls: !!src.isM3U8, referer }, enumerable: false });
      out.push(stream);
    }
  }
  return out;
}

// --- Stremio subtitles resource helpers ---
const LANGS = [["eng", /^(english|eng?)\b/i], ["por", /^(portugu[eê]s[ae]?|por?)\b/i], ["spa", /^(spanish|espa[nñ]ol|spa?)\b/i],
  ["ara", /^(arabic|ara?)\b/i], ["fra", /^(french|fran[cç]ais|fre|fra|fr)\b/i], ["deu", /^(german|deutsch|ger|deu|de)\b/i],
  ["ita", /^(italian|italiano|ita?)\b/i], ["rus", /^(russian|rus?)\b/i], ["zho", /^(chinese|zho|chi|zh)\b/i],
  ["jpn", /^(japanese|jpn|ja)\b/i], ["kor", /^(korean|kor|ko)\b/i], ["tur", /^(turkish|tur|tr)\b/i],
  ["ind", /^(indonesian|ind|id)\b/i], ["tha", /^(thai|tha|th)\b/i], ["vie", /^(vietnamese|vie|vi)\b/i],
  ["pol", /^(polish|pol|pl)\b/i], ["hin", /^(hindi|hin|hi)\b/i], ["msa", /^(malay|msa|ms)\b/i]];
function langCode(label) {
  const s = String(label || "").trim();
  for (const [c, re] of LANGS) if (re.test(s)) return c;
  return "und";
}
// English rank: 0 CR English, 1 plain/full English, 2 CC/SDH, 3 forced; non-English after.
function engRank(label) {
  if (/forced/i.test(label)) return 3;
  if (/\b(cc|sdh)\b/i.test(label)) return 2;
  if (/\bcr\b|crunchyroll/i.test(label)) return 0;
  return 1;
}
// Flatten stream-attached subtitles into one deduped, ordered list. Forced English is dropped for SUB
// (hardsubbed/full subs make it redundant) but kept, ranked last, when it only comes from DUB.
function toSubtitles(streams) {
  const seen = new Map();
  for (const st of streams || []) {
    const m = st && st._meta, subs = st && Array.isArray(st.subtitles) ? st.subtitles : [];
    for (const s of subs) {
      if (!s || !s.url) continue;
      const label = String(s.lang || ""), code = langCode(label);
      const dubOnly = m && m.lang === "dub";
      if (code === "eng" && engRank(label) === 3 && !dubOnly) continue;
      if (seen.has(s.url)) continue;
      seen.set(s.url, { id: `${s.id}`, url: s.url, lang: code, _label: label, _order: seen.size });
    }
  }
  const rank = (x) => (x.lang === "eng" ? engRank(x._label) : 4);
  const list = [...seen.values()].sort((a, b) => rank(a) - rank(b) || a._order - b._order);
  const ids = new Set();
  return list.map(({ id, url, lang }) => {
    let uid = `anibee-${id}`, n = 1;
    while (ids.has(uid)) uid = `anibee-${id}-${n++}`;
    ids.add(uid);
    return { id: uid, url, lang };
  });
}

async function getStreams(id, fetchImpl = fetch, type = "series") {
  const p = parseId(id) || (await mapping.resolve(type, id, fetchImpl));
  if (!p) return [];
  const results = await Promise.all(PROVIDERS.map((pr) => fetchProvider(p.anilistId, p.episode, pr, fetchImpl)));
  const streams = results.flatMap((d, i) => toStreams(d, PROVIDERS[i], p.episode));
  await Promise.all(streams.map(async (st) => {
    const m = st._meta;
    if (!m || !m.hls) return;
    const res = await probeResolution(st.url, m.referer, fetchImpl).catch(() => null);
    if (!res) return; // fallback: keep provider's label
    const label = releaseLabel({ ...m, res });
    st.name = st.title = st.description = label;
  }));
  return streams;
}

module.exports = { langCode, toSubtitles, maxResolution, heightLabel, probeResolution, releaseLabel, _resCache, manifest, parseId, safeUrl, isPrivateHost, upstreamUrl, toStreams, getStreams, PROVIDERS };
