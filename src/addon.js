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
  version: "0.3.0",
  name: "AniBee (JustAnime)",
  description: "Streams from JustAnime MegaPlay/AnimeGG. Accepts IMDb, TMDB, Kitsu, MAL and AniList IDs (anime only).",
  resources: ["stream"],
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

function toStreams(data, provider) {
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
      const stream = {
        name: `AniBee\n${provider === "megaplay" ? "MegaPlay" : "AnimeGG"}`,
        title: `${lang.toUpperCase()} ${quality}${src.isM3U8 ? " HLS" : ""}`,
        url,
        behaviorHints: { notWebReady: true, bingeGroup: `anibee-${provider}-${lang}-${quality}` },
      };
      if (referer) stream.behaviorHints.proxyHeaders = { request: { Referer: referer } };
      if (subtitles.length) stream.subtitles = subtitles;
      out.push(stream);
    }
  }
  return out;
}

async function getStreams(id, fetchImpl = fetch, type = "series") {
  const p = parseId(id) || (await mapping.resolve(type, id, fetchImpl));
  if (!p) return [];
  const results = await Promise.all(PROVIDERS.map((pr) => fetchProvider(p.anilistId, p.episode, pr, fetchImpl)));
  return results.flatMap((d, i) => toStreams(d, PROVIDERS[i]));
}

module.exports = { manifest, parseId, safeUrl, isPrivateHost, upstreamUrl, toStreams, getStreams, PROVIDERS };
