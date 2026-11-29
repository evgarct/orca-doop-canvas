#!/usr/bin/env node
// Doop MCP proxy for Orca (stdio <-> Doop's HTTP /mcp endpoint).
//
// This file ships as-is in the plugin. The worker copies it byte-for-byte to
// ~/.orca-doop/mcp-proxy.mjs (a stable path agents can point at across plugin
// updates) and never generates or rewrites its contents.
//
// What it does:
// - Forwards every MCP request to <serverUrl>/mcp with the Doop agent key.
// - Works out which Doop canvas belongs to the agent's project, from the
//   DOOP_* env vars Orca sets at launch or from the agent's working directory,
//   without writing any file into project repositories.
// - Adds a `get_project_canvas` tool and fills in `canvas_id` when an agent
//   leaves it out.
//
// What it reads: ~/.orca-doop/state.json and ~/.orca-doop/credentials.json
// (written by the plugin worker). It writes nothing to disk and only talks to
// the Doop server configured in the plugin.
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'

const PROXY_VERSION = '0.1.1'
const DEFAULT_SERVER_URL = 'http://localhost:4400'
const UPSTREAM_TIMEOUT_MS = 120_000

const BRIDGE_DIR = process.env.ORCA_DOOP_HOME?.trim() || join(homedir(), '.orca-doop')
const STATE_FILE = join(BRIDGE_DIR, 'state.json')
const CREDS_FILE = join(BRIDGE_DIR, 'credentials.json')

function readJsonSafe(file) {
  try {
    if (!existsSync(file)) return null
    const raw = readFileSync(file, 'utf8').trim()
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

function trimSlashes(url) {
  return String(url).replace(/\/+$/, '')
}

function normPath(p) {
  if (!p || typeof p !== 'string') return ''
  let normalized = resolve(p).replace(/\\/g, '/').replace(/\/+$/, '')
  if (process.platform === 'win32') normalized = normalized.toLowerCase()
  return normalized
}

/** The cwd plus the main repo root when cwd is inside a git worktree. */
function gitCandidatePaths(cwd) {
  const out = new Set([normPath(cwd)])
  let current = resolve(cwd)
  for (let i = 0; i < 12; i++) {
    const dotGit = join(current, '.git')
    if (existsSync(dotGit)) {
      out.add(normPath(current))
      try {
        if (statSync(dotGit).isFile()) {
          const match = readFileSync(dotGit, 'utf8').match(/^gitdir:\s*(.+)$/im)
          if (match) {
            const gitDir = resolve(current, match[1].trim())
            const commondirFile = join(gitDir, 'commondir')
            if (existsSync(commondirFile)) {
              const common = resolve(gitDir, readFileSync(commondirFile, 'utf8').trim())
              if (common.endsWith('.git')) out.add(normPath(dirname(common)))
            } else {
              // Typical layout: <repo>/.git/worktrees/<name>
              const parent = dirname(dirname(gitDir))
              if (parent.endsWith('.git')) out.add(normPath(dirname(parent)))
            }
          }
        }
      } catch {
        // Unreadable .git file: fall back to the plain cwd match.
      }
      break
    }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return [...out]
}

function getConfig() {
  const state = readJsonSafe(STATE_FILE) || {}
  const creds = readJsonSafe(CREDS_FILE) || {}
  const serverUrl = trimSlashes(
    process.env.DOOP_SERVER_URL || creds.serverUrl || state.serverUrl || DEFAULT_SERVER_URL
  )
  const apiKey = process.env.DOOP_API_KEY || creds.apiKey || ''
  return { state, serverUrl, apiKey }
}

function describeBinding(binding, fallbackServer, source) {
  const base = trimSlashes(binding.serverUrl || fallbackServer)
  return {
    canvasId: binding.canvasId,
    canvasName: binding.canvasName || binding.canvasId,
    canvasUrl: `${base}/c/${encodeURIComponent(binding.canvasId)}`,
    serverUrl: base,
    projectName: binding.projectName || null,
    source
  }
}

function resolveProjectCanvas() {
  const { state, serverUrl } = getConfig()
  const envCanvasId = process.env.DOOP_CANVAS_ID?.trim()
  if (envCanvasId) {
    return {
      canvasId: envCanvasId,
      canvasName: process.env.DOOP_CANVAS_NAME?.trim() || envCanvasId,
      canvasUrl: process.env.DOOP_CANVAS_URL?.trim() || `${serverUrl}/c/${encodeURIComponent(envCanvasId)}`,
      serverUrl,
      projectName: process.env.DOOP_PROJECT_NAME?.trim() || null,
      source: 'env'
    }
  }

  const bindings = state.bindings && typeof state.bindings === 'object' ? Object.values(state.bindings) : []
  const candidates = gitCandidatePaths(process.cwd())

  // Longest bound path wins, so a nested project beats its parent folder.
  let best = null
  let bestLen = -1
  for (const binding of bindings) {
    if (!binding || typeof binding !== 'object' || !binding.canvasId) continue
    const paths = Array.isArray(binding.paths) ? binding.paths : []
    for (const rawPath of paths) {
      const bound = normPath(rawPath)
      if (!bound) continue
      for (const candidate of candidates) {
        if ((candidate === bound || candidate.startsWith(`${bound}/`)) && bound.length > bestLen) {
          best = binding
          bestLen = bound.length
        }
      }
    }
  }
  if (best) return describeBinding(best, serverUrl, 'workspace-path')

  const inOrca = Boolean(process.env.ORCA_CLI_COMMAND || process.env.ORCA_TERMINAL_HANDLE || process.env.ORCA_SESSION_ID)
  const active = state.activeProjectId ? state.bindings?.[state.activeProjectId] : null
  if (inOrca && active?.canvasId) return describeBinding(active, serverUrl, 'active-orca-project')

  return null
}

function parseUpstreamText(contentType, text) {
  if (!text.trim()) return {}
  const head = text.trimStart()
  if (contentType.includes('text/event-stream') || head.startsWith('event:') || head.startsWith('data:')) {
    const lines = text
      .split(/\r?\n/)
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).trim())
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i] || lines[i] === '[DONE]') continue
      try {
        return JSON.parse(lines[i])
      } catch {
        // Keep scanning earlier frames.
      }
    }
    return {}
  }
  return JSON.parse(text)
}

