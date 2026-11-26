#!/usr/bin/env node
// A loopback stand-in for `subtitler requests` (scoped-requests-v1). It follows
// the owner's process contract (strict JSON lines, fd 3 lifetime, permits) and
// keeps its records in a JSON file named by its "config". It never reads media
// bytes beyond hashing the reviewed caption, and it calls no provider or model.
// Behaviour is selected by the config's `mode`.
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, fstatSync, readFileSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

const [, , command, flag, configPath, op] = process.argv
const config = JSON.parse(readFileSync(configPath, 'utf8'))
const load = () =>
  existsSync(config.state) ? JSON.parse(readFileSync(config.state, 'utf8')) : { requests: {} }
let db = load()
const save = () => writeFileSync(config.state, JSON.stringify(db))
let lifetime = null
try {
  const info = fstatSync(3)
  lifetime = info.isFile() ? `${info.dev}:${info.ino}` : null
} catch {}
appendFileSync(
  config.log,
  JSON.stringify({ op, command, flag, lifetime, env: Object.keys(process.env).sort() }) + '\n',
)
const out = (value) => process.stdout.write(JSON.stringify(value) + '\n')
let parsed = null
// Like the real owner: a refusal echoes the request id and digest it read, if any.
const refuse = (refusal) => {
  out({
    protocol: 1,
    op,
    ok: false,
    ...(parsed ? { requestId: parsed.requestId ?? null, digest: parsed.digest ?? null } : {}),
    refusal,
  })
  process.exit(3)
}
const sha = (text) => createHash('sha256').update(text).digest('hex')
const canonical = (path, lang) =>
  path.replace(/\.[^./]+$/, '') +
  `.subtitler.${lang}` +
  (lang.includes('-') ? `.${lang.split('-')[0]}` : '') +
  '.srt'

const lines = createInterface({ input: process.stdin })
const queue = []
let waiter = null
let closed = false
lines.on('line', (line) => (waiter ? (waiter(line), (waiter = null)) : queue.push(line)))
lines.on('close', () => {
  closed = true
  if (waiter) waiter(null)
})
const next = () =>
  queue.length
    ? Promise.resolve(queue.shift())
    : closed
      ? Promise.resolve(null)
      : new Promise((r) => (waiter = r))

const reply = (record, extra = {}) => {
  const value = {
    protocol: 1,
    op,
    ok: true,
    requestId: record.id,
    digest: record.digest,
    state: record.state,
    expiresAt: String(record.expires),
    ...(op === 'preview' ? { review: record.review } : {}),
    ...(record.receipt ? { receipt: record.receipt } : {}),
    ...extra,
  }
  // A broken owner: a crossed, stale or partial identity on this operation's answer.
  const identity = config.identity
  if (identity && identity.op === op) {
    for (const key of ['requestId', 'digest']) if (key in identity) value[key] = identity[key]
    for (const key of identity.drop ?? []) delete value[key]
  }
  return value
}

