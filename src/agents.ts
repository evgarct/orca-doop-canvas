import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { writeFileAtomic } from './local-bridge'
import type { AgentConnectionStatus, AgentId } from './protocol'

const SERVER_NAME = 'doop'

function homeRoot(): string {
  return process.env.ORCA_DOOP_AGENT_HOME?.trim() || homedir()
}

function normPath(p: string): string {
  const resolved = resolve(p).replace(/\\/g, '/')
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/** Removes `[table]` and any `[table.*]` subtables from a TOML document. */
export function withoutTomlTable(text: string, tableName: string): string {
  const lines = text.split(/\r?\n/)
  const out: string[] = []
  let skipping = false
  const headerRe = /^\s*\[([^\]]+)\]\s*(?:#.*)?$/
  for (const line of lines) {
    const match = line.match(headerRe)
    if (match) {
      const name = match[1].trim()
      skipping = name === tableName || name.startsWith(`${tableName}.`)
    }
    if (!skipping) out.push(line)
  }
  return out.join('\n').trimEnd()
}

function readCodexDoopArgs(text: string): string[] | null {
  const lines = text.split(/\r?\n/)
  const headerRe = /^\s*\[([^\]]+)\]\s*(?:#.*)?$/
  let inTable = false
  let sawTable = false
  for (const line of lines) {
    const match = line.match(headerRe)
    if (match) {
      inTable = match[1].trim() === `mcp_servers.${SERVER_NAME}`
      sawTable ||= inTable
      continue
    }
    if (!inTable) continue
    const argsMatch = line.match(/^\s*args\s*=\s*(\[[^\]]*\])/)
    if (argsMatch) {
      try {
        const parsed = JSON.parse(argsMatch[1])
        if (Array.isArray(parsed)) return parsed.map(String)
      } catch {
        return []
      }
    }
  }
  return sawTable ? [] : null
}