async function forwardMcp(method, params, id) {
  const { serverUrl, apiKey } = getConfig()
  if (!apiKey) {
    throw new Error('Doop is not connected yet. Open the Doop Design panel in Orca and sign in.')
  }
  let res
  try {
    res = await fetch(`${serverUrl}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: id ?? 1, method, params }),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)
    })
  } catch (err) {
    throw new Error(`Could not reach Doop at ${serverUrl}: ${err instanceof Error ? err.message : String(err)}`)
  }
  const text = await res.text()
  if (!res.ok) {
    throw new Error(`Doop server (${serverUrl}) returned HTTP ${res.status}: ${text.slice(0, 300)}`)
  }
  const parsed = parseUpstreamText(res.headers.get('content-type') || '', text)
  if (parsed?.error) {
    throw new Error(parsed.error.message || JSON.stringify(parsed.error))
  }
  return parsed?.result
}

/** Names of upstream tools whose input schema has a `canvas_id` property. */
let toolsWithCanvasId = null

function rememberCanvasTools(list) {
  toolsWithCanvasId = new Set()
  for (const tool of list) {
    const props = tool?.inputSchema?.properties
    if (props && typeof props === 'object' && 'canvas_id' in props) toolsWithCanvasId.add(tool.name)
  }
}

async function ensureCanvasTools() {
  if (toolsWithCanvasId) return toolsWithCanvasId
  try {
    const upstream = await forwardMcp('tools/list', {}, 'doop-orca-tools')
    rememberCanvasTools(Array.isArray(upstream?.tools) ? upstream.tools : [])
  } catch {
    // Leave unknown; the next call retries.
  }
  return toolsWithCanvasId ?? new Set()
}

const PROJECT_CANVAS_TOOL = {
  name: 'get_project_canvas',
  description:
    'Returns the Doop design canvas linked to the current Orca project (canvas_id, name, URL, and current frames). Call this first when working on UI/design in this project.',
  inputSchema: {
    type: 'object',
    properties: {
      include_frames: {
        type: 'boolean',
        description: 'Fetch live frames from Doop (default true).'
      }
    }
  }
}

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`)
}

function textResult(payload) {
  return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] }
}

