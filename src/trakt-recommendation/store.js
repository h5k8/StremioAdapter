"use strict";
// Encrypted-at-rest token store. AES-256-GCM, key derived from TRAKT_TOKEN_KEY (scrypt).
// File written atomically (tmp + rename) with mode 0600. Tokens never logged.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

function deriveKey(secret) {
  if (!secret || String(secret).length < 16) throw new Error("TRAKT_TOKEN_KEY must be at least 16 chars");
  return crypto.scryptSync(String(secret), "trakt-recommendation/v1", 32);
}

function encrypt(key, obj) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([c.update(JSON.stringify(obj), "utf8"), c.final()]);
  return JSON.stringify({ v: 1, iv: iv.toString("base64"), tag: c.getAuthTag().toString("base64"), ct: ct.toString("base64") });
}

function decrypt(key, text) {
  const { v, iv, tag, ct } = JSON.parse(text);
  if (v !== 1) throw new Error("unsupported token file version");
  const d = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64"));
  d.setAuthTag(Buffer.from(tag, "base64"));
  return JSON.parse(Buffer.concat([d.update(Buffer.from(ct, "base64")), d.final()]).toString("utf8"));
}

function createStore(file, secret) {
  const key = deriveKey(secret);
  return {
    load() {
      let text;
      try { text = fs.readFileSync(file, "utf8"); } catch (e) { if (e.code === "ENOENT") return null; throw e; }
      return decrypt(key, text); // throws on tamper / wrong key
    },
    save(tokens) {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
      fs.writeFileSync(tmp, encrypt(key, tokens), { mode: 0o600 });
      fs.renameSync(tmp, file);
      fs.chmodSync(file, 0o600);
    },
    clear() { try { fs.unlinkSync(file); } catch (e) { if (e.code !== "ENOENT") throw e; } },
  };
}

module.exports = { createStore, encrypt, decrypt, deriveKey };
