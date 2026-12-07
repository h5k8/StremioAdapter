"use strict";
// Signed playback relay: lets players that can't send custom headers (Jellyfin/FFmpeg via Gelato)
// play upstream streams that require a Referer. Only URLs signed by this process are fetched,
// only public https hosts are contacted (checked at DNS-resolution time), and HLS playlists are
// rewritten so every child URI is signed too. Not an open proxy.
const crypto = require("node:crypto");
const https = require("node:https");
const dns = require("node:dns");
const net = require("node:net");
const { isPrivateHost, safeUrl } = require("./addon");

const SECRET = process.env.RELAY_SECRET ? Buffer.from(process.env.RELAY_SECRET) : crypto.randomBytes(32);
const TTL_MS = 6 * 60 * 60 * 1000;
const MAX_PLAYLIST = 4 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const PASS_REQ = ["range", "if-range"];
const PASS_RES = ["content-type", "content-length", "content-range", "accept-ranges", "last-modified", "etag"];

const b64 = (b) => Buffer.from(b).toString("base64url");
const mac = (p) => crypto.createHmac("sha256", SECRET).update(p).digest("base64url");

function sign(url, referer, now = Date.now()) {
  const payload = b64(JSON.stringify({ u: url, r: referer || null, e: now + TTL_MS }));
  return `${payload}.${mac(payload)}`;
}

function verify(token, now = Date.now()) {
  const m = /^([A-Za-z0-9_-]{10,8000})\.([A-Za-z0-9_-]{43})$/.exec(String(token));
  if (!m) return null;
  const a = Buffer.from(mac(m[1])), b = Buffer.from(m[2]);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let p; try { p = JSON.parse(Buffer.from(m[1], "base64url").toString()); } catch { return null; }
  if (!p || typeof p.u !== "string" || typeof p.e !== "number" || p.e < now) return null;
  if (!safeUrl(p.u)) return null;
  return { url: p.u, referer: typeof p.r === "string" ? p.r : null };
}

// The trailing filename matters: FFmpeg's HLS demuxer only accepts segment URLs with known
// extensions (allowed_segment_extensions), so segments are named seg.ts / seg.m4s etc.
function relayUrl(base, url, referer, kind = "auto") {
  const path = new URL(url).pathname.toLowerCase();
  let name;
  if (/\.m3u8$/.test(path)) name = "index.m3u8";
  else if (kind === "key") name = "key.bin";
  else if (kind === "segment") { const m = /\.(ts|m4s|mp4|aac|m4a|vtt|webvtt)$/.exec(path); name = `seg.${m ? m[1] : "ts"}`; }
  else name = /\.vtt$/.test(path) ? "sub.vtt" : "media.mp4";
  return `${base.replace(/\/$/, "")}/relay/${sign(url, referer)}/${name}`;
}

// DNS lookup that refuses private/loopback/link-local answers (prevents DNS-rebinding SSRF).
function safeLookup(host, opts, cb) {
  dns.lookup(host, { all: true }, (err, addrs) => {
    if (err) return cb(err);
    const ok = addrs.filter((a) => a.family === 4 && !isPrivateHost(a.address));
    if (!ok.length) return cb(new Error("blocked address"));
    if (opts && opts.all) return cb(null, ok);
    cb(null, ok[0].address, 4);
  });
}

// Redirect targets may use non-443 ports (e.g. AnimeGG CDN on :8161/:8166). Allow https on any port
// to public addresses only; the DNS check in safeLookup still blocks private/loopback targets.
function safeRedirect(u) {
  try {
    const url = new URL(u);
    if (url.protocol !== "https:" || url.username || url.password) return null;
    if (url.port && (+url.port < 1024 || [2375, 2376, 3306, 5432, 6379, 9200, 11211, 27017].includes(+url.port))) return null;
    if (isPrivateHost(url.hostname)) return null;
    return url.toString();
  } catch { return null; }
}

function upstream(url, referer, reqHeaders, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (!(redirects === 0 ? safeUrl(url) : safeRedirect(url))) return reject(new Error("blocked url"));
    const headers = { "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36", Accept: "*/*" };
    if (referer) headers.Referer = referer;
    for (const h of PASS_REQ) if (reqHeaders[h]) headers[h] = String(reqHeaders[h]).slice(0, 200);
    const req = https.get(url, { headers, lookup: safeLookup, timeout: 20000 }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        if (redirects >= MAX_REDIRECTS) return reject(new Error("too many redirects"));
        let next; try { next = new URL(res.headers.location, url).toString(); } catch { return reject(new Error("bad redirect")); }
        return resolve(upstream(next, referer, reqHeaders, redirects + 1));
      }
      res.finalUrl = url;
      resolve(res);
    });
    req.on("timeout", () => req.destroy(new Error("upstream timeout")));
    req.on("error", reject);
  });
}

// Rewrite every URI in an HLS playlist (segment lines and URI="..." attributes) to a signed relay URL.
function rewritePlaylist(text, playlistUrl, referer, base) {
  const abs = (u) => { try { return new URL(u, playlistUrl).toString(); } catch { return null; } };
  const wrap = (u, kind) => { const a = abs(u); return a && safeUrl(a) ? relayUrl(base, a, referer, kind) : null; };
  const isMaster = /#EXT-X-STREAM-INF/.test(text);
  return text.split(/\r?\n/).map((line) => {
    const t = line.trim();
    if (!t) return line;
    if (t.startsWith("#")) {
      const kind = /^#EXT-X-(SESSION-)?KEY/.test(t) ? "key" : /^#EXT-X-MAP/.test(t) ? "segment" : "auto";
      return line.replace(/URI="([^"]+)"/g, (all, u) => { const w = wrap(u, kind); return w ? `URI="${w}"` : all; });
    }
    return wrap(t, isMaster ? "auto" : "segment") || "#blocked";
  }).join("\n");
}

async function handle(req, res, token, baseUrl) {
  const v = verify(token);
  if (!v) { res.writeHead(403, { "Content-Type": "text/plain" }); return res.end("forbidden"); }
  let up;
  try { up = await upstream(v.url, v.referer, req.headers); } catch (e) {
    res.writeHead(502, { "Content-Type": "text/plain" }); return res.end("upstream error");
  }
  const ct = String(up.headers["content-type"] || "");
  const isPlaylist = /mpegurl/i.test(ct) || /\.m3u8(\?|$)/i.test(new URL(up.finalUrl).pathname);
  if (isPlaylist && up.statusCode === 200) {
    const chunks = []; let size = 0;
    for await (const c of up) { size += c.length; if (size > MAX_PLAYLIST) { up.destroy(); res.writeHead(502); return res.end(); } chunks.push(c); }
    const body = Buffer.concat(chunks).toString("utf8");
    if (!body.startsWith("#EXTM3U")) { res.writeHead(502); return res.end(); }
    const out = rewritePlaylist(body, up.finalUrl, v.referer, baseUrl);
    res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl", "Cache-Control": "no-cache" });
    return res.end(out);
  }
  const h = {};
  for (const k of PASS_RES) if (up.headers[k]) h[k] = up.headers[k];
  res.writeHead(up.statusCode, h);
  up.pipe(res);
  req.on("close", () => up.destroy());
}

module.exports = { sign, verify, relayUrl, rewritePlaylist, handle, safeLookup, safeRedirect };
