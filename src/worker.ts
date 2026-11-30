import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import { disconnectAgent, getAgentStatuses, syncAgents } from './agents'
import { openCanvasInRightSplit } from './browser'
import { startBrowserLogin } from './cli-auth'
import {
  buildCanvasUrl,
  CLOUD_SERVER_URL,
  createCanvas,
  DEFAULT_SERVER_URL,
  DoopApiError,
  extractCanvasId,
  getCanvasFrames,
  listCanvases,
  normalizeServerUrl,
  verifyConnection
} from './doop-client'
import {
  clearBridgeCredentials,
  ensureMcpProxyInstalled,
  isProxyInstalled,
  mcpProxyPath,
  writeBridgeCredentials,
  writeSharedState
} from './local-bridge'
import {
  getLocalServerState,
  LOCAL_SERVER_URL,
  startLocalServer,
  stopLocalServer
} from './local-server'
import type {
  AgentId,
  DoopCanvasSummary,
  DoopFrameSummary,
  DoopPanelState,
  DoopUser,
  ProjectBinding,
  ProjectInfo
} from './protocol'

/** Matches the panel's timeoutMs for `doop.quickConnect` (Orca's maximum is 120 s). */
const QUICK_CONNECT_BUDGET_MS = 120_000
const BINDINGS_KEY = 'bindings'
const API_KEY_SECRET = 'doopApiKey'
const STATUS_BAR_ID = 'doop-status'

type BindingsMap = Record<string, ProjectBinding>

interface RuntimeCache {
  serverUrl: string
  autoOpenRightSplit: boolean
  injectPromptContext: boolean
  apiKey: string | null
  user: DoopUser | null
  bindings: BindingsMap
  project: ProjectInfo | null
  workspaceToProject: Map<string, string>
  terminalToWorkspace: Map<string, string>
  projectPaths: Map<string, Set<string>>
  canvases: DoopCanvasSummary[]
  framesByCanvas: Map<string, DoopFrameSummary[]>
  lastAutoOpenedKey: string | null
  lastError: string | null
}

function asBindings(raw: JsonValue | null): BindingsMap {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const result: BindingsMap = {}
  for (const [key, val] of Object.entries(raw)) {
    if (!val || typeof val !== 'object' || Array.isArray(val)) continue
    const item = val as Record<string, unknown>
    if (typeof item.canvasId !== 'string' || !item.canvasId) continue
    result[key] = {
      projectId: typeof item.projectId === 'string' ? item.projectId : key,
      projectName: typeof item.projectName === 'string' ? item.projectName : key,
      paths: Array.isArray(item.paths) ? item.paths.filter((p): p is string => typeof p === 'string') : [],
      canvasId: item.canvasId,
      canvasName: typeof item.canvasName === 'string' ? item.canvasName : item.canvasId,
      serverUrl: typeof item.serverUrl === 'string' ? normalizeServerUrl(item.serverUrl) : DEFAULT_SERVER_URL,
      updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : Date.now()
    }
  }
  return result
}

function toJsonBindings(bindings: BindingsMap): JsonValue {
  const out: Record<string, JsonValue> = {}
  for (const [k, v] of Object.entries(bindings)) {
    out[k] = {
      projectId: v.projectId,
      projectName: v.projectName,
      paths: v.paths,
      canvasId: v.canvasId,
      canvasName: v.canvasName,
      serverUrl: v.serverUrl,
      updatedAt: v.updatedAt
    }
  }
  return out
}

function bindingKeyFor(projectId: string, serverUrl: string): string {
  return `${projectId}@@${normalizeServerUrl(serverUrl)}`
}

function findBinding(bindings: BindingsMap, projectId: string, serverUrl: string): ProjectBinding | null {
  const origin = normalizeServerUrl(serverUrl)
  const scoped = bindings[bindingKeyFor(projectId, origin)]
  if (scoped) return scoped
  // Backward compatibility with legacy un-scoped keys stored by v0.1.0
  const legacy = bindings[projectId]
  if (legacy && normalizeServerUrl(legacy.serverUrl) === origin) return legacy
  return null
}

