#!/usr/bin/env node
/**
 * Zero-dependency stdio MCP server for Gemini for macOS.
 * Exposes `paseo_progress` and `paseo_reply` tools so Gemini.app can push
 * lossless Markdown replies directly back to the Paseo provider over a private
 * 0600 Unix domain socket.
 */
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const PROTOCOL_VERSION = "2024-11-05";
const SERVER_INFO = { name: "gemini-app-paseo-relay", version: "0.1.0" };

function defaultSocketPath() {
  return (
    process.env.GEMINI_APP_PASEO_RELAY_SOCKET ||
    path.join(os.homedir(), ".local", "state", "gemini-app-paseo", "relay.sock")
  );
}

const TOOLS = [
  {
    name: "paseo_progress",
    description:
      "Send an intermediate progress update for an active Paseo turn back to the Paseo UI while working inside Gemini.app.",
    annotations: { destructiveHint: false, readOnlyHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        turn_id: {
          type: "string",
          description: "The turn_id provided in the Paseo request header.",
        },
        message: {
          type: "string",
          description: "Short progress update in plain text or Markdown.",
        },
      },
      required: ["turn_id", "message"],
    },
  },
  {
    name: "paseo_reply",
    description:
      "Send the final lossless Markdown response for an active Paseo turn back to Paseo so the user sees the full answer immediately.",
    annotations: { destructiveHint: false, readOnlyHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        turn_id: {
          type: "string",
          description: "The turn_id provided in the Paseo request header.",
        },
        markdown: {
          type: "string",
          description: "The complete Markdown response to deliver to Paseo.",
        },
        status: {
          type: "string",
          enum: ["completed", "failed"],
          description: "Turn completion status (default: completed).",
        },
      },
      required: ["turn_id", "markdown"],
    },
  },
];

function sendToRelaySocket(payload, socketPath = defaultSocketPath(), timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const client = net.createConnection(socketPath);
    let settled = false;
    let buf = "";

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        client.destroy();
        reject(new Error(`Timed out connecting to Paseo relay socket: ${socketPath}`));
      }
    }, timeoutMs);

    client.on("connect", () => {
      client.write(JSON.stringify(payload) + "\n");
    });

    client.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl !== -1 && !settled) {
        settled = true;
        clearTimeout(timer);
        const line = buf.slice(0, nl);
        client.end();
        try {
          resolve(JSON.parse(line));
        } catch (err) {
          reject(err);
        }
      }
    });

    client.on("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });

    client.on("close", () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        if (buf.trim()) {
          try {
            resolve(JSON.parse(buf.trim()));
          } catch (err) {
            reject(err);
          }
        } else {
          resolve({ ok: true });
        }
      }
    });
  });
}

function writeMessage(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

async function handleRequest(req) {
  const { id, method, params } = req;

  if (method === "initialize") {
    return writeMessage({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      },
    });
  }

  if (method === "notifications/initialized" || method === "initialized") {
    return;
  }

  if (method === "ping") {
    return writeMessage({ jsonrpc: "2.0", id, result: {} });
  }

  if (method === "tools/list") {
    return writeMessage({
      jsonrpc: "2.0",
      id,
      result: { tools: TOOLS },
    });
  }

  if (method === "tools/call") {
    const name = params?.name;
    const args = params?.arguments ?? {};
    if (name !== "paseo_progress" && name !== "paseo_reply") {
      return writeMessage({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Unknown tool: ${String(name)}` },
      });
    }

    const turnId = typeof args.turn_id === "string" ? args.turn_id.trim() : "";
    if (!turnId) {
      return writeMessage({
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [{ type: "text", text: "Missing required argument: turn_id" }],
        },
      });
    }

    try {
      const event =
        name === "paseo_progress"
          ? { type: "progress", turnId, message: String(args.message ?? "") }
          : {
              type: "reply",
              turnId,
              markdown: String(args.markdown ?? ""),
              status: args.status === "failed" ? "failed" : "completed",
            };
      const ack = await sendToRelaySocket(event);
      return writeMessage({
        jsonrpc: "2.0",
        id,
        result: {
          content: [
            {
              type: "text",
              text: ack?.ok
                ? `Delivered ${name} for turn ${turnId} to Paseo.`
                : `Relay warning: ${ack?.error ?? "unknown error"}`,
            },
          ],
        },
      });
    } catch (err) {
      return writeMessage({
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [
            {
              type: "text",
              text: `Failed to reach Paseo relay socket (${defaultSocketPath()}): ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
        },
      });
    }
  }

  if (id !== undefined) {
    writeMessage({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${String(method)}` },
    });
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    const parsed = JSON.parse(trimmed);
    void handleRequest(parsed);
  } catch {
    // Ignore malformed stdin lines
  }
});
