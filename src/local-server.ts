import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, openSync, closeSync, readlinkSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { bridgeDir, ensureServerPreloadInstalled } from './local-bridge'
import type { LocalServerState } from './protocol'

export const LOCAL_SERVER_PORT = 4400
export const LOCAL_SERVER_URL = `http://localhost:${LOCAL_SERVER_PORT}`

export function localServerDir(): string {
  return process.env.ORCA_DOOP_SERVER_DIR?.trim() || join(bridgeDir(), 'server')
}

function pidFilePath(): string {
  return join(bridgeDir(), 'server.pid')
}

/** The server's preload hook polls this file; writing its pid here asks it to shut down. */
function stopFilePath(): string {
  return join(bridgeDir(), 'server.stop')
}

export function serverLogPath(): string {
  return join(bridgeDir(), 'server.log')
}

function detectChromePath(): string | undefined {
  const candidates =
    process.platform === 'win32'
      ? [
          'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
          'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
        ]
      : process.platform === 'darwin'
        ? [
            '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
            '/Applications/Chromium.app/Contents/MacOS/Chromium'
          ]
        : ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome']

  return candidates.find((p) => existsSync(p))
}

async function readStoredPid(): Promise<number | null> {
  try {
    if (!existsSync(pidFilePath())) return null
    const raw = (await readFile(pidFilePath(), 'utf8')).trim()
    const pid = Number(raw)
    return Number.isInteger(pid) && pid > 0 ? pid : null
  } catch {
    return null
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

export async function isServerHealthy(url = LOCAL_SERVER_URL): Promise<boolean> {
  const base = url.replace(/\/+$/, '')
  // Prefer 127.0.0.1 on local checks to avoid Windows IPv6/DNS lookup stalls on localhost.
  const candidates = base.includes('://localhost:')
    ? [base.replace('://localhost:', '://127.0.0.1:'), base]
    : [base]

  for (const candidate of candidates) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 2000)
    try {
      const res = await fetch(`${candidate}/healthz`, {
        signal: controller.signal
      })
      if (res.ok) return true
    } catch {
      // try next candidate
    } finally {
      clearTimeout(timer)
    }
  }
  return false
}

function canConnect(port: number, host: string, timeoutMs: number): Promise<boolean> {
  return new Promise((done) => {
    const socket = createConnection({ port, host })
    const finish = (ok: boolean) => {
      socket.destroy()
      done(ok)
    }
    socket.setTimeout(timeoutMs, () => finish(false))
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
  })
}

/** True when anything accepts connections on the port (IPv4 or IPv6 loopback). */
export async function isPortInUse(port: number, timeoutMs = 1000): Promise<boolean> {
  const results = await Promise.all([
    canConnect(port, '127.0.0.1', timeoutMs),
    canConnect(port, '::1', timeoutMs)
  ])
  return results.some(Boolean)
}

export interface ServerProcess {
  pid: number
  command: string
}

const DOOP_ENTRY = /server[\\/]+index\.ts\b/

/**
 * Parses `pid<TAB or spaces>command line` rows and keeps the ones that run a
 * Doop server entry point (`server/index.ts`), whichever way it was started.
 */
export function parseServerProcesses(listing: string, excludePids: number[] = []): ServerProcess[] {
  const found: ServerProcess[] = []
  for (const line of listing.split(/\r?\n/)) {
    const match = line.trim().match(/^(\d+)\s+(.*)$/)
    if (!match) continue
    const pid = Number(match[1])
    const command = match[2].trim()
    if (!DOOP_ENTRY.test(command) || excludePids.includes(pid)) continue
    found.push({ pid, command })
  }
  return found
}

function listProcesses(): Promise<string> {
  const [cmd, args] =
    process.platform === 'win32'
      ? [
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            "Get-CimInstance Win32_Process | Where-Object { $_.Name -in 'node.exe','bun.exe' } | ForEach-Object { '' + $_.ProcessId + [char]9 + $_.CommandLine }"
          ]
        ]
      : ['ps', ['-axo', 'pid=,args=']]
  return new Promise((done) => {
    execFile(cmd, args, { windowsHide: true, timeout: 10_000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      done(err ? '' : String(stdout))
    })
  })
}

