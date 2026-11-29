import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { JsonValue } from 'orca/worker'
import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import { extractCanvasId, normalizeServerUrl } from './doop-client'
import { formatWorktreeSelector, sameOrigin } from './browser'
import { disconnectAgent, syncAgents, withoutTomlTable } from './agents'
import { bundledProxyPath, ensureMcpProxyInstalled, writeSharedState } from './local-bridge'
import * as main from './worker'

let tempRoot: string | null = null

function setupIsolatedEnv(): string {
  tempRoot = mkdtempSync(join(tmpdir(), 'orca-doop-test-'))
  process.env.ORCA_DOOP_HOME = join(tempRoot, 'bridge')
  process.env.ORCA_DOOP_AGENT_HOME = join(tempRoot, 'home')
  process.env.ORCA_DOOP_SKIP_BRIDGE_FS = '0'
  return tempRoot
}

afterEach(() => {
  delete process.env.ORCA_DOOP_HOME
  delete process.env.ORCA_DOOP_AGENT_HOME
  delete process.env.ORCA_DOOP_SKIP_BRIDGE_FS
  if (tempRoot) {
    rmSync(tempRoot, { recursive: true, force: true })
    tempRoot = null
  }
})

test('normalizes Doop server URLs and extracts canvas IDs', () => {
  assert.equal(normalizeServerUrl('http://localhost:4300/'), 'http://localhost:4300')
  assert.equal(normalizeServerUrl('https://doop.safronov.dev/c/abc'), 'https://doop.safronov.dev')
  assert.equal(extractCanvasId('https://doop.safronov.dev/c/cnv_123456'), 'cnv_123456')
  assert.equal(extractCanvasId('cnv_123456'), 'cnv_123456')
  assert.equal(extractCanvasId('not a url!'), null)
  assert.equal(
    formatWorktreeSelector('identity:wt2:local:a53d32c1-e0a8-4231-b90b-8eb441d50e15'),
    'identity:wt2:local:a53d32c1-e0a8-4231-b90b-8eb441d50e15'
  )
  assert.equal(
    formatWorktreeSelector('repo1::C:\\Users\\PC'),
    'id:repo1::C:\\Users\\PC'
  )
})

test('strips only [mcp_servers.doop] from Codex TOML', () => {
  const input = [
    '[mcp_servers.shadcn]',
    'command = "npx"',
    '',
    '[mcp_servers.doop]',
    'command = "node"',
    'args = ["old.mjs"]',
    '',
    '[mcp_servers.doop.env]',
    'FOO = "bar"',
    '',
    '[mcp_servers.playwright]',
    'command = "npx"'
  ].join('\n')

  const cleaned = withoutTomlTable(input, 'mcp_servers.doop')
  assert.ok(cleaned.includes('[mcp_servers.shadcn]'))
  assert.ok(cleaned.includes('[mcp_servers.playwright]'))
  assert.ok(!cleaned.includes('[mcp_servers.doop]'))
  assert.ok(!cleaned.includes('[mcp_servers.doop.env]'))
})

