"use strict";
const test = require("node:test");
const assert = require("node:assert");
const mapping = require("../../src/anime/mapping");

// Shape mirrors Fribb anime-list-full.json (Haikyu, One Piece, a movie).
const DATA = [
  { type: "TV", anilist_id: 20464, imdb_id: ["tt3398540"], themoviedb_id: { tv: 60863 }, season: { tvdb: 1, tmdb: 1 } },
  { type: "SPECIAL", imdb_id: ["tt3398540"], themoviedb_id: { tv: 60863 }, season: { tvdb: 0, tmdb: 0 } },
  { type: "TV", anilist_id: 20992, imdb_id: ["tt3398540"], themoviedb_id: { tv: 60863 }, season: { tvdb: 2, tmdb: 2 } },
  { type: "TV", anilist_id: 106625, imdb_id: ["tt3398540"], themoviedb_id: { tv: 60863 }, season: { tvdb: 4, tmdb: 4 } },
  { type: "TV", anilist_id: 113538, imdb_id: ["tt3398540"], themoviedb_id: { tv: 60863 }, season: { tvdb: 4, tmdb: 4 }, episode_offset: { tvdb: 13, tmdb: 13 } },
  { type: "TV", anilist_id: 21, imdb_id: ["tt0388629"], kitsu_id: 12, mal_id: 21 },
  { type: "MOVIE", anilist_id: 21519, imdb_id: ["tt5311514"], themoviedb_id: { movie: 372058 } },
];
const fake = async () => ({ ok: true, text: async () => JSON.stringify(DATA) });

test("maps imdb/tmdb seasons, split cours, absolute, movies, kitsu, mal", async () => {
  mapping._reset();
  const r = (t, id) => mapping.resolve(t, id, fake);
  assert.deepStrictEqual(await r("series", "tt3398540:1:3"), { anilistId: 20464, episode: 3 });
  assert.deepStrictEqual(await r("series", "tmdb:60863:2:5"), { anilistId: 20992, episode: 5 });
  assert.deepStrictEqual(await r("series", "tt3398540:4:2"), { anilistId: 106625, episode: 2 });
  assert.deepStrictEqual(await r("series", "tt3398540:4:14"), { anilistId: 113538, episode: 1 });
  assert.deepStrictEqual(await r("series", "tt0388629:1:1000"), { anilistId: 21, episode: 1000 });
  assert.deepStrictEqual(await r("movie", "tt5311514"), { anilistId: 21519, episode: 1 });
  assert.deepStrictEqual(await r("movie", "tmdb:372058"), { anilistId: 21519, episode: 1 });
  assert.deepStrictEqual(await r("series", "kitsu:12:7"), { anilistId: 21, episode: 7 });
  assert.deepStrictEqual(await r("series", "mal:21:7"), { anilistId: 21, episode: 7 });
  assert.deepStrictEqual(await r("series", "anilist:21:2"), { anilistId: 21, episode: 2 });
});

test("rejects unknown, non-anime and malformed ids", async () => {
  mapping._reset();
  const r = (t, id) => mapping.resolve(t, id, fake);
  assert.strictEqual(await r("series", "tt0903747:1:1"), null);   // not anime
  assert.strictEqual(await r("series", "tt3398540:9:1"), null);   // season not mapped
  assert.strictEqual(await r("series", "tt3398540"), null);       // series id without episode
  for (const bad of ["tt1:1:1", "tmdb:abc", "kitsu:0:1", "x:1:1", "tt3398540:1:1/../x"]) assert.strictEqual(await r("series", bad), null, bad);
});
