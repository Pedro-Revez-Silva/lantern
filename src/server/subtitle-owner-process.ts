/**
 * Local process interface to the subtitle owner (`subtitler requests`,
 * interface scoped-requests-v1). No shell, no client input on the command
 * line: the executable and its configuration are operator-owned; the request
 * is one strict JSON line on stdin; replies/events are strict JSON lines.
 *
 * Lifetime: media operations receive a per-request lock file as fd 3. Lantern
 * takes an exclusive flock on that open file description before spawning; the
 * owner and every helper it starts inherit it. Only a later successful
 * exclusive flock of the same inode proves that no process from the request is
 * still alive (a PID or an expired lease proves nothing).
 */
import { spawn, spawnSync } from 'node:child_process'
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
} from 'node:fs'
import { dirname, isAbsolute } from 'node:path'

export const OWNER_OPERATIONS = ['capabilities', 'preview', 'run', 'status', 'cancel'] as const
export type OwnerOperation = (typeof OWNER_OPERATIONS)[number]
const MAX_LINE = 65536
const MAX_OUTPUT = 1 << 20

export class LifetimeBusy extends Error {}
export class LifetimeUnavailable extends Error {}
export type LifetimeIdentity = { device: string; inode: string }

/**
 * Exclusive flock on one regular, singly-linked lock file. The lock belongs to
 * the open file description: children that inherit `fd` keep it held.
 */
export class LifetimeLock {
  private fd: number | null
  private readonly expected: LifetimeIdentity | undefined
  readonly path: string
  readonly device: string
  readonly inode: string
  constructor(path: string, expected?: LifetimeIdentity) {
    this.path = path
    this.expected = expected
    if (
      expected !== undefined &&
      (!expected || !/^[0-9]{1,24}$/.test(expected.device) || !/^[0-9]{1,24}$/.test(expected.inode))
    )
      throw new LifetimeUnavailable()
    let fd: number
    try {
      // Reopening a recorded lifetime must never create a replacement inode.
      if (expected === undefined) mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      fd = openSync(
        path,
        (expected === undefined ? constants.O_CREAT : 0) |
          constants.O_RDWR |
          constants.O_NOFOLLOW |
          constants.O_NONBLOCK,
        0o600,
      )
    } catch {
      throw new LifetimeUnavailable()
    }
    this.fd = fd
    try {
      const held = this.sameFile()
      this.device = String(held.dev)
      this.inode = String(held.ino)
      const result = spawnSync(
        'flock',
        ['--exclusive', '--nonblock', '--conflict-exit-code', '73', '3'],
        { stdio: ['ignore', 'ignore', 'ignore', fd], timeout: 3000, windowsHide: true },
      )
      if (result.status === 73) throw new LifetimeBusy()
      if (result.error || result.status !== 0) throw new LifetimeUnavailable()
      this.sameFile()
    } catch (error) {
      this.close()
      throw error instanceof LifetimeBusy ? error : new LifetimeUnavailable()
    }
  }
  private sameFile() {
    if (this.fd == null) throw new LifetimeUnavailable()
    const held = fstatSync(this.fd, { bigint: true }),
      named = lstatSync(this.path, { bigint: true })
    if (
      !held.isFile() ||
      !named.isFile() ||
      held.nlink !== 1n ||
      held.dev !== named.dev ||
      held.ino !== named.ino ||
      (this.expected !== undefined &&
        (String(held.dev) !== this.expected.device || String(held.ino) !== this.expected.inode))
    )
      throw new LifetimeUnavailable()
    return held
  }
  /** The descriptor to inherit as the child's fd 3. */
  descriptor() {
    this.sameFile()
    return this.fd!
  }
  close() {
    if (this.fd == null) return
    const fd = this.fd
    this.fd = null
    closeSync(fd)
    // The inode is kept: unlinking a lock could split owners across inodes.
  }
}

/**
 * True when nothing holds the lock now (and it was briefly taken and closed).
 * False when an owner process or one of its helpers still holds it.
 */
export function lifetimeQuiescent(path: string, expected?: LifetimeIdentity) {
  try {
    new LifetimeLock(path, expected).close()
    return true
  } catch (error) {
    if (error instanceof LifetimeBusy || error instanceof LifetimeUnavailable) return false
    throw error
  }
}

export type OwnerProcessOptions = {
  command: string
  config: string
  /** Names of operator environment variables the owner config may expand. */
  environment: string[]
}

export type OwnerCall = {
  op: OwnerOperation
  request: Record<string, unknown>
  /** Required for preview/run: the request's held lifetime lock. */
  lifetime?: LifetimeLock
  /** Synchronous parent decision for each owner permit (run only). */
  permit?: (step: 'read' | 'publish' | 'paid') => boolean
  /** Abort: stop granting permits and close stdin. Never kills a run. */
  signal?: AbortSignal
  /** Hard bound for short operations; the child is killed at expiry. */
  timeoutMs?: number
  /** Called once the request line was written to the owner. */
  sent?: () => void
}

export type OwnerReply = Record<string, unknown>
export type OwnerOutcome = {
  /** The owner's final reply line, or null when none arrived intact. */
  reply: OwnerReply | null
  /** The request line reached the owner's stdin. */
  sent: boolean
  /** A permit was granted for a publish or paid step. */
  effectPermitted: boolean
  code: number | null
}

