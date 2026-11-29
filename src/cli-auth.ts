import { createHash, randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { normalizeServerUrl } from './doop-client'
import type { DoopUser } from './protocol'

export interface BrowserLoginResult {
  key: string
  user: DoopUser | null
}

/**
 * Starts Doop's official PKCE loopback login (`/cli/connect` -> `/cli/exchange`).
 * Returns the browser URL to open plus a promise that resolves once the person
 * clicks Approve in Doop and the worker exchanges the one-time code for an agent key.
 */
export async function startBrowserLogin(options: {
  serverUrl: string
  machineName?: string
  timeoutMs?: number
  signal?: AbortSignal
}): Promise<{ connectUrl: string; waitForKey: Promise<BrowserLoginResult>; cancel: () => void }> {
  const origin = normalizeServerUrl(options.serverUrl)
  const state = randomBytes(16).toString('hex')
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  const name = (options.machineName || 'Orca').slice(0, 40)
  const timeoutMs = options.timeoutMs ?? 115_000

  let server: Server | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  let settled = false

  let resolveCode!: (code: string) => void
  let rejectCode!: (err: Error) => void

  const codePromise = new Promise<string>((resolve, reject) => {
    resolveCode = resolve
    rejectCode = reject
  })

  const cleanup = () => {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    if (server) {
      server.close()
      server = null
    }
  }

  const fail = (err: Error) => {
    if (settled) return
    settled = true
    cleanup()
    rejectCode(err)
  }

  server = createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1')
    if (reqUrl.pathname !== '/callback') {
      res.statusCode = 404
      res.end('Not found')
      return
    }
    const returnedState = reqUrl.searchParams.get('state') || ''
    const code = reqUrl.searchParams.get('code') || ''
    if (returnedState !== state || !code) {
      res.statusCode = 400
      res.setHeader('content-type', 'text/html; charset=utf-8')
      res.end('<html><body><p>Invalid Doop login callback. You can try again from Orca.</p></body></html>')
      return
    }

    // Redirect the right-split browser smoothly straight into Doop!
    res.statusCode = 302
    res.setHeader('location', `${origin}/`)
    res.end()

    if (!settled) {
      settled = true
      cleanup()
      resolveCode(code)
    }
  })

  await new Promise<void>((resolve, reject) => {
    server!.once('error', reject)
    server!.listen(0, '127.0.0.1', () => resolve())
  })

  const port = (server.address() as AddressInfo).port
  const connectUrlObj = new URL('/cli/connect', origin)
  connectUrlObj.searchParams.set('state', state)
  connectUrlObj.searchParams.set('challenge', challenge)
  connectUrlObj.searchParams.set('name', name)
  connectUrlObj.searchParams.set('port', String(port))

  timer = setTimeout(() => {
    fail(new Error('Sign-in timed out. Click Connect Doop again to retry.'))
  }, timeoutMs)

  if (options.signal) {
    options.signal.addEventListener(
      'abort',
      () => fail(new Error('Sign-in cancelled.')),
      { once: true }
    )
  }

  const waitForKey = codePromise.then(async (code): Promise<BrowserLoginResult> => {
    const res = await fetch(`${origin}/cli/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, verifier })
    })
    const data = (await res.json().catch(() => ({}))) as {
      key?: string
      user?: { name?: string; email?: string }
      error?: string
    }
    if (!res.ok || !data.key) {
      throw new Error(data.error || `Doop exchange failed (HTTP ${res.status}).`)
    }
    return {
      key: data.key,
      user: data.user?.email || data.user?.name
        ? { name: data.user.name || data.user.email || 'Doop user', email: data.user.email || '' }
        : null
    }
  })

  return {
    connectUrl: connectUrlObj.href,
    waitForKey,
    cancel: () => fail(new Error('Sign-in cancelled.'))
  }
}
