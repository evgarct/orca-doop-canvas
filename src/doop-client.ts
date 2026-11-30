import type { DoopCanvasSummary, DoopFrameSummary, DoopUser } from './protocol'

export const CLOUD_SERVER_URL = 'https://doop.design'
export const DEFAULT_SERVER_URL = 'http://localhost:4400'

export function normalizeServerUrl(raw: unknown): string {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (!text) return DEFAULT_SERVER_URL
  try {
    const withScheme = /^https?:\/\//i.test(text) ? text : `http://${text}`
    const parsed = new URL(withScheme)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return DEFAULT_SERVER_URL
    }
    return parsed.origin
  } catch {
    return DEFAULT_SERVER_URL
  }
}

export function buildCanvasUrl(serverUrl: string, canvasId: string): string {
  return `${normalizeServerUrl(serverUrl)}/c/${encodeURIComponent(canvasId)}`
}

export function extractCanvasId(input: string): string | null {
  const text = input.trim()
  if (!text) return null
  if (/^[\w-]{6,64}$/.test(text)) return text
  try {
    const match = new URL(text).pathname.match(/^\/c\/([\w-]{6,64})/)
    return match?.[1] ?? null
  } catch {
    return null
  }
}

export class DoopApiError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    /** The request never got an answer (server down, DNS, network). */
    readonly unreachable = false
  ) {
    super(message)
    this.name = 'DoopApiError'
  }
}

function parseSseJson(bodyText: string): unknown {
  const dataLines: string[] = []
  for (const line of bodyText.split(/\r?\n/)) {
    if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).trim())
    }
  }
  for (let i = dataLines.length - 1; i >= 0; i--) {
    const candidate = dataLines[i]
    if (!candidate || candidate === '[DONE]') continue
    try {
      return JSON.parse(candidate)
    } catch {
      // keep scanning earlier frames
    }
  }
  return {}
}

async function parseResponseBody(res: Response): Promise<unknown> {
  const contentType = res.headers.get('content-type') ?? ''
  const text = await res.text()
  if (!text.trim()) return {}
  if (contentType.includes('text/event-stream') || text.trimStart().startsWith('event:') || text.trimStart().startsWith('data:')) {
    return parseSseJson(text)
  }
  try {
    return JSON.parse(text)
  } catch {
    return { raw: text }
  }
}

