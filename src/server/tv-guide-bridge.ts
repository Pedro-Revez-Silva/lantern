import { lstatSync, chmodSync, unlinkSync } from 'node:fs'
import { createServer } from 'node:http'
import { createConnection } from 'node:net'
import { dirname, isAbsolute, normalize } from 'node:path'
import { HttpError, type Store } from './store.ts'
import { enableTvGuideBridge, tvGuideFacts } from './tv.ts'

const started = new WeakSet<Store>()

export function startTvGuideBridge(store: Store, path = process.env.LANTERN_TV_GUIDE_SOCKET) {
  if (
    !path ||
    started.has(store) ||
    !isAbsolute(path) ||
    normalize(path) !== path ||
    Buffer.byteLength(path) > 107
  )
    return

  try {
    const directory = lstatSync(dirname(path))
    if (
      !directory.isDirectory() ||
      directory.uid !== process.geteuid?.() ||
      (directory.mode & 0o7777) !== 0o700
    )
      return
  } catch {
    return
  }

  started.add(store)
  enableTvGuideBridge(store)
  const server = createServer(
    { requestTimeout: 10000, headersTimeout: 5000, maxHeaderSize: 8192 },
    async (request, response) => {
      const url = URL.parse(request.url ?? '/', 'http://lantern')
      const programmes = url?.pathname === '/v1/programmes'
      const device = url?.searchParams.get('device')
      const profile = url?.searchParams.get('profile')
      if (
        request.method !== 'GET' ||
        (url?.pathname !== '/v1' && !programmes) ||
        !device ||
        !profile
      ) {
        response.writeHead(404).end()
        return
      }
      try {
        const facts = await tvGuideFacts(
          store,
          device,
          profile,
          url?.searchParams.get('channel') ?? null,
          programmes,
        )
        response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(facts))
      } catch (error) {
        if (error instanceof HttpError)
          response
            .writeHead(error.status, { 'Content-Type': 'application/json' })
            .end(JSON.stringify({ error: error.message }))
        else response.writeHead(500).end()
      }
    },
  )
  server.on('error', () => {})
  server.on('listening', () => {
    try {
      chmodSync(path, 0o600)
    } catch {
      server.close()
    }
  })
  store.disposers.add(() => {
    server.close()
    server.closeAllConnections()
  })

  try {
    const prior = lstatSync(path)
    if (!prior.isSocket() || prior.uid !== process.geteuid?.()) return
    const probe = createConnection(path)
    probe.setTimeout(1000, () => probe.destroy())
    probe.once('connect', () => probe.destroy())
    probe.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ECONNREFUSED' || store.lifecycle.signal.aborted) return
      try {
        const current = lstatSync(path)
        if (prior.dev !== current.dev || prior.ino !== current.ino) return
        unlinkSync(path)
        server.listen(path)
        server.unref()
      } catch {}
    })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return
    server.listen(path)
    server.unref()
  }
  return server
}
