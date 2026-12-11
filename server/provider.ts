import {
  negotiateProviderCapabilities,
  requireProviderCapabilities,
  type ProviderConnection,
  type ProviderEvent,
  type ProviderInput,
  type ProviderRegistration,
  type ProviderStatus,
} from "@getpaseo/plugin/server/provider";
import { KeepAliveManager, NativeGeminiBridge, type GeminiBridge } from "./bridge.js";
import { buildCatalog } from "./catalog.js";
import { errorPayload, GeminiAppError, withErrorHint } from "./errors.js";
import { resolveLimits, TurnQueue, type Limits } from "./limits.js";
import { RelayServer } from "./relay-server.js";
import { GeminiAppSession } from "./session.js";
import { SessionStore } from "./store.js";

const CAPABILITIES = [
  "prompt.message",
  "session.configure",
  "session.persistence",
  "session.can_stop_runtime",
  "session.list",
] as const;

export const DOCS_URL = "https://github.com/exposir/gemini-app-paseo-provider";

export interface GeminiAppProviderOptions {
  bridge?: GeminiBridge;
  relaySocketPath?: string;
  stateDir?: string;
  limits?: Partial<Limits>;
  enableKeepalive?: boolean;
}

export function createGeminiAppProvider(options: GeminiAppProviderOptions = {}): ProviderRegistration {
  const limits = resolveLimits(options.limits);
  const bridge = options.bridge ?? new NativeGeminiBridge();

  return {
    id: "gemini-app",
    label: "Gemini App",
    description: "Drive the official Gemini for macOS app with native keepalive and gemini-mac-control",
    icon: "icon.svg",
    docsUrl: DOCS_URL,

    async status(): Promise<ProviderStatus> {
      try {
        const doc = await bridge.doctor();
        if (doc.ready) {
          return {
            available: true,
            diagnostic: `Gemini.app (pid ${doc.pid}) ready · AX trusted · window "${doc.windowTitle || "active"}"`,
          };
        }
        return {
          available: false,
          diagnostic: doc.hints.join(" | ") || "Gemini.app bridge is not ready",
        };
      } catch (err) {
        const payload = withErrorHint(errorPayload(err));
        return {
          available: false,
          diagnostic: payload.diagnostic ? `${payload.message} — ${payload.diagnostic}` : payload.message,
        };
      }
    },

    async connect(request): Promise<ProviderConnection> {
      if (!request.versions.includes(1)) {
        throw new GeminiAppError("Provider protocol version 1 is required", "UNSUPPORTED_VERSION");
      }

      const capabilities = negotiateProviderCapabilities(request.capabilities, CAPABILITIES);
      const relay = new RelayServer(options.relaySocketPath);
      await relay.start();

      const store = new SessionStore(options.stateDir);
      const queue = new TurnQueue(limits.maxConcurrentTurns);
      const keepalive =
        options.enableKeepalive === false ? null : new KeepAliveManager(bridge, limits.keepaliveIntervalMs);
      keepalive?.start();

      const sessions = new Map<string, GeminiAppSession>();
      const listeners = new Set<(event: ProviderEvent) => void>();
      let closing = false;
      let closed = false;

      function emit(event: ProviderEvent): void {
        if (closed) return;
        for (const listener of listeners) listener(event);
      }

      async function route(input: ProviderInput): Promise<void> {
        switch (input.type) {
          case "catalog":
            emit({ type: "catalog", requestId: input.requestId, catalog: buildCatalog() });
            return;

          case "sessions":
            emit({
              type: "sessions",
              requestId: input.requestId,
              sessions: store.listSummaries(input.limit ?? 30, input.cwd),
            });
            return;

          case "session.open": {
            if (sessions.has(input.sessionId)) {
              throw new GeminiAppError(`Session already open: ${input.sessionId}`, "SESSION_EXISTS");
            }
            const session = new GeminiAppSession({
              id: input.sessionId,
              config: input.config,
              persistence: input.persistence,
              bridge,
              relay,
              store,
              limits,
              emit,
            });
            sessions.set(input.sessionId, session);
            session.open(input.requestId, capabilities);
            return;
          }

          case "session.prompt": {
            const session = sessions.get(input.sessionId);
            if (!session) throw new GeminiAppError(`Unknown session: ${input.sessionId}`, "UNKNOWN_SESSION");
            await queue.run(() => session.prompt(input.prompt));
            return;
          }

          case "session.configure": {
            const session = sessions.get(input.sessionId);
            if (!session) throw new GeminiAppError(`Unknown session: ${input.sessionId}`, "UNKNOWN_SESSION");
            session.configure(input.changes);
            emit({ type: "request.completed", requestId: input.requestId });
            return;
          }

          case "session.interrupt": {
            const session = sessions.get(input.sessionId);
            if (!session) throw new GeminiAppError(`Unknown session: ${input.sessionId}`, "UNKNOWN_SESSION");
            await session.interrupt();
            emit({ type: "request.completed", requestId: input.requestId });
            return;
          }

          case "session.can_stop_runtime": {
            const session = sessions.get(input.sessionId);
            emit({
              type: "session.can_stop_runtime",
              requestId: input.requestId,
              sessionId: input.sessionId,
              canStop: session ? session.canStopRuntime() : true,
            });
            return;
          }

          case "session.close": {
            const session = sessions.get(input.sessionId);
            if (session) {
              await session.close();
              sessions.delete(input.sessionId);
            }
            emit({ type: "session.closed", sessionId: input.sessionId });
            return;
          }

          default: {
            const type = (input as { type: string }).type;
            throw new GeminiAppError(`Unsupported request: ${type}`, "UNSUPPORTED_REQUEST");
          }
        }
      }

      function failed(input: ProviderInput, error: unknown): void {
        const payload = withErrorHint(errorPayload(error));
        if (input.type === "session.prompt") {
          emit({
            type: "session.prompt_result",
            sessionId: input.sessionId,
            clientMessageId: input.prompt.clientMessageId,
            result: { type: "failed", error: payload },
          });
          return;
        }
        if ("requestId" in input) {
          emit({ type: "request.failed", requestId: input.requestId, error: payload });
        }
      }

      return {
        version: 1,
        capabilities,
        async send(input) {
          if (closing || closed) throw new GeminiAppError("Connection is closed", "CLOSED");
          requireProviderCapabilities(capabilities, input);
          void route(input).catch((err) => failed(input, err));
        },
        onEvent(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        async close() {
          if (closing || closed) return;
          closing = true;
          keepalive?.stop();
          await Promise.all([...sessions.values()].map((s) => s.close()));
          await relay.stop();
          closed = true;
          sessions.clear();
          listeners.clear();
        },
      };
    },
  };
}
