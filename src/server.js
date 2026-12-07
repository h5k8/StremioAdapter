"use strict";
const http = require("node:http");
const { manifest, getStreams } = require("./addon");

const PORT = Number(process.env.PORT || 7000);
const CACHE_TTL = 10 * 60 * 1000;
const cache = new Map();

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

function createServer(getStreamsImpl = getStreams) {
  return http.createServer(async (req, res) => {
    if (req.method === "OPTIONS") return send(res, 204, {});
    if (req.method !== "GET") return send(res, 405, { error: "method not allowed" });
    let path;
    try { path = decodeURIComponent(new URL(req.url, "http://x").pathname); } catch { return send(res, 400, { error: "bad url" }); }
    if (path === "/" || path === "/health") return send(res, 200, { ok: true, manifest: "/manifest.json" });
    if (path === "/manifest.json") return send(res, 200, manifest);
    const m = /^\/stream\/(series|movie|anime)\/([^/]{1,64})\.json$/.exec(path);
    if (!m) return send(res, 404, { error: "not found" });
    const type = m[1], id = m[2];
    const key = `${type}/${id}`;
    const hit = cache.get(key);
    if (hit && hit.exp > Date.now()) return send(res, 200, { streams: hit.streams }, { "Cache-Control": "max-age=600" });
    const streams = await getStreamsImpl(id, undefined, type);
    if (cache.size > 2000) cache.clear();
    if (streams.length) cache.set(key, { streams, exp: Date.now() + CACHE_TTL });
    send(res, 200, { streams }, { "Cache-Control": streams.length ? "max-age=600" : "max-age=60" });
  });
}

if (require.main === module) {
  require("./mapping").getIndex().then((i) => console.log(i ? "mapping loaded" : "mapping unavailable"));
  createServer().listen(PORT, () => console.log(`AniBee addon on :${PORT}/manifest.json`));
}
module.exports = { createServer };