/** Strict JSON value: only safe integers; anything else refuses. */
function strict(value: unknown, depth = 0): boolean {
  if (depth > 8) return false
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isSafeInteger(value)
  if (Array.isArray(value)) return value.length <= 256 && value.every((v) => strict(v, depth + 1))
  if (typeof value === 'object')
    return (
      Object.keys(value as object).length <= 64 &&
      Object.values(value as object).every((v) => strict(v, depth + 1))
    )
  return false
}

export function validOwnerOptions(options: OwnerProcessOptions) {
  for (const path of [options.command, options.config]) {
    if (!isAbsolute(path) || path.includes('\0')) return false
    try {
      if (realpathSync(path) !== path) return false
      const info = lstatSync(path)
      if (!info.isFile()) return false
      if (path === options.command && !(info.mode & constants.S_IXUSR)) return false
    } catch {
      return false
    }
  }
  return true
}

/**
 * Run one owner operation. Resolves after the owner process has closed (all
 * of its stdio), never earlier. Helpers it started may still hold the
 * lifetime lock; callers prove quiescence with `lifetimeQuiescent`.
 */
export function callOwner(options: OwnerProcessOptions, call: OwnerCall): Promise<OwnerOutcome> {
  if ((call.op === 'preview' || call.op === 'run') !== !!call.lifetime)
    return Promise.reject(new Error('A lifetime lock is required exactly for media operations.'))
  if (!validOwnerOptions(options))
    return Promise.resolve({ reply: null, sent: false, effectPermitted: false, code: null })
  const env: Record<string, string> = { LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' }
  if (process.env.PATH) env.PATH = process.env.PATH
  for (const name of options.environment) {
    const value = process.env[name]
    if (/^[A-Z][A-Z0-9_]{0,63}$/.test(name) && value !== undefined) env[name] = value
  }
  let fd3: number | 'ignore' = 'ignore'
  try {
    if (call.lifetime) fd3 = call.lifetime.descriptor()
  } catch {
    return Promise.resolve({ reply: null, sent: false, effectPermitted: false, code: null })
  }
  return new Promise((resolve) => {
    const child = spawn(options.command, ['requests', '-config', options.config, call.op], {
      stdio: ['pipe', 'pipe', 'ignore', fd3],
      env,
      windowsHide: true,
    })
    const stdin = child.stdin!,
      stdout = child.stdout!
    let sent = false,
      broken = false,
      stdinOpen = true,
      effectPermitted = false,
      bytes = 0,
      pending = Buffer.alloc(0),
      reply: OwnerReply | null = null,
      seq = 0
    const endInput = () => {
      if (!stdinOpen) return
      stdinOpen = false
      stdin.end()
    }
    const corrupt = () => {
      // Malformed or oversized output: stop answering; the owner sees EOF and
      // stops before its next effect. Nothing it said is trusted.
      broken = true
      reply = null
      endInput()
    }
    const abort = () => endInput()
    let timer: NodeJS.Timeout | undefined
    if (call.timeoutMs)
      timer = setTimeout(() => {
        broken = true
        reply = null
        endInput()
        child.kill('SIGKILL')
      }, call.timeoutMs)
    timer?.unref()
    call.signal?.addEventListener('abort', abort, { once: true })
    if (call.signal?.aborted) endInput()
    child.on('error', corrupt)
    stdin.on('error', () => {
      stdinOpen = false
    })
    stdout.on('data', (chunk: Buffer) => {
      if (broken) return
      bytes += chunk.length
      if (bytes > MAX_OUTPUT) return corrupt()
      pending = Buffer.concat([pending, chunk])
      for (;;) {
        const end = pending.indexOf(10)
        if (end < 0) {
          if (pending.length > MAX_LINE) corrupt()
          return
        }
        const line = pending.subarray(0, end).toString('utf8')
        pending = pending.subarray(end + 1)
        let value: unknown
        try {
          value = JSON.parse(line)
        } catch {
          return corrupt()
        }
        if (!value || typeof value !== 'object' || Array.isArray(value) || !strict(value))
          return corrupt()
        const record = value as OwnerReply
        if (record.protocol !== 1) return corrupt()
        if (record.event === 'permit') {
          const step = record.step
          if (
            call.op !== 'run' ||
            reply ||
            Object.keys(record).length !== 4 ||
            record.seq !== seq + 1 ||
            (step !== 'read' && step !== 'publish' && step !== 'paid')
          )
            return corrupt()
          seq++
          let granted = false
          try {
            granted = !call.signal?.aborted && stdinOpen && !!call.permit?.(step)
          } catch {
            granted = false
          }
          if (!granted) {
            endInput()
            continue
          }
          if (step !== 'read') effectPermitted = true
          stdin.write(`{"protocol":1,"permit":${seq}}\n`)
          continue
        }
        if (reply || record.op !== call.op || typeof record.ok !== 'boolean') return corrupt()
        reply = record
        endInput()
      }
    })
    child.once('close', (code) => {
      if (timer) clearTimeout(timer)
      call.signal?.removeEventListener('abort', abort)
      if (pending.length) reply = null
      resolve({ reply: broken ? null : reply, sent, effectPermitted, code })
    })
    stdin.write(JSON.stringify(call.request) + '\n', (error) => {
      if (error) return
      sent = true
      call.sent?.()
    })
    if (call.op !== 'run') endInput()
  })
}
