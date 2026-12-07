# StremioAdapter

This repo contains two **independent** services, each with its own image and container:

| Service | Source | Tests | Image | Port | Unraid template |
|---|---|---|---|---|---|
| Anime streams | `src/anime/` | `test/anime/` | `ghcr.io/h5k8/stremio-adapter-anime` | 7000 | `unraid/StremioAdapterAnime.xml` |
| Trakt recommendations | `src/trakt-recommendation/` | `test/trakt-recommendation/` | `ghcr.io/h5k8/stremio-adapter-trakt-recommendation` | 7001 | `unraid/StremioAdapterTraktRecommendation.xml` |

Both are built from the same `Dockerfile` via `--build-arg SERVICE=<dir> --build-arg PORT=<port>`; each image contains only its own `src/<service>`. CI runs all tests, then builds/pushes both images (matrix).

## Trakt recommendation service
```
docker build --build-arg SERVICE=trakt-recommendation --build-arg PORT=7001 -t trakt-rec .
docker run -d --name StremioAdapterTraktRecommendation --restart unless-stopped --read-only \
  -v /mnt/user/appdata/traktrecommendation:/data \
  -e TRAKT_CLIENT_ID=... -e TRAKT_TOKEN_KEY=... -e ADMIN_TOKEN=... trakt-rec
```
No host port by default (reach via shared Docker network at `http://StremioAdapterTraktRecommendation:7001`); add `-p 7001:7001` only for LAN access.

| Variable | Required | Purpose |
|---|---|---|
| `TRAKT_CLIENT_ID` | yes | Trakt API application client ID |
| `TRAKT_CLIENT_SECRET` | no | Optional legacy client secret; leave empty for public clients |
| `TRAKT_TOKEN_KEY` | yes | Key encrypting the stored tokens |
| `ADMIN_TOKEN` | yes | Protects `/auth` device-code login (disabled if empty) |
| `TRAKT_TOKEN_FILE` | no | Default `/data/trakt-tokens.enc`; `/data` must be a writable volume (UID 1000) |
| `PORT` | no | Default 7001 |

This service uses Trakt's [device authorization flow](https://developer.trakt.tv/docs/authentication-oauth), not the separate browser-based PKCE authorization-code flow. Trakt documents device token requests without a client secret. Public-client device authorization and refresh are covered by mocked tests; live compatibility has not been verified.

Never commit these values; set them in the Unraid template.
Manifest: `http://<host>:7001/manifest.json`. Local: `npm run start:trakt`, tests `npm run test:trakt`.

# Anime service

Minimal, dependency-free Stremio **stream** addon returning JustAnime MegaPlay (HLS) and AnimeGG (MP4) links.

## IDs (explicit only)
`anilist:<anilistId>:<episode>` (or `anilist:<id>` = episode 1). No IMDb/TMDB/Kitsu mapping and **no season guessing** — each AniList entry is its own season. Example: One Piece = `anilist:21:1`.

## Run
```
docker build -t stremio-adapter-anime .   # SERVICE=anime, PORT=7000 are the defaults
docker run -d --name StremioAdapterAnime --restart unless-stopped --read-only stremio-adapter-anime   # add -p 7000:7000 only for LAN access
# or: ghcr.io/h5k8/stremio-adapter-anime:latest
```
Manifest: `http://<host>:7000/manifest.json`; stream: `/stream/series/anilist:21:1.json`.

## Unraid
Template: `unraid/StremioAdapterAnime.xml` (image `ghcr.io/h5k8/stremio-adapter-anime:latest`, icon `assets/icon-anime.png`).
Secure defaults: bridge network, **no host port published**, `--read-only --cap-drop=ALL --security-opt=no-new-privileges`, memory/pid limits, non-root.
Connectivity: put the container on the same user-defined Docker network as AIOStreams/Gelato and use `http://StremioAdapterAnime:7000/manifest.json`. To expose on the LAN, fill in Host Port. Never forward to the internet. Only outbound HTTPS to `core.justanime.to` is needed. The template/icon URLs resolve only once the public repo is pushed.

## Clients
- **Stremio**: install manifest URL. Needs a catalog/meta addon emitting `anilist:` IDs (this addon has none).
- **AIOStreams**: add as custom addon via manifest URL.
- **Jellyfin/Gelato**: works only where items resolve to `anilist:` IDs; Gelato generally uses IMDb IDs, so these will return no streams unless mapped upstream of this addon.

## Security
- Only fixed upstream host `core.justanime.to`; path components are validated integers + provider enum; redirects refused; 10s timeout; 256 KB body cap.
- **Not a proxy**: never fetches client-supplied URLs, never streams video. Returned URLs filtered to public `https:` (no private IPs, creds, non-443 ports).
- Required CDN `Referer` sent as `behaviorHints.proxyHeaders`; `notWebReady: true`.
- Runs as non-root `node` user; no credentials.

## Limitations
Upstream URLs are tokenised/expire (cache 10 min). Players that ignore `proxyHeaders` may fail on Referer-protected CDNs. Unofficial upstream API may change or block.

## Test
`npm test` runs both services; `npm run test:anime` / `npm run test:trakt` individually (Node 20+). MIT license.

## ID mapping (v0.2.0)

Besides `anilist:<id>:<ep>`, the addon accepts `tt<imdb>[:season:ep]`, `tmdb:<id>[:season:ep]`, `kitsu:<id>:<ep>` and `mal:<id>:<ep>`.
They are mapped to AniList IDs using the [Fribb/anime-lists](https://github.com/Fribb/anime-lists) dataset, loaded at start-up and refreshed every 24 h.
Season numbers follow TVDB (IMDb ids) or TMDB (tmdb ids), including split-cour episode offsets. Non-anime IDs and seasons that can't be mapped return no streams instead of guessing.

## Playback relay (v0.3.0)

The upstream video hosts require a `Referer` header. Stremio honours `behaviorHints.proxyHeaders`, but Jellyfin (via Gelato) and many other players don't.
Set `PUBLIC_URL` (e.g. `http://10.2.96.69:7000`) to enable a built-in relay: stream URLs are rewritten to `PUBLIC_URL/relay/<signed-token>/…`, and the addon fetches the upstream with the right `Referer`.

Security model:
- Only URLs this process signed (HMAC-SHA256, 6 h expiry) are fetched. Arbitrary URLs return 403, so it is not an open proxy.
- Only public `https` targets are contacted. Private, loopback and link-local addresses are refused at DNS-resolution time, which also blocks DNS rebinding. Redirects are re-validated, with a maximum of 3.
- HLS playlists are rewritten so every segment and key URI is also signed.
- Set `RELAY_SECRET` to keep tokens valid across restarts. Otherwise a random key is generated at start-up.
- The relay carries the video traffic, so keep it on your LAN and never port-forward it.
