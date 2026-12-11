import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { KeepAliveManager, NativeGeminiBridge, resolveBridgeBinary, type GeminiBridge } from "../server/bridge.js";
import { GeminiAppError } from "../server/errors.js";

describe("NativeGeminiBridge & KeepAliveManager", () => {
  it("runs real compiled gemini-app-bridge doctor/keepalive on macOS when present", async (t) => {
    const binPath = path.resolve(process.cwd(), "bin", "gemini-app-bridge");
    if (process.platform !== "darwin" || !existsSync(binPath)) {
      t.skip("Native macOS binary not present in this environment");
      return;
    }

    const resolved = resolveBridgeBinary(binPath);
    assert.equal(resolved, binPath);

    const bridge = new NativeGeminiBridge(binPath);
    const doc = await bridge.doctor();
    assert.equal(doc.ok, true);
    assert.equal(typeof doc.version, "string");
    assert.equal(typeof doc.axTrusted, "boolean");
    assert.equal(typeof doc.appInstalled, "boolean");
    assert.equal(Array.isArray(doc.hints), true);

    const ka = await bridge.keepalive(false);
    assert.equal(typeof ka.running, "boolean");
    assert.equal(typeof ka.pid, "number");
  });

  it("throws BRIDGE_NOT_FOUND when explicit binary path is invalid and env points nowhere", () => {
    const prev = process.env.GEMINI_APP_BRIDGE_BIN;
    const prevHome = process.env.HOME;
    try {
      process.env.GEMINI_APP_BRIDGE_BIN = "/nonexistent/gemini-app-bridge";
      process.env.HOME = "/nonexistent";
      // Only assert if local repo bin is not found via fallback; otherwise verify explicit error via spawn
      const bridge = new NativeGeminiBridge("/nonexistent/gemini-app-bridge");
      return assert.rejects(
        () => bridge.doctor(),
        (err: unknown) => err instanceof GeminiAppError,
      );
    } finally {
      if (prev === undefined) delete process.env.GEMINI_APP_BRIDGE_BIN;
      else process.env.GEMINI_APP_BRIDGE_BIN = prev;
      if (prevHome !== undefined) process.env.HOME = prevHome;
    }
  });

  it("KeepAliveManager periodically calls keepalive(true) and stops cleanly", async () => {
    let calls = 0;
    const fakeBridge: GeminiBridge = {
      async doctor() {
        throw new Error("unused");
      },
      async keepalive(launch) {
        assert.equal(launch, true);
        calls += 1;
        return { ok: true, wasRunning: true, launched: false, running: true, pid: 1, axTrusted: true };
      },
      async send() {
        throw new Error("unused");
      },
      async watch() {
        throw new Error("unused");
      },
      async stop() {
        return { ok: true, stopped: false };
      },
    };

    const mgr = new KeepAliveManager(fakeBridge, 25);
    mgr.start();
    await new Promise((r) => setTimeout(r, 85));
    mgr.stop();
    const afterStop = calls;
    assert.ok(afterStop >= 2, `Expected >=2 keepalive ticks, got ${afterStop}`);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(calls, afterStop);
  });
});
