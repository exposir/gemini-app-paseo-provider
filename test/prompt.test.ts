import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatPromptContent, wrapPromptForGeminiApp } from "../server/prompt.js";

describe("prompt formatting", () => {
  it("formats text and attachments cleanly", () => {
    const out = formatPromptContent([
      { type: "text", text: "Check git status" },
      {
        type: "uploaded_file",
        id: "f1",
        fileName: "main.go",
        mimeType: "text/plain",
        size: 100,
        path: "/tmp/main.go",
      },
    ]);
    assert.match(out, /Check git status/);
    assert.match(out, /main\.go/);
  });

  it("omits relay marker in ax-only mode and includes it in hybrid mode", () => {
    const clean = wrapPromptForGeminiApp({
      body: "Hello",
      turnId: "turn_abc",
      mode: "ax-only",
      cwd: "/tmp/repo",
    });
    assert.doesNotMatch(clean, /paseo_reply/);
    assert.match(clean, /\[cwd: \/tmp\/repo\]/);

    const hybrid = wrapPromptForGeminiApp({
      body: "Hello",
      turnId: "turn_abc",
      mode: "hybrid",
      cwd: "/tmp/repo",
    });
    assert.match(hybrid, /turn_id="turn_abc"/);
    assert.match(hybrid, /paseo_reply/);
  });
});
