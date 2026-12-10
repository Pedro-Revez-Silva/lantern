import { serve } from '@hono/node-server'
import { createHash, timingSafeEqual } from 'node:crypto'
import { createReadStream, existsSync, statSync } from 'node:fs'
import { resolve, relative, isAbsolute, extname } from 'node:path'
import { Readable } from 'node:stream'
import { pathToFileURL } from 'node:url'

if (existsSync('.env')) process.loadEnvFile('.env')

const nativeRoutes = (process.env.LANTERN_NATIVE_ROUTES ?? '').split(',').map((name) => name.trim())
if (nativeRoutes.includes('standalone'))
  throw new Error('LANTERN_NATIVE_ROUTES=standalone requires Node to be stopped.')
const entry = existsSync('dist/server/server.js') ? 'dist/server/server.js' : 'dist/server/index.js'
const handler = (await import(pathToFileURL(resolve(entry)).href)).default
// Initialize SQLite and restart durable work without waiting for a browser visit.
const startup = await handler.fetch(new Request('http://localhost/api/health'))
if (!startup.ok) throw new Error('Lantern could not initialize its native services.')
if (nativeRoutes.includes('jellyfin'))
  await handler.fetch(new Request('http://localhost/jellyfin/System/Ping'))
const publicRoot = resolve('dist/client')
const digest = (value) => createHash('sha256').update(value).digest()
const internalProxySecret = process.env.LANTERN_INTERNAL_PROXY_SECRET
const internalProxyDigest = internalProxySecret ? digest(internalProxySecret) : undefined
delete process.env.LANTERN_INTERNAL_PROXY_SECRET
const fromInternalProxy = (request, peer) =>
  internalProxyDigest !== undefined &&
  (peer === '::1' || peer?.startsWith('127.') || peer?.startsWith('::ffff:127.')) &&
  timingSafeEqual(
    digest(request.headers.get('X-Lantern-Internal-Proxy-Secret') ?? ''),
    internalProxyDigest,
  )
const countedRateFamilies = new Set([
  'account-setup',
  'history-export',
  'notification-delivery',
  'manage',
  'login',
  'registration',
  'playback',
  'jellyfin-playback',
  'playback-capabilities',
  'playback-ownership',
  'recording-viewer',
  'programme-search',
])
const mime = {
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json',
}
const jellyfinLibraryRequest = (request, url) => {
  if (!/^\/Library\/[^/]/.test(url.pathname)) return request
  const target = new URL(url)
  target.pathname = `/jellyfin${url.pathname}`
  return new Request(target, {
    method: request.method,
    headers: request.headers,
    body: request.body,
    duplex: 'half',
    signal: request.signal,
  })
}
const server = serve(
  {
    hostname: process.env.HOST || '127.0.0.1',
    port: Number(process.env.PORT || 4317),
    fetch: async (request, { incoming }) => {
      const url = new URL(request.url)
      let path
      try {
        path = resolve(publicRoot, `.${decodeURIComponent(url.pathname)}`)
      } catch {
        return new Response('Invalid URL', { status: 400 })
      }
      const rel = relative(publicRoot, path)
      if (
        !rel.startsWith('..') &&
        !isAbsolute(rel) &&
        existsSync(path) &&
        statSync(path).isFile() &&
        ['GET', 'HEAD'].includes(request.method)
      ) {
        const info = statSync(path)
        return new Response(
          request.method === 'HEAD' ? null : Readable.toWeb(createReadStream(path)),
          {
            headers: {
              'Content-Type': mime[extname(path)] || 'application/octet-stream',
              'Content-Length': String(info.size),
              'Cache-Control': url.pathname.startsWith('/assets/')
                ? 'public,max-age=31536000,immutable'
                : 'public,max-age=3600',
              'X-Content-Type-Options': 'nosniff',
            },
          },
        )
      }
      const marker = fromInternalProxy(request, incoming.socket.remoteAddress)
        ? request.headers.get('X-Lantern-Counted-Rate-Limit')
        : null
      const countedRateFamily = countedRateFamilies.has(marker) ? marker : undefined
      return handler.fetch(jellyfinLibraryRequest(request, url), { context: { countedRateFamily } })
    },
  },
  (info) => console.log(`Lantern is running at http://127.0.0.1:${info.port}`),
)

let stopping = false
async function shutdown(code) {
  if (stopping) return
  stopping = true
  const deadline = setTimeout(() => process.exit(code), 5000)
  deadline.unref()
  try {
    const store = await globalThis.__lanternStore
    store?.close()
  } catch {}
  server.closeAllConnections()
  server.close(() => process.exit(code))
}
process.once('SIGINT', () => shutdown(130))
process.once('SIGTERM', () => shutdown(143))
