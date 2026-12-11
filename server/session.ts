import { randomUUID } from "node:crypto";
import type {
  ProviderConfigChanges,
  ProviderEvent,
  ProviderPersistence,
  ProviderPrompt,
  ProviderSessionConfig,
} from "@getpaseo/plugin/server/provider";
import type { GeminiBridge } from "./bridge.js";
import { GEMINI_APP_MODES, GEMINI_APP_MODELS, resolveBridgeMode } from "./catalog.js";
import { errorPayload, GeminiAppError, withErrorHint } from "./errors.js";
import type { Limits } from "./limits.js";
import { formatPromptContent, wrapPromptForGeminiApp, type BridgeMode } from "./prompt.js";
import type { RelayServer } from "./relay-server.js";
import type { SessionStore } from "./store.js";

export interface GeminiSessionParams {
  id: string;
  config: ProviderSessionConfig;
  persistence?: ProviderPersistence;
  bridge: GeminiBridge;
  relay: RelayServer;
  store: SessionStore;
  limits: Limits;
  emit: (event: ProviderEvent) => void;
}

export class GeminiAppSession {
  readonly id: string;
  private readonly cwd: string;
  private readonly bridge: GeminiBridge;
  private readonly relay: RelayServer;
  private readonly store: SessionStore;
  private readonly limits: Limits;
  private readonly emit: (event: ProviderEvent) => void;

  private nativeSessionId: string;
  private title: string;
  private windowTitle?: string;
  private mode: BridgeMode;
  private hasSentFirstTurn = false;
  private activeAbort: AbortController | null = null;
  private activeTurnId: string | null = null;
  private closed = false;

  constructor(params: GeminiSessionParams) {
    this.id = params.id;
    this.cwd = params.config.cwd;
    this.bridge = params.bridge;
    this.relay = params.relay;
    this.store = params.store;
    this.limits = params.limits;
    this.emit = params.emit;
    this.mode = resolveBridgeMode(params.config.mode);

    const saved =
      params.persistence?.data && typeof params.persistence.data === "object"
        ? (params.persistence.data as Record<string, unknown>)
        : undefined;
    const savedId = typeof saved?.nativeSessionId === "string" ? saved.nativeSessionId : undefined;
    if (savedId) {
      this.nativeSessionId = savedId;
      this.hasSentFirstTurn = true;
      if (typeof saved?.windowTitle === "string") {
        this.windowTitle = saved.windowTitle;
      }
    } else {
      this.nativeSessionId = `gemini-app-${randomUUID().slice(0, 8)}`;
    }
    this.title = params.config.title || "Gemini App Session";
  }

  open(requestId: string, capabilities: readonly string[]): void {
    this.emit({
      type: "session.opened",
      requestId,
      sessionId: this.id,
      capabilities,
      restoration: "core",
      persistence: this.persistence(),
      title: this.title,
      cwd: this.cwd,
    });
    this.publishConfig();
    this.emit({ type: "session.ready", requestId, sessionId: this.id });
  }

  publishConfig(): void {
    this.emit({
      type: "session.config",
      sessionId: this.id,
      config: {
        model: "gemini-app/default",
        mode: this.mode,
        models: GEMINI_APP_MODELS,
        modes: GEMINI_APP_MODES,
        thinkingOptions: [],
      },
    });
  }

  configure(changes: ProviderConfigChanges): void {
    if (changes.mode !== undefined) {
      this.mode = resolveBridgeMode(changes.mode);
      this.publishConfig();
    }
  }

  canStopRuntime(): boolean {
    return this.activeTurnId === null;
  }

  private persistence(): ProviderPersistence {
    return {
      version: 1,
      data: {
        nativeSessionId: this.nativeSessionId,
        windowTitle: this.windowTitle ?? null,
      },
    };
  }

