import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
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
  for (const line of lines) {
    const match = line.match(headerRe)
    if (match) {
      inTable = match[1].trim() === `mcp_servers.${SERVER_NAME}`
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
  return inTable ? [] : null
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

function readJsonServerArgs(obj: Record<string, unknown>): string[] | null {
  const servers = obj.mcpServers
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return null
  const entry = (servers as Record<string, unknown>)[SERVER_NAME]
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null
  const args = (entry as { args?: unknown }).args
  return Array.isArray(args) ? args.map(String) : []
}

function classifyArgs(args: string[] | null, proxyPath: string): 'connected' | 'outdated' | 'not_connected' {
  if (args === null) return 'not_connected'
  const expected = normPath(proxyPath)
  const matches = args.some((arg) => normPath(arg) === expected)
  return matches ? 'connected' : 'outdated'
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

  const codexFile = () => join(home, '.codex', 'config.toml')
  const claudeFile = () => join(home, '.claude.json')
  const antigravityCliFile = () => join(home, '.gemini', 'config', 'mcp_config.json')
  const antigravityIdeFile = () => join(home, '.gemini', 'antigravity', 'mcp_config.json')
  const cursorFile = () => join(home, '.cursor', 'mcp.json')
  const windsurfFile = () => join(home, '.codeium', 'windsurf', 'mcp_config.json')
  const geminiCliFile = () => join(home, '.gemini', 'settings.json')

  const jsonTarget = (
    id: AgentId,
    label: string,
    dirCheck: () => boolean,
    fileFn: () => string
  ): AgentTargetDef => ({
    id,
    label,
    alwaysShow: false,
    primaryConfigPath: fileFn,
    isInstalled: dirCheck,
    inspect: async (proxyPath) => {
      if (!dirCheck()) return 'not_installed'
      const obj = await readJsonObject(fileFn()).catch(() => ({}))
      return classifyArgs(readJsonServerArgs(obj), proxyPath)
    },
    connect: async (proxyPath) => {
      const file = fileFn()
      const obj = await readJsonObject(file)
      const servers =
        obj.mcpServers && typeof obj.mcpServers === 'object' && !Array.isArray(obj.mcpServers)
          ? { ...(obj.mcpServers as Record<string, unknown>) }
          : {}
      servers[SERVER_NAME] = {
        command: 'node',
        args: [proxyPath]
      }
      obj.mcpServers = servers
      await mkdir(dirname(file), { recursive: true })
      await writeFile(file, `${JSON.stringify(obj, null, 2)}\n`, { mode: 0o600 })
    },
    disconnect: async () => {
      const file = fileFn()
      if (!existsSync(file)) return
      const obj = await readJsonObject(file).catch(() => null)
      if (obj?.mcpServers && typeof obj.mcpServers === 'object' && !Array.isArray(obj.mcpServers)) {
        delete (obj.mcpServers as Record<string, unknown>)[SERVER_NAME]
        await writeFile(file, `${JSON.stringify(obj, null, 2)}\n`, { mode: 0o600 })
      }
    }
  })

  return [
    {
      id: 'codex',
      label: 'Codex',
      alwaysShow: true,
      primaryConfigPath: codexFile,
      isInstalled: () => existsSync(join(home, '.codex')),
      inspect: async (proxyPath) => {
        if (!existsSync(join(home, '.codex'))) return 'not_installed'
        if (!existsSync(codexFile())) return 'not_connected'
        const text = await readFile(codexFile(), 'utf8').catch(() => '')
        const hasTable = /^\s*\[mcp_servers\.doop\]/m.test(text)
        if (!hasTable) return 'not_connected'
        return classifyArgs(readCodexDoopArgs(text), proxyPath)
      },
      connect: async (proxyPath) => {
        const file = codexFile()
        const text = existsSync(file) ? await readFile(file, 'utf8') : ''
        const body = withoutTomlTable(text, `mcp_servers.${SERVER_NAME}`)
        const table = [
          `[mcp_servers.${SERVER_NAME}]`,
          `command = "node"`,
          `args = [${JSON.stringify(proxyPath)}]`,
          ''
        ].join('\n')
        await mkdir(dirname(file), { recursive: true })
        await writeFile(file, `${body ? `${body}\n\n` : ''}${table}`, { mode: 0o600 })
      },
      disconnect: async () => {
        const file = codexFile()
        if (!existsSync(file)) return
        const text = await readFile(file, 'utf8')
        const body = withoutTomlTable(text, `mcp_servers.${SERVER_NAME}`)
        await writeFile(file, `${body}\n`, { mode: 0o600 })
      }
    },
    {
      id: 'claude-code',
      label: 'Claude Code',
      alwaysShow: true,
      primaryConfigPath: claudeFile,
      isInstalled: () => existsSync(claudeFile()) || existsSync(join(home, '.claude')),
      inspect: async (proxyPath) => {
        if (!existsSync(claudeFile()) && !existsSync(join(home, '.claude'))) return 'not_installed'
        const obj = await readJsonObject(claudeFile()).catch(() => ({}))
        return classifyArgs(readJsonServerArgs(obj), proxyPath)
      },
      connect: async (proxyPath) => {
        const file = claudeFile()
        const obj = await readJsonObject(file)
        const servers =
          obj.mcpServers && typeof obj.mcpServers === 'object' && !Array.isArray(obj.mcpServers)
            ? { ...(obj.mcpServers as Record<string, unknown>) }
            : {}
        servers[SERVER_NAME] = {
          type: 'stdio',
          command: 'node',
          args: [proxyPath]
        }
        obj.mcpServers = servers
        await mkdir(dirname(file), { recursive: true })
        await writeFile(file, `${JSON.stringify(obj, null, 2)}\n`, { mode: 0o600 })
      },
      disconnect: async () => {
        const file = claudeFile()
        if (!existsSync(file)) return
        const obj = await readJsonObject(file)
        if (obj.mcpServers && typeof obj.mcpServers === 'object' && !Array.isArray(obj.mcpServers)) {
          delete (obj.mcpServers as Record<string, unknown>)[SERVER_NAME]
          await writeFile(file, `${JSON.stringify(obj, null, 2)}\n`, { mode: 0o600 })
        }
      }
    },
    {
      id: 'antigravity',
      label: 'Antigravity',
      alwaysShow: true,
      primaryConfigPath: antigravityCliFile,
      isInstalled: () =>
        existsSync(join(home, '.gemini', 'config')) ||
        existsSync(join(home, '.gemini', 'antigravity')) ||
        existsSync(join(home, '.gemini', 'antigravity-cli')),
      inspect: async (proxyPath) => {
        const cliDirExists = existsSync(join(home, '.gemini', 'config'))
        const ideDirExists = existsSync(join(home, '.gemini', 'antigravity'))
        if (!cliDirExists && !ideDirExists && !existsSync(join(home, '.gemini', 'antigravity-cli'))) {
          return 'not_installed'
        }
        const primary = cliDirExists ? antigravityCliFile() : antigravityIdeFile()
        const obj = await readJsonObject(primary).catch(() => ({}))
        return classifyArgs(readJsonServerArgs(obj), proxyPath)
      },
      connect: async (proxyPath) => {
        const files: string[] = []
        if (existsSync(join(home, '.gemini', 'config')) || existsSync(join(home, '.gemini', 'antigravity-cli'))) {
          files.push(antigravityCliFile())
        }
        if (existsSync(join(home, '.gemini', 'antigravity'))) {
          files.push(antigravityIdeFile())
        }
        if (files.length === 0) files.push(antigravityCliFile())

        for (const file of files) {
          const obj = await readJsonObject(file)
          const servers =
            obj.mcpServers && typeof obj.mcpServers === 'object' && !Array.isArray(obj.mcpServers)
              ? { ...(obj.mcpServers as Record<string, unknown>) }
              : {}
          servers[SERVER_NAME] = {
            command: 'node',
            args: [proxyPath]
          }
          obj.mcpServers = servers
          await mkdir(dirname(file), { recursive: true })
          await writeFile(file, `${JSON.stringify(obj, null, 2)}\n`, { mode: 0o600 })
        }
      },
      disconnect: async () => {
        for (const file of [antigravityCliFile(), antigravityIdeFile()]) {
          if (!existsSync(file)) continue
          const obj = await readJsonObject(file).catch(() => null)
          if (obj?.mcpServers && typeof obj.mcpServers === 'object' && !Array.isArray(obj.mcpServers)) {
            delete (obj.mcpServers as Record<string, unknown>)[SERVER_NAME]
            await writeFile(file, `${JSON.stringify(obj, null, 2)}\n`, { mode: 0o600 })
          }
        }
      }
    },
    jsonTarget('cursor', 'Cursor', () => existsSync(join(home, '.cursor')), cursorFile),
    jsonTarget(
      'windsurf',
      'Windsurf',
      () => existsSync(join(home, '.codeium', 'windsurf')),
      windsurfFile
    ),
    jsonTarget(
      'gemini-cli',
      'Gemini CLI',
      () =>
        existsSync(geminiCliFile()) &&
        !existsSync(join(home, '.gemini', 'config')) &&
        !existsSync(join(home, '.gemini', 'antigravity-cli')),
      geminiCliFile
    )
  ]
}

export async function getAgentStatuses(proxyPath: string): Promise<AgentConnectionStatus[]> {
  const targets = buildTargets()
  const results: AgentConnectionStatus[] = []
  for (const target of targets) {
    const installed = target.isInstalled()
    if (!target.alwaysShow && !installed) continue
    const status = await target.inspect(proxyPath)
    results.push({
      id: target.id,
      label: target.label,
      installed,
      status,
      configPath: target.primaryConfigPath().replace(homeRoot(), '~')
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
