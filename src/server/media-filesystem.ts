/** Internal reviewed-effect primitive. No route, automatic action or authority grant. */
import { spawn } from 'node:child_process'
import { constants, fstatSync } from 'node:fs'
import { lstat, realpath } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { z } from 'zod'
import type { LifecycleIdentity } from './media-lifecycle-journal.ts'

const digits = z.string().regex(/^\d{1,20}$/)
const rootSchema = z
  .object({
    path: z
      .string()
      .min(1)
      .refine((s) => isAbsolute(s) && !s.includes('\0') && Buffer.byteLength(s) <= 4095),
    device: digits,
    inode: digits,
  })
  .strict()
const relativeSchema = z
  .string()
  .min(1)
  .refine(
    (s) =>
      !isAbsolute(s) &&
      !s.includes('\\') &&
      !s.includes('\0') &&
      Buffer.byteLength(s) <= 4095 &&
      s.split('/').every((p) => p !== '' && p !== '.' && p !== '..'),
  )
const planSchema = z
  .object({
    sourceRoot: rootSchema,
    destinationRoot: rootSchema,
    sourceRelative: relativeSchema,
    destinationRelative: relativeSchema,
    identity: z
      .object({
        device: digits,
        inode: digits,
        size: digits,
        mtime: z.string().regex(/^-?\d{1,24}$/),
        links: z.number().int().min(1).max(65535),
      })
      .strict(),
  })
  .strict()
export type ReviewedMovePlan = {
  sourceRoot: { path: string; device: string; inode: string }
  destinationRoot: { path: string; device: string; inode: string }
  sourceRelative: string
  destinationRelative: string
  identity: LifecycleIdentity
}
const reasons = [
  'complete',
  'invalid-plan',
  'unsupported',
  'occupied',
  'cross-device-or-mount',
  'io',
  'source-changed',
  'cancelled',
  'sync-failed',
] as const
export type ReviewedMoveResult = {
  outcome: 'moved' | 'refused' | 'uncertain'
  reason: (typeof reasons)[number]
  attempted: boolean
}
const header = { contract: z.literal('lantern.media-move'), version: z.literal(1) }
const readySchema = z.object({ ...header, stage: z.literal('ready') }).strict()
const doneSchema = z
  .object({
    ...header,
    stage: z.literal('done'),
    outcome: z.enum(['moved', 'refused', 'uncertain']),
    reason: z.enum(reasons),
    attempted: z.boolean(),
  })
  .strict()
  .refine((v) =>
    v.outcome === 'moved'
      ? v.attempted && v.reason === 'complete'
      : v.outcome === 'refused'
        ? !v.attempted && v.reason !== 'complete'
        : v.attempted && v.reason !== 'complete',
  )

export class ReviewedMoveError extends Error {
  /** Once permission to move was sent, a lost response must be reconciled. Never retry it. */
  readonly effect: 'not-started' | 'unconfirmed'
  /** Evidence from a verified, closed helper; this never authorizes another move. */
  readonly completedResult?: ReviewedMoveResult
  constructor(effect: ReviewedMoveError['effect'], completedResult?: ReviewedMoveResult) {
    super(
      effect === 'unconfirmed'
        ? 'The file move could not be confirmed. Reconcile its journal before another action.'
        : 'The file move was refused before permission to move was sent.',
    )
    this.name = 'ReviewedMoveError'
    this.effect = effect
    this.completedResult = completedResult
  }
}