/**
 * Other processes running a Doop server. Two servers on one PGlite data
 * directory overwrite each other's write-ahead log and leave the database
 * unable to start, so a second one must never be launched. Best effort: on
 * Linux the working directory narrows it to this install; elsewhere any
 * `server/index.ts` process counts.
 */
export async function findOtherServerProcesses(dir: string, excludePids: number[] = []): Promise<ServerProcess[]> {
  const candidates = parseServerProcesses(await listProcesses(), [process.pid, ...excludePids])
  if (process.platform !== 'linux') return candidates
  const target = resolve(dir)
  return candidates.filter(({ pid, command }) => {
    if (command.includes(target)) return true
    try {
      return resolve(readlinkSync(`/proc/${pid}/cwd`)) === target
    } catch {
      return true
    }
  })
}

function tildePath(file: string): string {
  const home = homedir()
  return file.startsWith(home) ? `~${file.slice(home.length).replace(/\\/g, '/')}` : file
}

/**
 * Turns the server's startup log into one sentence a person can act on,
 * instead of the last lines of a stack trace.
 */
export function describeStartupFailure(log: string, logPath = serverLogPath()): string {
  const where = tildePath(logPath)
  if (/EADDRINUSE/.test(log)) {
    const port = log.match(/EADDRINUSE[^\n]*?:(\d+)/)?.[1] ?? String(LOCAL_SERVER_PORT)
    return `Port ${port} is already in use by another program.`
  }
  if (/pglite/i.test(log) && /Aborted\(\)|PANIC|checkpoint record/.test(log)) {
    return `Local Doop can't open its database: data/pg is damaged. See ${where}.`
  }
  if (/ERR_MODULE_NOT_FOUND|Cannot find (module|package)/.test(log)) {
    return `Local Doop is missing files. Reinstall it. See ${where}.`
  }
  const errorLine = log
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => /^([A-Z][A-Za-z]*Error|Error)\b.*:/.test(l))
  const detail = errorLine ? errorLine.replace(/\s+/g, ' ').slice(0, 140) : ''
  return detail
    ? `Local Doop stopped during startup: ${detail}`
    : `Local Doop stopped during startup. See ${where}.`
}

export function isLocalServerInstalled(dir = localServerDir()): boolean {
  return (
    existsSync(join(dir, 'server', 'index.ts')) &&
    existsSync(join(dir, 'node_modules'))
  )
}

export function isLocalServerBuilt(dir = localServerDir()): boolean {
  return existsSync(join(dir, 'dist', 'index.html'))
}

async function ensureLocalEnv(dir: string, port: number): Promise<void> {
  const envFile = join(dir, '.env')
  if (existsSync(envFile)) return
  const secret = randomBytes(32).toString('hex')
  const lines = [
    `PORT=${port}`,
    `BETTER_AUTH_URL=http://localhost:${port}`,
    `BETTER_AUTH_SECRET=${secret}`,
    'NODE_ENV=production'
  ]
  const chrome = detectChromePath()
  if (chrome) lines.push(`CHROME_PATH=${chrome}`)
  await writeFile(envFile, `${lines.join('\n')}\n`, { mode: 0o600 })
}

export async function getLocalServerState(checkNetwork = true): Promise<LocalServerState> {
  const dir = localServerDir()
  const installed = isLocalServerInstalled(dir)
  const built = isLocalServerBuilt(dir)
  const storedPid = await readStoredPid()
  const pidAlive = storedPid ? isPidAlive(storedPid) : false

  if (storedPid && !pidAlive) {
    await rm(pidFilePath(), { force: true }).catch(() => undefined)
  }

  const running = checkNetwork ? await isServerHealthy(LOCAL_SERVER_URL) : pidAlive

  return {
    installed: installed && built,
    running,
    url: LOCAL_SERVER_URL,
    pid: pidAlive ? storedPid : null,
    managed: pidAlive,
    dir
  }
}

let inFlightStart: Promise<LocalServerState> | null = null

export function startLocalServer(): Promise<LocalServerState> {
  if (inFlightStart) return inFlightStart
  inFlightStart = startLocalServerImpl().finally(() => {
    inFlightStart = null
  })
  return inFlightStart
}

