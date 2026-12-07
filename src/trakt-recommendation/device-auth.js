"use strict";
// Autonomous Trakt device-authorization lifecycle.
// When no saved credentials exist, starts a device flow at boot, polls within
// Trakt's rate limits, and stops on success or a clear terminal error.
// Device codes and tokens are never logged; only user_code (ephemeral, shown once).
//
// Rate limits: poll at least `interval` seconds apart (Trakt returns 429 on
// violation); slow_down adds 5s per spec. Backoff on expiry/network errors.
// Bounded: max regenerations and consecutive network errors prevent runaway loops.

const { createClient } = require("./trakt");

// Backoff ladder for device-code expiry (first regen waits 30s, then 60s, ... capped at 5min).
const REGEN_BACKOFF_BASE = 30_000;
const REGEN_BACKOFF_CAP = 300_000;
// Backoff for consecutive network errors (5s, 10s, 20s, ... capped at 2min).
const NET_ERROR_BACKOFF_BASE = 5_000;
const NET_ERROR_BACKOFF_CAP = 120_000;

/**
 * Create a device-authorization loop.
 *
 * @param {Object} opts
 * @param {ReturnType<typeof createClient>} opts.client - Trakt client instance.
 * @param {(msg: string) => void} [opts.log] - Logger (default: console.log). Must not log secrets.
 * @param {(ms: number) => Promise<void>} [opts.sleep] - Sleep (default: setTimeout). Tests inject a fake.
 * @param {() => number} [opts.now] - Clock (default: Date.now). Tests inject a fake.
 * @param {number} [opts.maxRegenerations=5] - Max device-code regenerations before giving up.
 * @param {number} [opts.maxConsecutiveErrors=5] - Max consecutive network errors before giving up.
 * @returns {{ start: () => Promise<void>, stop: () => void, status: () => Object, onAuthorized: (fn: () => void) => void }}
 */
function createDeviceAuthLoop({ client, log = console.log, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = () => Date.now(), maxRegenerations = 5, maxConsecutiveErrors = 5 }) {
  let state = "idle"; // "idle" | "already_authorized" | "authorized" | "stopped"
  let lastHttpStatus = null;
  let stopRequested = false;
  let running = false;
  const authorizedListeners = [];

  async function start() {
    if (running) return; // concurrent start() is a no-op
    running = true;
    try {
      await run();
    } finally {
      running = false;
    }
  }

  async function run() {
    stopRequested = false;
    lastHttpStatus = null;

    try {
      // Fail closed on corrupt/undecryptable store before any network call.
      if (client.hasTokens()) {
        state = "already_authorized";
        return;
      }
    } catch (e) {
      state = "stopped";
      log(`trakt device-auth: failed to read token store: ${e.message}`);
      return;
    }

    let regenCount = 0;
    let netErrorCount = 0;

    // Shared handling for Trakt 410 and local expiry: bounded regenerations + backoff.
    // Returns false when the loop must give up.
    async function onExpired(reason) {
      regenCount++;
      if (regenCount >= maxRegenerations) {
        state = "stopped";
        log(`trakt device-auth: device code expired (${reason}) ${regenCount} times, giving up`);
        return false;
      }
      const backoff = Math.min(REGEN_BACKOFF_BASE * Math.pow(2, regenCount - 1), REGEN_BACKOFF_CAP);
      log(`trakt device-auth: device code expired (${reason}), regenerating (${regenCount}/${maxRegenerations}) in ${backoff / 1000}s`);
      await sleep(backoff);
      return true;
    }

    while (!stopRequested) {
      // Re-check before every new code: tokens may have arrived via another path.
      try {
        if (client.hasTokens()) {
          state = "already_authorized";
          return;
        }
      } catch (e) {
        state = "stopped";
        log(`trakt device-auth: failed to read token store: ${e.message}`);
        return;
      }
      // Start a new device flow.
      let device;
      try {
        device = await client.startDevice();
      } catch (e) {
        state = "stopped";
        log(`trakt device-auth: failed to start device flow: ${e.message}`);
        return;
      }

      const intervalMs = Math.max(1000, (device.interval || 5) * 1000); // respect server-provided interval, min 1s
      const expiresAt = now() + (device.expires_in || 600) * 1000;
      let currentInterval = intervalMs;

      log(`trakt device-auth: go to ${device.verification_url} and enter code ${device.user_code}`);

      // Poll until authorized, expired, denied, or stopped.
      while (!stopRequested) {
        await sleep(currentInterval);
        if (stopRequested) break;
        if (now() >= expiresAt) {
          // Local expiry is treated exactly like Trakt 410 `expired`.
          if (!(await onExpired("local"))) return;
          break;
        }

        let result;
        try {
          result = await client.pollDeviceFull(device.device_code);
        } catch (e) {
          if (e.message === "stopped") {
            state = "stopped";
            return;
          }
          netErrorCount++;
          if (netErrorCount >= maxConsecutiveErrors) {
            state = "stopped";
            log(`trakt device-auth: network error ${netErrorCount} times, giving up: ${e.message}`);
            return;
          }
          const backoff = Math.min(NET_ERROR_BACKOFF_BASE * Math.pow(2, netErrorCount - 1), NET_ERROR_BACKOFF_CAP);
          log(`trakt device-auth: network error (${netErrorCount}/${maxConsecutiveErrors}), retrying in ${backoff / 1000}s: ${e.message}`);
          await sleep(backoff);
          continue;
        }

        lastHttpStatus = result.httpStatus;

        if (result.status === "authorized") {
          state = "authorized";
          log("trakt device-auth: authorized successfully");
          for (const fn of authorizedListeners) {
            try { fn(); } catch (e) { log(`trakt device-auth: onAuthorized listener error: ${e.message}`); }
          }
          return;
        }

        if (result.status === "pending") {
          netErrorCount = 0; // reset error counter on success
          continue;
        }

        if (result.status === "slow_down") {
          currentInterval += 5000; // per Trakt spec: add 5s
          netErrorCount = 0;
          continue;
        }

        if (result.status === "denied") {
          state = "stopped";
          log("trakt device-auth: user denied authorization, stopping");
          return;
        }

        if (result.status === "expired") {
          if (!(await onExpired("trakt 410"))) return;
          break; // break inner loop to regenerate
        }

        // Invalid or unknown status
        state = "stopped";
        log(`trakt device-auth: unexpected status ${result.status} (HTTP ${result.httpStatus}), stopping`);
        return;
      }

      if (stopRequested) break;
    }

    state = "stopped";
  }

  function stop() {
    stopRequested = true;
  }

  function status() {
    return { state, lastHttpStatus, running };
  }

  /** Register a callback fired once each time the loop itself obtains tokens. */
  function onAuthorized(fn) {
    authorizedListeners.push(fn);
  }

  return { start, stop, status, onAuthorized };
}

module.exports = { createDeviceAuthLoop };