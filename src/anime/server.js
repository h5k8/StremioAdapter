"use strict";
const http = require("node:http");
const { manifest, getStreams, toSubtitles } = require("./addon");
const relay = require("./relay");

// PUBLIC_URL: base URL players use to reach this addon (e.g. http://192.168.1.10:7000). Enables the relay.
const ENV_PUBLIC_URL = (process.env.PUBLIC_URL || "").replace(/\/$/, "");

const refOf = (s) => (s && s._meta && s._meta.referer) ||
  (s && s.behaviorHints && s.behaviorHints.proxyHeaders && s.behaviorHints.proxyHeaders.request && s.behaviorHints.proxyHeaders.request.Referer) || null;

// Subtitle hosts (mysubsplay) 403 without the provider Referer, so route them through the signed sub relay.
// Non-allowlisted subtitle hosts are dropped rather than handed out raw.
function relaySubs(subs, ref, base) {
  return (subs || []).map((x) => { const url = relay.subRelayUrl(base, x.url, ref); return url ? { ...x, url } : null; }).filter(Boolean);
}

function relayStreams(streams, base) {
  return streams.map((s) => {
    const ref = refOf(s);
    if (!ref) return s;
    const { proxyHeaders, ...hints } = s.behaviorHints || {};
    const out = { ...s, url: relay.relayUrl(base, s.url, ref), behaviorHints: hints };
    if (Array.isArray(s.subtitles)) out.subtitles = relaySubs(s.subtitles, ref, base);
    return out;
  });
}

const PORT = Number(process.env.PORT || 7000);
const CACHE_TTL = 10 * 60 * 1000;

function send(res, code, obj, extra = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "*",
    "X-Content-Type-Options": "nosniff",
    ...extra,
  });
  res.end(body);
}

function createServer(getStreamsImpl = getStreams, { publicUrl = ENV_PUBLIC_URL, relayEnabled = process.env.RELAY !== "false" } = {}) {
  const PUBLIC_URL = String(publicUrl || "").replace(/\/$/, "");
  const RELAY = !!PUBLIC_URL && relayEnabled;
  const cache = new Map(), inflight = new Map();
  // Shared by /stream and /subtitles: one provider lookup per type/id (cached 10 min; concurrent callers share it).
  async function lookup(type, id) {
    const key = `${type}/${id}`;
    const hit = cache.get(key);
    if (hit && hit.exp > Date.now()) return hit.streams;
    if (inflight.has(key)) return inflight.get(key);
    const p = (async () => {
      const streams = await getStreamsImpl(id, undefined, type);
      if (cache.size > 2000) cache.clear();
      if (streams.length) cache.set(key, { streams, exp: Date.now() + CACHE_TTL });
      return streams;
    })().finally(() => inflight.delete(key));
    inflight.set(key, p);
    return p;
  }
  return http.createServer(async (req, res) => {
    if (req.method === "OPTIONS") return send(res, 204, {});
    if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, { error: "method not allowed" });
    let path;
    try { path = decodeURIComponent(new URL(req.url, "http://x").pathname); } catch { return send(res, 400, { error: "bad url" }); }
    if (path === "/" || path === "/health") return send(res, 200, { ok: true, manifest: "/manifest.json" });
    if (path === "/manifest.json") return send(res, 200, manifest);
    const r = /^\/relay\/([A-Za-z0-9_.-]{20,9000})\/(index\.m3u8|media|media\.mp4|seg\.(?:ts|m4s|mp4|aac|m4a|vtt|webvtt)|key\.bin)$/.exec(path);
    if (r) { if (!RELAY) return send(res, 404, { error: "relay disabled" }); return relay.handle(req, res, r[1], PUBLIC_URL); }
    const rs = /^\/relay\/([A-Za-z0-9_.-]{20,9000})\/(sub\.(?:vtt|srt))$/.exec(path);
    if (rs) { if (!RELAY) return send(res, 404, { error: "relay disabled" }); return relay.handleSub(req, res, rs[1], rs[2]); }
    const sm = /^\/subtitles\/(series|movie|anime)\/([^/]{1,64})(?:\/[^/]{0,2048})?\.json$/.exec(path);
    if (sm) {
      let subtitles = [];
      try {
        const streams = await lookup(sm[1], sm[2]);
        subtitles = toSubtitles(streams);
        if (RELAY) {
          const refByUrl = new Map();
          for (const st of streams) for (const x of st.subtitles || []) if (!refByUrl.has(x.url)) refByUrl.set(x.url, refOf(st));
          subtitles = subtitles.map((x) => { const url = relay.subRelayUrl(PUBLIC_URL, x.url, refByUrl.get(x.url)); return url ? { ...x, url } : null; }).filter(Boolean);
        }
      } catch { subtitles = []; }
      return send(res, 200, { subtitles }, { "Cache-Control": subtitles.length ? "max-age=600" : "max-age=60" });
    }
    const m = /^\/stream\/(series|movie|anime)\/([^/]{1,64})\.json$/.exec(path);
    if (!m) return send(res, 404, { error: "not found" });
    const streams = await lookup(m[1], m[2]);
    send(res, 200, { streams: RELAY ? relayStreams(streams, PUBLIC_URL) : streams }, { "Cache-Control": streams.length ? "max-age=600" : "max-age=60" });
  });
}

if (require.main === module) {
  require("./mapping").getIndex().then((i) => console.log(i ? "mapping loaded" : "mapping unavailable"));
  const BOOT_URL = String(ENV_PUBLIC_URL || "").replace(/\/$/, "");
  const BOOT_RELAY = !!BOOT_URL && process.env.RELAY !== "false";
  createServer().listen(PORT, () => console.log(`Anime addon on :${PORT}/manifest.json; relay ${BOOT_RELAY ? "on via " + BOOT_URL : "off (set PUBLIC_URL)"}`));
}
module.exports = { createServer };