  async prompt(prompt: ProviderPrompt): Promise<void> {
    if (this.closed) {
      throw new GeminiAppError("Session is closed", "SESSION_CLOSED");
    }
    if (prompt.input.type !== "message") {
      throw new GeminiAppError("Only message prompts are supported", "UNSUPPORTED_PROMPT");
    }

    const rawText = formatPromptContent(prompt.input.content);
    if (!rawText) {
      throw new GeminiAppError("Prompt content is empty", "EMPTY_PROMPT");
    }

    const turnId = `turn_${randomUUID().slice(0, 12)}`;
    const abort = new AbortController();
    this.activeAbort = abort;
    this.activeTurnId = turnId;

    this.emit({
      type: "session.prompt_result",
      sessionId: this.id,
      clientMessageId: prompt.clientMessageId,
      result: { type: "turn", turnId },
    });
    this.emit({
      type: "session.turn",
      sessionId: this.id,
      turnId,
      state: "started",
    });

    if (!this.hasSentFirstTurn && this.title === "Gemini App Session") {
      this.title = rawText.slice(0, 48).replace(/\s+/g, " ");
    }

    const deliveredPrompt = wrapPromptForGeminiApp({
      body: rawText,
      turnId,
      mode: this.mode,
      cwd: this.cwd,
    });

    let settled = false;
    let unregisterRelay = () => {};
    let timeoutHandle: NodeJS.Timeout | null = null;

    try {
      const sendRes = await this.bridge.send(deliveredPrompt, {
        newChat: !this.hasSentFirstTurn,
      });
      this.hasSentFirstTurn = true;
      if (sendRes.windowTitle) {
        this.windowTitle = sendRes.windowTitle;
      }

      this.store.upsert({
        nativeSessionId: this.nativeSessionId,
        cwd: this.cwd,
        title: this.title,
        windowTitle: this.windowTitle,
        updatedAt: new Date().toISOString(),
      });
      this.emit({
        type: "session.persistence",
        sessionId: this.id,
        persistence: this.persistence(),
      });

      const finalResult = await new Promise<{
        markdown: string;
        status: "completed" | "failed";
        source: "mcp-relay" | "ax-watch";
      }>((resolve, reject) => {
        const done = (
          result?: { markdown: string; status: "completed" | "failed"; source: "mcp-relay" | "ax-watch" },
          err?: Error,
        ) => {
          if (settled) return;
          settled = true;
          if (timeoutHandle) clearTimeout(timeoutHandle);
          unregisterRelay();
          abort.abort();
          if (err) reject(err);
          else if (result) resolve(result);
        };

        timeoutHandle = setTimeout(() => {
          done(
            undefined,
            new GeminiAppError(
              `Timed out after ${Math.round(this.limits.turnTimeoutMs / 1000)}s waiting for Gemini.app`,
              "TURN_TIMEOUT",
            ),
          );
        }, this.limits.turnTimeoutMs);

        abort.signal.addEventListener(
          "abort",
          () => {
            if (!settled) {
              done(undefined, new GeminiAppError("Turn interrupted", "INTERRUPTED"));
            }
          },
          { once: true },
        );

        if (this.mode !== "ax-only") {
          unregisterRelay = this.relay.registerTurn(turnId, {
            onProgress: (message) => {
              if (settled || !message.trim()) return;
              this.emit({
                type: "timeline.item",
                sessionId: this.id,
                item: {
                  id: `prog_${randomUUID().slice(0, 8)}`,
                  type: "reasoning",
                  text: message,
                },
              });
            },
            onReply: (markdown, status) => {
              done({ markdown, status, source: "mcp-relay" });
            },
          });
        }

        if (this.mode === "hybrid" || this.mode === "ax-only") {
          void this.bridge
            .watch({
              timeoutSec: Math.ceil(this.limits.turnTimeoutMs / 1000),
              baselineLen: sendRes.baselineLength,
              signal: abort.signal,
            })
            .then((watchRes) => {
              if (settled) return;
              if (watchRes.ok && watchRes.text) {
                done({ markdown: watchRes.text, status: "completed", source: "ax-watch" });
              } else if (this.mode === "ax-only") {
                done(
                  undefined,
                  new GeminiAppError(watchRes.message || "AX watcher returned empty text", "AX_WATCH_FAILED"),
                );
              }
            })
            .catch((err) => {
              if (settled) return;
              if (this.mode === "ax-only") {
                done(undefined, err instanceof Error ? err : new Error(String(err)));
              }
            });
        }
      });

      this.emit({
        type: "timeline.item",
        sessionId: this.id,
        item: {
          id: `msg_${randomUUID().slice(0, 8)}`,
          type: "assistant_message",
          text: finalResult.markdown,
        },
      });

      this.emit({
        type: "session.turn",
        sessionId: this.id,
        turnId,
        state: finalResult.status === "failed" ? "failed" : "completed",
        metrics: [{ label: "Transport", value: finalResult.source, tone: "ok" }],
      });
    } catch (error) {
      const payload = withErrorHint(errorPayload(error));
      const isCanceled = payload.code === "INTERRUPTED" || payload.code === "ABORTED";
      this.emit({
        type: "session.turn",
        sessionId: this.id,
        turnId,
        state: isCanceled ? "canceled" : "failed",
        ...(isCanceled ? {} : { error: payload }),
      });
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      unregisterRelay();
      this.activeAbort = null;
      this.activeTurnId = null;
    }
  }

  async interrupt(): Promise<void> {
    if (this.activeAbort) {
      this.activeAbort.abort();
    }
    await this.bridge.stop().catch(() => undefined);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.interrupt();
  }
}
