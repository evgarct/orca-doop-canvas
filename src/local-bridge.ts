import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { ProjectBinding } from './protocol'

export const MCP_PROXY_VERSION = '1'

export interface SharedBridgeState {
  version: number
  serverUrl: string
  activeProjectId: string | null
  bindings: Record<string, ProjectBinding>
  updatedAt: number
}

export function bridgeDir(): string {
  const override = process.env.ORCA_DOOP_HOME?.trim()
  return override || join(homedir(), '.orca-doop')
}

export function mcpProxyPath(): string {
  return join(bridgeDir(), 'mcp-proxy.mjs')
}

export function sharedStatePath(): string {
  return join(bridgeDir(), 'state.json')
}

export function credentialsPath(): string {
  return join(bridgeDir(), 'credentials.json')
}

export function isProxyInstalled(): boolean {
  return existsSync(mcpProxyPath())
}

export async function ensureMcpProxyInstalled(): Promise<string> {
  const dir = bridgeDir()
  const target = mcpProxyPath()
  await mkdir(dir, { recursive: true })
  const desired = buildMcpProxySource()
  if (existsSync(target)) {
    const existing = await readFile(target, 'utf8').catch(() => '')
    if (existing === desired) return target
  }
  await writeFile(target, desired, 'utf8')
  return target
}

