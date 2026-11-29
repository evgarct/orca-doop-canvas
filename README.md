# Doop Design for Orca

Connect every Orca project to its own **[Doop](https://doop.design)** multiplayer design canvas — supporting both **Doop Cloud (`https://doop.design`)** and **Self-hosted Doop** (local or remote) — open live canvases in Orca's right-split browser, and automatically connect your coding agents (**Codex**, **Claude Code**, **Antigravity**, plus **Cursor**, **Windsurf**, and **Gemini CLI** when installed) with zero files written into your repositories.

## Why Doop? The Most AI-Friendly Design Tool

Traditional vector design tools lock UI inside proprietary binary trees that coding agents can only guess at from flat screenshots. **[Doop](https://github.com/kgoedecke/doop)** is built from the ground up for humans and AI coding agents to design together:

- **Real HTML & CSS on every frame** — artboards render real web code, not approximations. Coding agents read and edit exact DOM & CSS directly, eliminating broken Figma-to-code handoff.
- **Native MCP protocol** — built-in tools to inspect frames, pull live design tokens & themes, apply surgical HTML edits, reuse components, and take self-review screenshots to visually verify their own work.
- **Design tokens & component libraries** — shared CSS variables (light/dark themes, typography, spacing) and reusable `<doop-use>` components keep every screen consistent as agents iterate.
- **Live multiplayer with agent cursors** — watch Codex, Claude Code, and Antigravity edit frames in real time alongside you, leave pinned comments, and approve frames as `ready_for_dev`.
- **Open-source: Cloud or Self-hosted** — use hosted [doop.design](https://doop.design) or run Doop locally on your own machine with zero external data leaving your network.

## Features

- **Cloud & Self-hosted** — switch between `https://doop.design` and any self-hosted Doop instance (`http://localhost:4400` or your own domain). When a local Doop server is installed in `~/.orca-doop/server`, manage it with a built-in **Start / Stop / Open** bar.
- **1-Click Sign-In & Agent Sync** — signs in via Doop's PKCE browser flow (`/cli/connect` → `/cli/exchange`) inside Orca's right split (no copy-pasting keys) and configures all installed coding agents in one click.
- **One Canvas per Project (Zero Repo Pollution)** — project → canvas bindings live in Orca plugin storage (`orca.storage`) and `~/.orca-doop/state.json`, keeping your Git repositories clean.
- **Live Canvas in Right Split** — opens `<serverUrl>/c/<canvasId>` directly in Orca's built-in browser docked to the right split, reusing the existing Doop pane per workspace.
- **Automatic Agent Context (MCP + Orca Hooks)** — bundles `~/.orca-doop/mcp-proxy.mjs` (exposing `get_project_canvas` + all Doop MCP tools with auto-injected `canvas_id`) and hooks `agent.launch.before` (`DOOP_CANVAS_ID`, `DOOP_CANVAS_URL`, `DOOP_CANVAS_NAME`, `DOOP_SERVER_URL`) and `agent.prompt.before`.

## Install in Orca

Install from the Orca Plugin Directory (`Settings → Plugins`) or via the Orca CLI:

```bash
orca plugin install evgarct/orca-doop-canvas
```

## Quick Start

1. Open the **Doop Design** icon in Orca's right sidebar.
2. Choose **Cloud** (`https://doop.design`) or **Self-hosted** (enter your server URL) and click **Connect Doop**.
3. Approve access in the Doop tab on the right — your API key is saved securely in Orca's OS keyring (`orca.secrets`) and all detected coding agents are synced automatically.
4. Focus any project in Orca, create or link a Doop canvas, and click **Open Canvas** to design side-by-side with your agents.

## Capabilities & Privacy

This plugin runs with the `trusted-worker` execution profile because it manages local MCP agent configs, communicates with your configured Doop server, and injects canvas context into launched agent sessions:

- `workspace:read` — detect the active Orca project, branch, and worktree paths.
- `storage:own` — store per-project canvas bindings (isolated per Doop server).
- `secrets:own` — store your Doop Agent Key in Orca's encrypted keyring.
- `settings:own` — store server URL and auto-open / prompt-injection preferences.
- `notifications:show` — confirm connection and agent sync results.

## License

[MIT](./LICENSE)

---

*Community plugin for Orca. Not affiliated with or endorsed by Doop or Stably AI.*