async function readJsonObject(file: string): Promise<Record<string, unknown>> {
  if (!existsSync(file)) return {}
  const raw = (await readFile(file, 'utf8')).trim()
  if (!raw) return {}
  const parsed: unknown = JSON.parse(raw)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${file} is not a JSON object`)
  }
  return parsed as Record<string, unknown>
}

function serversOf(obj: Record<string, unknown>): Record<string, unknown> | null {
  const servers = obj.mcpServers
  return servers && typeof servers === 'object' && !Array.isArray(servers)
    ? (servers as Record<string, unknown>)
    : null
}

function readJsonServerArgs(obj: Record<string, unknown>): string[] | null {
  const entry = serversOf(obj)?.[SERVER_NAME]
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null
  const args = (entry as { args?: unknown }).args
  return Array.isArray(args) ? args.map(String) : []
}

/**
 * Adds or replaces only `mcpServers.doop` in a JSON config. Everything else in
 * the file is kept, and a file that does not parse is left alone (the error is
 * reported instead of overwriting the user's config).
 */
async function setJsonServer(file: string, entry: Record<string, unknown>): Promise<void> {
  const obj = await readJsonObject(file)
  const current = serversOf(obj)?.[SERVER_NAME]
  if (JSON.stringify(current) === JSON.stringify(entry)) return
  obj.mcpServers = { ...(serversOf(obj) ?? {}), [SERVER_NAME]: entry }
  await writeFileAtomic(file, `${JSON.stringify(obj, null, 2)}\n`, 0o600)
}

/** Removes only `mcpServers.doop`; a file without it is not rewritten. */
async function removeJsonServer(file: string): Promise<void> {
  if (!existsSync(file)) return
  const obj = await readJsonObject(file)
  const servers = serversOf(obj)
  if (!servers || !(SERVER_NAME in servers)) return
  delete servers[SERVER_NAME]
  await writeFileAtomic(file, `${JSON.stringify(obj, null, 2)}\n`, 0o600)
}

function classifyArgs(args: string[] | null, proxyPath: string): 'connected' | 'outdated' | 'not_connected' {
  if (args === null) return 'not_connected'
  const expected = normPath(proxyPath)
  return args.some((arg) => normPath(arg) === expected) ? 'connected' : 'outdated'
}

interface AgentTargetDef {
  id: AgentId
  label: string
  /** Core agents are always listed; optional editors appear only when installed on this machine. */
  alwaysShow?: boolean
  primaryConfigPath: () => string
  isInstalled: () => boolean
  inspect: (proxyPath: string) => Promise<AgentConnectionStatus['status']>
  connect: (proxyPath: string) => Promise<void>
  disconnect: () => Promise<void>
}

function buildTargets(): AgentTargetDef[] {
  const home = homeRoot()
  const at = (...parts: string[]) => join(home, ...parts)

  const codexFile = at('.codex', 'config.toml')
  const claudeFile = at('.claude.json')
  const antigravityCliFile = at('.gemini', 'config', 'mcp_config.json')
  const antigravityIdeFile = at('.gemini', 'antigravity', 'mcp_config.json')
  const geminiCliFile = at('.gemini', 'settings.json')

  const hasAntigravityCli = () => existsSync(at('.gemini', 'config')) || existsSync(at('.gemini', 'antigravity-cli'))
  const hasAntigravityIde = () => existsSync(at('.gemini', 'antigravity'))
  const stdioEntry = (proxyPath: string) => ({ command: 'node', args: [proxyPath] })

  const jsonTarget = (
    id: AgentId,
    label: string,
    isInstalled: () => boolean,
    file: string
  ): AgentTargetDef => ({
    id,
    label,
    alwaysShow: false,
    primaryConfigPath: () => file,
    isInstalled,
    inspect: async (proxyPath) => {
      if (!isInstalled()) return 'not_installed'
      const obj = await readJsonObject(file).catch(() => ({}))
      return classifyArgs(readJsonServerArgs(obj), proxyPath)
    },
    connect: (proxyPath) => setJsonServer(file, stdioEntry(proxyPath)),
    disconnect: () => removeJsonServer(file)
  })

  return [
    {
      id: 'codex',
      label: 'Codex',
      alwaysShow: true,
      primaryConfigPath: () => codexFile,
      isInstalled: () => existsSync(at('.codex')),
      inspect: async (proxyPath) => {
        if (!existsSync(at('.codex'))) return 'not_installed'
        const text = await readFile(codexFile, 'utf8').catch(() => '')
        return classifyArgs(readCodexDoopArgs(text), proxyPath)
      },
      connect: async (proxyPath) => {
        const text = existsSync(codexFile) ? await readFile(codexFile, 'utf8') : ''
        const body = withoutTomlTable(text, `mcp_servers.${SERVER_NAME}`)
        const table = [
          `[mcp_servers.${SERVER_NAME}]`,
          `command = "node"`,
          `args = [${JSON.stringify(proxyPath)}]`,
          ''
        ].join('\n')
        const next = `${body ? `${body}\n\n` : ''}${table}`
        if (next === text) return
        await writeFileAtomic(codexFile, next, 0o600)
      },
      disconnect: async () => {
        if (!existsSync(codexFile)) return
        const text = await readFile(codexFile, 'utf8')
        const body = withoutTomlTable(text, `mcp_servers.${SERVER_NAME}`)
        if (body === text.trimEnd()) return // Nothing of ours to remove; leave the file untouched.
        await writeFileAtomic(codexFile, `${body}\n`, 0o600)
      }
    },
    {
      id: 'claude-code',
      label: 'Claude Code',
      alwaysShow: true,
      primaryConfigPath: () => claudeFile,
      isInstalled: () => existsSync(claudeFile) || existsSync(at('.claude')),
      inspect: async (proxyPath) => {
        if (!existsSync(claudeFile) && !existsSync(at('.claude'))) return 'not_installed'
        const obj = await readJsonObject(claudeFile).catch(() => ({}))
        return classifyArgs(readJsonServerArgs(obj), proxyPath)
      },
      connect: (proxyPath) => setJsonServer(claudeFile, { type: 'stdio', ...stdioEntry(proxyPath) }),
      disconnect: () => removeJsonServer(claudeFile)
    },
    {
      id: 'antigravity',
      label: 'Antigravity',
      alwaysShow: true,
      primaryConfigPath: () => antigravityCliFile,
      isInstalled: () => hasAntigravityCli() || hasAntigravityIde(),
      inspect: async (proxyPath) => {
        if (!hasAntigravityCli() && !hasAntigravityIde()) return 'not_installed'
        const primary = existsSync(at('.gemini', 'config')) || !hasAntigravityIde() ? antigravityCliFile : antigravityIdeFile
        const obj = await readJsonObject(primary).catch(() => ({}))
        return classifyArgs(readJsonServerArgs(obj), proxyPath)
      },
      connect: async (proxyPath) => {
        const files: string[] = []
        if (hasAntigravityCli()) files.push(antigravityCliFile)
        if (hasAntigravityIde()) files.push(antigravityIdeFile)
        if (files.length === 0) files.push(antigravityCliFile)
        for (const file of files) await setJsonServer(file, stdioEntry(proxyPath))
      },
      disconnect: async () => {
        for (const file of [antigravityCliFile, antigravityIdeFile]) await removeJsonServer(file)
      }
    },
    jsonTarget('cursor', 'Cursor', () => existsSync(at('.cursor')), at('.cursor', 'mcp.json')),
    jsonTarget(
      'windsurf',
      'Windsurf',
      () => existsSync(at('.codeium', 'windsurf')),
      at('.codeium', 'windsurf', 'mcp_config.json')
    ),
    jsonTarget('gemini-cli', 'Gemini CLI', () => existsSync(geminiCliFile) && !hasAntigravityCli(), geminiCliFile)
  ]
}

export async function getAgentStatuses(proxyPath: string): Promise<AgentConnectionStatus[]> {
  const home = homeRoot()
  const results: AgentConnectionStatus[] = []
  for (const target of buildTargets()) {
    const installed = target.isInstalled()
    if (!target.alwaysShow && !installed) continue
    const configPath = target.primaryConfigPath()
    results.push({
      id: target.id,
      label: target.label,
      installed,
      status: await target.inspect(proxyPath),
      configPath: configPath.startsWith(home) ? `~${configPath.slice(home.length)}` : configPath
    })
  }
  return results
}

export async function syncAgents(
  proxyPath: string,
  agentIds?: AgentId[]
): Promise<{ connected: AgentId[]; errors: string[] }> {
  const targets = buildTargets()
  const selected = agentIds?.length
    ? targets.filter((t) => agentIds.includes(t.id))
    : targets.filter((t) => t.isInstalled())

  const connected: AgentId[] = []
  const errors: string[] = []
  for (const target of selected) {
    try {
      await target.connect(proxyPath)
      connected.push(target.id)
    } catch (err) {
      errors.push(`${target.label}: ${(err as Error).message}`)
    }
  }
  return { connected, errors }
}

export async function disconnectAgent(agentId: AgentId): Promise<void> {
  const target = buildTargets().find((t) => t.id === agentId)
  if (target) await target.disconnect()
}
