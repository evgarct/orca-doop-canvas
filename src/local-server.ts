import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, openSync, closeSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { bridgeDir } from './local-bridge'
import type { LocalServerState } from './protocol'

export const LOCAL_SERVER_PORT = 4400
export const LOCAL_SERVER_URL = `http://localhost:${LOCAL_SERVER_PORT}`

export function localServerDir(): string {
  return process.env.ORCA_DOOP_SERVER_DIR?.trim() || join(bridgeDir(), 'server')
}

function pidFilePath(): string {
  return join(bridgeDir(), 'server.pid')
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

async function readTailLog(maxLines = 4): Promise<string> {
  try {
    if (!existsSync(serverLogPath())) return ''
    const raw = await readFile(serverLogPath(), 'utf8')
    const tail = raw.trim().split(/\r?\n/).slice(-maxLines).join(' | ')
    return tail.length > 240 ? `${tail.slice(0, 240)}…` : tail
  } catch {
    return ''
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
    const logFd = openSync(serverLogPath(), 'w')
    const chrome = detectChromePath()
    try {
      const child = spawn(process.execPath, ['--env-file-if-exists=.env', 'server/index.ts'], {
        cwd: dir,
        detached: true,
        windowsHide: true,
        stdio: ['ignore', logFd, logFd],
        env: {
          ...process.env,
          NODE_ENV: 'production',
          PORT: String(LOCAL_SERVER_PORT),
          BETTER_AUTH_URL: LOCAL_SERVER_URL,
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
      const tail = await readTailLog()
      throw new Error(`Local Doop exited during startup.${tail ? ` (${tail})` : ''}`)
    }
    await new Promise((r) => setTimeout(r, 400))
  }

  throw new Error(`Local Doop is taking longer than expected to start on ${LOCAL_SERVER_URL}. Click Refresh in a moment.`)
}

export async function stopLocalServer(): Promise<LocalServerState> {
  const pid = await readStoredPid()
  // A stale pid file (e.g. after a reboot) can name an unrelated process that reused
  // the pid. Only signal it while our server actually answers on its port.
  if (pid && isPidAlive(pid) && (await isServerHealthy(LOCAL_SERVER_URL))) {
    try {
      process.kill(pid, 'SIGTERM')
    } catch {
      try {
        process.kill(pid)
      } catch {
        // already stopped
      }
    }
    const deadline = Date.now() + 5_000
    while (Date.now() < deadline && isPidAlive(pid)) {
      await new Promise((r) => setTimeout(r, 200))
    }
    if (isPidAlive(pid)) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        // ignore
      }
    }
  }
  await rm(pidFilePath(), { force: true }).catch(() => undefined)
  return getLocalServerState(true)
}
