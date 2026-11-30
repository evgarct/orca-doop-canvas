// Loaded into the self-hosted Doop server with `node --import` by the Orca plugin.
//
// On Windows a signal sent from another process is a hard kill: the server's own
// SIGTERM handler (which flushes pending frame writes) never runs. Instead the
// plugin writes this process's pid into ORCA_DOOP_STOP_FILE, and this hook
// raises SIGTERM inside the process so the server shuts down the normal way.
import { readFileSync, rmSync } from 'node:fs'

const stopFile = process.env.ORCA_DOOP_STOP_FILE

if (stopFile) {
  const timer = setInterval(() => {
    let target = ''
    try {
      target = readFileSync(stopFile, 'utf8').trim()
    } catch {
      return
    }
    if (target !== String(process.pid)) return
    clearInterval(timer)
    rmSync(stopFile, { force: true })
    // A server without a SIGTERM handler would ignore the event, so exit anyway.
    setTimeout(() => process.exit(0), 3000).unref()
    process.emit('SIGTERM', 'SIGTERM')
  }, 250)
  timer.unref()
}