export async function writeSharedState(state: SharedBridgeState): Promise<void> {
  const dir = bridgeDir()
  await mkdir(dir, { recursive: true })
  await writeFile(sharedStatePath(), `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
}

export async function writeBridgeCredentials(serverUrl: string, apiKey: string): Promise<void> {
  const dir = bridgeDir()
  await mkdir(dir, { recursive: true })
  await writeFile(
    credentialsPath(),
    `${JSON.stringify({ serverUrl, apiKey, updatedAt: Date.now() }, null, 2)}\n`,
    { mode: 0o600 }
  )
}

export async function clearBridgeCredentials(): Promise<void> {
  await rm(credentialsPath(), { force: true }).catch(() => undefined)
}

/**
 * Standalone zero-dependency stdio MCP proxy installed at ~/.orca-doop/mcp-proxy.mjs.
 * - Proxies every tool from the user's self-hosted Doop /mcp endpoint with Bearer auth.
 * - Detects the active project's linked Doop canvas from env vars or process.cwd() without
 *   writing any files into project repositories.
 * - Injects canvas_id into MCP server instructions, adds `get_project_canvas`, and
 *   auto-fills `canvas_id` when an agent omits it.
 */
export function buildMcpProxySource(): string {
  return `#!/usr/bin/env node
// orca-doop-mcp-proxy v${MCP_PROXY_VERSION}
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'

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

function normPath(p) {
  if (!p || typeof p !== 'string') return ''
  let normalized = resolve(p).replace(/\\\\/g, '/').replace(/\\/+$/, '')
  if (process.platform === 'win32') normalized = normalized.toLowerCase()
  return normalized
}

/** Resolve the main repo root even when cwd is inside a git worktree. */
function gitCandidatePaths(cwd) {
  const out = new Set([normPath(cwd)])
  let current = resolve(cwd)
  for (let i = 0; i < 12; i++) {
    const dotGit = join(current, '.git')
    if (existsSync(dotGit)) {
      out.add(normPath(current))
      try {
        const st = statSync(dotGit)
        if (st.isFile()) {
          const content = readFileSync(dotGit, 'utf8')
          const match = content.match(/^gitdir:\\s*(.+)$/im)
          if (match) {
            const gitDir = resolve(current, match[1].trim())
            const commondirFile = join(gitDir, 'commondir')
            if (existsSync(commondirFile)) {
              const common = resolve(gitDir, readFileSync(commondirFile, 'utf8').trim())
              if (common.endsWith('.git') || common.endsWith('.git/')) {
                out.add(normPath(dirname(common)))
              }
            } else {
              // Typical .git/worktrees/<name>
              const parent = dirname(dirname(gitDir))
              if (parent.endsWith('.git')) {
                out.add(normPath(dirname(parent)))
              }
            }
          }
        }
      } catch {
        // ignore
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
  const serverUrl = (
    process.env.DOOP_SERVER_URL ||
    creds.serverUrl ||
    state.serverUrl ||
    'http://localhost:4300'
  ).replace(/\\/+$/, '')
  const apiKey = process.env.DOOP_API_KEY || creds.apiKey || ''
  return { state, serverUrl, apiKey }
}

function resolveProjectCanvas() {
  const { state, serverUrl } = getConfig()
  const envCanvasId = process.env.DOOP_CANVAS_ID?.trim()
  if (envCanvasId) {
    return {
      canvasId: envCanvasId,
      canvasName: process.env.DOOP_CANVAS_NAME?.trim() || envCanvasId,
      canvasUrl:
        process.env.DOOP_CANVAS_URL?.trim() ||
        \`\${serverUrl}/c/\${encodeURIComponent(envCanvasId)}\`,
      serverUrl,
      projectName: process.env.DOOP_PROJECT_NAME?.trim() || null,
      source: 'env'
    }
  }

  const bindings = state.bindings && typeof state.bindings === 'object' ? Object.values(state.bindings) : []
  const candidates = gitCandidatePaths(process.cwd())

  let best = null
  let bestLen = -1
  for (const binding of bindings) {
    if (!binding || typeof binding !== 'object' || !binding.canvasId) continue
    const paths = Array.isArray(binding.paths) ? binding.paths : []
    for (const rawPath of paths) {
      const bound = normPath(rawPath)
      if (!bound) continue
      for (const candidate of candidates) {
        if (candidate === bound || candidate.startsWith(bound + '/')) {
          if (bound.length > bestLen) {
            best = binding
            bestLen = bound.length
          }
        }
      }
    }
  }

  if (best) {
    const base = (best.serverUrl || serverUrl).replace(/\\/+$/, '')
    return {
      canvasId: best.canvasId,
      canvasName: best.canvasName || best.canvasId,
      canvasUrl: \`\${base}/c/\${encodeURIComponent(best.canvasId)}\`,
      serverUrl: base,
      projectName: best.projectName || null,
      source: 'workspace-path'
    }
  }

  const inOrca = Boolean(process.env.ORCA_CLI_COMMAND || process.env.ORCA_TERMINAL_HANDLE || process.env.ORCA_SESSION_ID)
  if (inOrca && state.activeProjectId && state.bindings?.[state.activeProjectId]) {
    const active = state.bindings[state.activeProjectId]
    if (active?.canvasId) {
      const base = (active.serverUrl || serverUrl).replace(/\\/+$/, '')
      return {
        canvasId: active.canvasId,
        canvasName: active.canvasName || active.canvasId,
        canvasUrl: \`\${base}/c/\${encodeURIComponent(active.canvasId)}\`,
        serverUrl: base,
        projectName: active.projectName || null,
        source: 'active-orca-project'
      }
    }
  }

  return null
}

function parseUpstreamText(contentType, text) {
  if (!text.trim()) return {}
  if (contentType.includes('text/event-stream') || text.trimStart().startsWith('event:') || text.trimStart().startsWith('data:')) {
    const lines = text.split(/\\r?\\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim())
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i] || lines[i] === '[DONE]') continue
      try {
        return JSON.parse(lines[i])
      } catch {
        // continue
      }
    }
    return {}
  }
  return JSON.parse(text)
}

async function forwardMcp(method, params, id) {
  const { serverUrl, apiKey } = getConfig()
  if (!apiKey) {
    throw new Error('Doop is not connected yet. Open the Doop Design panel in Orca and add your Doop Agent Key.')
  }
  const res = await fetch(\`\${serverUrl}/mcp\`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: \`Bearer \${apiKey}\`
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: id ?? 1, method, params })
  })
  const text = await res.text()
  const contentType = res.headers.get('content-type') || ''
  if (!res.ok) {
    throw new Error(\`Doop server (\${serverUrl}) returned HTTP \${res.status}: \${text.slice(0, 300)}\`)
  }
  const parsed = parseUpstreamText(contentType, text)
  if (parsed?.error) {
    throw new Error(parsed.error.message || JSON.stringify(parsed.error))
  }
  return parsed?.result
}

const toolsWithCanvasId = new Set()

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
  process.stdout.write(JSON.stringify(msg) + '\\n')
}

async function handleRequest(msg) {
  const { id, method, params } = msg
  if (id === undefined || id === null) return // notification

  try {
    if (method === 'initialize') {
      const protocolVersion = params?.protocolVersion || '2024-11-05'
      const linked = resolveProjectCanvas()
      const instructions = linked
        ? \`This project\${linked.projectName ? \` ("\${linked.projectName}")\` : ''} is linked to Doop design canvas "\${linked.canvasName}" (canvas_id: \${linked.canvasId}, URL: \${linked.canvasUrl}). Use Doop MCP tools to inspect or update designs: call get_project_canvas or get_canvas(canvas_id="\${linked.canvasId}") first, and call get_guide before creating or editing frames. If you omit canvas_id on Doop tools, it automatically defaults to \${linked.canvasId}.\`
        : 'No Doop design canvas is linked to this project yet. Call get_project_canvas to check status or list_canvases / create_canvas on the Doop server.'

      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'doop-orca', version: '0.1.0' },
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
        toolsWithCanvasId.clear()
        for (const tool of list) {
          const clone = JSON.parse(JSON.stringify(tool))
          const props = clone?.inputSchema?.properties
          if (props && typeof props === 'object' && 'canvas_id' in props) {
            toolsWithCanvasId.add(clone.name)
            if (linked) {
              clone.description = \`\${clone.description || ''} [Default canvas_id for this project: \${linked.canvasId} ("\${linked.canvasName}")]\`.trim()
              if (Array.isArray(clone.inputSchema.required)) {
                clone.inputSchema.required = clone.inputSchema.required.filter((r) => r !== 'canvas_id')
              }
            }
          }
          tools.push(clone)
        }
      } catch (err) {
        process.stderr.write(\`[doop-orca] upstream tools/list failed: \${err.message}\\n\`)
      }
      send({ jsonrpc: '2.0', id, result: { tools } })
      return
    }

    if (method === 'tools/call') {
      const name = params?.name
      const args = params?.arguments && typeof params.arguments === 'object' ? { ...params.arguments } : {}
      const linked = resolveProjectCanvas()

      if (name === 'get_project_canvas') {
        if (!linked) {
          send({
            jsonrpc: '2.0',
            id,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify(
                    {
                      linked: false,
                      cwd: process.cwd(),
                      message: 'No Doop canvas is linked to this project in Orca yet. Open the Doop Design panel in Orca to create or link one.'
                    },
                    null,
                    2
                  )
                }
              ]
            }
          })
          return
        }

        let canvas = null
        if (args.include_frames !== false) {
          try {
            const upstream = await forwardMcp(
              'tools/call',
              { name: 'get_canvas', arguments: { canvas_id: linked.canvasId } },
              id
            )
            const text = upstream?.content?.find((c) => c.type === 'text')?.text
            canvas = text ? JSON.parse(text) : upstream
          } catch (err) {
            canvas = { error: err.message }
          }
        }

        send({
          jsonrpc: '2.0',
          id,
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify(
                  {
                    linked: true,
                    project_name: linked.projectName,
                    canvas_id: linked.canvasId,
                    canvas_name: linked.canvasName,
                    canvas_url: linked.canvasUrl,
                    server_url: linked.serverUrl,
                    source: linked.source,
                    canvas
                  },
                  null,
                  2
                )
              }
            ]
          }
        })
        return
      }

      if (linked && !args.canvas_id && (toolsWithCanvasId.has(name) || name === 'get_canvas')) {
        args.canvas_id = linked.canvasId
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
      error: {
        code: -32000,
        message: err instanceof Error ? err.message : String(err)
      }
    })
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  try {
    const msg = JSON.parse(trimmed)
    void handleRequest(msg)
  } catch (err) {
    process.stderr.write(\`[doop-orca] invalid JSON-RPC line: \${err.message}\\n\`)
  }
})
`
}
