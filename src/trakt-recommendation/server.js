"use strict";
// Stremio catalog addon: personal Trakt recommendations, watched items excluded.
// Auth: Trakt device OAuth via /auth/* endpoints, guarded by ADMIN_TOKEN (Bearer).
const http = require("node:http");
const crypto = require("node:crypto");
const { createClient, toMeta } = require("./trakt");
const { createStore } = require("./store");

const manifest = {
  id: "community.anibee.trakt-recommendation",
  version: "0.1.0",
  name: "Trakt Recommendations",
  description: "Personal Trakt recommendations, excluding anything already watched",
  resources: ["catalog"],
  types: ["movie", "series"],
  idPrefixes: ["tt"],
  catalogs: [
    { type: "movie", id: "trakt-recommendations-movie", name: "Trakt Recommended" },
    { type: "series", id: "trakt-recommendations-series", name: "Trakt Recommended" },
  ],
};

function send(res, code, obj, extra = {}) {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "*", "X-Content-Type-Options": "nosniff", ...extra });
  res.end(code === 204 ? undefined : JSON.stringify(obj));
}

function authorized(req, adminToken) {
  if (!adminToken) return false;
  const h = String(req.headers.authorization || "");
  const got = Buffer.from(h.startsWith("Bearer ") ? h.slice(7) : "");
  const want = Buffer.from(adminToken);
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

const CACHE_TTL = 30 * 60 * 1000;

// authLoop (optional): the background device-auth loop. While it is running,
// POST /auth/start returns 409 instead of minting a second concurrent device
// code — the operator should use the code the loop logged. Once the loop has
// finished (authorized/stopped), the manual /auth flow is available again.
function createServer({ client, adminToken, authLoop = null, now = () => Date.now() }) {
  const cache = new Map();
  if (authLoop && typeof authLoop.onAuthorized === "function") authLoop.onAuthorized(() => cache.clear());
  let pending = null; // { device_code, interval, expires } — device_code stays server-side
  return http.createServer(async (req, res) => {
    try {
      if (req.method === "OPTIONS") return send(res, 204, {});
      let path;
      try { path = new URL(req.url, "http://x").pathname; } catch { return send(res, 400, { error: "bad url" }); }

      if (path.startsWith("/auth/")) {
        if (req.method !== "POST") return send(res, 405, { error: "method not allowed" });
        if (!authorized(req, adminToken)) return send(res, 401, { error: "unauthorized" });
        if (path === "/auth/start") {
          if (authLoop && authLoop.status().running) return send(res, 409, { status: "background authorization in progress; use the code in the server log" });
          const d = await client.startDevice();
          pending = { device_code: d.device_code, interval: Math.max(1, Number(d.interval) || 5) * 1000, expires: now() + d.expires_in * 1000, next: 0 };
          return send(res, 200, { user_code: d.user_code, verification_url: d.verification_url, expires_in: d.expires_in, interval: d.interval });
        }
        if (path === "/auth/poll") {
          if (!pending || pending.expires < now()) { pending = null; return send(res, 409, { status: "no pending authorization" }); }
          const wait = pending.next - now();
          if (wait > 0) return send(res, 429, { status: "too_early", retry_after: Math.ceil(wait / 1000) }, { "Retry-After": String(Math.ceil(wait / 1000)) });
          const p = pending;
          p.next = now() + p.interval; // reserve slot before awaiting so concurrent polls are also throttled
          const status = await client.pollDevice(p.device_code);
          if (status === "slow_down") { p.interval *= 2; p.next = now() + p.interval; }
          if (status !== "pending" && status !== "slow_down") pending = null;
          if (status === "authorized") cache.clear();
          return send(res, 200, { status });
        }
        return send(res, 404, { error: "not found" });
      }

      if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, { error: "method not allowed" });
      if (path === "/" || path === "/health") return send(res, 200, { ok: true, manifest: "/manifest.json" });
      if (path === "/manifest.json") return send(res, 200, manifest);
      const m = /^\/catalog\/(movie|series)\/(trakt-recommendations-(?:movie|series))(?:\/[^/]*)?\.json$/.exec(path);
      if (!m || m[2] !== `trakt-recommendations-${m[1]}`) return send(res, 404, { error: "not found" });
      const type = m[1];
      const hit = cache.get(type);
      if (hit && hit.exp > Date.now()) return send(res, 200, { metas: hit.metas }, { "Cache-Control": "max-age=1800" });
      const items = await client.recommendations(type, 50);
      if (items === null) return send(res, 200, { metas: [] }, { "Cache-Control": "no-store" }); // not yet authorized
      const metas = items.map((i) => toMeta(i, type));
      cache.set(type, { metas, exp: Date.now() + CACHE_TTL });
      send(res, 200, { metas }, { "Cache-Control": "max-age=1800" });
    } catch (e) {
      console.error("trakt-recommendation error:", e.message); // never includes tokens
      send(res, 502, { metas: [], error: "upstream error" }, { "Cache-Control": "no-store" });
    }
  });
}

if (require.main === module) {
  const store = createStore(process.env.TRAKT_TOKEN_FILE || "/data/trakt-tokens.enc", process.env.TRAKT_TOKEN_KEY);
  const client = createClient({ clientId: process.env.TRAKT_CLIENT_ID, clientSecret: process.env.TRAKT_CLIENT_SECRET, store });
  if (!process.env.ADMIN_TOKEN) console.warn("ADMIN_TOKEN unset: /auth endpoints disabled");
  const PORT = Number(process.env.PORT || 7001);
  const { createDeviceAuthLoop } = require("./device-auth");
  const authLoop = createDeviceAuthLoop({ client, log: console.log });
  const srv = createServer({ client, adminToken: process.env.ADMIN_TOKEN, authLoop });
  srv.listen(PORT, () => {
    console.log(`Trakt recommendations on :${PORT}/manifest.json`);
    // Start device auth in the background if unauthorized. Not awaited: the
    // promise resolves only when the loop ends; start() handles its own errors,
    // the .catch is a last-resort guard against unexpected rejections.
    authLoop.start().catch((e) => console.error("trakt device-auth error:", e.message));
  });
  for (const sig of ["SIGTERM", "SIGINT"]) {
    process.once(sig, () => {
      authLoop.stop();
      srv.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 5000).unref();
    });
  }
}
module.exports = { createServer, manifest };
