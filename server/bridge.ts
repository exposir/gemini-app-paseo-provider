import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GeminiAppError } from "./errors.js";

export interface DoctorResult {
  ok: boolean;
  version: string;
  appInstalled: boolean;
  axTrusted: boolean;
  appRunning: boolean;
  pid: number;
  windowCount: number;
  windowTitle: string;
  inputFound: boolean;
  sendButtonFound: boolean;
  stopButtonFound: boolean;
  ready: boolean;
  hints: string[];
}

export interface KeepaliveResult {
  ok: boolean;
  wasRunning: boolean;
  launched: boolean;
  running: boolean;
  pid: number;
  axTrusted: boolean;
}

export interface SendResult {
  ok: boolean;
  pid: number;
  writeMethod: string;
  submitMethod: string;
  baselineLength: number;
  windowTitle: string;
}

export interface WatchResult {
  ok: boolean;
  completed?: boolean;
  sawGenerating?: boolean;
  text?: string;
  partialText?: string;
  code?: string;
  message?: string;
}

export interface StopResult {
  ok: boolean;
  stopped: boolean;
  reason?: string;
}

export interface GeminiBridge {
  doctor(): Promise<DoctorResult>;
  keepalive(launchIfNeeded?: boolean): Promise<KeepaliveResult>;
  send(prompt: string, options?: { newChat?: boolean; activate?: boolean }): Promise<SendResult>;
  watch(options?: {
    timeoutSec?: number;
    baselineLen?: number;
    signal?: AbortSignal;
  }): Promise<WatchResult>;
  stop(): Promise<StopResult>;
}

const THIS_DIR = (() => {
  try {
    if (typeof import.meta?.url === "string" && import.meta.url) {
      return path.dirname(fileURLToPath(import.meta.url));
    }
  } catch {
    // Paseo plugin bundle runtime may omit import.meta.url
  }
  return process.cwd();
})();

export function resolveBridgeBinary(explicit?: string): string {
  if (explicit) {
    if (existsSync(explicit)) return explicit;
    throw new GeminiAppError(`Explicit bridge binary not found: ${explicit}`, "BRIDGE_NOT_FOUND");
  }
  const candidates = [
    process.env.GEMINI_APP_BRIDGE_BIN,
    path.resolve(THIS_DIR, "..", "bin", "gemini-app-bridge"),
    path.resolve(THIS_DIR, "..", "..", "bin", "gemini-app-bridge"),
    path.join(process.env.HOME ?? "", ".local", "bin", "gemini-app-bridge"),
  ].filter((c): c is string => Boolean(c));

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new GeminiAppError(
    `Native bridge binary gemini-app-bridge not found (checked: ${candidates.join(", ")})`,
    "BRIDGE_NOT_FOUND",
  );
}

function runBridgeCommand<T>(
  binary: string,
  args: string[],
  options: { stdin?: string; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<T> {
  return new Promise((resolve, reject) => {
    const child: ChildProcess = spawn(binary, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
    });

    let stdout = "";
    let stderr = "";
    let settled = false;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (options.signal) options.signal.removeEventListener("abort", onAbort);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onAbort = () => {
      child.kill("SIGTERM");
      fail(new GeminiAppError("Bridge command aborted", "ABORTED"));
    };

    if (options.signal) {
      if (options.signal.aborted) {
        child.kill("SIGTERM");
        fail(new GeminiAppError("Bridge command aborted", "ABORTED"));
        return;
      }
      options.signal.addEventListener("abort", onAbort, { once: true });
    }

    const timer = options.timeoutMs
      ? setTimeout(() => {
          child.kill("SIGTERM");
          fail(new GeminiAppError(`Bridge command timed out after ${options.timeoutMs}ms`, "BRIDGE_TIMEOUT"));
        }, options.timeoutMs)
      : null;

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk) => {
      stderr += chunk;
    });

    child.on("error", (err) => fail(new GeminiAppError(err.message, "BRIDGE_SPAWN_ERROR")));

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();

      const trimmed = stdout.trim();
      if (!trimmed) {
        reject(
          new GeminiAppError(
            stderr.trim() || `gemini-app-bridge exited with code ${String(code)}`,
            "BRIDGE_EMPTY_OUTPUT",
          ),
        );
        return;
      }

      try {
        const parsed = JSON.parse(trimmed) as T & { ok?: boolean; code?: string; message?: string };
        if (code !== 0 && parsed && parsed.ok === false) {
          reject(
            new GeminiAppError(
              parsed.message || `Bridge command failed (${args[0]})`,
              parsed.code || "BRIDGE_ERROR",
            ),
          );
          return;
        }
        resolve(parsed);
      } catch (err) {
        reject(
          new GeminiAppError(
            `Invalid JSON from gemini-app-bridge: ${err instanceof Error ? err.message : String(err)}`,
            "BRIDGE_INVALID_JSON",
          ),
        );
      }
    });

    if (options.stdin !== undefined) {
      child.stdin?.write(options.stdin, "utf8");
    }
    child.stdin?.end();
  });
}

export class NativeGeminiBridge implements GeminiBridge {
  constructor(private readonly explicitBinary?: string) {}

  private bin(): string {
    return resolveBridgeBinary(this.explicitBinary);
  }

  async doctor(): Promise<DoctorResult> {
    return runBridgeCommand<DoctorResult>(this.bin(), ["doctor"], { timeoutMs: 10_000 });
  }

  async keepalive(launchIfNeeded = true): Promise<KeepaliveResult> {
    const args = launchIfNeeded ? ["keepalive", "--launch"] : ["keepalive"];
    return runBridgeCommand<KeepaliveResult>(this.bin(), args, { timeoutMs: 15_000 });
  }

  async send(prompt: string, options: { newChat?: boolean; activate?: boolean } = {}): Promise<SendResult> {
    const args = ["send"];
    if (options.newChat) args.push("--new-chat");
    if (options.activate) args.push("--activate");
    return runBridgeCommand<SendResult>(this.bin(), args, {
      stdin: prompt,
      timeoutMs: 20_000,
    });
  }

  async watch(options: { timeoutSec?: number; baselineLen?: number; signal?: AbortSignal } = {}): Promise<WatchResult> {
    const args = ["watch"];
    const timeoutSec = Math.max(5, Math.floor(options.timeoutSec ?? 180));
    args.push("--timeout", String(timeoutSec));
    if (options.baselineLen !== undefined && options.baselineLen > 0) {
      args.push("--baseline-len", String(options.baselineLen));
    }
    return runBridgeCommand<WatchResult>(this.bin(), args, {
      timeoutMs: (timeoutSec + 10) * 1000,
      signal: options.signal,
    });
  }

  async stop(): Promise<StopResult> {
    return runBridgeCommand<StopResult>(this.bin(), ["stop"], { timeoutMs: 10_000 });
  }
}

export class KeepAliveManager {
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly bridge: GeminiBridge,
    private readonly intervalMs: number,
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.bridge.keepalive(true).catch(() => undefined);
    }, this.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