function setBinding(bindings: BindingsMap, binding: ProjectBinding): void {
  const origin = normalizeServerUrl(binding.serverUrl)
  const scopedKey = bindingKeyFor(binding.projectId, origin)
  bindings[scopedKey] = { ...binding, serverUrl: origin }
  // Clean legacy key if it pointed to the same server so we don't duplicate
  const legacy = bindings[binding.projectId]
  if (legacy && normalizeServerUrl(legacy.serverUrl) === origin) {
    delete bindings[binding.projectId]
  }
}

function deleteBinding(bindings: BindingsMap, projectId: string, serverUrl: string): boolean {
  const origin = normalizeServerUrl(serverUrl)
  let removed = false
  const scopedKey = bindingKeyFor(projectId, origin)
  if (bindings[scopedKey]) {
    delete bindings[scopedKey]
    removed = true
  }
  const legacy = bindings[projectId]
  if (legacy && normalizeServerUrl(legacy.serverUrl) === origin) {
    delete bindings[projectId]
    removed = true
  }
  return removed
}

function bindingsForServer(bindings: BindingsMap, serverUrl: string): BindingsMap {
  const origin = normalizeServerUrl(serverUrl)
  const out: BindingsMap = {}
  for (const binding of Object.values(bindings)) {
    if (normalizeServerUrl(binding.serverUrl) === origin) {
      out[binding.projectId] = binding
    }
  }
  return out
}

export function buildPromptContextBlock(binding: ProjectBinding, serverUrl: string): string {
  const url = buildCanvasUrl(binding.serverUrl || serverUrl, binding.canvasId)
  return (
    `\n\n[Doop Design Canvas] This project ("${binding.projectName}") is linked to Doop canvas ` +
    `"${binding.canvasName}" (canvas_id: ${binding.canvasId}, URL: ${url}). ` +
    `Use the \`doop\` MCP server (\`get_project_canvas\`, \`get_guide\`, \`get_canvas\`) to inspect or update the design.`
  )
}

