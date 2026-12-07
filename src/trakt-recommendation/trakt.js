"use strict";
// Trakt API client: device OAuth, token refresh, recommendations minus watched.
const API = "https://api.trakt.tv";
const AUTH = "https://auth.trakt.tv"; // OAuth endpoints are served from auth.trakt.tv
const TYPES = { movie: "movies", series: "shows" };

function createClient({ clientId, clientSecret, store, fetchImpl = fetch, now = () => Date.now() }) {
  if (!clientId) throw new Error("TRAKT_CLIENT_ID required");
  // Empty environment variables should be omitted, not sent as a blank secret.
  clientSecret = clientSecret || undefined;

  async function call(pathname, { method = "GET", body, token } = {}) {
    const headers = { "Content-Type": "application/json", "trakt-api-version": "2", "trakt-api-key": clientId, "User-Agent": "anibee-trakt-recommendation" };
    if (token) headers.Authorization = `Bearer ${token}`;
    const base = pathname.startsWith("/oauth/") ? AUTH : API;
    const res = await fetchImpl(base + pathname, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15000) });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    return { status: res.status, data };
  }

  function normalize(d) {
    return { access_token: d.access_token, refresh_token: d.refresh_token,
      expires_at: ((d.created_at ? d.created_at * 1000 : now()) + (d.expires_in || 0) * 1000) };
  }

  async function startDevice() {
    const r = await call("/oauth/device/code", { method: "POST", body: { client_id: clientId } });
    if (r.status !== 200 || !r.data || !r.data.device_code) throw new Error(`device code request failed (${r.status})`);
    return r.data; // { device_code, user_code, verification_url, expires_in, interval }
  }

  // One poll. Returns "authorized" | "pending" | "slow_down" | "denied" | "expired" | "invalid".
  async function pollDevice(deviceCode) {
    return (await pollDeviceFull(deviceCode)).status;
  }

  // Poll with the raw HTTP status surfaced for safe diagnostics; response bodies are never passed through.
  // Returns "authorized" | "pending" | "slow_down" | "denied" | "expired" | "invalid", plus httpStatus.
  async function pollDeviceFull(deviceCode) {
    store.load(); // throws on corrupt/undecryptable file: fail closed, never silently overwrite it
    const r = await call("/oauth/device/token", { method: "POST", body: { code: deviceCode, client_id: clientId, client_secret: clientSecret } });
    if (r.status === 200 && r.data && r.data.access_token) { store.save(normalize(r.data)); return { status: "authorized", httpStatus: 200 }; }
    return { status: { 400: "pending", 429: "slow_down", 418: "denied", 410: "expired", 404: "invalid", 409: "invalid" }[r.status] || "invalid", httpStatus: r.status };
  }

  // True when saved credentials exist. Throws on corrupt store (fail closed).
  function hasTokens() {
    const t = store.load();
    return !!(t && t.access_token);
  }

  let refreshing = null; // single-flight: concurrent callers share one refresh (refresh tokens are single-use)

  function accessToken() {
    if (!refreshing) refreshing = doAccessToken().finally(() => { refreshing = null; });
    return refreshing;
  }

  async function doAccessToken() {
    const t = store.load();
    if (!t) return null;
    if (t.expires_at - now() > 24 * 3600 * 1000) return t.access_token;
    const r = await call("/oauth/token", { method: "POST", body: { refresh_token: t.refresh_token, client_id: clientId, client_secret: clientSecret,
      redirect_uri: "urn:ietf:wg:oauth:2.0:oob", grant_type: "refresh_token" } });
    if (r.status !== 200 || !r.data || !r.data.access_token) {
      if (t.expires_at > now()) return t.access_token; // still valid, retry refresh later
      return null;
    }
    const n = normalize(r.data); store.save(n); return n.access_token;
  }

  async function recommendations(type, limit = 50) {
    const kind = TYPES[type];
    if (!kind) throw new Error("bad type");
    const token = await accessToken();
    if (!token) return null; // not authorized
    const lim = Math.min(Math.max(1, limit | 0), 100);
    // over-fetch so filtering watched still leaves enough
    const [recs, watched] = await Promise.all([
      call(`/recommendations/${kind}?limit=${Math.min(lim * 2, 100)}&ignore_collected=true&extended=full`, { token }),
      call(`/sync/watched/${kind}`, { token }),
    ]);
    if (recs.status !== 200 || !Array.isArray(recs.data)) throw new Error(`recommendations failed (${recs.status})`);
    if (watched.status !== 200 || !Array.isArray(watched.data)) throw new Error(`watched history failed (${watched.status})`); // fail closed: never show unfiltered
    const seen = new Set(watched.data.map((w) => (w.movie || w.show || {}).ids).filter(Boolean).map((ids) => ids.trakt));
    return recs.data.filter((i) => i && i.ids && !seen.has(i.ids.trakt) && /^tt\d+$/.test(i.ids.imdb || "")).slice(0, lim);
  }

  return { startDevice, pollDevice, pollDeviceFull, hasTokens, accessToken, recommendations };
}

function toMeta(item, type) {
  return { id: item.ids.imdb, type, name: String(item.title || item.ids.imdb),
    ...(item.year ? { releaseInfo: String(item.year) } : {}),
    ...(item.overview ? { description: String(item.overview).slice(0, 1000) } : {}),
    ...(item.genres ? { genres: item.genres.slice(0, 5) } : {}),
    poster: `https://images.metahub.space/poster/medium/${item.ids.imdb}/img` };
}

module.exports = { createClient, toMeta };
