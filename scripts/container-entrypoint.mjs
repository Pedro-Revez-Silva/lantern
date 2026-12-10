import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'

const children = new Set()
const shutdown = new AbortController()
const env = {
  ...process.env,
  LANTERN_INTERNAL_PROXY_SECRET: randomBytes(32).toString('hex'),
}

function stop(signal) {
  if (shutdown.signal.aborted) return
  shutdown.abort()
  for (const child of children) child.kill(signal)
  setTimeout(() => {
    for (const child of children) child.kill('SIGKILL')
  }, 9000).unref()
}

function fail(message) {
  console.error(message)
  process.exitCode = 1
  stop('SIGTERM')
}

function start(name, executable, args) {
  const child = spawn(executable, args, { stdio: 'inherit', env })
  children.add(child)
  child.once('error', (error) => {
    children.delete(child)
    fail(`${name} could not start: ${error.message}`)
  })
  child.once('exit', (code, signal) => {
    children.delete(child)
    if (!shutdown.signal.aborted) fail(`${name} exited unexpectedly (${signal ?? code}).`)
  })
}

async function waitForNode() {
  const deadline = AbortSignal.any([shutdown.signal, AbortSignal.timeout(60_000)])
  while (!deadline.aborted) {
    try {
      const response = await fetch('http://127.0.0.1:4318/api/health', {
        redirect: 'error',
        signal: AbortSignal.any([deadline, AbortSignal.timeout(1000)]),
      })
      const health = await response.json()
      if (response.ok && health.ok === true) return
    } catch {
      deadline.throwIfAborted()
    }
    await sleep(250, undefined, { signal: deadline })
  }
  deadline.throwIfAborted()
}

process.on('SIGTERM', () => stop('SIGTERM'))
process.on('SIGINT', () => stop('SIGINT'))

start('Node', process.execPath, ['scripts/serve.mjs'])
try {
  await waitForNode()
  if (!shutdown.signal.aborted) start('lanternd', '/usr/local/bin/lanternd', [])
} catch {
  if (!shutdown.signal.aborted) fail('Node did not become healthy within 60 seconds.')
}
