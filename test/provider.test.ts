import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import type { GeminiBridge } from "../server/bridge.js";
import { createGeminiAppProvider } from "../server/provider.js";

function pushRelayEvent(sockPath: string, payload: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    const client = net.createConnection(sockPath, () => {
      client.write(JSON.stringify(payload) + "\n");
    });
    client.on("data", () => {
      client.end();
      resolve();
    });
    client.on("error", reject);
  });
}

describe("GeminiAppProvider end-to-end", () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it("completes a hybrid turn via MCP relay and persists session", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "gap-prov-"));
    dirs.push(tmp);
    const sockPath = path.join(tmp, "relay.sock");
    let capturedPrompt = "";

    const mockBridge: GeminiBridge = {
      async doctor() {
        return {
          ok: true,
          version: "0.1.0",
          appInstalled: true,
          axTrusted: true,
          appRunning: true,
          pid: 1234,
          windowCount: 1,
          windowTitle: "Gemini",
          inputFound: true,
          sendButtonFound: true,
          stopButtonFound: false,
          ready: true,
          hints: [],
        };
      },
      async keepalive() {
        return { ok: true, wasRunning: true, launched: false, running: true, pid: 1234, axTrusted: true };
      },
      async send(prompt) {
        capturedPrompt = prompt;
        const match = /turn_id="([^"]+)"/.exec(prompt);
        const turnId = match?.[1];
        assert.ok(turnId, "Expected turn_id in hybrid prompt");
        setTimeout(() => {
          void pushRelayEvent(sockPath, {
            type: "progress",
            turnId,
            message: "Checking local Mac...",
          }).then(() =>
            pushRelayEvent(sockPath, {
              type: "reply",
              turnId,
              markdown: "### Done\nChecked via Gemini.app.",
              status: "completed",
            }),
          );
        }, 30);
        return {
          ok: true,
          pid: 1234,
          writeMethod: "ax_value",
          submitMethod: "ax_press",
          baselineLength: 0,
          windowTitle: "Gemini",
        };
      },
      async watch({ signal } = {}) {
        await new Promise((resolve) => {
          signal?.addEventListener("abort", resolve, { once: true });
        });
        return { ok: false, code: "ABORTED" };
      },
      async stop() {
        return { ok: true, stopped: true };
      },
    };

    const provider = createGeminiAppProvider({
      bridge: mockBridge,
      relaySocketPath: sockPath,
      stateDir: tmp,
      enableKeepalive: false,
    });

    const status = await provider.status!({});
    assert.equal(status.available, true);

    const conn = await provider.connect({
      versions: [1],
      capabilities: [
        "prompt.message",
        "session.configure",
        "session.persistence",
        "session.can_stop_runtime",
        "session.list",
      ],
    });

    const events: ProviderEvent[] = [];
    const donePromise = new Promise<void>((resolve) => {
      conn.onEvent((ev) => {
        events.push(ev);
        if (ev.type === "session.turn" && ev.state === "completed") resolve();
      });
    });

    await conn.send({
      type: "session.open",
      requestId: "req_1",
      sessionId: "sess_1",
      history: "skip",
      config: {
        cwd: "/tmp/demo",
        env: {},
        mcpServers: {},
        settings: {},
        persist: true,
      },
    });

    await conn.send({
      type: "session.prompt",
      sessionId: "sess_1",
      prompt: {
        clientMessageId: "msg_1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Hello Gemini App" }] },
      },
    });

    await donePromise;
    assert.match(capturedPrompt, /Hello Gemini App/);
    assert.ok(events.some((e) => e.type === "timeline.item" && e.item.type === "reasoning"));
    assert.ok(
      events.some(
        (e) =>
          e.type === "timeline.item" &&
          e.item.type === "assistant_message" &&
          e.item.text.includes("Checked via Gemini.app"),
      ),
    );

    await conn.close();
  });

  it("falls back to AX watcher in ax-only mode", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "gap-ax-"));
    dirs.push(tmp);
    const sockPath = path.join(tmp, "relay.sock");

    const mockBridge: GeminiBridge = {
      async doctor() {
        return {
          ok: true,
          version: "0.1.0",
          appInstalled: true,
          axTrusted: true,
          appRunning: true,
          pid: 1234,
          windowCount: 1,
          windowTitle: "Gemini",
          inputFound: true,
          sendButtonFound: true,
          stopButtonFound: false,
          ready: true,
          hints: [],
        };
      },
      async keepalive() {
        return { ok: true, wasRunning: true, launched: false, running: true, pid: 1234, axTrusted: true };
      },
      async send(prompt) {
        assert.doesNotMatch(prompt, /paseo_reply/);
        return {
          ok: true,
          pid: 1234,
          writeMethod: "ax_value",
          submitMethod: "ax_press",
          baselineLength: 10,
          windowTitle: "Gemini",
        };
      },
      async watch() {
        return { ok: true, completed: true, sawGenerating: true, text: "Reply scraped via AX" };
      },
      async stop() {
        return { ok: true, stopped: false };
      },
    };

    const provider = createGeminiAppProvider({
      bridge: mockBridge,
      relaySocketPath: sockPath,
      stateDir: tmp,
      enableKeepalive: false,
    });

    const conn = await provider.connect({
      versions: [1],
      capabilities: ["prompt.message", "session.configure", "session.persistence"],
    });

    const events: ProviderEvent[] = [];
    const donePromise = new Promise<void>((resolve) => {
      conn.onEvent((ev) => {
        events.push(ev);
        if (ev.type === "session.turn" && ev.state === "completed") resolve();
      });
    });

    await conn.send({
      type: "session.open",
      requestId: "req_open",
      sessionId: "sess_ax",
      history: "skip",
      config: {
        cwd: "/tmp/demo",
        mode: "ax-only",
        env: {},
        mcpServers: {},
        settings: {},
        persist: true,
      },
    });

    await conn.send({
      type: "session.prompt",
      sessionId: "sess_ax",
      prompt: {
        clientMessageId: "msg_ax",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Ping" }] },
      },
    });

    await donePromise;
    assert.ok(
      events.some(
        (e) =>
          e.type === "timeline.item" &&
          e.item.type === "assistant_message" &&
          e.item.text === "Reply scraped via AX",
      ),
    );

    await conn.close();
  });
});
