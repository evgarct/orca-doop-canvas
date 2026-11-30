import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ProjectBinding } from './protocol'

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

/**
 * The proxy ships as a plain file in this plugin (`src/mcp-proxy.mjs`), so what
 * runs is exactly what is in the repository. It is copied to a stable path in
 * the user's home because agents need one that survives plugin updates.
 */
export function bundledProxyPath(): string {
  return fileURLToPath(new URL('./mcp-proxy.mjs', import.meta.url))
}

/** Stop hook loaded into the self-hosted server (see `server-preload.mjs`). */
export function serverPreloadPath(): string {
  return join(bridgeDir(), 'server-preload.mjs')
}

export function bundledServerPreloadPath(): string {
  return fileURLToPath(new URL('./server-preload.mjs', import.meta.url))
}

export function isProxyInstalled(): boolean {
  return existsSync(mcpProxyPath())
}

const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])

/**
 * On Windows, replacing a file fails with EPERM/EACCES/EBUSY while another
 * process (an agent's proxy, an antivirus scan, a concurrent read) has it open.
 * Those locks last milliseconds, so retry briefly before giving up.
 */
async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(from, to)
      return
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? ''
      if (attempt >= 9 || !RENAME_RETRY_CODES.has(code)) throw err
      await new Promise((r) => setTimeout(r, 25 * (attempt + 1)))
    }
  }
}

/**
 * Writes through a temp file and a rename, so a crash mid-write never leaves a
 * half-written file behind (this matters most for other apps' config files).
 */
export async function writeFileAtomic(file: string, contents: string, mode?: number): Promise<void> {
  await mkdir(dirname(file), { recursive: true })
  // pid + time alone collide when two writes start in the same millisecond.
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  try {
    await writeFile(tmp, contents, mode === undefined ? 'utf8' : { encoding: 'utf8', mode })
    await renameWithRetry(tmp, file)
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined)
    throw err
  }
  if (mode !== undefined && process.platform !== 'win32') {
    // rename keeps the temp file's mode, but an existing umask may have widened it.
    await chmod(file, mode).catch(() => undefined)
  }
}

/** Copies a file shipped in this plugin to its stable path, skipping no-op rewrites. */
async function ensureBundledCopy(source: string, target: string): Promise<string> {
  const desired = await readFile(source, 'utf8')
  if (existsSync(target)) {
    const existing = await readFile(target, 'utf8').catch(() => '')
    if (existing === desired) return target
  }
  await writeFileAtomic(target, desired)
  return target
}

export function ensureMcpProxyInstalled(): Promise<string> {
  return ensureBundledCopy(bundledProxyPath(), mcpProxyPath())
}

export function ensureServerPreloadInstalled(): Promise<string> {
  return ensureBundledCopy(bundledServerPreloadPath(), serverPreloadPath())
}

export async function writeSharedState(state: SharedBridgeState): Promise<void> {
  await writeFileAtomic(sharedStatePath(), `${JSON.stringify(state, null, 2)}\n`, 0o600)
}

/**
 * The proxy runs as its own process (started by the agent, not by Orca), so it
 * cannot read Orca's secret store. The key is copied here with owner-only
 * permissions and removed on sign-out.
 */
export async function writeBridgeCredentials(serverUrl: string, apiKey: string): Promise<void> {
  const body = `${JSON.stringify({ serverUrl, apiKey }, null, 2)}\n`
  const existing = await readFile(credentialsPath(), 'utf8').catch(() => '')
  if (existing === body) return
  await writeFileAtomic(credentialsPath(), body, 0o600)
}

export async function clearBridgeCredentials(): Promise<void> {
  await rm(credentialsPath(), { force: true }).catch(() => undefined)
}
