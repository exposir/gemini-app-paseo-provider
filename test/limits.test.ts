import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { resolveLimits, TurnQueue } from "../server/limits.js";

describe("limits & TurnQueue", () => {
  it("resolves environment overrides and enforces minimum concurrency", () => {
    const limits = resolveLimits(
      { maxConcurrentTurns: 0 },
      {
        GEMINI_APP_PASEO_TURN_TIMEOUT_MS: "45000",
        GEMINI_APP_PASEO_KEEPALIVE_MS: "12000",
      },
    );
    assert.equal(limits.maxConcurrentTurns, 1);
    assert.equal(limits.turnTimeoutMs, 45000);
    assert.equal(limits.keepaliveIntervalMs, 12000);
  });

  it("serializes concurrent turns in strict FIFO order and releases on error", async () => {
    const queue = new TurnQueue(1);
    const trace: string[] = [];

    const first = queue.run(async () => {
      trace.push("start:1");
      await new Promise((r) => setTimeout(r, 40));
      trace.push("end:1");
      return "one";
    });

    const second = queue
      .run(async () => {
        trace.push("start:2");
        await new Promise((r) => setTimeout(r, 10));
        trace.push("fail:2");
        throw new Error("boom");
      })
      .catch((e: Error) => e.message);

    const third = queue.run(async () => {
      trace.push("start:3");
      trace.push("end:3");
      return "three";
    });

    const [r1, r2, r3] = await Promise.all([first, second, third]);
    assert.equal(r1, "one");
    assert.equal(r2, "boom");
    assert.equal(r3, "three");
    assert.deepEqual(trace, ["start:1", "end:1", "start:2", "fail:2", "start:3", "end:3"]);
  });
});
