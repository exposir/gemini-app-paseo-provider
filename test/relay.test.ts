import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { RelayServer } from "../server/relay-server.js";

function spawnRelay(sockPath: string) {
  const relayBin = path.resolve(process.cwd(), "mcp-relay", "relay.mjs");
  const child = spawn(process.execPath, [relayBin], {
    env: { ...process.env, GEMINI_APP_PASEO_RELAY_SOCKET: sockPath },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const pending = new Map<number, (msg: Record<string, unknown>) => void>();
  let buf = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    let nl = buf.indexOf("\n");
    while (nl !== -1) {
      const msg = JSON.parse(buf.slice(0, nl)) as Record<string, unknown>;
      buf = buf.slice(nl + 1);
      if (typeof msg.id === "number" && pending.has(msg.id)) {
        const resolve = pending.get(msg.id)!;
        pending.delete(msg.id);
        resolve(msg);
      }
      nl = buf.indexOf("\n");
    }
  });

  let nextId = 1;
  const call = (method: string, params: unknown = {}) =>
    new Promise<Record<string, unknown>>((resolve) => {
      const id = nextId++;
      pending.set(id, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });

  const close = async () => {
    child.stdin.end();
    await new Promise<void>((resolve) => child.on("close", () => resolve()));
  };

  return { call, close };
}

describe("MCP relay + Unix socket server", () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it("delivers paseo_progress and paseo_reply with 0600 socket permissions and cleans up on stop", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "gap-relay-"));
    dirs.push(tmp);
    const sockPath = path.join(tmp, "relay.sock");

    const relay = new RelayServer(sockPath);
    await relay.start();

    const mode = statSync(sockPath).mode & 0o777;
    assert.equal(mode, 0o600);

    const progressUpdates: string[] = [];
    const replyPromise = new Promise<{ markdown: string; status: string }>((resolve) => {
      relay.registerTurn("turn_42", {
        onProgress: (msg) => progressUpdates.push(msg),
        onReply: (markdown, status) => resolve({ markdown, status }),
      });
    });

    const rpc = spawnRelay(sockPath);
    const init = await rpc.call("initialize");
    assert.ok(init.result);

    const list = await rpc.call("tools/list");
    const tools = (list.result as { tools: Array<{ name: string }> }).tools;
    assert.deepEqual(
      tools.map((t) => t.name),
      ["paseo_progress", "paseo_reply"],
    );

    const progResp = await rpc.call("tools/call", {
      name: "paseo_progress",
      arguments: { turn_id: "turn_42", message: "Running tests..." },
    });
    assert.match(JSON.stringify(progResp.result), /Delivered paseo_progress/);

    const replyResp = await rpc.call("tools/call", {
      name: "paseo_reply",
      arguments: { turn_id: "turn_42", markdown: "All **42** tests passed.", status: "completed" },
    });
    assert.match(JSON.stringify(replyResp.result), /Delivered paseo_reply/);

    const reply = await replyPromise;
    assert.deepEqual(progressUpdates, ["Running tests..."]);
    assert.equal(reply.markdown, "All **42** tests passed.");
    assert.equal(reply.status, "completed");

    await rpc.close();
    await relay.stop();
    assert.equal(existsSync(sockPath), false);
  });

  it("handles missing turn_id, unknown tools, unknown turns, and missing socket gracefully", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "gap-relay-err-"));
    dirs.push(tmp);
    const sockPath = path.join(tmp, "relay.sock");

    const relay = new RelayServer(sockPath);
    await relay.start();

    const rpc = spawnRelay(sockPath);

    const unknownTool = await rpc.call("tools/call", { name: "nope", arguments: {} });
    assert.ok(unknownTool.error);

    const missingTurn = await rpc.call("tools/call", {
      name: "paseo_reply",
      arguments: { markdown: "hi" },
    });
    assert.equal((missingTurn.result as { isError?: boolean }).isError, true);

    const unregisteredTurn = await rpc.call("tools/call", {
      name: "paseo_reply",
      arguments: { turn_id: "turn_missing", markdown: "hi" },
    });
    assert.match(JSON.stringify(unregisteredTurn.result), /No active turn registered/);

    await relay.stop();

    // Socket is now closed — relay.mjs should report a clean isError tool result instead of crashing
    const unreachable = await rpc.call("tools/call", {
      name: "paseo_reply",
      arguments: { turn_id: "turn_42", markdown: "hi" },
    });
    assert.equal((unreachable.result as { isError?: boolean }).isError, true);
    assert.match(JSON.stringify(unreachable.result), /Failed to reach Paseo relay socket/);

    await rpc.close();
  });
});