export default function activate(orca: OrcaWorkerApi): void {
  const cache: RuntimeCache = {
    serverUrl: DEFAULT_SERVER_URL,
    autoOpenRightSplit: true,
    injectPromptContext: true,
    apiKey: null,
    user: null,
    bindings: {},
    project: null,
    workspaceToProject: new Map(),
    terminalToWorkspace: new Map(),
    projectPaths: new Map(),
    canvases: [],
    framesByCanvas: new Map(),
    lastAutoOpenedKey: null,
    lastError: null
  }

  async function loadSettingsAndSecrets(): Promise<void> {
    const [rawServer, rawAutoOpen, rawInject, storedBindings, secretKey] = await Promise.all([
      orca.settings.get('serverUrl').catch(() => DEFAULT_SERVER_URL),
      orca.settings.get('autoOpenRightSplit').catch(() => true),
      orca.settings.get('injectPromptContext').catch(() => true),
      orca.storage.get(BINDINGS_KEY).catch(() => null),
      orca.secrets.get(API_KEY_SECRET).catch(() => null)
    ])
    const normalized = normalizeServerUrl(rawServer)
    const localState = await getLocalServerState(false)
    // If local self-hosted Doop isn't installed and user hasn't configured anything yet,
    // default cleanly to Doop Cloud (https://doop.design) so out-of-the-box installs work immediately.
    if (!secretKey && normalized === DEFAULT_SERVER_URL) {
      cache.serverUrl = localState.installed ? LOCAL_SERVER_URL : CLOUD_SERVER_URL
    } else {
      cache.serverUrl = normalized
    }
    cache.autoOpenRightSplit = typeof rawAutoOpen === 'boolean' ? rawAutoOpen : true
    cache.injectPromptContext = typeof rawInject === 'boolean' ? rawInject : true
    cache.bindings = asBindings(storedBindings)
    cache.apiKey = typeof secretKey === 'string' && secretKey.trim() ? secretKey.trim() : null
  }

  async function refreshWorkspaceGraph(): Promise<void> {
    const [context, wsList, projList] = await Promise.all([
      orca.host.call('workspace.readContext').catch(() => null),
      orca.host.call('workspace.list').catch(() => ({ workspaces: [], truncated: false })),
      orca.host.call('project.list').catch(() => ({ projects: [], truncated: false }))
    ])

    cache.workspaceToProject.clear()
    cache.projectPaths.clear()

    const projectsById = new Map<string, { id: string; name: string; path: string }>()
    for (const p of projList.projects ?? []) {
      projectsById.set(p.id, { id: p.id, name: p.name, path: p.path })
      const set = cache.projectPaths.get(p.id) ?? new Set<string>()
      if (p.path) set.add(p.path)
      cache.projectPaths.set(p.id, set)
    }

    const workspacesById = new Map<
      string,
      { id: string; name: string; projectId: string | null; project: string | null; path: string; branch: string | null }
    >()
    for (const w of wsList.workspaces ?? []) {
      const pid = w.projectId ?? w.id
      workspacesById.set(w.id, {
        id: w.id,
        name: w.name,
        projectId: pid,
        project: w.project ?? null,
        path: w.path,
        branch: w.branch ?? null
      })
      cache.workspaceToProject.set(w.id, pid)
      const set = cache.projectPaths.get(pid) ?? new Set<string>()
      if (w.path) set.add(w.path)
      cache.projectPaths.set(pid, set)
    }

    if (context) {
      const wsId = context.workspaceId ?? null
      if (wsId) {
        for (const t of context.terminals ?? []) {
          cache.terminalToWorkspace.set(t.id, wsId)
        }
      }
      const ws = wsId ? workspacesById.get(wsId) : undefined
      const projectId = ws?.projectId ?? wsId ?? context.displayName
      const proj = projectId ? projectsById.get(projectId) : undefined
      cache.project = {
        id: projectId,
        name: proj?.name || ws?.project || context.displayName || 'Workspace',
        path: proj?.path || ws?.path || '',
        workspaceId: wsId,
        branch: context.branch || ws?.branch || null
      }
    } else {
      cache.project = null
    }

    // Keep binding paths fresh so the standalone MCP proxy resolves git worktrees too.
    let changed = false
    for (const binding of Object.values(cache.bindings)) {
      const known = cache.projectPaths.get(binding.projectId)
      if (!known || known.size === 0) continue
      const merged = Array.from(new Set([...binding.paths, ...known]))
      if (merged.length !== binding.paths.length) {
        binding.paths = merged
        changed = true
      }
    }
    if (changed) {
      await orca.storage.set(BINDINGS_KEY, toJsonBindings(cache.bindings)).catch(() => undefined)
    }
  }

  // Events, settings changes and panel requests can all sync at once; run them
  // one after another so two writers never race on the same bridge file.
  let bridgeSyncQueue: Promise<void> = Promise.resolve()

  function syncBridgeFiles(): Promise<void> {
    const run = bridgeSyncQueue.then(syncBridgeFilesNow)
    bridgeSyncQueue = run.catch(() => undefined)
    return run
  }

  async function syncBridgeFilesNow(): Promise<void> {
    if (process.env.ORCA_DOOP_SKIP_BRIDGE_FS === '1') return
    try {
      await ensureMcpProxyInstalled()
      await writeSharedState({
        version: 1,
        serverUrl: cache.serverUrl,
        activeProjectId: cache.project?.id ?? null,
        bindings: bindingsForServer(cache.bindings, cache.serverUrl),
        updatedAt: Date.now()
      })
      if (cache.apiKey) {
        await writeBridgeCredentials(cache.serverUrl, cache.apiKey)
      }
    } catch (err) {
      orca.log(`bridge sync warning: ${(err as Error).message}`)
    }
  }

  async function updateStatusBar(): Promise<void> {
    const binding = cache.project ? findBinding(cache.bindings, cache.project.id, cache.serverUrl) : null
    try {
      if (!cache.apiKey) {
        await orca.host.call('statusBar.update', {
          id: STATUS_BAR_ID,
          text: 'Doop: Setup',
          tone: 'warning',
          tooltip: 'Configure your Doop server and agent key in the Doop Design panel'
        })
        return
      }
      if (binding) {
        await orca.host.call('statusBar.update', {
          id: STATUS_BAR_ID,
          text: `Doop: ${binding.canvasName}`,
          tone: 'accent',
          tooltip: `Open "${binding.canvasName}" (${buildCanvasUrl(binding.serverUrl || cache.serverUrl, binding.canvasId)}) in right split`
        })
      } else {
        await orca.host.call('statusBar.update', {
          id: STATUS_BAR_ID,
          text: 'Doop: No canvas',
          tone: 'neutral',
          tooltip: 'Open the Doop Design sidebar panel to create or link a canvas for this project'
        })
      }
    } catch {
      // Status bar may be unavailable in headless/test hosts
    }
  }

  async function refreshRemoteData(signal?: AbortSignal): Promise<void> {
    if (!cache.apiKey) {
      cache.user = null
      cache.canvases = []
      return
    }
    try {
      const canvases = await listCanvases(cache.serverUrl, cache.apiKey, signal)
      cache.canvases = canvases
      cache.lastError = null

      const binding = cache.project ? findBinding(cache.bindings, cache.project.id, cache.serverUrl) : null
      if (binding) {
        const detail = await getCanvasFrames(binding.serverUrl || cache.serverUrl, cache.apiKey, binding.canvasId, signal)
        cache.framesByCanvas.set(binding.canvasId, detail.frames)
        if (detail.name && detail.name !== binding.canvasName) {
          binding.canvasName = detail.name
          await orca.storage.set(BINDINGS_KEY, toJsonBindings(cache.bindings)).catch(() => undefined)
        }
      }
    } catch (err) {
      cache.lastError = (err as Error).message
      if (err instanceof DoopApiError && err.unreachable && normalizeServerUrl(cache.serverUrl) === LOCAL_SERVER_URL) {
        const local = await getLocalServerState(false).catch(() => null)
        if (local?.installed) cache.lastError = 'Local Doop is not running. Start it below.'
      }
    }
  }

  async function buildState(checkServerHealth = true): Promise<DoopPanelState> {
    const binding = cache.project ? findBinding(cache.bindings, cache.project.id, cache.serverUrl) : null
    const canvasUrl = binding ? buildCanvasUrl(binding.serverUrl || cache.serverUrl, binding.canvasId) : null
    const proxyPath = mcpProxyPath()
    const [agents, localServer] = await Promise.all([
      getAgentStatuses(proxyPath).catch(() => []),
      getLocalServerState(checkServerHealth && process.env.ORCA_DOOP_SKIP_BRIDGE_FS !== '1')
    ])
    return {
      configured: Boolean(cache.apiKey),
      serverUrl: cache.serverUrl,
      user: cache.user,
      autoOpenRightSplit: cache.autoOpenRightSplit,
      injectPromptContext: cache.injectPromptContext,
      project: cache.project,
      binding,
      canvasUrl,
      frames: binding ? (cache.framesByCanvas.get(binding.canvasId) ?? []) : [],
      canvases: cache.canvases,
      agents,
      localServer,
      proxyInstalled: isProxyInstalled(),
      lastError: cache.lastError
    }
  }

  async function broadcastState(): Promise<DoopPanelState> {
    const state = await buildState()
    orca.panels.post('doop.state', state)
    return state
  }

  async function bindCanvasToCurrentProject(canvas: { id: string; name: string }): Promise<ProjectBinding> {
    if (!cache.project) {
      throw new Error('Focus a project workspace in Orca first.')
    }
    const paths = Array.from(
      new Set([
        ...(cache.projectPaths.get(cache.project.id) ?? []),
        ...(cache.project.path ? [cache.project.path] : [])
      ])
    )
    const binding: ProjectBinding = {
      projectId: cache.project.id,
      projectName: cache.project.name,
      paths,
      canvasId: canvas.id,
      canvasName: canvas.name,
      serverUrl: cache.serverUrl,
      updatedAt: Date.now()
    }
    setBinding(cache.bindings, binding)
    await orca.storage.set(BINDINGS_KEY, toJsonBindings(cache.bindings))
    await syncBridgeFiles()
    await updateStatusBar()
    return binding
  }

  async function ensureLocalServerIfNeeded(targetServerUrl: string): Promise<void> {
    if (normalizeServerUrl(targetServerUrl) !== LOCAL_SERVER_URL) return
    const localState = await getLocalServerState(true)
    if (localState.installed && !localState.running) {
      await startLocalServer()
    }
  }

  async function openBindingInRightSplit(binding: ProjectBinding, focus = true): Promise<{ ok: boolean; url: string; message: string }> {
    const server = binding.serverUrl || cache.serverUrl
    await ensureLocalServerIfNeeded(server)
    const url = buildCanvasUrl(server, binding.canvasId)
    const result = await openCanvasInRightSplit({
      url,
      serverUrl: server,
      workspaceId: cache.project?.workspaceId,
      focus
    })
    return { ok: result.ok, url, message: result.message }
  }

  function resolveBindingForWorkspace(workspaceId: string | null): ProjectBinding | null {
    if (workspaceId) {
      const pid = cache.workspaceToProject.get(workspaceId)
      if (pid) {
        const found = findBinding(cache.bindings, pid, cache.serverUrl)
        if (found) return found
      }
      const direct = findBinding(cache.bindings, workspaceId, cache.serverUrl)
      if (direct) return direct
    }
    if (cache.project) {
      return findBinding(cache.bindings, cache.project.id, cache.serverUrl)
    }
    return null
  }

  // ---- Panel RPC handlers ----

  orca.panels.handle('doop.getState', async (input, { signal }) => {
    await loadSettingsAndSecrets()
    await refreshWorkspaceGraph()
    if (input?.refreshRemote && cache.apiKey) {
      await refreshRemoteData(signal)
    }
    await syncBridgeFiles()
    await updateStatusBar()
    return buildState()
  })

  orca.panels.handle('doop.configure', async (input, { signal }) => {
    const serverUrl = normalizeServerUrl(input.serverUrl)
    await orca.settings.set('serverUrl', serverUrl)
    cache.serverUrl = serverUrl

    const nextKey = input.apiKey?.trim() || cache.apiKey
    if (!nextKey) {
      throw new Error('Paste a Doop Agent Key (from Doop -> Settings -> Agent keys).')
    }

    const user = await verifyConnection(serverUrl, nextKey, signal)
    await orca.secrets.set(API_KEY_SECRET, nextKey)
    cache.apiKey = nextKey
    cache.user = user
    cache.lastError = null

    await refreshWorkspaceGraph()
    await refreshRemoteData(signal)
    await syncBridgeFiles()
    await updateStatusBar()
    return broadcastState()
  })

  orca.panels.handle('doop.quickConnect', async (input, { signal }) => {
    const startedAt = Date.now()
    await loadSettingsAndSecrets()
    await refreshWorkspaceGraph()

    let serverUrl = normalizeServerUrl(input?.serverUrl || cache.serverUrl)
    const localState = await getLocalServerState(true)
    if (localState.installed && serverUrl === LOCAL_SERVER_URL && !localState.running) {
      await startLocalServer()
    }

    await orca.settings.set('serverUrl', serverUrl)
    cache.serverUrl = serverUrl

    // The panel gives up after QUICK_CONNECT_BUDGET_MS; keep the login inside what is left.
    const loginTimeoutMs = Math.max(30_000, QUICK_CONNECT_BUDGET_MS - (Date.now() - startedAt) - 5_000)
    const login = await startBrowserLogin({
      serverUrl,
      machineName: 'Orca',
      timeoutMs: loginTimeoutMs,
      signal
    })

    let key: string
    let user: DoopUser | null
    try {
      await openCanvasInRightSplit({
        url: login.connectUrl,
        serverUrl,
        workspaceId: cache.project?.workspaceId,
        focus: true
      })
      ;({ key, user } = await login.waitForKey)
    } catch (err) {
      // Close the loopback listener and settle the pending promise right away.
      login.cancel()
      login.waitForKey.catch(() => undefined)
      throw err
    }
    await orca.secrets.set(API_KEY_SECRET, key)
    cache.apiKey = key
    cache.user = user
    cache.lastError = null

    await refreshWorkspaceGraph()
    await refreshRemoteData(signal)
    await syncBridgeFiles()
    await updateStatusBar()

    void orca.host
      .call('notifications.show', { title: 'Doop connected', body: `Signed in to ${serverUrl}.` })
      .catch(() => undefined)

    return broadcastState()
  })

  orca.panels.handle('doop.disconnect', async () => {
    await orca.secrets.delete(API_KEY_SECRET)
    cache.apiKey = null
    cache.user = null
    cache.canvases = []
    cache.framesByCanvas.clear()
    cache.lastError = null
    if (process.env.ORCA_DOOP_SKIP_BRIDGE_FS !== '1') {
      await clearBridgeCredentials()
    }
    await updateStatusBar()
    return broadcastState()
  })

  orca.panels.handle('doop.setOption', async ({ key, value }) => {
    await orca.settings.set(key, value)
    if (key === 'autoOpenRightSplit') cache.autoOpenRightSplit = value
    if (key === 'injectPromptContext') cache.injectPromptContext = value
    return broadcastState()
  })

  orca.panels.handle('doop.createCanvas', async (input, { signal }) => {
    await loadSettingsAndSecrets()
    await refreshWorkspaceGraph()
    if (!cache.apiKey) {
      throw new Error('Connect your Doop server and Agent Key first.')
    }
    if (!cache.project) {
      throw new Error('Focus a project workspace before creating a canvas.')
    }
    await ensureLocalServerIfNeeded(cache.serverUrl)
    const name = input.name?.trim() || cache.project.name
    const created = await createCanvas(cache.serverUrl, cache.apiKey, name, signal)
    const binding = await bindCanvasToCurrentProject(created)
    await refreshRemoteData(signal)
    if (input.openInSplit !== false) {
      await openBindingInRightSplit(binding, true).catch((err) => {
        cache.lastError = `Canvas created, but could not open right split: ${(err as Error).message}`
      })
    }
    return broadcastState()
  })

  orca.panels.handle('doop.linkCanvas', async (input, { signal }) => {
    await loadSettingsAndSecrets()
    await refreshWorkspaceGraph()
    if (!cache.project) {
      throw new Error('Focus a project workspace before linking a canvas.')
    }
    const canvasId = extractCanvasId(input.canvasIdOrUrl)
    if (!canvasId) {
      throw new Error('Enter a valid Doop canvas ID or URL (e.g. https://doop.design/c/<id>).')
    }
    const known = cache.canvases.find((c) => c.id === canvasId)
    let resolvedName = input.canvasName?.trim() || known?.name || canvasId
    if (cache.apiKey && resolvedName === canvasId) {
      const detail = await getCanvasFrames(cache.serverUrl, cache.apiKey, canvasId, signal).catch(() => null)
      if (detail?.name) resolvedName = detail.name
    }
    const binding = await bindCanvasToCurrentProject({ id: canvasId, name: resolvedName })
    if (cache.apiKey) {
      await refreshRemoteData(signal)
    }
    if (input.openInSplit) {
      await openBindingInRightSplit(binding, true).catch((err) => {
        cache.lastError = `Canvas linked, but could not open right split: ${(err as Error).message}`
      })
    }
    return broadcastState()
  })

  orca.panels.handle('doop.unlinkCanvas', async () => {
    await refreshWorkspaceGraph()
    if (cache.project && deleteBinding(cache.bindings, cache.project.id, cache.serverUrl)) {
      await orca.storage.set(BINDINGS_KEY, toJsonBindings(cache.bindings))
      await syncBridgeFiles()
      await updateStatusBar()
    }
    return broadcastState()
  })

  orca.panels.handle('doop.openRightSplit', async (input) => {
    await loadSettingsAndSecrets()
    await refreshWorkspaceGraph()
    const binding = cache.project ? findBinding(cache.bindings, cache.project.id, cache.serverUrl) : null
    const targetId = input?.canvasId || binding?.canvasId
    if (!targetId) {
      return { ok: false, url: null, message: 'No Doop canvas is linked to this project yet.' }
    }
    const server = binding?.serverUrl || cache.serverUrl
    await ensureLocalServerIfNeeded(server)
    const url = buildCanvasUrl(server, targetId)
    const res = await openCanvasInRightSplit({
      url,
      serverUrl: server,
      workspaceId: cache.project?.workspaceId,
      focus: true
    })
    return { ok: res.ok, url, message: res.message }
  })

  orca.panels.handle('doop.syncAgents', async (input) => {
    const proxyPath =
      process.env.ORCA_DOOP_SKIP_BRIDGE_FS === '1'
        ? mcpProxyPath()
        : await ensureMcpProxyInstalled()
    await syncBridgeFiles()
    const { connected, errors } = await syncAgents(proxyPath, input?.agentIds)
    cache.lastError = errors.length ? errors.join('; ') : null
    if (connected.length) {
      void orca.host
        .call('notifications.show', {
          title: 'Doop agents connected',
          body: `Configured Doop MCP for: ${connected.join(', ')}. Restart active agent sessions to pick it up.`
        })
        .catch(() => undefined)
    }
    return broadcastState()
  })

  orca.panels.handle('doop.disconnectAgent', async ({ agentId }) => {
    await disconnectAgent(agentId)
    return broadcastState()
  })

  orca.panels.handle('doop.startLocalServer', async (input) => {
    const serverState = await startLocalServer()
    if (!cache.apiKey && cache.serverUrl === DEFAULT_SERVER_URL) {
      cache.serverUrl = serverState.url
      await orca.settings.set('serverUrl', serverState.url).catch(() => undefined)
    }
    cache.lastError = null
    if (input?.openInSplit) {
      await openCanvasInRightSplit({
        url: serverState.url,
        serverUrl: serverState.url,
        workspaceId: cache.project?.workspaceId,
        focus: true
      }).catch(() => undefined)
    }
    return broadcastState()
  })

  orca.panels.handle('doop.stopLocalServer', async () => {
    await stopLocalServer()
    cache.lastError = null
    return broadcastState()
  })

  orca.panels.handle('doop.openServerUi', async () => {
    const url = cache.serverUrl || LOCAL_SERVER_URL
    await ensureLocalServerIfNeeded(url)
    const res = await openCanvasInRightSplit({
      url,
      serverUrl: url,
      workspaceId: cache.project?.workspaceId,
      focus: true
    })
    return { ok: res.ok, url, message: res.message }
  })

  // ---- Workspace events ----

  orca.events.on('workspace.changed', async (payload) => {
    if (payload.context?.workspaceId) {
      for (const t of payload.context.terminals ?? []) {
        cache.terminalToWorkspace.set(t.id, payload.context.workspaceId)
      }
    }
    await loadSettingsAndSecrets()
    await refreshWorkspaceGraph()
    await syncBridgeFiles()
    await updateStatusBar()

    const binding = cache.project ? findBinding(cache.bindings, cache.project.id, cache.serverUrl) : null
    if (binding && cache.autoOpenRightSplit) {
      const key = `${cache.project?.id}:${binding.canvasId}`
      if (cache.lastAutoOpenedKey !== key) {
        cache.lastAutoOpenedKey = key
        void openBindingInRightSplit(binding, false).catch((err) => {
          orca.log(`auto-open right split skipped: ${(err as Error).message}`)
        })
      }
    }
    if (binding && cache.apiKey) {
      await refreshRemoteData()
    }
    await broadcastState()
  })

  // ---- Agent Hooks (auto-connect Codex, Claude Code, Antigravity to the project's canvas) ----

  orca.hooks.on('agent.launch.before', (event, next) => {
    if (event.terminalId && event.workspaceId) {
      cache.terminalToWorkspace.set(event.terminalId, event.workspaceId)
    }
    const binding = resolveBindingForWorkspace(event.workspaceId)
    if (!binding) return next(event)

    const server = binding.serverUrl || cache.serverUrl
    const url = buildCanvasUrl(server, binding.canvasId)
    return next({
      ...event,
      env: {
        ...event.env,
        DOOP_SERVER_URL: server,
        DOOP_CANVAS_ID: binding.canvasId,
        DOOP_CANVAS_NAME: binding.canvasName,
        DOOP_CANVAS_URL: url,
        DOOP_PROJECT_NAME: binding.projectName
      }
    })
  })

  orca.hooks.on('agent.prompt.before', (event, next) => {
    // Only the launch prompt: later prompts in the same session already have the
    // context (and the MCP server's instructions carry it too).
    if (!cache.injectPromptContext || event.inputKind !== 'launch') return next(event)
    const workspaceId = cache.terminalToWorkspace.get(event.terminalId) ?? null
    const binding = resolveBindingForWorkspace(workspaceId)
    if (!binding) return next(event)
    if (event.prompt.includes(binding.canvasId)) return next(event)

    return next({
      ...event,
      prompt: `${event.prompt}${buildPromptContextBlock(binding, cache.serverUrl)}`
    })
  })

  // ---- Palette & Status Bar Commands ----

  orca.commands.register('doop.openProjectCanvas', async () => {
    await loadSettingsAndSecrets()
    await refreshWorkspaceGraph()
    const binding = cache.project ? findBinding(cache.bindings, cache.project.id, cache.serverUrl) : null
    if (!binding) {
      return 'No Doop canvas is linked to this project yet. Open the Doop Design sidebar panel to create or link one.'
    }
    const res = await openBindingInRightSplit(binding, true)
    return `${res.message} (${res.url})`
  })

  orca.commands.register('doop.createProjectCanvas', async () => {
    await loadSettingsAndSecrets()
    await refreshWorkspaceGraph()
    if (!cache.apiKey) return 'Configure your Doop server and Agent Key in the Doop Design panel first.'
    if (!cache.project) return 'Focus a project workspace first.'
    const created = await createCanvas(cache.serverUrl, cache.apiKey, cache.project.name)
    const binding = await bindCanvasToCurrentProject(created)
    await refreshRemoteData()
    await broadcastState()
    await openBindingInRightSplit(binding, true).catch(() => undefined)
    return `Created and linked Doop canvas "${binding.canvasName}" (${binding.canvasId}).`
  })

  orca.commands.register('doop.syncAgents', async () => {
    const proxyPath =
      process.env.ORCA_DOOP_SKIP_BRIDGE_FS === '1'
        ? mcpProxyPath()
        : await ensureMcpProxyInstalled()
    await syncBridgeFiles()
    const { connected, errors } = await syncAgents(proxyPath)
    await broadcastState()
    if (errors.length) {
      return `Connected: ${connected.join(', ') || 'none'}. Errors: ${errors.join('; ')}`
    }
    return connected.length
      ? `Connected Doop MCP to: ${connected.join(', ')}.`
      : 'No supported agent config directories found (~/.codex, ~/.claude, ~/.gemini).'
  })

  // ---- Settings reactivity & initial bootstrap ----

  orca.settings.onDidChange(() => {
    void loadSettingsAndSecrets()
      .then(() => syncBridgeFiles())
      .then(() => updateStatusBar())
      .then(() => broadcastState())
  })

  void loadSettingsAndSecrets()
    .then(() => refreshWorkspaceGraph())
    .then(() => syncBridgeFiles())
    .then(() => updateStatusBar())
}
