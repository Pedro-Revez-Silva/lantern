import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { request } from 'node:http'
import { createServer } from 'node:net'
import type { IdentityProviderOptions } from '../../src/server/identity-provider-config.ts'

const environment = {
  enabled: 'LANTERN_OIDC',
  issuer: 'LANTERN_OIDC_ISSUER',
  clientId: 'LANTERN_OIDC_CLIENT_ID',
  clientSecret: 'LANTERN_OIDC_CLIENT_SECRET',
  clientAuth: 'LANTERN_OIDC_CLIENT_AUTH',
  redirectUri: 'LANTERN_OIDC_REDIRECT_URI',
  name: 'LANTERN_OIDC_NAME',
  scopes: 'LANTERN_OIDC_SCOPES',
  createGroup: 'LANTERN_OIDC_CREATE_GROUP',
  groupsClaim: 'LANTERN_OIDC_GROUPS_CLAIM',
  sessionHours: 'LANTERN_OIDC_SESSION_HOURS',
} satisfies Record<keyof IdentityProviderOptions, string>

async function loopbackPort() {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Loopback port was unavailable.')
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  )
  return address.port
}

async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return
  const settled = once(child, 'exit')
  const deadline = setTimeout(() => child.kill('SIGKILL'), 5000)
  child.kill('SIGTERM')
  try {
    await settled
  } finally {
    clearTimeout(deadline)
  }
}

export function nativeIdentityProvider(binary: string, directory: string, database: string) {
  let child: ChildProcess | undefined
  let generation = 0
  let started: { version: number; port: Promise<number> } | undefined

  async function start(options?: IdentityProviderOptions) {
    if (child) await stop(child)
    const port = await loopbackPort()
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: directory,
      TMPDIR: directory,
      LANTERN_DB: database,
      LANTERN_DEMO: 'false',
      LANTERN_JELLYFIN_COMPAT: 'off',
      LANTERN_LISTEN: `127.0.0.1:${port}`,
      LANTERN_UPSTREAM: 'http://127.0.0.1:1',
      LANTERN_NATIVE_ROUTES: 'oidc,bootstrap,session,sign-in,profile-selection,household,accounts',
    }
    for (const [key, name] of Object.entries(environment)) {
      const value = options?.[key as keyof IdentityProviderOptions]
      if (value !== undefined) env[name] = String(value)
    }
    const serverProcess = spawn(binary, {
      cwd: directory,
      env,
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    child = serverProcess
    await new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error('Go fixture startup timed out.')), 10000)
      const failed = () => {
        clearTimeout(deadline)
        reject(new Error('Go fixture failed to start.'))
      }
      serverProcess.once('error', failed)
      serverProcess.once('exit', failed)
      let stderr = ''
      const read = (chunk: Buffer) => {
        stderr = (stderr + chunk.toString()).slice(-8192)
        if (!stderr.includes('lanternd listening')) return
        clearTimeout(deadline)
        serverProcess.off('error', failed)
        serverProcess.off('exit', failed)
        serverProcess.stderr?.off('data', read)
        serverProcess.stderr?.resume()
        resolve()
      }
      serverProcess.stderr?.on('data', read)
    })
    return port
  }

  return {
    reopen() {
      generation++
    },
    async close() {
      await started?.port.catch(() => {})
      if (child) await stop(child)
    },
    async send(input: Request, options?: IdentityProviderOptions): Promise<Response> {
      if (!started || started.version !== generation)
        started = { version: generation, port: start(options) }
      const port = await started.port
      const target = new URL(input.url)
      const body = input.body ? Buffer.from(await input.arrayBuffer()) : undefined
      const headers = Object.fromEntries(input.headers)
      headers.host ??= target.host
      if (body) headers['content-length'] = String(body.length)
      return new Promise((resolve, reject) => {
        const outgoing = request(
          {
            hostname: '127.0.0.1',
            port,
            path: target.pathname + target.search,
            method: input.method,
            headers,
            agent: false,
          },
          (incoming) => {
            const responseHeaders = new Headers()
            for (let i = 0; i < incoming.rawHeaders.length; i += 2)
              responseHeaders.append(incoming.rawHeaders[i], incoming.rawHeaders[i + 1])
            const chunks: Buffer[] = []
            incoming.on('data', (chunk: Buffer) => chunks.push(chunk))
            incoming.on('error', reject)
            incoming.on('end', () => {
              const status = incoming.statusCode!
              resolve(
                new Response(chunks.length === 0 ? null : Buffer.concat(chunks), {
                  status,
                  headers: responseHeaders,
                }),
              )
            })
          },
        )
        outgoing.setTimeout(12000, () =>
          outgoing.destroy(new Error('Go fixture request timed out.')),
        )
        outgoing.on('error', reject)
        outgoing.end(body)
      })
    },
  }
}
