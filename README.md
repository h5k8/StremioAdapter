# anibee-stremio-adapter

Minimal, dependency-free Stremio **stream** addon returning JustAnime MegaPlay (HLS) and AnimeGG (MP4) links.

## IDs (explicit only)
`anilist:<anilistId>:<episode>` (or `anilist:<id>` = episode 1). No IMDb/TMDB/Kitsu mapping and **no season guessing** — each AniList entry is its own season. Example: One Piece = `anilist:21:1`.

## Run
```
docker build -t anibee .
docker run -d --name anibee -p 7000:7000 --restart unless-stopped anibee
# or: ghcr.io/<owner>/anibee-stremio-adapter:latest
```
Manifest: `http://<host>:7000/manifest.json`; stream: `/stream/series/anilist:21:1.json`.

## Unraid
Template: `unraid/anibee-stremio-adapter.xml` (image `ghcr.io/h5k8/anibee-stremio-adapter:latest`, icon `assets/icon.png`).
Secure defaults: bridge network, **no host port published**, `--read-only --cap-drop=ALL --security-opt=no-new-privileges`, memory/pid limits, non-root.
Connectivity: put the container on the same user-defined Docker network as AIOStreams/Gelato and use `http://anibee-stremio-adapter:7000/manifest.json`. To expose on the LAN, fill in Host Port. Never forward to the internet. Only outbound HTTPS to `core.justanime.to` is needed. The template/icon URLs resolve only once the public repo is pushed.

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
`npm test` (Node 20+). MIT license.