/** Refuses to start a second server: it would share (and damage) the same database. */
async function assertNoOtherServer(dir: string): Promise<void> {
  if (await isPortInUse(LOCAL_SERVER_PORT)) {
    throw new Error(`Port ${LOCAL_SERVER_PORT} is in use, but Doop does not answer there. Close the program using it, then Start again.`)
  }
  const others = await findOtherServerProcesses(dir)
  if (others.length > 0) {
    const pids = others.map((p) => p.pid).join(', ')
    throw new Error(`Another Doop server is already starting (pid ${pids}). Wait for it or stop it; two servers damage the database.`)
  }
}

async function startLocalServerImpl(): Promise<LocalServerState> {
  const dir = localServerDir()
  if (!isLocalServerInstalled(dir) || !isLocalServerBuilt(dir)) {
    throw new Error(`Self-hosted Doop is not installed or built in ${dir}.`)
  }

  if (await isServerHealthy(LOCAL_SERVER_URL)) {
    return getLocalServerState(true)
  }

  await mkdir(bridgeDir(), { recursive: true })
  await ensureLocalEnv(dir, LOCAL_SERVER_PORT)

  // If our previously spawned server process is still alive (warming up PGlite),
  // wait for it instead of spawning a duplicate that crashes with EADDRINUSE.
  let childPid: number | null = await readStoredPid()
  if (!childPid || !isPidAlive(childPid)) {
    await assertNoOtherServer(dir)
    await rm(stopFilePath(), { force: true }).catch(() => undefined)
    const preload = await ensureServerPreloadInstalled().catch(() => null)
    const logFd = openSync(serverLogPath(), 'w')
    const chrome = detectChromePath()
    try {
      const args = ['--env-file-if-exists=.env']
      if (preload) args.push(`--import=${pathToFileURL(preload).href}`)
      args.push('server/index.ts')
      const child = spawn(process.execPath, args, {
        cwd: dir,
        detached: true,
        windowsHide: true,
        stdio: ['ignore', logFd, logFd],
        env: {
          ...process.env,
          NODE_ENV: 'production',
          PORT: String(LOCAL_SERVER_PORT),
          BETTER_AUTH_URL: LOCAL_SERVER_URL,
          ORCA_DOOP_STOP_FILE: stopFilePath(),
          ...(chrome ? { CHROME_PATH: chrome } : {})
        }
      })
      childPid = child.pid ?? null
      child.unref()
    } finally {
      closeSync(logFd)
    }

    if (childPid) {
      await writeFile(pidFilePath(), `${childPid}\n`, 'utf8')
    }
  }

  // Wait up to 60 seconds for /healthz (cold PGlite load with large canvases can exceed 25s).
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    if (await isServerHealthy(LOCAL_SERVER_URL)) {
      return getLocalServerState(true)
    }
    if (childPid && !isPidAlive(childPid)) {
      await rm(pidFilePath(), { force: true }).catch(() => undefined)
      // Another instance might already be listening on :4400
      if (await isServerHealthy(LOCAL_SERVER_URL)) {
        return getLocalServerState(true)
      }
      const log = await readFile(serverLogPath(), 'utf8').catch(() => '')
      throw new Error(describeStartupFailure(log))
    }
    await new Promise((r) => setTimeout(r, 400))
  }

  throw new Error(`Local Doop is taking longer than expected to start on ${LOCAL_SERVER_URL}. Click Refresh in a moment.`)
}

async function waitForExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline && isPidAlive(pid)) {
    await new Promise((r) => setTimeout(r, 200))
  }
  return !isPidAlive(pid)
}

export async function stopLocalServer(): Promise<LocalServerState> {
  const pid = await readStoredPid()
  // A stale pid file (e.g. after a reboot) can name an unrelated process that reused
  // the pid. Only signal it while our server actually answers on its port.
  if (pid && isPidAlive(pid) && (await isServerHealthy(LOCAL_SERVER_URL))) {
    let stopped = false
    if (process.platform === 'win32') {
      // Signals are hard kills on Windows; ask the preload hook to shut down cleanly.
      await writeFile(stopFilePath(), `${pid}\n`, 'utf8').catch(() => undefined)
      stopped = await waitForExit(pid, 6_000)
    } else {
      try {
        process.kill(pid, 'SIGTERM')
      } catch {
        // already stopped
      }
      stopped = await waitForExit(pid, 5_000)
    }
    if (!stopped) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        // ignore
      }
    }
  }
  await rm(stopFilePath(), { force: true }).catch(() => undefined)
  await rm(pidFilePath(), { force: true }).catch(() => undefined)
  return getLocalServerState(true)
}
