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
- **Automatic Agent Context (MCP + Orca Hooks)** — offers a `doop` MCP server to every agent Orca launches (exposing `get_project_canvas` + all Doop MCP tools with auto-injected `canvas_id`), sets `DOOP_CANVAS_ID`, `DOOP_CANVAS_URL`, `DOOP_CANVAS_NAME` and `DOOP_SERVER_URL` at launch (`agent.launch.before`), and adds the canvas to the agent's first prompt (`agent.prompt.before`).

## Install in Orca

Install from the Orca Plugin Directory (`Settings → Plugins`) or via the Orca CLI:

```bash
orca plugin install evgarct/orca-doop-canvas
```

## Quick Start

1. Open the **Doop Design** icon in Orca's right sidebar.
2. Choose **Cloud** (`https://doop.design`) or **Self-hosted** (enter your server URL) and click **Connect Doop**.
3. Approve access in the Doop tab on the right. Your agent key is saved in Orca's encrypted secret store (`orca.secrets`), and agents launched from Orca get the `doop` MCP server right away. Press **Connect agents** if you also start agents outside Orca.
4. Focus any project in Orca, create or link a Doop canvas, and click **Open Canvas** to design side-by-side with your agents.

## Capabilities & Privacy

This plugin runs with the `trusted-worker` execution profile because it manages local MCP agent configs, communicates with your configured Doop server, and injects canvas context into launched agent sessions:

- `workspace:read` — detect the active Orca project, branch, and worktree paths.
- `storage:own` — store per-project canvas bindings (isolated per Doop server).
- `secrets:own` — store your Doop Agent Key in Orca's encrypted keyring.
- `settings:own` — store server URL and auto-open / prompt-injection preferences.
- `notifications:show` — confirm connection and agent sync results.

## What the plugin does on your machine

Everything outside Orca's own plugin storage is listed here, with the file that does it.

**Files it writes, all under `~/.orca-doop/`** (or `$ORCA_DOOP_HOME`):

| File | What and why | Code |
| --- | --- | --- |
| `mcp-proxy.mjs` | A byte-for-byte copy of [`src/mcp-proxy.mjs`](./src/mcp-proxy.mjs) from this plugin. Agents need a path that stays the same across plugin updates, so the worker copies the shipped file there. It never generates or edits the code. | `src/local-bridge.ts` |
| `state.json` | Project → canvas links and project folder paths, so the proxy can tell which canvas belongs to the folder an agent runs in. No secrets. | `src/local-bridge.ts` |
| `credentials.json` | Your Doop server URL and agent key. The proxy runs as the agent's child process and cannot read Orca's secret store, so the key is copied here with owner-only permissions (`0600`; on Windows it is protected by your user profile). **Sign out** in the panel deletes it. | `src/local-bridge.ts` |
| `server.pid`, `server.log`, `server/.env`, `server-preload.mjs`, `server.stop` | Only if you run a self-hosted Doop installed in `~/.orca-doop/server` and press **Start**. `server-preload.mjs` is a byte-for-byte copy of [`src/server-preload.mjs`](./src/server-preload.mjs), loaded into the server so **Stop** can shut it down cleanly; `server.stop` exists only while a stop is in progress. | `src/local-server.ts` |

**The MCP server Orca offers to agents.** `contributes.mcpServers` runs `node`, which imports `~/.orca-doop/mcp-proxy.mjs`. The proxy talks only to the Doop server you configured, reads only `state.json` and `credentials.json`, and writes nothing. Needs Node.js 18+ on `PATH`.

**Other apps' config files: only when you ask.** Signing in changes no agent config. Agents launched from Orca already get the `doop` server above. The **Connect agents** button (and the per-agent plug buttons) adds the same server for sessions you start outside Orca. It adds or replaces one entry, `mcpServers.doop` (Codex: the `[mcp_servers.doop]` table), and keeps everything else in the file:

- Codex: `~/.codex/config.toml`
- Claude Code: `~/.claude.json`
- Antigravity: `~/.gemini/config/mcp_config.json` and/or `~/.gemini/antigravity/mcp_config.json`
- Cursor: `~/.cursor/mcp.json`, Windsurf: `~/.codeium/windsurf/mcp_config.json`, Gemini CLI: `~/.gemini/settings.json` (only when installed)

Writes go through a temp file and a rename, a file that does not parse is reported and left alone, and the plug button next to a connected agent removes the entry again.

**Processes it starts.**

- The `orca` CLI (`orca tab list/create/switch`, `orca goto`), to open the canvas in Orca's right-split browser. `src/browser.ts`
- Only after you press **Start**: the self-hosted Doop server from `~/.orca-doop/server`, with Orca's bundled Node. **Start** refuses while port 4400 is taken or another `server/index.ts` process is running, because two servers on one database damage it. To check for such a process it lists Node processes once (`ps`, or `Get-CimInstance Win32_Process` on Windows). **Stop** acts only while the server still answers on port 4400: on Windows it writes the server's pid to `server.stop` so the server runs its own shutdown and saves pending edits (signals are hard kills there), elsewhere it sends `SIGTERM`. A server that has not exited after a few seconds is killed. `src/local-server.ts`
- Need the server outside Orca? Stop it in the panel first. Never run a second copy against `~/.orca-doop/server/data` while one is running.

**Network.** Requests go only to the Doop server you chose (`https://doop.design` or your self-hosted URL). Browser sign-in uses Doop's PKCE flow with a one-time listener on `127.0.0.1` (random port) that closes as soon as the callback arrives or the sign-in times out. `src/cli-auth.ts`

## License

[MIT](./LICENSE)

---

*Community plugin for Orca. Not affiliated with or endorsed by Doop or Stably AI.*