async function postJson<T>(
  serverUrl: string,
  path: string,
  body: unknown,
  apiKey?: string,
  signal?: AbortSignal
): Promise<T> {
  const origin = normalizeServerUrl(serverUrl)
  let res: Response
  try {
    res = await fetch(`${origin}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {})
      },
      body: JSON.stringify(body),
      signal
    })
  } catch (err) {
    let host = origin
    try {
      host = new URL(origin).host
    } catch {
      // keep the raw origin
    }
    throw new DoopApiError(`Can't reach Doop at ${host}.`, undefined, true)
  }

  const data = (await parseResponseBody(res)) as Record<string, unknown>
  if (!res.ok) {
    const rawError = data?.error
    const msg =
      typeof rawError === 'string'
        ? rawError
        : typeof rawError === 'object' && rawError !== null && 'message' in rawError
          ? String((rawError as { message?: unknown }).message ?? '')
          : ''
    throw new DoopApiError(msg || `${origin} answered HTTP ${res.status}`, res.status)
  }
  return data as T
}

let rpcId = 1

export async function callDoopTool<T>(
  serverUrl: string,
  apiKey: string,
  name: string,
  args: Record<string, unknown> = {},
  signal?: AbortSignal
): Promise<T> {
  const payload = await postJson<{
    result?: {
      content?: Array<{ type: string; text?: string }>
      isError?: boolean
      structuredContent?: unknown
    }
    error?: { message?: string }
  }>(
    serverUrl,
    '/mcp',
    {
      jsonrpc: '2.0',
      id: rpcId++,
      method: 'tools/call',
      params: { name, arguments: args }
    },
    apiKey,
    signal
  )

  if (payload.error) {
    throw new DoopApiError(payload.error.message ?? `${name} failed`)
  }
  const text = payload.result?.content?.find((part) => part.type === 'text')?.text ?? ''
  if (payload.result?.isError) {
    throw new DoopApiError(text || `${name} failed`)
  }
  if (payload.result?.structuredContent !== undefined) {
    return payload.result.structuredContent as T
  }
  if (!text) return undefined as T
  try {
    return JSON.parse(text) as T
  } catch {
    return text as T
  }
}

export async function verifyConnection(
  serverUrl: string,
  apiKey: string,
  signal?: AbortSignal
): Promise<DoopUser | null> {
  try {
    const res = await postJson<{ user?: { name?: string; email?: string } }>(
      serverUrl,
      '/editor/whoami',
      {},
      apiKey,
      signal
    )
    if (res.user?.email || res.user?.name) {
      return {
        name: res.user.name ?? res.user.email ?? 'Doop user',
        email: res.user.email ?? ''
      }
    }
  } catch (err) {
    if (err instanceof DoopApiError && (err.status === 401 || err.status === 403)) {
      throw new DoopApiError('Invalid Doop agent key (HTTP 401). Check Settings -> Agent keys in Doop.', err.status)
    }
    // Older self-hosted Doop builds may not expose /editor/whoami; fall back to list_canvases.
    await listCanvases(serverUrl, apiKey, signal)
  }
  return null
}

export async function listCanvases(
  serverUrl: string,
  apiKey: string,
  signal?: AbortSignal
): Promise<DoopCanvasSummary[]> {
  const raw = await callDoopTool<unknown>(serverUrl, apiKey, 'list_canvases', {}, signal)
  const items = Array.isArray(raw)
    ? raw
    : typeof raw === 'object' && raw !== null && Array.isArray((raw as { canvases?: unknown[] }).canvases)
      ? (raw as { canvases: unknown[] }).canvases
      : []

  const normalized: DoopCanvasSummary[] = []
  for (const entry of items) {
    if (!entry || typeof entry !== 'object') continue
    const item = entry as Record<string, unknown>
    if (typeof item.id !== 'string' || !item.id) continue
    normalized.push({
      id: item.id,
      name: typeof item.name === 'string' && item.name.trim() ? item.name.trim() : item.id,
      updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : null,
      shared: Boolean(item.shared),
      workspaceName: typeof item.workspace_name === 'string' ? item.workspace_name : null
    })
  }
  return normalized.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
}

export async function createCanvas(
  serverUrl: string,
  apiKey: string,
  name: string,
  signal?: AbortSignal
): Promise<{ id: string; name: string }> {
  const raw = await callDoopTool<Record<string, unknown>>(
    serverUrl,
    apiKey,
    'create_canvas',
    { name: name.trim() },
    signal
  )
  const id = typeof raw?.id === 'string' ? raw.id : typeof raw?.canvas_id === 'string' ? raw.canvas_id : ''
  if (!id) {
    throw new DoopApiError('Doop did not return a canvas id from create_canvas.')
  }
  const resolvedName =
    typeof raw?.name === 'string' && raw.name.trim() ? raw.name.trim() : name.trim()
  return { id, name: resolvedName }
}

export async function getCanvasFrames(
  serverUrl: string,
  apiKey: string,
  canvasId: string,
  signal?: AbortSignal
): Promise<{ name: string | null; frames: DoopFrameSummary[] }> {
  const raw = await callDoopTool<Record<string, unknown>>(
    serverUrl,
    apiKey,
    'get_canvas',
    { canvas_id: canvasId },
    signal
  )
  if (!raw || typeof raw !== 'object') {
    return { name: null, frames: [] }
  }

  const pagesById = new Map<string, string>()
  if (Array.isArray(raw.pages)) {
    for (const page of raw.pages) {
      if (page && typeof page === 'object') {
        const p = page as Record<string, unknown>
        if (typeof p.id === 'string' && typeof p.name === 'string') {
          pagesById.set(p.id, p.name)
        }
      }
    }
  }

  const rawFrames = Array.isArray(raw.frames) ? raw.frames : []
  const frames: DoopFrameSummary[] = []
  for (const entry of rawFrames) {
    if (!entry || typeof entry !== 'object') continue
    const f = entry as Record<string, unknown>
    if (typeof f.id !== 'string') continue
    const pageId = typeof f.pageId === 'string' ? f.pageId : typeof f.page_id === 'string' ? f.page_id : null
    const approval = f.approval && typeof f.approval === 'object' ? (f.approval as Record<string, unknown>) : null
    frames.push({
      id: f.id,
      name: typeof f.name === 'string' && f.name.trim() ? f.name.trim() : f.id,
      width: typeof f.width === 'number' ? f.width : null,
      height: typeof f.height === 'number' ? f.height : null,
      pageName: pageId ? (pagesById.get(pageId) ?? null) : null,
      approvalStatus:
        typeof f.approvalStatus === 'string'
          ? f.approvalStatus
          : typeof approval?.status === 'string'
            ? approval.status
            : null
    })
  }

  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : null
  return { name, frames }
}
