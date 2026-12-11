# gemini-app-paseo-provider

**Drive the official Gemini for macOS desktop app (`/Applications/Gemini.app`) from [Paseo](https://paseo.sh/) — zero reverse-engineered cookies, native keepalive, lossless MCP Markdown relay, and full macOS control via [`gemini-mac-control`](https://github.com/exposir/gemini-mac-control).**

[简体中文](README.zh-CN.md) · [Agent Guide (`AGENTS.md`)](AGENTS.md)

## Why this architecture?

Reverse-proxying Gemini Web cookies or OAuth tokens carries high Google ToS / account-restriction risk and breaks native tool calling. Instead, this plugin treats **Paseo as a remote/desktop conversation & keepalive front-end**, while **every actual model call and macOS action executes inside the official `Gemini.app`** with your local `gemini-mac-control` MCP server:

```text
Paseo (Mobile / Web / Desktop)
  │  Provider Protocol v1
  ▼
gemini-app-paseo-provider (Node >=22, 0 runtime deps)
  ├──► bin/gemini-app-bridge (native Swift AXUIElement)
  │       • Keeps /Applications/Gemini.app alive in background
  │       • Writes prompt via AXValue (no clipboard clobbering) & submits
  │       • Watches generation state & scrapes AX text as fallback
  │
  └──◄ mcp-relay/relay.mjs (stdio MCP -> 0600 Unix socket)
          • Gemini.app calls `paseo_progress` / `paseo_reply`
          • Delivers lossless Markdown back to Paseo
          • Real Mac actions run through gemini-mac-control (host_exec / host_job)
```

### Key Benefits

- **Minimal Google account risk**: No cookie extraction, no OAuth proxy, no multi-account pools — 100% official `Gemini.app` traffic.
- **Native cross-device sync**: Conversations live directly in your official Gemini history and sync to the mobile Gemini app and web.
- **Full macOS execution**: Pair with [`gemini-mac-control`](https://github.com/exposir/gemini-mac-control) (`trust: true`) so `Gemini.app` can run shell commands, control browsers, Docker/OrbStack, and local repos directly.
- **Three transport modes**:
  - `hybrid` *(default)*: Uses `mcp-relay` for lossless Markdown replies, with AX window watcher as automatic fallback if Gemini skips calling `paseo_reply`.
  - `mcp-relay`: Waits strictly for `paseo_reply`.
  - `ax-only`: Clean prompt with no relay markers; reads replies purely from the `Gemini.app` window.
- **Serial turn queue**: Guarantees one active turn at a time against the single `Gemini.app` window so concurrent Paseo messages never race.

## Quick Start (macOS)

1. Make sure `/Applications/Gemini.app` is installed and signed in, and [`gemini-mac-control`](https://github.com/exposir/gemini-mac-control) is configured.
2. Build the native Swift bridge and TypeScript plugin:

```bash
git clone https://github.com/exposir/gemini-app-paseo-provider.git
cd gemini-app-paseo-provider
bash scripts/install.sh
```

3. **Grant Accessibility permission** to `bin/gemini-app-bridge` in:
   **System Settings → Privacy & Security → Accessibility**
   *(Tip: set `GEMINI_APP_BRIDGE_SIGN_ID="Your Local Cert"` before running `scripts/install.sh` so macOS preserves TCC grants across rebuilds.)*

4. **(Recommended) Register the MCP relay** in `~/.gemini/config/mcp_config.json` so `Gemini.app` pushes lossless Markdown back to Paseo:

```json
{
  "mcpServers": {
    "gemini-app-paseo-relay": {
      "command": "node",
      "args": ["/ABS/PATH/TO/gemini-app-paseo-provider/mcp-relay/relay.mjs"],
      "trust": true
    }
  }
}
```

5. Install into Paseo and verify:

```bash
./bin/gemini-app-bridge doctor
paseo plugin install .
paseo run --provider gemini-app "Check my local Docker containers and report back"
```

## Caveats

- macOS Accessibility automation requires the Mac to stay awake and unlocked (`caffeinate -d` recommended for unattended remote sessions).
- Single `Gemini.app` window supports serialized turns (1 active turn at a time); it is not designed for high-concurrency parallel sub-agents.
- Run `./bin/gemini-app-bridge inspect` if a future `Gemini.app` UI update changes element roles.

## License

MIT