/** Caller holds maintenance ownership, durable intent and actor checks through settlement. */
export async function moveReviewedFile(
  input: ReviewedMovePlan,
  options: {
    helper: string
    signal: AbortSignal
    check: () => void
    timeoutMs?: number
    lifetime?: { fd: number; device: string; inode: string }
  },
): Promise<ReviewedMoveResult> {
  let lifetime: typeof options.lifetime
  const freshCheck = () => {
    if (lifetime) {
      const held = fstatSync(lifetime.fd, { bigint: true })
      if (
        !held.isFile() ||
        held.nlink !== 1n ||
        held.size !== 0n ||
        held.mode & 0o077n ||
        String(held.dev) !== lifetime.device ||
        String(held.ino) !== lifetime.inode
      )
        throw new Error('The inherited lifecycle guard changed.')
    }
    const result: unknown = options.check()
    // Awaiting here would create a new authority gap. Accidentally async guards
    // must refuse rather than authorizing the helper from an unresolved promise.
    if (result !== undefined) {
      if (result instanceof Promise) void result.catch(() => {})
      throw new Error('A synchronous authority check is required.')
    }
  }
  let plan: ReviewedMovePlan
  try {
    plan = planSchema.parse(input)
    if (options.lifetime !== undefined)
      lifetime = z
        .object({ fd: z.number().int().min(3), device: digits, inode: digits })
        .strict()
        .parse(options.lifetime)
    if (!isAbsolute(options.helper) || options.helper.includes('\0') || options.signal.aborted)
      throw new Error('Refused')
    freshCheck()
    const info = await lstat(options.helper)
    if (
      !info.isFile() ||
      !(info.mode & constants.S_IXUSR) ||
      (await realpath(options.helper)) !== options.helper ||
      options.signal.aborted
    )
      throw new Error('Refused')
    freshCheck()
  } catch {
    throw new ReviewedMoveError('not-started')
  }
  const timeout = options.timeoutMs ?? 15000
  if (!Number.isInteger(timeout) || timeout < 100 || timeout > 30000)
    throw new ReviewedMoveError('not-started')
  const args = [
    'move-v1',
    plan.sourceRoot.path,
    plan.destinationRoot.path,
    plan.sourceRelative,
    plan.destinationRelative,
    plan.sourceRoot.device,
    plan.sourceRoot.inode,
    plan.destinationRoot.device,
    plan.destinationRoot.inode,
    plan.identity.device,
    plan.identity.inode,
    plan.identity.size,
    plan.identity.mtime,
    String(plan.identity.links),
  ]
  // No shell, inherited credentials, dynamic loader overrides or executable search path.
  const child = spawn(options.helper, args, {
    stdio: ['pipe', 'pipe', 'ignore', ...(lifetime ? [lifetime.fd] : [])],
    env: { LANG: 'C', LC_ALL: 'C' },
  })
  // These two fixed stdio slots are always pipes; only the optional fourth
  // slot varies. Node's variadic overload cannot retain that tuple fact.
  const stdin = child.stdin!,
    stdout = child.stdout!
  return new Promise((resolve, reject) => {
    let sent = false,
      ready = false,
      broken = false,
      bytes = 0,
      pending = ''
    let result: ReviewedMoveResult | undefined
    const stop = () => {
      broken = true
      stdin.destroy()
      child.kill('SIGKILL')
    }
    const timer = setTimeout(stop, timeout)
    timer.unref()
    options.signal.addEventListener('abort', stop, { once: true })
    if (options.signal.aborted) stop()
    child.on('error', stop)
    stdin.on('error', stop)
    stdout.on('error', stop)
    stdout.on('data', (chunk: Buffer) => {
      if (broken) return
      bytes += chunk.length
      if (bytes > 4096) return stop()
      // The protocol is deliberately ASCII, so malformed UTF-8 cannot normalize into it.
      if (chunk.some((b) => b > 127)) return stop()
      pending += chunk.toString('ascii')
      while (pending.includes('\n') && !broken) {
        const end = pending.indexOf('\n'),
          line = pending.slice(0, end)
        pending = pending.slice(end + 1)
        try {
          const value: unknown = JSON.parse(line)
          if (readySchema.safeParse(value).success) {
            if (ready || result) return stop()
            ready = true
            freshCheck()
            if (options.signal.aborted) return stop()
            // Set before writing: a write error does not prove the helper saw no permission.
            sent = true
            stdin.end('go\n')
          } else {
            const done = doneSchema.parse(value)
            if (result || (done.attempted && !sent) || (sent && !ready)) return stop()
            result = { outcome: done.outcome, reason: done.reason, attempted: done.attempted }
          }
        } catch {
          stop()
        }
      }
    })
    // 'close' includes actual stdio closure. Never release a caller's claim on exit alone.
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      options.signal.removeEventListener('abort', stop)
      // A later authority refusal still stops the caller, but does not erase a
      // valid completion report. Missing/broken reports remain unconfirmed.
      const completed = !broken && code === 0 && !signal && !pending ? result : undefined
      try {
        freshCheck()
      } catch {
        broken = true
      }
      if (broken || code !== 0 || signal || pending || !result)
        reject(new ReviewedMoveError(sent ? 'unconfirmed' : 'not-started', completed))
      else resolve(result)
    })
  })
}
