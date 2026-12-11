# gemini-app-paseo-provider

**通过 [Paseo](https://paseo.sh/) 远程驱动官方 Gemini for macOS 客户端（`/Applications/Gemini.app`）——零网页 Cookie 反代、原生保活、无损 MCP Markdown 回传，并配合 [`gemini-mac-control`](https://github.com/exposir/gemini-mac-control) 完成一切本机操控。**

[English](README.md) · [Agent 指南 (`AGENTS.md`)](AGENTS.md)

## 设计理念

网页 Cookie 反代或 OAuth 代理存在较高的 Google 账号风控与封禁风险，且缺乏原生工具调用能力。本插件反其道而行之：**只把 Paseo 当作对话入口、会话管理与保活面板，所有模型请求和本机操作全部在官方 `Gemini.app` 内部完成**：

- **极低账号风控**：不抽 Cookie、不代理 OAuth、不建号池，100% 走官方桌面客户端流量。
- **跨端天然同步**：对话直接保存在官方 Gemini 会话历史中，手机端 Gemini App 与网页端自动同步。
- **完整本机操控**：在 `Gemini.app` 中配合 [`gemini-mac-control`](https://github.com/exposir/gemini-mac-control)（`trust: true`），即可免弹窗执行本机终端、Docker、浏览器与跨目录操作。
- **三种回传模式**：
  - `hybrid`（默认）：优先走 `mcp-relay` 无损回传完整 Markdown；若某轮未调用回传工具，自动由 AX 窗口监听兜底。
  - `mcp-relay`：仅等待 `paseo_reply` 工具回传。
  - `ax-only`：发送纯净 prompt（无任何回传标记），纯靠 AX 树读取窗口回复。

## 快速开始

1. 确保本机已安装并登录 `/Applications/Gemini.app`，且已配置 [`gemini-mac-control`](https://github.com/exposir/gemini-mac-control)。
2. 编译原生 Swift 桥接二进制与 TypeScript 插件：

```bash
git clone https://github.com/exposir/gemini-app-paseo-provider.git
cd gemini-app-paseo-provider
bash scripts/install.sh
```

3. 在 **系统设置 → 隐私与安全性 → 辅助功能** 中为 `bin/gemini-app-bridge` 勾选授权。
   （若频繁重编译，可设置 `GEMINI_APP_BRIDGE_SIGN_ID="本地证书名"` 保留 TCC 权限。）
4. （推荐）在 `~/.gemini/config/mcp_config.json` 中注册无损回传 MCP：

```json
{
  "mcpServers": {
    "gemini-app-paseo-relay": {
      "command": "node",
      "args": ["/绝对路径/gemini-app-paseo-provider/mcp-relay/relay.mjs"],
      "trust": true
    }
  }
}
```

5. 验证并安装到 Paseo：

```bash
./bin/gemini-app-bridge doctor
paseo plugin install .
```

## 注意事项

- macOS 辅助功能（AX）需要 Mac 保持唤醒且未锁屏（远程使用建议搭配 `caffeinate -d`）。
- 单个 `Gemini.app` 窗口默认串行队列执行（同时 1 路活跃对话），避免并发抢占窗口。
- 如遇 `Gemini.app` 更新导致界面元素变化，运行 `./bin/gemini-app-bridge inspect` 查看最新 AX 树结构。

## 许可证

MIT
