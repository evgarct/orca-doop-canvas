import { assert, test } from 'orca/testing'
import {
  applyWorkerState,
  createInitialUiState,
  renderPanelHtml,
  syncModeFromUrl
} from './panel'
import type { DoopPanelState } from './protocol'

const linkedState: DoopPanelState = {
  configured: true,
  serverUrl: 'http://localhost:4400',
  user: { name: 'Evgenii', email: 'evgenii@example.com' },
  autoOpenRightSplit: true,
  injectPromptContext: true,
  project: { id: 'proj-moniq', name: 'Moniq', path: 'C:/Projects/Moniq', workspaceId: 'ws-1', branch: 'main' },
  binding: {
    projectId: 'proj-moniq',
    projectName: 'Moniq',
    paths: ['C:/Projects/Moniq'],
    canvasId: 'kteERBWQgz',
    canvasName: 'Moniq',
    serverUrl: 'http://localhost:4400',
    updatedAt: 1795890000000
  },
  canvasUrl: 'http://localhost:4400/c/kteERBWQgz',
  frames: [
    { id: 'f1', name: 'Today', width: 412, height: 915, pageName: 'Mobile', approvalStatus: 'draft' },
    { id: 'f2', name: 'Balance', width: 412, height: 915, pageName: 'Mobile', approvalStatus: 'draft' }
  ],
  canvases: [{ id: 'kteERBWQgz', name: 'Moniq', updatedAt: 1795890000000, shared: false, workspaceName: null }],
  agents: [
    { id: 'codex', label: 'Codex', installed: true, status: 'connected', configPath: '~/.codex/config.toml' },
    { id: 'claude-code', label: 'Claude Code', installed: true, status: 'connected', configPath: '~/.claude.json' },
    { id: 'antigravity', label: 'Antigravity', installed: true, status: 'not_connected', configPath: '~/.gemini/config/mcp_config.json' }
  ],
  localServer: {
    installed: true,
    running: true,
    url: 'http://localhost:4400',
    pid: 1234,
    managed: true,
    dir: '~/.orca-doop/server'
  },
  proxyInstalled: true,
  lastError: null
}

test('renders linked project card, frames, agents, and local server footer', () => {
  const ui = createInitialUiState()
  applyWorkerState(ui, linkedState)
  const html = renderPanelHtml(ui)

  assert.ok(html.includes('Moniq'))
  assert.ok(html.includes('Open Canvas'))
  assert.ok(html.includes('2 frames'))
  assert.ok(html.includes('Today'))
  assert.ok(html.includes('Connect agents'))
  assert.ok(html.includes('Local server'))
})

test('renders unlinked New / Existing / Paste URL views and resets draft on project switch', () => {
  const ui = createInitialUiState()
  const unlinkedA: DoopPanelState = {
    ...linkedState,
    project: { id: 'proj-a', name: 'Anqui', path: 'C:/Projects/Anqui', workspaceId: 'ws-a', branch: 'main' },
    binding: null,
    canvasUrl: null,
    frames: []
  }
  const unlinkedB: DoopPanelState = {
    ...unlinkedA,
    project: { id: 'proj-b', name: 'Echo', path: 'C:/Projects/Echo', workspaceId: 'ws-b', branch: 'main' }
  }

  applyWorkerState(ui, unlinkedA)
  assert.equal(ui.newCanvasName, 'Anqui')
  assert.ok(renderPanelHtml(ui).includes('Create Canvas'))

  ui.linkMode = 'link'
  assert.ok(renderPanelHtml(ui).includes('Link Canvas'))
  assert.ok(renderPanelHtml(ui).includes('Paste URL'))

  ui.showPasteUrl = true
  assert.ok(renderPanelHtml(ui).includes('Pick list'))

  applyWorkerState(ui, unlinkedB)
  assert.equal(ui.newCanvasName, 'Echo')
  assert.equal(ui.linkMode, 'create')
})

test('renders first-run Setup and Settings views for Cloud and Self-hosted', () => {
  const ui = createInitialUiState()
  applyWorkerState(ui, {
    ...linkedState,
    configured: false,
    serverUrl: 'https://doop.design',
    binding: null,
    canvasUrl: null,
    frames: []
  })

  const setupHtml = renderPanelHtml(ui)
  assert.ok(setupHtml.includes('Setup'))
  assert.ok(setupHtml.includes('https://doop.design'))
  assert.ok(setupHtml.includes('Connect Doop'))

  applyWorkerState(ui, linkedState)
  ui.showSettings = true
  syncModeFromUrl(ui, linkedState.serverUrl)
  assert.equal(ui.serverMode, 'self-hosted')
  const settingsHtml = renderPanelHtml(ui)
  assert.ok(settingsHtml.includes('Reconnect'))
  assert.ok(settingsHtml.includes('Auto-open in right split'))
  assert.ok(settingsHtml.includes('Sign out'))
})

test('long errors keep their full text in a tooltip; title rows stay on one line', () => {
  const ui = createInitialUiState()
  applyWorkerState(ui, { ...linkedState, binding: null, canvasUrl: null, frames: [] })
  const text = "Local Doop can't open its database: data/pg is damaged. See ~/.orca-doop/server.log."
  ui.feedback = { tone: 'err', text }
  const html = renderPanelHtml(ui)
  assert.ok(html.includes(`class="note err" title="Local Doop can&#39;t open its database`))
  // the project name row hides its trailing meta instead of wrapping
  assert.ok(html.includes('class="dp-row-l fit"'))
  // the footer does not repeat the host the header already shows
  assert.ok(!/Local server<\/span>\s*<span class="t-meta t-mono/.test(html))
})
