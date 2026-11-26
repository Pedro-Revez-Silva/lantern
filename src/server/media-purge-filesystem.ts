/**
 * Internal reviewed purge primitive (docs/library-purge.md): one exactly
 * verified private recovery entry, removed by the native helper's `purge-v1`
 * protocol through a fresh private hold. No route, automatic action or
 * authority grant; no shell, path search, inherited environment or Node
 * unlink. The caller holds the library journal flock (inherited as fd 3 so
 * parent death cannot release it), a lifecycle claim and a durable intent.
 * The protocol framing mirrors `moveReviewedFile` (media-filesystem.ts).
 */
import { spawn } from 'node:child_process'
import { constants, fstatSync } from 'node:fs'
import { lstat, realpath } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { z } from 'zod'
import type { LifecycleIdentity } from './media-lifecycle-journal.ts'

const digits = z.string().regex(/^\d{1,20}$/)
const planSchema = z
  .object({
    root: z
      .object({
        path: z
          .string()
          .min(1)
          .refine((s) => isAbsolute(s) && !s.includes('\0') && Buffer.byteLength(s) <= 4095),
        device: digits,
        inode: digits,
      })
      .strict(),
    itemRelative: z.string().regex(/^items\/[a-f0-9]{32}\/[a-f0-9]{32}$/),
    slot: z
      .string()
      .regex(/^(?:main|side-(?:[0-9]|[12][0-9]|3[01])|alias-(?:[0-9]|[12][0-9]|3[01]))$/),
    hold: z.string().regex(/^\.hold-[a-z0-9-]{1,80}$/),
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
export type ReviewedPurgePlan = {
  root: { path: string; device: string; inode: string }
  /** `items/<operation>/<item>` inside private recovery storage. */
  itemRelative: string
  slot: string
  hold: string
  /** Exact current identity, including the CURRENT link count of this inode. */
  identity: LifecycleIdentity
}
export const PURGE_REASONS = [
  'complete',
  'invalid-plan',
  'unsupported',
  'occupied',
  'cross-device-or-mount',
  'io',
  'source-changed',
  'cancelled',
  'sync-failed',
  'unsafe-storage',
  'link-count',
  'hold-retained',
] as const
export type ReviewedPurgeResult = {
  /**
   * purged: the verified name was removed. refused: nothing was attempted.
   * held: the name moved into the private hold but was not removed (what arrived
   * there is preserved). uncertain: an effect may have happened.
   */
  outcome: 'purged' | 'refused' | 'held' | 'uncertain'
  reason: (typeof PURGE_REASONS)[number]
  attempted: boolean
}
const header = { contract: z.literal('lantern.media-purge'), version: z.literal(1) }
const readySchema = z.object({ ...header, stage: z.literal('ready') }).strict()
const doneSchema = z
  .object({
    ...header,
    stage: z.literal('done'),
    outcome: z.enum(['purged', 'refused', 'held', 'uncertain']),
    reason: z.enum(PURGE_REASONS),
    attempted: z.boolean(),
  })
  .strict()
  .refine((v) =>
    v.outcome === 'purged'
      ? v.attempted && v.reason === 'complete'
      : v.outcome === 'refused'
        ? !v.attempted && v.reason !== 'complete'
        : v.attempted && v.reason !== 'complete',
  )

export class ReviewedPurgeError extends Error {
  /** Once permission was sent, a lost response must be reconciled. Never retry it. */
  readonly effect: 'not-started' | 'unconfirmed'
  /** Evidence from a verified, closed helper; this never authorizes another removal. */
  readonly completedResult?: ReviewedPurgeResult
  constructor(effect: ReviewedPurgeError['effect'], completedResult?: ReviewedPurgeResult) {
    super(
      effect === 'unconfirmed'
        ? 'The removal could not be confirmed. Reconcile its journal before another action.'
        : 'The removal was refused before permission was sent.',
    )
    this.name = 'ReviewedPurgeError'
    this.effect = effect
    this.completedResult = completedResult
  }
}

/** Caller holds maintenance ownership, durable intent and actor checks through settlement. */
export async function purgeReviewedEntry(
  input: ReviewedPurgePlan,
  options: {
    helper: string
    signal: AbortSignal
    check: () => void
    timeoutMs?: number
    lifetime: { fd: number; device: string; inode: string }
  },
): Promise<ReviewedPurgeResult> {
  let lifetime: typeof options.lifetime
  const freshCheck = () => {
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
    const result: unknown = options.check()
    if (result !== undefined) {
      if (result instanceof Promise) void result.catch(() => {})
      throw new Error('A synchronous authority check is required.')
    }
  }
  let plan: ReviewedPurgePlan
  try {
    plan = planSchema.parse(input)
    // Unlike moves, a purge is never run without the inherited exclusion.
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
    throw new ReviewedPurgeError('not-started')
  }
  const timeout = options.timeoutMs ?? 15000
  if (!Number.isInteger(timeout) || timeout < 100 || timeout > 30000)
    throw new ReviewedPurgeError('not-started')
  const args = [
    'purge-v1',
    plan.root.path,
    plan.root.device,
    plan.root.inode,
    plan.itemRelative,
    plan.slot,
    plan.hold,
    plan.identity.device,
    plan.identity.inode,
    plan.identity.size,
    plan.identity.mtime,
    String(plan.identity.links),
  ]
  const child = spawn(options.helper, args, {
    stdio: ['pipe', 'pipe', 'ignore', lifetime!.fd],
    env: { LANG: 'C', LC_ALL: 'C' },
  })
  const stdin = child.stdin!,
    stdout = child.stdout!
  return new Promise((resolve, reject) => {
    let sent = false,
      ready = false,
      broken = false,
      bytes = 0,
      pending = ''
    let result: ReviewedPurgeResult | undefined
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
      const completed = !broken && code === 0 && !signal && !pending ? result : undefined
      try {
        freshCheck()
      } catch {
        broken = true
      }
      if (broken || code !== 0 || signal || pending || !result)
        reject(new ReviewedPurgeError(sent ? 'unconfirmed' : 'not-started', completed))
      else resolve(result)
    })
  })
}
