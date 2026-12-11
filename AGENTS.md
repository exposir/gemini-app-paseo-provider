# gemini-app-paseo-provider

Paseo provider plugin that bridges Paseo to the official `/Applications/Gemini.app` on macOS while keeping all model traffic and local Mac execution (`gemini-mac-control`) inside the official app.

## Key Commands

- `npm run build:bridge` — Compile `bridge/main.swift` to `bin/gemini-app-bridge` (atomic `mv -f` for Apple Silicon codesign safety).
- `npm run typecheck` — TypeScript strict check.
- `npm test` — Build TypeScript and run all Node unit tests (`dist/test/*.test.js`).
- `./bin/gemini-app-bridge doctor` — Verify `AXIsProcessTrusted`, `Gemini.app` liveness, and composer detection.
- `./bin/gemini-app-bridge inspect` — Dump `Gemini.app` AX element tree for UI selector troubleshooting.

## Architecture Notes

- Zero runtime npm dependencies (`@getpaseo/plugin`, `typescript`, `@types/node` are devDependencies only).
- `mcp-relay/relay.mjs` is a standalone zero-dependency stdio MCP server exposing `paseo_progress` and `paseo_reply` over a `0600` Unix domain socket (`~/.local/state/gemini-app-paseo/relay.sock`).
- Always replace `bin/gemini-app-bridge` atomically (`mv -f`) to avoid macOS arm64 stale vnode signature `SIGKILL`.