const first = await next()
if (first === null) refuse('malformed_request')
const request = JSON.parse(first)
parsed = request
appendFileSync(config.log, JSON.stringify({ op, request }) + '\n')
if (request.protocol !== 1 || request.op !== op) refuse('malformed_request')
if (config.mode === 'disabled') refuse('requests_disabled')
if (op === 'capabilities') {
  out({
    protocol: 1,
    op,
    ok: true,
    interface: config.interface ?? 'scoped-requests-v1',
    ownerRevision: config.revision,
    languages: ['en', 'pt-PT'],
    methods: config.methods ?? [
      'existing',
      'providers',
      'local_transcription',
      'paid_transcription',
    ],
    actions: ['generate', 'repair', 'report'],
    reasons: ['out_of_sync', 'wrong_text', 'wrong_language', 'missing'],
    dryRun: false,
    paid: { available: true, requestCeilingMaxMicrousd: '500000', dailyBudgetMicrousd: '1000000' },
    reviewTtlSeconds: 900,
  })
  process.exit(0)
}
if ((op === 'preview' || op === 'run') && !lifetime) refuse('lifetime_required')
if (op === 'preview') {
  if (config.mode === 'refuse-preview') refuse('source_not_owned')
  if (request.ownerRevision !== config.revision) refuse('owner_revision_changed')
  const existing = db.requests[request.requestId]
  const input = sha(JSON.stringify(request))
  if (existing) {
    if (existing.input !== input) refuse('request_id_conflict')
    out(reply(existing, { replayed: true }))
    process.exit(0)
  }
  const target = request.caption
    ? request.caption.path
    : canonical(request.source.path, request.language)
  const record = {
    id: request.requestId,
    input,
    digest: sha(input + 'snapshot'),
    state: 'previewed',
    expires: Date.now() + 900000,
    request,
    review: {
      ownerRevision: request.ownerRevision,
      source: request.source,
      language: request.language,
      target: {
        path: target,
        sha256: request.caption ? request.caption.sha256 : null,
        fingerprint: request.caption ? request.caption.fingerprint : null,
      },
      dependents: config.dependents ?? [],
      effects:
        request.action === 'generate' ? ['publish_new_caption'] : ['reject_reported_caption'],
      methods: request.methods,
      paid: request.paid,
    },
  }
  db.requests[record.id] = record
  save()
  out(reply(record, { replayed: false }))
  process.exit(0)
}
const record = db.requests[request.requestId]
if (!record) refuse('request_unknown')
if (record.digest !== request.digest) refuse('request_id_conflict')
if (op === 'status') {
  if (record.state === 'running' && config.statusAfterCrash) {
    record.state = config.statusAfterCrash
    record.receipt = {
      outcome: 'interrupted_before_publication',
      published: null,
      paidMicrousd: '0',
      observation: {},
      dependents: [],
    }
    save()
  }
  out(reply(record))
  process.exit(0)
}
if (op === 'cancel') {
  if (record.state === 'previewed') {
    record.state = 'cancelled'
    record.receipt = {
      outcome: 'cancelled_before_start',
      published: null,
      paidMicrousd: '0',
      observation: {},
      dependents: [],
    }
    save()
  }
  out(reply(record))
  process.exit(0)
}
// run
if (record.state !== 'previewed') {
  out(reply(record, { replayed: true }))
  process.exit(0)
}
record.state = 'running'
save()
let seq = 0
const permit = async (step) => {
  seq++
  out({ protocol: 1, event: 'permit', step, seq })
  const line = await next()
  if (line !== `{"protocol":1,"permit":${seq}}`) throw new Error('cancelled')
}
const finish = (state, receipt) => {
  db = load()
  db.requests[record.id] = { ...record, state, receipt }
  save()
  out(reply(db.requests[record.id], { replayed: false }))
  process.exit(0)
}
try {
  await permit('read')
  await permit('read')
  if (config.mode === 'crash-after-read') process.exit(1)
  if (config.mode === 'helper-survives') {
    // A helper inherits the lifetime descriptor and outlives this process.
    const helper = spawn('sleep', ['300'], {
      stdio: ['ignore', 'ignore', 'ignore', 3],
      detached: true,
    })
    writeFileSync(config.helper, String(helper.pid))
    helper.unref()
    process.exit(1)
  }
  if (config.mode === 'wait-before-paid')
    while (!existsSync(config.gate)) await new Promise((r) => setTimeout(r, 25))
  if (config.mode === 'paid' || config.mode === 'wait-before-paid') await permit('paid')
  if (config.mode === 'wait-before-publish')
    while (!existsSync(config.gate)) await new Promise((r) => setTimeout(r, 25))
  await permit('publish')
  const target = record.review.target.path
  writeFileSync(
    target,
    `1\n00:00:01,000 --> 00:00:03,000\nGenerated by the fake owner for ${record.request.language}.\n`,
  )
  finish('completed', {
    outcome: 'published',
    published: {
      language: record.request.language,
      sha256: sha(readFileSync(target)),
      evidence: 'sampled',
    },
    paidMicrousd: config.mode === 'paid' || config.mode === 'wait-before-paid' ? '120000' : '0',
    observation: {},
    dependents: [],
    previous: {
      sha256: record.review.target.sha256,
      retained: record.review.target.sha256 !== null,
    },
  })
} catch {
  finish('cancelled', {
    outcome: 'cancelled_before_publication',
    published: null,
    paidMicrousd: '0',
    observation: {},
    dependents: [],
  })
}
