import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { normalizeServerUrl } from './doop-client'

const execFileAsync = promisify(execFile)

function resolveOrcaCliExecutable(): string {
  const fromEnv = process.env.ORCA_CLI_COMMAND?.trim()
  if (fromEnv) return fromEnv

  if (process.platform === 'win32') {
    const candidates = [
      join(dirname(process.execPath), 'resources', 'bin', 'orca.exe'),
      ...(process.env.LOCALAPPDATA
        ? [join(process.env.LOCALAPPDATA, 'Programs', 'orca', 'resources', 'bin', 'orca.exe')]
        : [])
    ]
    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate
    }
  } else {
    const bundled = join(dirname(process.execPath), 'resources', 'bin', 'orca')
    if (existsSync(bundled)) return bundled
  }

  return 'orca'
}

function cleanCliEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  // The plugin worker runs inside Electron with ELECTRON_RUN_AS_NODE=1; strip it
  // so the Orca CLI launcher never boots Electron in raw Node script mode.
  delete env.ELECTRON_RUN_AS_NODE
  return env
}

async function runOrcaCli(args: string[]): Promise<Record<string, unknown>> {
  const exe = resolveOrcaCliExecutable()
  const { stdout } = await execFileAsync(exe, [...args, '--json'], {
    timeout: 15_000,
    windowsHide: true,
    env: cleanCliEnv()
  })
  const parsed = JSON.parse(stdout.trim() || '{}') as Record<string, unknown>
  if (parsed.ok === false) {
    const err = parsed.error as { message?: string; code?: string } | undefined
    throw new Error(err?.message || err?.code || 'orca CLI command failed')
  }
  return parsed
}

interface BrowserTabInfo {
  pageId?: string
  browserPageId?: string
  id?: string
  index?: number
  url?: string
}

function extractTabs(payload: Record<string, unknown>): BrowserTabInfo[] {
  const result = payload.result as Record<string, unknown> | undefined
  if (!result) return []
  const raw = Array.isArray(result.tabs)
    ? result.tabs
    : Array.isArray(result.pages)
      ? result.pages
      : []
  return raw as BrowserTabInfo[]
}

/** `startsWith` would also match `http://localhost:44001` for `http://localhost:4400`. */
export function sameOrigin(url: string, origin: string): boolean {
  try {
    return new URL(url).origin === origin
  } catch {
    return false
  }
}

export function formatWorktreeSelector(workspaceId?: string | null): string | null {
  const raw = workspaceId?.trim()
  if (!raw) return null
  if (/^(identity|id|folder|name|branch|issue|path):/i.test(raw) || raw === 'active' || raw === 'current') {
    return raw
  }
  return `id:${raw}`
}

/**
 * Opens the Doop canvas URL inside Orca's built-in browser docked to the right split.
 * If a Doop tab already exists in the current worktree, reuses and navigates it instead
 * of spawning duplicate tabs.
 */
export async function openCanvasInRightSplit(options: {
  url: string
  serverUrl: string
  workspaceId?: string | null
  focus?: boolean
}): Promise<{ ok: boolean; reused: boolean; message: string }> {
  const { url, serverUrl, workspaceId, focus = true } = options
  const origin = normalizeServerUrl(serverUrl)
  const selector = formatWorktreeSelector(workspaceId)
  const worktreeArgs = selector ? ['--worktree', selector] : ['--worktree', 'active']

  // Try to reuse an existing Doop browser tab in this workspace
  try {
    const listRes = await runOrcaCli(['tab', 'list', ...worktreeArgs])
    const tabs = extractTabs(listRes)
    const existing = tabs.find((tab) => typeof tab.url === 'string' && sameOrigin(tab.url, origin))
    const pageId = existing?.browserPageId || existing?.pageId || existing?.id
    if (existing && pageId) {
      if (existing.url !== url) {
        await runOrcaCli(['goto', '--page', pageId, '--url', url])
      }
      if (focus && typeof existing.index === 'number') {
        await runOrcaCli(['tab', 'switch', '--index', String(existing.index), ...worktreeArgs, '--focus'])
      }
      return { ok: true, reused: true, message: 'Opened Doop canvas in existing Orca browser pane.' }
    }
  } catch {
    // Fall through to creating a right-split tab
  }

  const createArgs = ['tab', 'create', '--url', url, '--split', 'right', ...worktreeArgs]
  if (focus) createArgs.push('--focus')
  try {
    await runOrcaCli(createArgs)
  } catch (err) {
    if (selector && selector !== 'active') {
      const fallbackArgs = ['tab', 'create', '--url', url, '--split', 'right', '--worktree', 'active']
      if (focus) fallbackArgs.push('--focus')
      await runOrcaCli(fallbackArgs)
    } else {
      throw err
    }
  }
  return { ok: true, reused: false, message: 'Opened Doop canvas in right split browser.' }
}