async function handleProjectCanvas(args, linked) {
  if (!linked) {
    return textResult({
      linked: false,
      cwd: process.cwd(),
      message: 'No Doop canvas is linked to this project in Orca yet. Open the Doop Design panel in Orca to create or link one.'
    })
  }
  let canvas = null
  if (args.include_frames !== false) {
    try {
      const upstream = await forwardMcp('tools/call', { name: 'get_canvas', arguments: { canvas_id: linked.canvasId } })
      const text = upstream?.content?.find((c) => c.type === 'text')?.text
      try {
        canvas = text ? JSON.parse(text) : upstream
      } catch {
        canvas = text
      }
    } catch (err) {
      canvas = { error: err instanceof Error ? err.message : String(err) }
    }
  }
  return textResult({
    linked: true,
    project_name: linked.projectName,
    canvas_id: linked.canvasId,
    canvas_name: linked.canvasName,
    canvas_url: linked.canvasUrl,
    server_url: linked.serverUrl,
    source: linked.source,
    canvas
  })
}

async function handleRequest(msg) {
  const { id, method, params } = msg
  if (id === undefined || id === null) return // Notifications need no answer.

  try {
    if (method === 'initialize') {
      const linked = resolveProjectCanvas()
      const instructions = linked
        ? `This project${linked.projectName ? ` ("${linked.projectName}")` : ''} is linked to Doop design canvas "${linked.canvasName}" (canvas_id: ${linked.canvasId}, URL: ${linked.canvasUrl}). Use Doop MCP tools to inspect or update designs: call get_project_canvas or get_canvas(canvas_id="${linked.canvasId}") first, and call get_guide before creating or editing frames. If you omit canvas_id on Doop tools, it automatically defaults to ${linked.canvasId}.`
        : 'No Doop design canvas is linked to this project yet. Call get_project_canvas to check status or list_canvases / create_canvas on the Doop server.'
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: params?.protocolVersion || '2024-11-05',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'doop-orca', version: PROXY_VERSION },
          instructions
        }
      })
      return
    }

    if (method === 'ping') {
      send({ jsonrpc: '2.0', id, result: {} })
      return
    }

    if (method === 'tools/list') {
      const linked = resolveProjectCanvas()
      const tools = [PROJECT_CANVAS_TOOL]
      try {
        const upstream = await forwardMcp('tools/list', params || {}, id)
        const list = Array.isArray(upstream?.tools) ? upstream.tools : []
        rememberCanvasTools(list)
        for (const tool of list) {
          const clone = structuredClone(tool)
          if (linked && toolsWithCanvasId.has(clone.name)) {
            clone.description = `${clone.description || ''} [Default canvas_id for this project: ${linked.canvasId} ("${linked.canvasName}")]`.trim()
            if (Array.isArray(clone.inputSchema?.required)) {
              clone.inputSchema.required = clone.inputSchema.required.filter((r) => r !== 'canvas_id')
            }
          }
          tools.push(clone)
        }
      } catch (err) {
        process.stderr.write(`[doop-orca] upstream tools/list failed: ${err instanceof Error ? err.message : err}\n`)
      }
      send({ jsonrpc: '2.0', id, result: { tools } })
      return
    }

    if (method === 'tools/call') {
      const name = params?.name
      const args = params?.arguments && typeof params.arguments === 'object' ? { ...params.arguments } : {}
      const linked = resolveProjectCanvas()

      if (name === 'get_project_canvas') {
        send({ jsonrpc: '2.0', id, result: await handleProjectCanvas(args, linked) })
        return
      }

      if (linked && !args.canvas_id) {
        const canvasTools = await ensureCanvasTools()
        if (canvasTools.has(name) || name === 'get_canvas') args.canvas_id = linked.canvasId
      }

      const result = await forwardMcp('tools/call', { name, arguments: args }, id)
      send({ jsonrpc: '2.0', id, result })
      return
    }

    const result = await forwardMcp(method, params || {}, id)
    send({ jsonrpc: '2.0', id, result })
  } catch (err) {
    send({
      jsonrpc: '2.0',
      id,
      error: { code: -32000, message: err instanceof Error ? err.message : String(err) }
    })
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  let msg
  try {
    msg = JSON.parse(trimmed)
  } catch (err) {
    process.stderr.write(`[doop-orca] invalid JSON-RPC line: ${err instanceof Error ? err.message : err}\n`)
    return
  }
  void handleRequest(msg)
})
