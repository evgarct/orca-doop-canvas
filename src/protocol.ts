export type AgentId = 'codex' | 'claude-code' | 'antigravity' | 'cursor' | 'windsurf' | 'gemini-cli'

export interface ProjectInfo {
  id: string
  name: string
  path: string
  workspaceId: string | null
  branch: string | null
}

export interface ProjectBinding {
  projectId: string
  projectName: string
  paths: string[]
  canvasId: string
  canvasName: string
  serverUrl: string
  updatedAt: number
}

export interface DoopCanvasSummary {
  id: string
  name: string
  updatedAt: number | null
  shared: boolean
  workspaceName: string | null
}

export interface DoopFrameSummary {
  id: string
  name: string
  width: number | null
  height: number | null
  pageName: string | null
  approvalStatus: string | null
}

export interface DoopUser {
  name: string
  email: string
}

export interface AgentConnectionStatus {
  id: AgentId
  label: string
  installed: boolean
  status: 'connected' | 'outdated' | 'not_connected' | 'not_installed'
  configPath: string
}

export interface LocalServerState {
  installed: boolean
  running: boolean
  url: string
  pid: number | null
  managed: boolean
  dir: string
}

export interface DoopPanelState {
  configured: boolean
  serverUrl: string
  user: DoopUser | null
  autoOpenRightSplit: boolean
  injectPromptContext: boolean
  project: ProjectInfo | null
  binding: ProjectBinding | null
  canvasUrl: string | null
  frames: DoopFrameSummary[]
  canvases: DoopCanvasSummary[]
  agents: AgentConnectionStatus[]
  localServer: LocalServerState
  proxyInstalled: boolean
  lastError: string | null
}

declare module 'orca' {
  interface PluginRequests {
    'doop.getState': {
      input?: { refreshRemote?: boolean }
      output: DoopPanelState
    }
    'doop.configure': {
      input: { serverUrl: string; apiKey?: string }
      output: DoopPanelState
    }
    'doop.quickConnect': {
      input?: { serverUrl?: string }
      output: DoopPanelState
    }
    'doop.disconnect': {
      output: DoopPanelState
    }
    'doop.setOption': {
      input: { key: 'autoOpenRightSplit' | 'injectPromptContext'; value: boolean }
      output: DoopPanelState
    }
    'doop.createCanvas': {
      input: { name?: string; openInSplit?: boolean }
      output: DoopPanelState
    }
    'doop.linkCanvas': {
      input: { canvasIdOrUrl: string; canvasName?: string; openInSplit?: boolean }
      output: DoopPanelState
    }
    'doop.unlinkCanvas': {
      output: DoopPanelState
    }
    'doop.openRightSplit': {
      input?: { canvasId?: string }
      output: { ok: boolean; url: string | null; message: string }
    }
    'doop.syncAgents': {
      input?: { agentIds?: AgentId[] }
      output: DoopPanelState
    }
    'doop.disconnectAgent': {
      input: { agentId: AgentId }
      output: DoopPanelState
    }
    'doop.startLocalServer': {
      input?: { openInSplit?: boolean }
      output: DoopPanelState
    }
    'doop.stopLocalServer': {
      output: DoopPanelState
    }
    'doop.openServerUi': {
      output: { ok: boolean; url: string; message: string }
    }
  }

  interface PluginPanelEvents {
    'doop.state': DoopPanelState
  }
}
