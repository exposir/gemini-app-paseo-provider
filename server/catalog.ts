import type { ProviderCatalog, ProviderMode, ProviderModel } from "@getpaseo/plugin/server/provider";
import type { BridgeMode } from "./prompt.js";

export const GEMINI_APP_MODELS: readonly ProviderModel[] = [
  {
    id: "gemini-app/default",
    label: "Gemini App (Active Model)",
    description: "Uses the model currently selected inside official Gemini for macOS",
    isDefault: true,
    isSelectable: true,
  },
];

export const GEMINI_APP_MODES: readonly ProviderMode[] = [
  {
    id: "hybrid",
    label: "Hybrid (MCP Relay + AX Fallback)",
    description: "Receives lossless Markdown via MCP relay; falls back to AX window watcher if needed",
  },
  {
    id: "mcp-relay",
    label: "MCP Relay Only",
    description: "Waits exclusively for Gemini.app to push the final answer via paseo_reply MCP tool",
  },
  {
    id: "ax-only",
    label: "AX Only (Clean Prompt)",
    description: "Sends prompts without relay markers and reads replies directly from the Gemini.app window",
  },
];

export function resolveBridgeMode(mode?: string | null): BridgeMode {
  if (mode === "mcp-relay" || mode === "ax-only" || mode === "hybrid") {
    return mode;
  }
  return "hybrid";
}

export function buildCatalog(): ProviderCatalog {
  return {
    models: GEMINI_APP_MODELS,
    modes: GEMINI_APP_MODES,
    defaultModel: "gemini-app/default",
    defaultMode: "hybrid",
  };
}
