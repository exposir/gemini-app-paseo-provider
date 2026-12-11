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

function baseBridge(overrides: Partial<GeminiBridge> = {}): GeminiBridge {
  return {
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
    async send() {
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
    ...overrides,
  };
}

const ALL_CAPS = [
  "prompt.message",
  "session.configure",
  "session.persistence",
  "session.can_stop_runtime",
  "session.list",
] as const;

describe("GeminiAppProvider end-to-end", () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it("completes a hybrid turn via MCP relay, aborts AX watcher, and lists persisted sessions", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "gap-prov-"));
    dirs.push(tmp);
    const sockPath = path.join(tmp, "relay.sock");
    let capturedPrompt = "";
    let watchAborted = false;
    const newChatFlags: boolean[] = [];

    const mockBridge = baseBridge({
      async send(prompt, opts) {
        capturedPrompt = prompt;
        newChatFlags.push(Boolean(opts?.newChat));
        const turnId = /turn_id="([^"]+)"/.exec(prompt)?.[1];
        assert.ok(turnId);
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
        }, 25);
        return {
          ok: true,
          pid: 1234,
          writeMethod: "ax_value",
          submitMethod: "ax_press",
          baselineLength: 0,
          windowTitle: "Gemini - Mac Check",
        };
      },
      async watch({ signal } = {}) {
        await new Promise((resolve) => {
          signal?.addEventListener(
            "abort",
            () => {
              watchAborted = true;
              resolve(undefined);
            },
            { once: true },
          );
        });
        return { ok: false, code: "ABORTED" };
      },
    });

    const provider = createGeminiAppProvider({
      bridge: mockBridge,
      relaySocketPath: sockPath,
      stateDir: tmp,
      enableKeepalive: false,
    });

    const status = await provider.status!({});
    assert.equal(status.available, true);

    const conn = await provider.connect({ versions: [1], capabilities: ALL_CAPS });
    const events: ProviderEvent[] = [];
    let completedTurns = 0;
    let resolveTurn: (() => void) | null = null;
    let resolveSessions: ((ev: Extract<ProviderEvent, { type: "sessions" }>) => void) | null = null;

    conn.onEvent((ev) => {
      events.push(ev);
      if (ev.type === "session.turn" && ev.state === "completed") {
        completedTurns += 1;
        resolveTurn?.();
      }
      if (ev.type === "sessions") {
        resolveSessions?.(ev);
      }
    });

    await conn.send({
      type: "session.open",
      requestId: "req_1",
      sessionId: "sess_1",
      history: "skip",
      config: { cwd: "/tmp/demo", env: {}, mcpServers: {}, settings: {}, persist: true },
    });

    const turn1 = new Promise<void>((r) => (resolveTurn = r));
    await conn.send({
      type: "session.prompt",
      sessionId: "sess_1",
      prompt: {
        clientMessageId: "msg_1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Hello Gemini App" }] },
      },
    });
    await turn1;

    assert.equal(watchAborted, true);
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

    // Second turn in same session should NOT click new chat
    const turn2 = new Promise<void>((r) => (resolveTurn = r));
    await conn.send({
      type: "session.prompt",
      sessionId: "sess_1",
      prompt: {
        clientMessageId: "msg_2",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Follow up" }] },
      },
    });
    await turn2;
    assert.equal(completedTurns, 2);
    assert.deepEqual(newChatFlags, [true, false]);

    // Persisted session should appear in sessions list
    const sessionsPromise = new Promise<Extract<ProviderEvent, { type: "sessions" }>>(
      (r) => (resolveSessions = r),
    );
    await conn.send({ type: "sessions", requestId: "req_list", cwd: "/tmp/demo" });
    const listEv = await sessionsPromise;
    assert.equal(listEv.sessions.length, 1);
    assert.match(listEv.sessions[0].title ?? "", /Hello Gemini App/);

    await conn.close();
  });

  it("falls back automatically to AX watcher in hybrid mode when Gemini does not call paseo_reply", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "gap-hybrid-fb-"));
    dirs.push(tmp);
    const sockPath = path.join(tmp, "relay.sock");

    const mockBridge = baseBridge({
      async watch() {
        await new Promise((r) => setTimeout(r, 30));
        return { ok: true, completed: true, sawGenerating: true, text: "Fallback AX answer" };
      },
    });

    const provider = createGeminiAppProvider({
      bridge: mockBridge,
      relaySocketPath: sockPath,
      stateDir: tmp,
      enableKeepalive: false,
    });

    const conn = await provider.connect({ versions: [1], capabilities: ALL_CAPS });
    const events: ProviderEvent[] = [];
    const done = new Promise<void>((resolve) => {
      conn.onEvent((ev) => {
        events.push(ev);
        if (ev.type === "session.turn" && ev.state === "completed") resolve();
      });
    });

    await conn.send({
      type: "session.open",
      requestId: "req_open",
      sessionId: "sess_fb",
      history: "skip",
      config: { cwd: "/tmp/demo", mode: "hybrid", env: {}, mcpServers: {}, settings: {}, persist: true },
    });
    await conn.send({
      type: "session.prompt",
      sessionId: "sess_fb",
      prompt: {
        clientMessageId: "msg_fb",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Answer without MCP" }] },
      },
    });

    await done;
    assert.ok(
      events.some(
        (e) =>
          e.type === "timeline.item" &&
          e.item.type === "assistant_message" &&
          e.item.text === "Fallback AX answer",
      ),
    );
    assert.ok(
      events.some(
        (e) =>
          e.type === "session.turn" &&
          e.state === "completed" &&
          e.metrics?.some((m) => m.value === "ax-watch"),
      ),
    );
    await conn.close();
  });

  it("interrupts an active turn, calls bridge.stop(), and emits canceled state", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "gap-int-"));
    dirs.push(tmp);
    const sockPath = path.join(tmp, "relay.sock");
    let stopCalled = false;

    const mockBridge = baseBridge({
      async stop() {
        stopCalled = true;
        return { ok: true, stopped: true };
      },
    });

    const provider = createGeminiAppProvider({
      bridge: mockBridge,
      relaySocketPath: sockPath,
      stateDir: tmp,
      enableKeepalive: false,
    });

    const conn = await provider.connect({ versions: [1], capabilities: ALL_CAPS });
    const canceled = new Promise<void>((resolve) => {
      conn.onEvent((ev) => {
        if (ev.type === "session.turn" && ev.state === "canceled") resolve();
      });
    });

    await conn.send({
      type: "session.open",
      requestId: "req_open",
      sessionId: "sess_int",
      history: "skip",
      config: { cwd: "/tmp/demo", env: {}, mcpServers: {}, settings: {}, persist: true },
    });
    await conn.send({
      type: "session.prompt",
      sessionId: "sess_int",
      prompt: {
        clientMessageId: "msg_int",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Long task" }] },
      },
    });

    await new Promise((r) => setTimeout(r, 30));
    await conn.send({ type: "session.interrupt", requestId: "req_int", sessionId: "sess_int" });

    await canceled;
    assert.equal(stopCalled, true);
    await conn.close();
  });

  it("fails cleanly with TURN_TIMEOUT when neither MCP relay nor AX watcher completes", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "gap-to-"));
    dirs.push(tmp);
    const sockPath = path.join(tmp, "relay.sock");

    const provider = createGeminiAppProvider({
      bridge: baseBridge(),
      relaySocketPath: sockPath,
      stateDir: tmp,
      limits: { turnTimeoutMs: 60 },
      enableKeepalive: false,
    });

    const conn = await provider.connect({ versions: [1], capabilities: ALL_CAPS });
    const failedEv = new Promise<Extract<ProviderEvent, { type: "session.turn" }>>((resolve) => {
      conn.onEvent((ev) => {
        if (ev.type === "session.turn" && ev.state === "failed") resolve(ev);
      });
    });

    await conn.send({
      type: "session.open",
      requestId: "req_open",
      sessionId: "sess_to",
      history: "skip",
      config: { cwd: "/tmp/demo", mode: "mcp-relay", env: {}, mcpServers: {}, settings: {}, persist: true },
    });
    await conn.send({
      type: "session.prompt",
      sessionId: "sess_to",
      prompt: {
        clientMessageId: "msg_to",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Will timeout" }] },
      },
    });

    const ev = await failedEv;
    assert.equal(ev.error?.code, "TURN_TIMEOUT");
    await conn.close();
  });

  it("supports runtime session.configure mode switch to ax-only and restores persisted session without newChat", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "gap-cfg-"));
    dirs.push(tmp);
    const sockPath = path.join(tmp, "relay.sock");
    let sawNewChat: boolean | undefined;
    let sentPrompt = "";

    const mockBridge = baseBridge({
      async send(prompt, opts) {
        sentPrompt = prompt;
        sawNewChat = opts?.newChat;
        return {
          ok: true,
          pid: 1234,
          writeMethod: "ax_value",
          submitMethod: "ax_press",
          baselineLength: 0,
          windowTitle: "Gemini",
        };
      },
      async watch() {
        return { ok: true, completed: true, sawGenerating: true, text: "Clean AX reply" };
      },
    });

    const provider = createGeminiAppProvider({
      bridge: mockBridge,
      relaySocketPath: sockPath,
      stateDir: tmp,
      enableKeepalive: false,
    });

    const conn = await provider.connect({ versions: [1], capabilities: ALL_CAPS });
    const events: ProviderEvent[] = [];
    const done = new Promise<void>((resolve) => {
      conn.onEvent((ev) => {
        events.push(ev);
        if (ev.type === "session.turn" && ev.state === "completed") resolve();
      });
    });

    await conn.send({
      type: "session.open",
      requestId: "req_open",
      sessionId: "sess_cfg",
      history: "skip",
      persistence: { version: 1, data: { nativeSessionId: "gemini-app-existing" } },
      config: { cwd: "/tmp/demo", env: {}, mcpServers: {}, settings: {}, persist: true },
    });

    await conn.send({
      type: "session.configure",
      requestId: "req_cfg",
      sessionId: "sess_cfg",
      changes: { mode: "ax-only" },
    });

    await conn.send({
      type: "session.prompt",
      sessionId: "sess_cfg",
      prompt: {
        clientMessageId: "msg_cfg",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Ping restored" }] },
      },
    });

    await done;
    assert.equal(sawNewChat, false);
    assert.doesNotMatch(sentPrompt, /paseo_reply/);
    assert.ok(
      events.some((e) => e.type === "session.config" && e.config.mode === "ax-only"),
    );
    await conn.close();
  });
});
