import type {} from 'orca/frame'
import type { AgentConnectionStatus, AgentId, DoopPanelState } from './protocol'

const CLOUD_URL = 'https://doop.design'
const LOCAL_URL = 'http://localhost:4400'

export type ServerMode = 'cloud' | 'self-hosted'
export type LinkMode = 'create' | 'link'

export interface PanelUiState {
  data: DoopPanelState | null
  busy: boolean
  waitingLogin: boolean
  feedback: { tone: 'ok' | 'err' | 'neutral'; text: string } | null
  serverMode: ServerMode
  customServerUrl: string
  apiKeyDraft: string
  linkMode: LinkMode
  newCanvasName: string
  selectedCanvasId: string
  pasteUrlDraft: string
  showSettings: boolean
  showPasteUrl: boolean
  showManualKey: boolean
  framesExpanded: boolean | null
  lastSyncedServerUrl: string | null
  lastProjectId: string | null
}

export function createInitialUiState(): PanelUiState {
  return {
    data: null,
    busy: false,
    waitingLogin: false,
    feedback: null,
    serverMode: 'cloud',
    customServerUrl: LOCAL_URL,
    apiKeyDraft: '',
    linkMode: 'create',
    newCanvasName: '',
    selectedCanvasId: '',
    pasteUrlDraft: '',
    showSettings: false,
    showPasteUrl: false,
    showManualKey: false,
    framesExpanded: null,
    lastSyncedServerUrl: null,
    lastProjectId: null
  }
}

export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function isCloudOrigin(url: string): boolean {
  try {
    return new URL(url).hostname === 'doop.design'
  } catch {
    return false
  }
}