test('links a canvas per project and injects env + prompt context via agent hooks', async () => {
  setupIsolatedEnv()

  const host = mockHost({
    settings: {
      serverUrl: 'http://localhost:4300',
      autoOpenRightSplit: false,
      injectPromptContext: true
    },
    results: {
      'workspace.readContext': {
        workspaceId: 'ws-anqui',
        branch: 'main',
        displayName: 'Anqui',
        terminals: [{ id: 'term-1', title: 'Codex' }]
      },
      'workspace.list': {
        workspaces: [
          {
            id: 'ws-anqui',
            kind: 'worktree',
            name: 'main',
            project: 'Anqui',
            projectId: 'proj-anqui',
            path: 'C:/Projects/Anqui',
            branch: 'main',
            hostId: 'local'
          }
        ],
        truncated: false
      },
      'project.list': {
        projects: [
          {
            id: 'proj-anqui',
            name: 'Anqui',
            kind: 'git',
            hostId: 'local',
            path: 'C:/Projects/Anqui'
          }
        ],
        truncated: false
      }
    }
  })

  const worker = await mountWorker(main, { host })

  const linked = await worker.request('doop.linkCanvas', {
    canvasIdOrUrl: 'http://localhost:4300/c/cnv_anqui_99',
    canvasName: 'Anqui UI',
    openInSplit: false
  })

  assert.equal(linked.binding?.canvasId, 'cnv_anqui_99')
  assert.equal(linked.binding?.canvasName, 'Anqui UI')
  assert.equal(linked.canvasUrl, 'http://localhost:4300/c/cnv_anqui_99')

  // Verify agent.launch.before injects DOOP_* env vars for the bound project
  const launchDecision = await worker.hooks.fire('agent.launch.before', {
    agent: 'codex',
    workspaceId: 'ws-anqui',
    workspaceKind: 'worktree',
    terminalId: 'term-1',
    command: 'codex',
    env: { EXISTING: '1' }
  })
  assert.equal(launchDecision.kind, 'continue')
  if (launchDecision.kind === 'continue') {
    assert.equal(launchDecision.event.env.DOOP_CANVAS_ID, 'cnv_anqui_99')
    assert.equal(launchDecision.event.env.DOOP_CANVAS_URL, 'http://localhost:4300/c/cnv_anqui_99')
    assert.equal(launchDecision.event.env.EXISTING, '1')
  }

  // Verify agent.prompt.before appends canvas context once
  const promptDecision = await worker.hooks.fire('agent.prompt.before', {
    agent: 'claude',
    terminalId: 'term-1',
    prompt: 'Build the new settings page',
    inputKind: 'launch'
  })
  assert.equal(promptDecision.kind, 'continue')
  if (promptDecision.kind === 'continue') {
    assert.ok(promptDecision.event.prompt.includes('cnv_anqui_99'))
    assert.ok(promptDecision.event.prompt.includes('http://localhost:4300/c/cnv_anqui_99'))
  }

  // Follow-up prompts in the same session are left as typed
  const followUp = await worker.hooks.fire('agent.prompt.before', {
    agent: 'claude',
    terminalId: 'term-1',
    prompt: 'Now tweak the header',
    inputKind: 'driving'
  })
  assert.equal(followUp.kind, 'continue')
  if (followUp.kind === 'continue') {
    assert.equal(followUp.event.prompt, 'Now tweak the header')
  }

  // Verify bridge files were written inside ORCA_DOOP_HOME (not in any project repo)
  const sharedStateRaw = readFileSync(join(process.env.ORCA_DOOP_HOME!, 'state.json'), 'utf8')
  const sharedState = JSON.parse(sharedStateRaw)
  assert.equal(sharedState.bindings['proj-anqui'].canvasId, 'cnv_anqui_99')

  // Switching serverUrl isolates bindings per server (switching to cloud does not leak localhost binding)
  const cloudHost = mockHost({
    storage: host.data().storage as Record<string, JsonValue>,
    settings: { serverUrl: 'https://doop.design' },
    results: {
      'workspace.readContext': {
        workspaceId: 'ws-anqui',
        branch: 'main',
        displayName: 'Anqui',
        terminals: [{ id: 'term-1', title: 'Codex' }]
      },
      'workspace.list': {
        workspaces: [
          {
            id: 'ws-anqui',
            kind: 'worktree',
            name: 'main',
            project: 'Anqui',
            projectId: 'proj-anqui',
            path: 'C:/Projects/Anqui',
            branch: 'main',
            hostId: 'local'
          }
        ],
        truncated: false
      },
      'project.list': {
        projects: [{ id: 'proj-anqui', name: 'Anqui', kind: 'git', hostId: 'local', path: 'C:/Projects/Anqui' }],
        truncated: false
      }
    }
  })
  const cloudWorker = await mountWorker(main, { host: cloudHost })
  const cloudState = await cloudWorker.request('doop.getState', { refreshRemote: false })
  assert.equal(cloudState.binding, null)
  assert.deepEqual(cloudWorker.refusals, [])
  await cloudWorker.deactivate()

  // Switching back to localhost sees the original binding intact
  const restoredState = await worker.request('doop.getState', { refreshRemote: false })
  assert.equal(restoredState.binding?.canvasId, 'cnv_anqui_99')

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('syncs Codex, Claude Code, and Antigravity configs cleanly', async () => {
  const root = setupIsolatedEnv()
  const host = mockHost({
    settings: { serverUrl: 'http://localhost:4300' },
    results: {
      'workspace.readContext': null,
      'workspace.list': { workspaces: [], truncated: false },
      'project.list': { projects: [], truncated: false }
    }
  })

  const worker = await mountWorker(main, { host })
  const state = await worker.request('doop.syncAgents', {
    agentIds: ['codex', 'claude-code', 'antigravity']
  })

  for (const agent of state.agents) {
    assert.equal(agent.status, 'connected', `${agent.id} should be connected`)
  }

  const codexToml = readFileSync(join(root, 'home', '.codex', 'config.toml'), 'utf8')
  assert.ok(codexToml.includes('[mcp_servers.doop]'))

  const claudeJson = JSON.parse(readFileSync(join(root, 'home', '.claude.json'), 'utf8'))
  assert.equal(claudeJson.mcpServers.doop.command, 'node')

  const agyJson = JSON.parse(
    readFileSync(join(root, 'home', '.gemini', 'config', 'mcp_config.json'), 'utf8')
  )
  assert.equal(agyJson.mcpServers.doop.command, 'node')

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('agent sync keeps the rest of an existing config and skips no-op rewrites', async () => {
  const root = setupIsolatedEnv()
  const home = join(root, 'home')
  mkdirSync(join(home, '.claude'), { recursive: true })
  const claudeFile = join(home, '.claude.json')
  writeFileSync(
    claudeFile,
    JSON.stringify({ theme: 'dark', mcpServers: { other: { command: 'npx', args: ['other-mcp'] } } })
  )

  const proxyPath = join(root, 'bridge', 'mcp-proxy.mjs')
  const first = await syncAgents(proxyPath, ['claude-code'])
  assert.deepEqual(first.errors, [])
  const synced = JSON.parse(readFileSync(claudeFile, 'utf8'))
  assert.equal(synced.theme, 'dark')
  assert.deepEqual(synced.mcpServers.other, { command: 'npx', args: ['other-mcp'] })
  assert.deepEqual(synced.mcpServers.doop.args, [proxyPath])

  const before = statSync(claudeFile).mtimeMs
  await syncAgents(proxyPath, ['claude-code'])
  assert.equal(statSync(claudeFile).mtimeMs, before)

  await disconnectAgent('claude-code')
  const removed = JSON.parse(readFileSync(claudeFile, 'utf8'))
  assert.equal(removed.mcpServers.doop, undefined)
  assert.deepEqual(removed.mcpServers.other, { command: 'npx', args: ['other-mcp'] })

  // A config that does not parse is reported, never overwritten
  writeFileSync(claudeFile, '{ broken')
  const broken = await syncAgents(proxyPath, ['claude-code'])
  assert.equal(broken.connected.length, 0)
  assert.equal(readFileSync(claudeFile, 'utf8'), '{ broken')
})

test('matches existing Doop tabs by exact origin', () => {
  assert.ok(sameOrigin('http://localhost:4400/c/abc', 'http://localhost:4400'))
  assert.ok(!sameOrigin('http://localhost:44001/c/abc', 'http://localhost:4400'))
  assert.ok(!sameOrigin('not a url', 'http://localhost:4400'))
})

test('installs the bundled mcp-proxy.mjs byte-for-byte', async () => {
  setupIsolatedEnv()
  const installed = await ensureMcpProxyInstalled()
  assert.equal(readFileSync(installed, 'utf8'), readFileSync(bundledProxyPath(), 'utf8'))
})

test('concurrent bridge writes all land (Windows rename locks are retried)', async () => {
  setupIsolatedEnv()
  const writes = Array.from({ length: 25 }, (_, i) =>
    writeSharedState({ version: 1, serverUrl: `http://localhost:${4400 + i}`, activeProjectId: null, bindings: {}, updatedAt: i })
  )
  // Readers hold the file open while writers replace it, like an agent's proxy does
  const reads = Array.from({ length: 25 }, () =>
    readFile(join(process.env.ORCA_DOOP_HOME!, 'state.json'), 'utf8').catch(() => '')
  )
  await Promise.all([...writes, ...reads])
  const final = JSON.parse(readFileSync(join(process.env.ORCA_DOOP_HOME!, 'state.json'), 'utf8'))
  assert.equal(final.version, 1)
})

test('bundled mcp-proxy.mjs resolves project canvas from cwd over stdio JSON-RPC', async () => {
  const root = setupIsolatedEnv()
  const projectDir = join(root, 'projects', 'anqui')
  mkdirSync(projectDir, { recursive: true })

  const proxyFile = await ensureMcpProxyInstalled()
  await writeSharedState({
    version: 1,
    serverUrl: 'http://localhost:4300',
    activeProjectId: 'proj-anqui',
    bindings: {
      'proj-anqui': {
        projectId: 'proj-anqui',
        projectName: 'Anqui',
        paths: [projectDir],
        canvasId: 'cnv_anqui_live',
        canvasName: 'Anqui Live',
        serverUrl: 'http://localhost:4300',
        updatedAt: Date.now()
      }
    },
    updatedAt: Date.now()
  })

  const responses = await new Promise<Array<Record<string, unknown>>>((resolve, reject) => {
    const child = spawn(process.execPath, [proxyFile], {
      cwd: projectDir,
      env: { ...process.env, ORCA_DOOP_HOME: process.env.ORCA_DOOP_HOME },
      stdio: ['pipe', 'pipe', 'pipe']
    })
    const out: Array<Record<string, unknown>> = []
    let buf = ''
    let stderr = ''
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk)
    })
    child.stdout.on('data', (chunk) => {
      buf += String(chunk)
      const lines = buf.split(/\r?\n/)
      buf = lines.pop() ?? ''
      for (const line of lines) {
        if (!line.trim()) continue
        out.push(JSON.parse(line))
        if (out.length >= 2) {
          child.once('exit', () => resolve(out))
          child.kill()
        }
      }
    })
    child.on('error', reject)
    child.on('exit', () => {
      if (out.length < 2) reject(new Error(`proxy exited early: ${stderr}`))
    })

    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2024-11-05', clientInfo: { name: 'test', version: '1.0' } }
      }) + '\n'
    )
    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'get_project_canvas', arguments: { include_frames: false } }
      }) + '\n'
    )
  })

  const initResult = responses[0].result as { instructions?: string }
  assert.ok(initResult.instructions?.includes('cnv_anqui_live'))
  assert.ok(initResult.instructions?.includes('Anqui Live'))

  const callResult = responses[1].result as { content?: Array<{ text?: string }> }
  const payload = JSON.parse(callResult.content?.[0]?.text ?? '{}')
  assert.equal(payload.linked, true)
  assert.equal(payload.canvas_id, 'cnv_anqui_live')
  assert.equal(payload.canvas_url, 'http://localhost:4300/c/cnv_anqui_live')
})
