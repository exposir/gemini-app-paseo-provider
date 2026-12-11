import type { ProviderError } from "@getpaseo/plugin/server/provider";

export class GeminiAppError extends Error {
  readonly code: string;
  readonly diagnostic?: string;

  constructor(message: string, code = "GEMINI_APP_ERROR", diagnostic?: string) {
    super(message);
    this.name = "GeminiAppError";
    this.code = code;
    this.diagnostic = diagnostic;
  }
}

export function errorPayload(error: unknown): ProviderError {
  if (error instanceof GeminiAppError) {
    return {
      message: error.message,
      code: error.code,
      ...(error.diagnostic ? { diagnostic: error.diagnostic } : {}),
    };
  }
  if (error instanceof Error) {
    return { message: error.message, code: "INTERNAL_ERROR" };
  }
  return { message: String(error), code: "INTERNAL_ERROR" };
}

export function withErrorHint(payload: ProviderError): ProviderError {
  const hints: Record<string, string> = {
    AX_NOT_TRUSTED:
      "Grant macOS Accessibility permission to gemini-app-bridge in System Settings -> Privacy & Security -> Accessibility.",
    APP_NOT_RUNNING:
      "Open /Applications/Gemini.app or enable keepalive auto-launch in provider options.",
    NO_WINDOW:
      "Ensure Gemini.app has an open visible window (not closed or hidden while screen-locked).",
    INPUT_NOT_FOUND:
      "Run `gemini-app-bridge inspect` to verify the composer element in your Gemini.app version.",
    BRIDGE_NOT_FOUND:
      "Run `bash scripts/install.sh` (or `npm run build:bridge`) to compile bin/gemini-app-bridge.",
  };

  const hint = payload.code ? hints[payload.code] : undefined;
  if (!hint || payload.diagnostic) return payload;
  return { ...payload, diagnostic: hint };
}