export function shortHost(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

export function activeDraftServerUrl(ui: PanelUiState): string {
  return ui.serverMode === 'cloud' ? CLOUD_URL : ui.customServerUrl.trim() || LOCAL_URL
}

export function syncModeFromUrl(ui: PanelUiState, url: string): void {
  if (isCloudOrigin(url)) {
    ui.serverMode = 'cloud'
  } else {
    ui.serverMode = 'self-hosted'
    ui.customServerUrl = url
  }
}

export function applyWorkerState(ui: PanelUiState, next: DoopPanelState): void {
  ui.data = next

  if (ui.lastSyncedServerUrl !== next.serverUrl) {
    ui.lastSyncedServerUrl = next.serverUrl
    syncModeFromUrl(ui, next.serverUrl)
  }

  const nextProjectId = next.project?.id ?? null
  if (ui.lastProjectId !== nextProjectId) {
    ui.lastProjectId = nextProjectId
    ui.newCanvasName = next.project?.name ?? ''
    ui.selectedCanvasId = next.canvases[0]?.id ?? ''
    ui.pasteUrlDraft = ''
    ui.showPasteUrl = false
    ui.linkMode = 'create'
    ui.framesExpanded = null
  } else {
    if (!ui.newCanvasName && next.project?.name) {
      ui.newCanvasName = next.project.name
    }
    if (!ui.selectedCanvasId && next.canvases.length > 0) {
      ui.selectedCanvasId = next.canvases[0].id
    }
  }
}

function icon(name: string, extraClass = ''): string {
  const cls = extraClass ? `i ${extraClass}` : 'i'
  return `<svg class="${cls}" aria-hidden="true"><use href="#i-${name}"/></svg>`
}

function agentDotClass(status: AgentConnectionStatus['status']): string {
  if (status === 'connected') return 'on'
  if (status === 'outdated') return 'warn'
  return ''
}

function agentStatusLabel(status: AgentConnectionStatus['status']): string {
  if (status === 'connected') return 'On'
  if (status === 'outdated') return 'Update'
  if (status === 'not_installed') return '—'
  return 'Off'
}

function formatAgentNames(agents: AgentConnectionStatus[]): string {
  const installed = agents.filter((a) => a.installed).map((a) => a.label)
  if (installed.length === 0) return 'your coding agents'
  if (installed.length === 1) return installed[0]
  return `${installed.slice(0, -1).join(', ')} and ${installed[installed.length - 1]}`
}

function uniquePageLabel(frames: DoopPanelState['frames']): string {
  const pages = Array.from(new Set(frames.map((f) => f.pageName).filter(Boolean))) as string[]
  if (pages.length === 1) return pages[0]
  if (pages.length > 1) return `${pages.length} pages`
  return ''
}

export function renderPanelHtml(ui: PanelUiState): string {
  const state = ui.data
  if (!state) {
    return `<div class="dp-loading">${icon('loader', 'dp-spin')}<span>Loading…</span></div>`
  }

  const dis = ui.busy ? ' disabled' : ''
  const showingSetup = !state.configured || ui.showSettings
  const installedAgents = state.agents.filter((a) => a.installed)
  const connectedCount = installedAgents.filter((a) => a.status === 'connected').length
  const totalAgents = installedAgents.length || state.agents.length
  const allAgentsConnected = installedAgents.length > 0 && connectedCount === installedAgents.length
  const showLocalBar =
    state.localServer.installed && (ui.serverMode === 'self-hosted' || state.localServer.running)

  const headerHtml = `
<header class="dp-head">
  <div class="dp-brand">
    <svg class="dp-mark" aria-hidden="true"><use href="#i-doop"/></svg>
    <span class="t-title">Doop</span>
    ${
      state.configured
        ? `<span class="t-meta trunc">${escapeHtml(shortHost(state.serverUrl))}</span>`
        : `<span class="pill">Setup</span>`
    }
  </div>
  <div class="dp-tools">
    <button class="ib" type="button" data-action="refresh" aria-label="Refresh canvases and frames" title="Refresh canvases and frames"${dis}>${icon('refresh')}</button>
    ${
      state.configured
        ? `<button class="ib" type="button" data-action="toggle-settings" aria-label="${ui.showSettings ? 'Close settings' : 'Server &amp; plugin settings'}" title="${ui.showSettings ? 'Close settings' : 'Server &amp; plugin settings'}"${dis}>${icon(ui.showSettings ? 'x' : 'settings')}</button>`
        : ''
    }
  </div>
</header>`

  const noticeHtml = ui.feedback
    ? `<p class="note${ui.feedback.tone !== 'neutral' ? ` ${ui.feedback.tone}` : ''}">${escapeHtml(ui.feedback.text)}</p>`
    : ''

  const localFooterHtml = showLocalBar
    ? `
<footer class="dp-sub">
  <div class="dp-row-l">
    <span class="dot ${state.localServer.running ? 'on' : ''}"></span>
    <span class="nowrap">Local server</span>
    <span class="t-meta t-mono trunc">${escapeHtml(shortHost(state.localServer.url))}</span>
  </div>
  <div class="dp-actions-l">
    ${
      state.localServer.running
        ? `<button class="btn btn-quiet" type="button" data-action="open-server-ui"${dis}>Open</button><button class="ib" type="button" data-action="stop-server" aria-label="Stop local Doop server" title="Stop local Doop server"${dis}>${icon('stop')}</button>`
        : `<button class="btn btn-quiet" type="button" data-action="start-server"${dis}>${icon('play')}Start</button>`
    }
  </div>
</footer>`
    : ''

  if (showingSetup) {
    const isSelfHosted = ui.serverMode === 'self-hosted'
    const serverChanged =
      state.configured &&
      shortHost(activeDraftServerUrl(ui)).toLowerCase() !== shortHost(state.serverUrl).toLowerCase()

    const primaryLabel = ui.waitingLogin
      ? 'Waiting for approval…'
      : serverChanged
        ? `Switch to ${isSelfHosted ? 'Self-hosted' : 'Cloud'}`
        : state.configured
          ? 'Reconnect'
          : 'Connect Doop'

    const primaryIcon = ui.waitingLogin ? icon('loader', 'dp-spin') : icon('plug')

    const fieldRow = isSelfHosted
      ? `<input class="field" data-input="server-url" value="${escapeHtml(ui.customServerUrl)}" placeholder="http://localhost:4400 or https://doop.your-domain.com" aria-label="Server URL"${dis}>`
      : `<div class="field field-static"><span class="host">https://doop.design</span><span class="t-meta">Hosted</span></div>`

    const keyDis = ui.busy || !ui.apiKeyDraft.trim() ? ' disabled' : ''
    const bodyHtml = ui.showManualKey
      ? `
    <div class="dp-body has-hint">
      ${fieldRow}
      <input class="field field-key" type="password" data-input="api-key" value="${escapeHtml(ui.apiKeyDraft)}" placeholder="${state.configured ? 'New Agent Key (dpk_…)' : 'Paste Agent Key (dpk_…)'}" aria-label="Agent Key"${dis}>
      <div class="dp-actions">
        <button class="btn btn-primary" type="button" data-action="save-key"${keyDis}>${icon('check')}${state.configured ? 'Save key' : 'Connect'}</button>
        <button class="btn btn-quiet" type="button" data-action="cancel-key"${dis}>Cancel</button>
      </div>
    </div>`
      : `
    <div class="dp-body has-hint">
      ${fieldRow}
      <div class="dp-actions">
        <button class="btn btn-primary" type="button" data-action="quick-connect"${dis}>${primaryIcon}${escapeHtml(primaryLabel)}</button>
        <button class="btn btn-quiet" type="button" data-action="show-key"${dis}>${icon('key')}Use key</button>
      </div>
      <p class="dp-hint">${
        state.configured
          ? 'Agents pick up the new server after their sessions restart.'
          : 'Signs in via your browser. Agents launched from Orca get the Doop MCP server automatically.'
      }</p>
    </div>`

    const leadHtml = !state.configured
      ? `<p class="note note-lead">One Doop canvas per project, shared with your coding agents.</p>`
      : ''

    const prefsHtml = state.configured
      ? `
<section class="dp-card" style="gap:14px">
  <div class="opt">
    <div class="opt-text">
      <span>Auto-open in right split</span>
      <span class="t-meta">Show the project canvas when a workspace opens.</span>
    </div>
    <button class="switch" type="button" role="switch" data-action="toggle-opt" data-opt="autoOpenRightSplit" aria-checked="${state.autoOpenRightSplit ? 'true' : 'false'}" aria-label="Auto-open in right split"${dis}></button>
  </div>
  <div class="opt">
    <div class="opt-text">
      <span>Inject canvas into agent prompts</span>
      <span class="t-meta">Agents get the canvas id in their first prompt.</span>
    </div>
    <button class="switch" type="button" role="switch" data-action="toggle-opt" data-opt="injectPromptContext" aria-checked="${state.injectPromptContext ? 'true' : 'false'}" aria-label="Inject canvas into agent prompts"${dis}></button>
  </div>
</section>
<div class="dp-sub">
  <span class="t-meta trunc">${
    state.user?.name
      ? `Signed in as ${escapeHtml(state.user.name)} · ${escapeHtml(shortHost(state.serverUrl))}`
      : `Connected · ${escapeHtml(shortHost(state.serverUrl))}`
  }</span>
  <button class="btn btn-quiet danger" type="button" data-action="disconnect"${dis}>Sign out</button>
</div>`
      : ''

    return `${headerHtml}${noticeHtml}${leadHtml}
<section class="dp-card">
  <div class="seg full" role="group" aria-label="Server">
    <button type="button" data-action="set-server-mode" data-mode="cloud" aria-pressed="${!isSelfHosted ? 'true' : 'false'}"${dis}>Cloud</button>
    <button type="button" data-action="set-server-mode" data-mode="self-hosted" aria-pressed="${isSelfHosted ? 'true' : 'false'}"${dis}>Self-hosted</button>
  </div>
  ${bodyHtml}
</section>${prefsHtml}${localFooterHtml}`
  }

  // ---- Main View: Linked or Unlinked Project Card ----
  let projectCardHtml = ''
  if (!state.project) {
    projectCardHtml = `
<section class="dp-card">
  <div class="dp-empty">
    ${icon('folder')}
    <div>
      <div class="t-title">No project focused</div>
      <div class="t-meta">Select a workspace in Orca to link a canvas.</div>
    </div>
  </div>
</section>`
  } else if (state.binding) {
    const branchHtml = state.project.branch
      ? `<span class="t-meta dp-row-l" style="gap:4px">${icon('branch', 'i-branch-sm')}${escapeHtml(state.project.branch)}</span>`
      : ''
    const expanded = ui.framesExpanded ?? state.frames.length <= 5
    const pageMeta = uniquePageLabel(state.frames)
    const framesHtml =
      state.frames.length > 0
        ? `
  <div>
    <button class="disclosure" type="button" data-action="toggle-frames" aria-expanded="${expanded ? 'true' : 'false'}">
      ${icon('chevron')}Frames${pageMeta ? `<span class="t-meta">${escapeHtml(pageMeta)}</span>` : ''}
    </button>
    <div class="frames"${expanded ? '' : ' hidden'}>
      ${state.frames
        .map((frame) => {
          const dims = frame.width && frame.height ? `${frame.width}×${frame.height}` : ''
          return `<div class="frame-row"><span class="trunc">${escapeHtml(frame.name)}</span>${dims ? `<span class="t-meta t-mono">${escapeHtml(dims)}</span>` : ''}</div>`
        })
        .join('')}
    </div>
  </div>`
        : ''

    projectCardHtml = `
<section class="dp-card">
  <div class="dp-row">
    <div class="dp-row-l">
      <span class="t-title trunc">${escapeHtml(state.binding.canvasName)}</span>
      ${branchHtml}
    </div>
    <button class="ib" type="button" data-action="unlink" aria-label="Unlink canvas from this project" title="Unlink canvas from this project"${dis}>${icon('unlink')}</button>
  </div>
  <div class="dp-actions">
    <div class="dp-actions-l">
      <button class="btn btn-primary" type="button" data-action="open-canvas"${dis}>${icon('layers')}Open Canvas</button>
      <button class="ib" type="button" data-action="open-external" aria-label="Open in external browser" title="Open in external browser"${dis}>${icon('external')}</button>
    </div>
    ${state.frames.length > 0 ? `<span class="t-meta">${state.frames.length} ${state.frames.length === 1 ? 'frame' : 'frames'}</span>` : ''}
  </div>${framesHtml}
</section>`
  } else {
    const isCreate = ui.linkMode === 'create'
    const hasCanvases = state.canvases.length > 0
    let bodyHtml = ''

    if (isCreate) {
      bodyHtml = `
  <div class="dp-body">
    <input class="field" data-input="canvas-name" value="${escapeHtml(ui.newCanvasName)}" placeholder="${escapeHtml(state.project.name)}" aria-label="Canvas name"${dis}>
    <div class="dp-actions">
      <button class="btn btn-primary" type="button" data-action="create-canvas"${dis}>${icon('plus')}Create Canvas</button>
      <span class="t-meta">Opens in right split</span>
    </div>
  </div>`
    } else if (hasCanvases && !ui.showPasteUrl) {
      const optionsHtml = state.canvases
        .map((c) => {
          const label = c.workspaceName ? `${c.name} · ${c.workspaceName}` : c.name
          const sel = c.id === ui.selectedCanvasId ? ' selected' : ''
          return `<option value="${escapeHtml(c.id)}"${sel}>${escapeHtml(label)}</option>`
        })
        .join('')
      const linkDis = ui.busy || !ui.selectedCanvasId ? ' disabled' : ''
      bodyHtml = `
  <div class="dp-body">
    <label class="select">
      <select class="field" data-input="select-canvas" aria-label="Existing canvas"${dis}>${optionsHtml}</select>
      ${icon('chevron')}
    </label>
    <div class="dp-actions">
      <button class="btn btn-primary" type="button" data-action="link-selected"${linkDis}>${icon('link')}Link Canvas</button>
      <button class="btn btn-quiet" type="button" data-action="toggle-paste-url"${dis}>Paste URL</button>
    </div>
  </div>`
    } else {
      const pasteDis = ui.busy || !ui.pasteUrlDraft.trim() ? ' disabled' : ''
      bodyHtml = `
  <div class="dp-body">
    <input class="field" data-input="paste-url" value="${escapeHtml(ui.pasteUrlDraft)}" placeholder="${escapeHtml(state.serverUrl)}/c/…" aria-label="Canvas URL or ID"${dis}>
    <div class="dp-actions">
      <button class="btn btn-primary" type="button" data-action="link-pasted"${pasteDis}>${icon('link')}Link Canvas</button>
      ${hasCanvases ? `<button class="btn btn-quiet" type="button" data-action="toggle-paste-url"${dis}>Pick list</button>` : `<span class="t-meta">Canvas URL or ID</span>`}
    </div>
  </div>`
    }

    projectCardHtml = `
<section class="dp-card">
  <div class="dp-row">
    <div class="dp-row-l">
      <span class="t-title trunc">${escapeHtml(state.project.name)}</span>
      <span class="t-meta nowrap">No canvas</span>
    </div>
    <div class="seg" role="group" aria-label="Canvas source">
      <button type="button" data-action="set-link-mode" data-mode="create" aria-pressed="${isCreate ? 'true' : 'false'}"${dis}>New</button>
      <button type="button" data-action="set-link-mode" data-mode="link" aria-pressed="${!isCreate ? 'true' : 'false'}"${dis}>Existing</button>
    </div>
  </div>${bodyHtml}
</section>`
  }

  const agentsHtml = `
<section class="dp-section">
  <div class="dp-sub">
    <div class="dp-row-l">
      <span class="t-title">Agents</span>
      <span class="t-meta">${connectedCount}/${totalAgents}</span>
    </div>
    <button class="btn ${allAgentsConnected ? 'btn-quiet' : 'btn-primary'}" type="button" data-action="sync-agents" title="Also add Doop MCP to these agents' own config files, for sessions started outside Orca"${dis}>${icon('plug')}Connect agents</button>
  </div>
  <div class="dp-card agents">
    ${state.agents
      .map((agent) => {
        const dotCls = agentDotClass(agent.status)
        const label = agentStatusLabel(agent.status)
        const isConn = agent.status === 'connected'
        return `
    <div class="agent">
      <span class="dot ${dotCls}"></span>
      <span class="name trunc">${escapeHtml(agent.label)}</span>
      <div class="end">
        <span class="state ${dotCls}">${escapeHtml(label)}</span>
        <button class="ib" type="button" data-action="${isConn ? 'disconnect-agent' : 'connect-agent'}" data-agent="${escapeHtml(agent.id)}" aria-label="${isConn ? 'Disconnect' : 'Connect'} ${escapeHtml(agent.label)}" title="${isConn ? `Remove Doop MCP from ${escapeHtml(agent.configPath)}` : `Add Doop MCP to ${escapeHtml(agent.configPath)}`}"${dis}>${icon(isConn ? 'x' : 'plug')}</button>
      </div>
    </div>`
      })
      .join('')}
  </div>
</section>`

  return `${headerHtml}${noticeHtml}${projectCardHtml}${agentsHtml}${localFooterHtml}`
}

// ---- Browser frame runtime (runs only inside Orca's HTML panel) ----

function mountPanel(): void {
  const root = document.getElementById('app')
  if (!root || typeof orca === 'undefined') return

  const ui = createInitialUiState()

  const render = () => {
    root.innerHTML = renderPanelHtml(ui)
  }

  const runWorkerAction = async (
    fn: () => Promise<DoopPanelState>,
    successText?: string
  ) => {
    ui.busy = true
    ui.feedback = null
    render()
    try {
      const next = await fn()
      applyWorkerState(ui, next)
      if (next.lastError) {
        ui.feedback = { tone: 'err', text: next.lastError }
      } else if (successText) {
        ui.feedback = { tone: 'ok', text: successText }
      }
    } catch (err) {
      ui.feedback = {
        tone: 'err',
        text: err instanceof Error ? err.message : String(err)
      }
    } finally {
      ui.busy = false
      render()
    }
  }

  const refresh = (refreshRemote = true) =>
    runWorkerAction(() => orca.plugin.request('doop.getState', { refreshRemote }))

  const doQuickConnect = async () => {
    const targetUrl = activeDraftServerUrl(ui)
    ui.busy = true
    ui.waitingLogin = true
    ui.feedback = { tone: 'neutral', text: `Approve in ${shortHost(targetUrl)} on the right…` }
    render()
    try {
      const next = await orca.plugin.request(
        'doop.quickConnect',
        { serverUrl: targetUrl },
        { timeoutMs: 120_000 }
      )
      applyWorkerState(ui, next)
      ui.showSettings = false
      ui.showManualKey = false
      ui.feedback = {
        tone: 'ok',
        text: 'Connected. Restart open agent sessions to pick up Doop.'
      }
    } catch (err) {
      ui.feedback = {
        tone: 'err',
        text: err instanceof Error ? err.message : String(err)
      }
    } finally {
      ui.busy = false
      ui.waitingLogin = false
      render()
    }
  }

  const doSaveKey = () => {
    const key = ui.apiKeyDraft.trim()
    if (!key) return
    return runWorkerAction(async () => {
      const next = await orca.plugin.request('doop.configure', {
        serverUrl: activeDraftServerUrl(ui),
        apiKey: key
      })
      ui.apiKeyDraft = ''
      ui.showSettings = false
      ui.showManualKey = false
      return next
    }, 'Connected.')
  }

  const doCreateCanvas = () => {
    const name = ui.newCanvasName.trim() || ui.data?.project?.name || 'Project Design'
    return runWorkerAction(
      () => orca.plugin.request('doop.createCanvas', { name, openInSplit: true }, { timeoutMs: 70_000 }),
      `Created "${name}".`
    )
  }

  const doLinkPasted = () => {
    const raw = ui.pasteUrlDraft.trim()
    if (!raw) return
    return runWorkerAction(async () => {
      const next = await orca.plugin.request(
        'doop.linkCanvas',
        { canvasIdOrUrl: raw, openInSplit: true },
        { timeoutMs: 70_000 }
      )
      ui.pasteUrlDraft = ''
      ui.showPasteUrl = false
      return next
    }, 'Linked canvas.')
  }

  // Click delegation
  root.addEventListener('click', (event) => {
    const target = (event.target as HTMLElement | null)?.closest<HTMLElement>('[data-action]')
    if (!target || ui.busy) return
    const action = target.dataset.action

    switch (action) {
      case 'refresh':
        void refresh(true)
        break
      case 'toggle-settings':
        ui.showSettings = !ui.showSettings
        ui.feedback = null
        ui.showManualKey = false
        ui.apiKeyDraft = ''
        if (ui.showSettings && ui.data) syncModeFromUrl(ui, ui.data.serverUrl)
        render()
        break
      case 'set-server-mode': {
        const mode = target.dataset.mode as ServerMode | undefined
        if (mode === 'cloud' || mode === 'self-hosted') {
          ui.serverMode = mode
          ui.showManualKey = false
          render()
        }
        break
      }
      case 'show-key':
        ui.showManualKey = true
        render()
        root.querySelector<HTMLInputElement>('[data-input="api-key"]')?.focus()
        break
      case 'cancel-key':
        ui.showManualKey = false
        ui.apiKeyDraft = ''
        render()
        break
      case 'quick-connect':
        void doQuickConnect()
        break
      case 'save-key':
        void doSaveKey()
        break
      case 'disconnect':
        void runWorkerAction(() => orca.plugin.request('doop.disconnect'), 'Signed out.')
        break
      case 'toggle-opt': {
        const key = target.dataset.opt as 'autoOpenRightSplit' | 'injectPromptContext' | undefined
        if (key && ui.data) {
          const nextVal = !ui.data[key]
          void runWorkerAction(() => orca.plugin.request('doop.setOption', { key, value: nextVal }))
        }
        break
      }
      case 'open-canvas':
        void (async () => {
          ui.busy = true
          ui.feedback = null
          render()
          try {
            const res = await orca.plugin.request('doop.openRightSplit', {}, { timeoutMs: 70_000 })
            if (!res.ok) ui.feedback = { tone: 'err', text: res.message }
          } catch (err) {
            ui.feedback = { tone: 'err', text: err instanceof Error ? err.message : String(err) }
          } finally {
            ui.busy = false
            render()
          }
        })()
        break
      case 'open-external': {
        const url = ui.data?.canvasUrl
        if (url && orca.shell) void orca.shell.openExternal(url)
        break
      }
      case 'unlink':
        void runWorkerAction(() => orca.plugin.request('doop.unlinkCanvas'), 'Unlinked.')
        break
      case 'toggle-frames': {
        const current = ui.framesExpanded ?? (ui.data ? ui.data.frames.length <= 5 : false)
        ui.framesExpanded = !current
        render()
        break
      }
      case 'set-link-mode': {
        const mode = target.dataset.mode as LinkMode | undefined
        if (mode === 'create' || mode === 'link') {
          ui.linkMode = mode
          render()
        }
        break
      }
      case 'create-canvas':
        void doCreateCanvas()
        break
      case 'link-selected': {
        const id = ui.selectedCanvasId
        if (!id) return
        const found = ui.data?.canvases.find((c) => c.id === id)
        void runWorkerAction(
          () =>
            orca.plugin.request(
              'doop.linkCanvas',
              { canvasIdOrUrl: id, canvasName: found?.name, openInSplit: true },
              { timeoutMs: 70_000 }
            ),
          `Linked "${found?.name ?? id}".`
        )
        break
      }
      case 'toggle-paste-url':
        ui.showPasteUrl = !ui.showPasteUrl
        render()
        if (ui.showPasteUrl) root.querySelector<HTMLInputElement>('[data-input="paste-url"]')?.focus()
        break
      case 'link-pasted':
        void doLinkPasted()
        break
      case 'sync-agents':
        void runWorkerAction(
          () => orca.plugin.request('doop.syncAgents', {}),
          'Synced Doop MCP to detected agents.'
        )
        break
      case 'connect-agent': {
        const agentId = target.dataset.agent as AgentId | undefined
        if (agentId) {
          void runWorkerAction(
            () => orca.plugin.request('doop.syncAgents', { agentIds: [agentId] }),
            'Synced Doop MCP.'
          )
        }
        break
      }
      case 'disconnect-agent': {
        const agentId = target.dataset.agent as AgentId | undefined
        if (agentId) {
          void runWorkerAction(() => orca.plugin.request('doop.disconnectAgent', { agentId }))
        }
        break
      }
      case 'start-server':
        void runWorkerAction(
          () =>
            orca.plugin.request(
              'doop.startLocalServer',
              { openInSplit: !ui.data?.configured },
              { timeoutMs: 70_000 }
            ),
          'Local server running.'
        )
        break
      case 'stop-server':
        void runWorkerAction(() => orca.plugin.request('doop.stopLocalServer'), 'Local server stopped.')
        break
      case 'open-server-ui':
        void (async () => {
          ui.busy = true
          ui.feedback = null
          render()
          try {
            const res = await orca.plugin.request('doop.openServerUi', undefined, { timeoutMs: 70_000 })
            if (!res.ok) ui.feedback = { tone: 'err', text: res.message }
          } catch (err) {
            ui.feedback = { tone: 'err', text: err instanceof Error ? err.message : String(err) }
          } finally {
            ui.busy = false
            render()
          }
        })()
        break
    }
  })

  // Input / select delegation (updates state in-place without dropping focus)
  root.addEventListener('input', (event) => {
    const el = event.target as HTMLInputElement | HTMLSelectElement | null
    const kind = el?.dataset.input
    if (!el || !kind) return
    if (kind === 'server-url') {
      ui.customServerUrl = el.value
      const btn = root.querySelector<HTMLButtonElement>('[data-action="quick-connect"]')
      if (btn && ui.data?.configured && !ui.waitingLogin) {
        const changed =
          shortHost(activeDraftServerUrl(ui)).toLowerCase() !==
          shortHost(ui.data.serverUrl).toLowerCase()
        btn.innerHTML = `${icon('plug')}${changed ? 'Switch to Self-hosted' : 'Reconnect'}`
      }
    }
    if (kind === 'api-key') {
      ui.apiKeyDraft = el.value
      const btn = root.querySelector<HTMLButtonElement>('[data-action="save-key"]')
      if (btn) btn.disabled = ui.busy || !ui.apiKeyDraft.trim()
    }
    if (kind === 'canvas-name') ui.newCanvasName = el.value
    if (kind === 'paste-url') {
      ui.pasteUrlDraft = el.value
      const btn = root.querySelector<HTMLButtonElement>('[data-action="link-pasted"]')
      if (btn) btn.disabled = ui.busy || !ui.pasteUrlDraft.trim()
    }
  })

  root.addEventListener('change', (event) => {
    const el = event.target as HTMLSelectElement | null
    if (el?.dataset.input === 'select-canvas') {
      ui.selectedCanvasId = el.value
      const btn = root.querySelector<HTMLButtonElement>('[data-action="link-selected"]')
      if (btn) btn.disabled = ui.busy || !ui.selectedCanvasId
    }
  })

  root.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return
    const el = event.target as HTMLInputElement | null
    const kind = el?.dataset.input
    if (!kind || ui.busy) return
    if (kind === 'api-key') void doSaveKey()
    if (kind === 'canvas-name') void doCreateCanvas()
    if (kind === 'paste-url') void doLinkPasted()
  })

  orca.plugin.on('doop.state', (next) => {
    applyWorkerState(ui, next)
    render()
  })

  orca.on('workspace.changed', () => {
    void refresh(true)
  })

  render()
  void refresh(true)
}

if (typeof document !== 'undefined') {
  mountPanel()
}
