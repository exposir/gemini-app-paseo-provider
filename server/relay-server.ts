import { chmodSync, mkdirSync, unlinkSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { defaultStateDir } from "./store.js";

export type RelayInboundEvent =
  | { type: "progress"; turnId: string; message: string }
  | { type: "reply"; turnId: string; markdown: string; status: "completed" | "failed" };

export interface TurnRelayHandler {
  onProgress(message: string): void;
  onReply(markdown: string, status: "completed" | "failed"): void;
}

export function defaultRelaySocketPath(): string {
  return (
    process.env.GEMINI_APP_PASEO_RELAY_SOCKET ||
    path.join(defaultStateDir(), "relay.sock")
  );
}

/**
 * Private 0600 Unix domain socket server that receives lossless Markdown replies
 * and progress updates pushed by `mcp-relay/relay.mjs` from inside Gemini.app.
 */
export class RelayServer {
  readonly socketPath: string;
  private server: net.Server | null = null;
  private readonly handlers = new Map<string, TurnRelayHandler>();

  constructor(socketPath = defaultRelaySocketPath()) {
    this.socketPath = socketPath;
  }

  registerTurn(turnId: string, handler: TurnRelayHandler): () => void {
    this.handlers.set(turnId, handler);
    return () => {
      if (this.handlers.get(turnId) === handler) {
        this.handlers.delete(turnId);
      }
    };
  }

  async start(): Promise<void> {
    if (this.server) return;
    mkdirSync(path.dirname(this.socketPath), { recursive: true, mode: 0o700 });
    try {
      unlinkSync(this.socketPath);
    } catch {
      // ignore if not present
    }

    await new Promise<void>((resolve, reject) => {
      const server = net.createServer((socket) => {
        let buffer = "";
        socket.setEncoding("utf8");
        socket.on("data", (chunk) => {
          buffer += chunk;
          let idx = buffer.indexOf("\n");
          while (idx !== -1) {
            const line = buffer.slice(0, idx).trim();
            buffer = buffer.slice(idx + 1);
            if (line) {
              const resp = this.dispatchLine(line);
              socket.write(JSON.stringify(resp) + "\n");
            }
            idx = buffer.indexOf("\n");
          }
        });
      });

      server.once("error", reject);
      server.listen(this.socketPath, () => {
        try {
          chmodSync(this.socketPath, 0o600);
        } catch {
          // best effort
        }
        server.off("error", reject);
        this.server = server;
        resolve();
      });
    });
  }

  private dispatchLine(line: string): { ok: boolean; error?: string } {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return { ok: false, error: "Invalid JSON payload" };
    }
    if (!parsed || typeof parsed !== "object") {
      return { ok: false, error: "Payload must be an object" };
    }
    const event = parsed as Partial<RelayInboundEvent>;
    if (typeof event.turnId !== "string" || !event.turnId) {
      return { ok: false, error: "Missing turnId" };
    }

    const handler = this.handlers.get(event.turnId);
    if (!handler) {
      return { ok: false, error: `No active turn registered for ${event.turnId}` };
    }

    if (event.type === "progress") {
      handler.onProgress(String(event.message ?? ""));
      return { ok: true };
    }
    if (event.type === "reply") {
      const status = event.status === "failed" ? "failed" : "completed";
      handler.onReply(String(event.markdown ?? ""), status);
      return { ok: true };
    }
    return { ok: false, error: `Unsupported event type: ${String((event as { type?: unknown }).type)}` };
  }

  async stop(): Promise<void> {
    this.handlers.clear();
    const srv = this.server;
    this.server = null;
    if (srv) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    try {
      unlinkSync(this.socketPath);
    } catch {
      // ignore
    }
  }
}
