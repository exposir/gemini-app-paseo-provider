import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { RelayServer } from "../server/relay-server.js";

describe("MCP relay + Unix socket server", () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it("delivers paseo_progress and paseo_reply from stdio MCP server to RelayServer", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "gap-relay-"));
    dirs.push(tmp);
    const sockPath = path.join(tmp, "relay.sock");

    const relay = new RelayServer(sockPath);
    await relay.start();

    const progressUpdates: string[] = [];
    const replyPromise = new Promise<{ markdown: string; status: string }>((resolve) => {
      relay.registerTurn("turn_42", {
        onProgress: (msg) => progressUpdates.push(msg),
        onReply: (markdown, status) => resolve({ markdown, status }),
      });
    });

    const relayBin = path.resolve(process.cwd(), "mcp-relay", "relay.mjs");
    const child = spawn(process.execPath, [relayBin], {
      env: { ...process.env, GEMINI_APP_PASEO_RELAY_SOCKET: sockPath },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const responses: Array<Record<string, unknown>> = [];
    let buf = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buf += chunk;
      let nl = buf.indexOf("\n");
      while (nl !== -1) {
        responses.push(JSON.parse(buf.slice(0, nl)));
        buf = buf.slice(nl + 1);
        nl = buf.indexOf("\n");
      }
    });

    const sendRpc = (obj: unknown) => child.stdin.write(JSON.stringify(obj) + "\n");
    sendRpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    sendRpc({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    sendRpc({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "paseo_progress", arguments: { turn_id: "turn_42", message: "Running tests..." } },
    });
    sendRpc({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "paseo_reply",
        arguments: { turn_id: "turn_42", markdown: "All **42** tests passed.", status: "completed" },
      },
    });

    const reply = await replyPromise;
    assert.deepEqual(progressUpdates, ["Running tests..."]);
    assert.equal(reply.markdown, "All **42** tests passed.");
    assert.equal(reply.status, "completed");

    child.stdin.end();
    await new Promise<void>((resolve) => child.on("close", () => resolve()));
    await relay.stop();

    assert.ok(responses.some((r) => r.id === 1));
    assert.ok(responses.some((r) => r.id === 2));
  });
});
