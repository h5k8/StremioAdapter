"use strict";
// Maps IMDb / TMDB / Kitsu / MAL ids (+ season/episode) to AniList id + episode,
// using the Fribb anime-lists dataset (fixed URL, refreshed periodically).
const MAP_URL = "https://raw.githubusercontent.com/Fribb/anime-lists/master/anime-list-full.json";
const REFRESH_MS = 24 * 60 * 60 * 1000;
const MAX_BYTES = 64 * 1024 * 1024;
const SERIES_TYPES = new Set(["TV", "ONA", "TV_SHORT", "OVA", "SPECIAL"]);

let index = null;
let loading = null;
let loadedAt = 0;

function buildIndex(list) {
  const idx = { imdb: new Map(), tmdbTv: new Map(), tmdbMovie: new Map(), kitsu: new Map(), mal: new Map() };
  const push = (m, k, v) => { if (k == null) return; const a = m.get(String(k)); a ? a.push(v) : m.set(String(k), [v]); };
  for (const x of list) {
    if (!x || !x.anilist_id) continue;
    const e = {
      anilist: Number(x.anilist_id), type: String(x.type || ""),
      tvdbSeason: x.season && Number.isInteger(x.season.tvdb) ? x.season.tvdb : null,
      tmdbSeason: x.season && Number.isInteger(x.season.tmdb) ? x.season.tmdb : null,
      tvdbOffset: x.episode_offset && Number.isInteger(x.episode_offset.tvdb) ? x.episode_offset.tvdb : 0,
      tmdbOffset: x.episode_offset && Number.isInteger(x.episode_offset.tmdb) ? x.episode_offset.tmdb : 0,
    };
    for (const i of Array.isArray(x.imdb_id) ? x.imdb_id : x.imdb_id ? [x.imdb_id] : []) push(idx.imdb, i, e);
    if (x.themoviedb_id && x.themoviedb_id.tv) push(idx.tmdbTv, x.themoviedb_id.tv, e);
    if (x.themoviedb_id && x.themoviedb_id.movie) push(idx.tmdbMovie, x.themoviedb_id.movie, e);
    push(idx.kitsu, x.kitsu_id, e);
    push(idx.mal, x.mal_id, e);
  }
  return idx;
}

async function load(fetchImpl = fetch) {
  const res = await fetchImpl(MAP_URL, { redirect: "error", signal: AbortSignal.timeout(60000) });
  if (!res.ok) throw new Error(`mapping HTTP ${res.status}`);
  const text = await res.text();
  if (text.length > MAX_BYTES) throw new Error("mapping too large");
  const idx = buildIndex(JSON.parse(text));
  index = idx; loadedAt = Date.now();
  return idx;
}

async function getIndex(fetchImpl = fetch) {
  if (index && Date.now() - loadedAt < REFRESH_MS) return index;
  if (!loading) loading = load(fetchImpl).catch((e) => { console.error("mapping load failed:", e.message); return index; })
    .finally(() => { loading = null; });
  return index || (await loading);
}

// Pick the AniList entry for a (season, episode) among entries sharing one IMDb/TMDB id.
function pickSeason(entries, season, episode, scheme) {
  const sKey = scheme === "tmdb" ? "tmdbSeason" : "tvdbSeason";
  const oKey = scheme === "tmdb" ? "tmdbOffset" : "tvdbOffset";
  const series = entries.filter((e) => SERIES_TYPES.has(e.type));
  const inSeason = series.filter((e) => e[sKey] === season && e[oKey] < episode).sort((a, b) => b[oKey] - a[oKey]);
  if (inSeason.length) return { anilistId: inSeason[0].anilist, episode: episode - inSeason[0][oKey] };
  // No season data (e.g. long-running absolute-numbered shows): only safe if there is exactly one TV entry.
  const tv = series.filter((e) => e.type === "TV" || e.type === "ONA");
  if (tv.length === 1 && tv[0][sKey] == null) return { anilistId: tv[0].anilist, episode };
  return null;
}

// Stremio-style id -> { anilistId, episode } or null.
async function resolve(type, id, fetchImpl = fetch) {
  const s = String(id);
  let m;
  if ((m = /^anilist:([1-9]\d{0,8})(?::([1-9]\d{0,4}))?$/.exec(s))) return { anilistId: +m[1], episode: m[2] ? +m[2] : 1 };
  if (!/^(tt\d|tmdb:|kitsu:|mal:)/.test(s)) return null; // unknown scheme: never touch the network
  const idx = await getIndex(fetchImpl);
  if (!idx) return null;
  const direct = (map, key, ep) => { const e = (map.get(key) || [])[0]; return e ? { anilistId: e.anilist, episode: ep } : null; };
  if ((m = /^kitsu:([1-9]\d{0,8})(?::([1-9]\d{0,4}))?$/.exec(s))) return direct(idx.kitsu, m[1], m[2] ? +m[2] : 1);
  if ((m = /^mal:([1-9]\d{0,8})(?::([1-9]\d{0,4}))?$/.exec(s))) return direct(idx.mal, m[1], m[2] ? +m[2] : 1);
  let entries, scheme;
  if ((m = /^(tt\d{5,10})(?::(\d{1,4}):([1-9]\d{0,4}))?$/.exec(s))) { entries = idx.imdb.get(m[1]) || []; scheme = "tvdb"; }
  else if ((m = /^tmdb:([1-9]\d{0,9})(?::(\d{1,4}):([1-9]\d{0,4}))?$/.exec(s))) {
    entries = (type === "movie" ? idx.tmdbMovie : idx.tmdbTv).get(m[1]) || []; scheme = "tmdb";
  } else return null;
  if (!entries.length) return null;
  if (m[2] === undefined) {
    const mv = entries.filter((e) => e.type === "MOVIE");
    return mv.length === 1 ? { anilistId: mv[0].anilist, episode: 1 } : null;
  }
  return pickSeason(entries, +m[2], +m[3], scheme);
}

module.exports = { resolve, buildIndex, pickSeason, getIndex, _reset: () => { index = null; loadedAt = 0; } };
