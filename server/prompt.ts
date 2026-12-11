import type { ProviderContent } from "@getpaseo/plugin/server/provider";

export type BridgeMode = "hybrid" | "mcp-relay" | "ax-only";

export function formatPromptContent(content: readonly ProviderContent[]): string {
  const parts: string[] = [];
  for (const item of content) {
    switch (item.type) {
      case "text":
        if (item.text.trim()) parts.push(item.text);
        break;
      case "uploaded_file":
        parts.push(`[Attached file: ${item.fileName} (${item.path})]`);
        break;
      case "image":
        parts.push(`[Attached image: ${item.mimeType}]`);
        break;
      case "github_pr":
        parts.push(`[GitHub PR #${item.number}: ${item.title} (${item.url})]\n${item.body ?? ""}`.trim());
        break;
      case "github_issue":
        parts.push(`[GitHub Issue #${item.number}: ${item.title} (${item.url})]\n${item.body ?? ""}`.trim());
        break;
      case "forge_change_request":
        parts.push(`[Change Request #${item.number}: ${item.title} (${item.url})]\n${item.body ?? ""}`.trim());
        break;
      case "forge_issue":
        parts.push(`[Issue #${item.number}: ${item.title} (${item.url})]\n${item.body ?? ""}`.trim());
        break;
      case "review": {
        const lines = item.comments.map(
          (c) => `- ${c.filePath}:${c.lineNumber} (${c.side}): ${c.body}`,
        );
        parts.push(`[Code Review (${item.cwd})]\n${lines.join("\n")}`);
        break;
      }
      default:
        break;
    }
  }
  return parts.join("\n\n").trim();
}

export function wrapPromptForGeminiApp(options: {
  body: string;
  turnId: string;
  mode: BridgeMode;
  cwd?: string;
}): string {
  const { body, turnId, mode, cwd } = options;
  if (mode === "ax-only") {
    return cwd ? `[cwd: ${cwd}]\n${body}` : body;
  }

  const lines = [body];
  if (cwd) {
    lines.push("", `Working directory context: ${cwd}`);
  }
  lines.push(
    "",
    `[paseo-relay turn_id="${turnId}"] After completing your response, call MCP tool \`paseo_reply\` with turn_id="${turnId}" and your full Markdown answer so Paseo receives it cleanly.`,
  );
  return lines.join("\n");
}
