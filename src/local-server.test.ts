import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { assert, test } from 'orca/testing'
import { bundledServerPreloadPath } from './local-bridge'
import { describeStartupFailure, isPortInUse, parseServerProcesses } from './local-server'

const PGLITE_CRASH_LOG = `file:///C:/Users/PC/.orca-doop/server/node_modules/drizzle-orm/pg-core/session.js:41
DrizzleQueryError: Failed query: CREATE SCHEMA IF NOT EXISTS "drizzle"
  cause: RuntimeError: Aborted(). Build with -sASSERTIONS for more info.
      at abort (file:///C:/Users/PC/.orca-doop/server/node_modules/@electric-sql/pglite/dist/chunk-CTPU3OXM.js:1:75490)
      at Object.callMain (file:///C:/Users/PC/.orca-doop/server/node_modules/@electric-sql/pglite/dist/chunk-CTPU3OXM.js:3:195796)
}

Node.js v24.22.3`

const PORT_LOG = `node:events:486
      throw er; // Unhandled 'error' event
Error: listen EADDRINUSE: address already in use :::4400
    at Server.setupListenHandle [as _listen2] (node:net:1948:16)`

test('startup failure: a PGlite abort reads as a damaged database, not a stack trace', () => {
  const msg = describeStartupFailure(PGLITE_CRASH_LOG, '/home/x/.orca-doop/server.log')
  assert.match(msg, /can't open its database/)
  assert.ok(!msg.includes('callMain'), msg)
  assert.ok(msg.length < 120, msg)
})

test('startup failure: EADDRINUSE names the busy port', () => {
  assert.equal(describeStartupFailure(PORT_LOG), 'Port 4400 is already in use by another program.')
})

test('startup failure: falls back to the first error line', () => {
  const msg = describeStartupFailure('booting\nTypeError: x is not a function\n    at main (index.ts:1)')
  assert.equal(msg, 'Local Doop stopped during startup: TypeError: x is not a function')
})

test('finds other Doop server processes by their entry point', () => {
  const listing = [
    '101\t"C:\\Program Files\\nodejs\\node.exe" --env-file-if-exists=.env server/index.ts',
    '102\tnode C:\\Users\\PC\\.orca-doop\\server\\server\\index.ts',
    '103\tnode some-other-tool.js',
    '  104 node --watch server/index.tsx',
    '105\tnode server/index.ts'
  ].join('\r\n')
  const found = parseServerProcesses(listing, [105])
  assert.deepEqual(
    found.map((p) => p.pid),
    [101, 102]
  )
})

test('isPortInUse sees a listening socket and a free port', async () => {
  const server = createServer()
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const port = (server.address() as { port: number }).port
  try {
    assert.equal(await isPortInUse(port), true)
  } finally {
    await new Promise<void>((r) => server.close(() => r()))
  }
  assert.equal(await isPortInUse(port), false)
})

test('server preload turns the stop file into the server SIGTERM handler', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orca-doop-preload-'))
  try {
    const stopFile = join(dir, 'server.stop')
    const marker = join(dir, 'flushed.txt')
    const script = join(dir, 'fake-server.mjs')
    // Stands in for Doop's own handler: flush, then exit.
    writeFileSync(
      script,
      `import { writeFileSync } from 'node:fs'
process.once('SIGTERM', () => { writeFileSync(${JSON.stringify(marker)}, 'flushed'); process.exit(0) })
setInterval(() => {}, 1000)
console.log('ready')
`
    )
    const child = spawn(process.execPath, [`--import=${pathToFileURL(bundledServerPreloadPath()).href}`, script], {
      env: { ...process.env, ORCA_DOOP_STOP_FILE: stopFile },
      stdio: ['ignore', 'pipe', 'inherit']
    })
    await new Promise<void>((resolve, reject) => {
      child.stdout.on('data', (d) => (String(d).includes('ready') ? resolve() : undefined))
      child.once('exit', () => reject(new Error('fake server exited early')))
    })
    // Another pid in the file must be ignored.
    writeFileSync(stopFile, '999999\n')
    await new Promise((r) => setTimeout(r, 600))
    assert.equal(child.exitCode, null)

    const exited = new Promise<number | null>((r) => child.once('exit', (code) => r(code)))
    writeFileSync(stopFile, `${child.pid}\n`)
    const timeout = new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), 5000))
    const result = await Promise.race([exited, timeout])
    if (result === 'timeout') child.kill()
    assert.equal(result, 0)
    assert.equal(readFileSync(marker, 'utf8'), 'flushed')
    assert.equal(existsSync(stopFile), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
