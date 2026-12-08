const { test } = require("node:test");
const assert = require("node:assert");
const { spawn } = require("node:child_process");
const path = require("node:path");

test("server boots and logs without crashing", async () => {
  const child = spawn(process.execPath, [path.join(__dirname, "../../src/anime/server.js")], {
    env: { ...process.env, PORT: "0", PUBLIC_URL: "http://127.0.0.1:1", RELAY_SECRET: "x".repeat(32) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "", err = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (err += d));
  const code = await new Promise((resolve) => {
    const t = setTimeout(() => { child.kill(); resolve("alive"); }, 1500);
    child.on("exit", (c) => { clearTimeout(t); resolve(c); });
  });
  assert.strictEqual(code, "alive", err);
  assert.match(out, /relay on via http:\/\/127\.0\.0\.1:1/);
});
