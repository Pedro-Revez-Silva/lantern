/**
 * Recording retention fixture: the recording-lifecycle fixture (production
 * handleRequest, on-disk SQLite, generated content-addressed archive) plus the
 * retention API. SQL is used only to seed progress, clocks and generated
 * recordings; every policy, proposal, hide and recovery goes through the API.
 */
import type { TestContext } from 'node:test'
import { digest, id } from '../../src/server/store.ts'
import { attachAccount, selectProfile } from '../../src/server/domain.ts'
import { handleRequest } from '../../src/server/http.ts'
import {
  runRecordingRetentionPass,
  setRecordingRetentionTestHooks,
} from '../../src/server/recording-retention.ts'
import { lifecycleFixture } from './recording-lifecycle.ts'

export const RETENTION = 'manage/recording-retention'
export const DAY = 86400000

export async function retentionFixture(t: TestContext) {
  const f = await lifecycleFixture(t)
  // Fresh devices so per-device write limits (20/minute) never shape a test.
  const writers = new Map<string, { raw: string; writes: number }>()
  const device = async (profile: string) => {
    let current = writers.get(profile)
    if (!current || current.writes >= 15) {
      const account = f.store.one('SELECT account_id FROM profiles WHERE id=?', profile)!.account_id
      const raw = id() + id()
      f.store.run(
        'INSERT INTO devices (token,expires_at) VALUES (?,?)',
        digest(raw),
        Date.now() + 86400000,
      )
      attachAccount(f.store, digest(raw), account)
      await selectProfile(f.store, digest(raw), profile)
      current = { raw, writes: 0 }
      writers.set(profile, current)
    }
    current.writes++
    return current.raw
  }
  type Call = { status: number; body: any; text: string; headers: Headers }
  const ret = async (
    path: string,
    method = 'GET',
    body?: unknown,
    profile = f.owner.id,
    extra: { raw?: BodyInit; headers?: Record<string, string> } = {},
  ): Promise<Call> => {
    const token = await device(profile)
    const response = await handleRequest(
      f.store,
      new Request(`http://lantern.local/api/${RETENTION}${path ? `/${path}` : ''}`, {
        method,
        headers: {
          Cookie: `lantern_device=${token}`,
          'X-Lantern-Request': '1',
          'Content-Type': 'application/json',
          Origin: 'http://lantern.local',
          'X-Lantern-Profile': profile,
          ...extra.headers,
        },
        ...(method === 'GET' || method === 'HEAD'
          ? {}
          : { body: extra.raw ?? (body === undefined ? '{}' : JSON.stringify(body)) }),
      }),
    )
    const text = await response.text()
    let parsed: any = null
    try {
      parsed = JSON.parse(text)
    } catch {}
    return { status: response.status, body: parsed, text, headers: response.headers }
  }
  const ok = (call: Call, status = 200) => {
    if (call.status !== status) throw new Error(`${call.status}: ${call.text}`)
    return call.body
  }
  const status = async () => ok(await ret('status'))
  /** Review then confirm a policy through the API with every required acknowledgement. */
  const configure = async (
    policy: {
      basis?: 'completion' | 'age'
      days?: number
      mode?: 'propose' | 'hide'
      owners?: string[]
    } = {},
  ) => {
    const current = await status()
    const review = ok(
      await ret('policy-previews', 'POST', {
        action: 'configure',
        expectedRevision: current.policy.revision,
        basis: policy.basis ?? 'completion',
        days: policy.days ?? 30,
        mode: policy.mode ?? 'propose',
        owners: policy.owners ?? [f.owner.id],
      }),
      201,
    )
    return ok(
      await ret(`policy-previews/${review.id}/confirm`, 'POST', {
        digest: review.digest,
        acknowledge: true,
        ...(review.requires.unwatched ? { unwatched: true } : {}),
        ...(review.requires.automaticHide ? { automaticHide: true } : {}),
      }),
    )
  }
  const disable = async () => {
    const current = await status()
    const review = ok(
      await ret('policy-previews', 'POST', {
        action: 'disable',
        expectedRevision: current.policy.revision,
      }),
      201,
    )
    return ok(
      await ret(`policy-previews/${review.id}/confirm`, 'POST', {
        digest: review.digest,
        acknowledge: true,
      }),
    )
  }
  /** Seed one profile's saved recording progress (SQL; clock setup only). */
  const progress = (
    key: keyof typeof f.ids | string,
    profile: string,
    values: { position?: number; duration?: number; completed?: number; at: number },
  ) => {
    const recording = (f.ids as Record<string, string>)[key] ?? key
    f.store.run(
      `INSERT INTO dvr_progress VALUES (?,?,?,?,?,?) ON CONFLICT(recording_id,profile_id) DO UPDATE
       SET position=excluded.position,duration=excluded.duration,completed=excluded.completed,updated_at=excluded.updated_at`,
      recording,
      profile,
      values.position ?? 8,
      values.duration ?? 8,
      values.completed ?? 1,
      values.at,
    )
  }
  /** A generated, finished recording owned by `profile` that shares existing archive media. */
  const recording = (profile = f.owner.id, title = 'Generated extra') => {
    const recordingId = id(),
      track = id()
    f.store.run(
      `INSERT INTO dvr_recordings(id,profile_id,channel_id,title,starts_at,ends_at,age_rating,source_key,state,master,created_at,updated_at)
       VALUES (?,?,?,?,0,10000,6,'fixture','complete',?,0,0)`,
      recordingId,
      profile,
      f.channel.id,
      title,
      `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=600000,RESOLUTION=320x180\ntrack/${track}\n`,
    )
    f.store.run("INSERT INTO dvr_tracks VALUES(?,?,0,'video','{}')", track, recordingId)
    f.store.run(
      'INSERT INTO dvr_fragments VALUES(?,?,?,?,?,4,0,0,?,?,?,0)',
      id(),
      track,
      'run',
      'source-0',
      f.hashes.shared,
      f.hashes.init,
      null,
      null,
    )
    return recordingId
  }
  const pass = () => runRecordingRetentionPass(f.store)
  const proposals = async () => ok(await ret('proposals')).proposals as any[]
  const proposal = async (proposalId: string, cursor?: string) =>
    ok(await ret(`proposals/${proposalId}${cursor ? `?cursor=${cursor}` : ''}`))
  /** Every proposed recording id across all proposals (pages followed). */
  const proposed = async () => {
    const out: string[] = []
    let cursor: string | null = null
    do {
      const page: any = ok(await ret(`proposals${cursor ? `?cursor=${cursor}` : ''}`))
      for (const p of page.proposals) {
        let itemCursor: string | null = null
        do {
          const detail: any = await proposal(p.id, itemCursor ?? undefined)
          out.push(...detail.items.map((i: any) => i.recordingId))
          itemCursor = detail.nextCursor
        } while (itemCursor)
      }
      cursor = page.nextCursor
    } while (cursor)
    return out
  }
  const review = async (proposalId: string, recordings: string[], profile?: string) => {
    const items = []
    for (const r of recordings)
      items.push({ id: r, revision: (await f.life(`recordings/${r}`)).body.revision })
    return ret('review-previews', 'POST', { proposalId, items }, profile)
  }
  const hideState = (recording: string) =>
    f.store.one(
      'SELECT state,operation_id,revision FROM dvr_recording_media WHERE recording_id=?',
      recording,
    ) ?? { state: 'available', operation_id: null, revision: 0 }
  const operations = () =>
    Number(
      f.store.one("SELECT COUNT(*) n FROM recording_lifecycle_operations WHERE action='hide'")?.n ??
        0,
    )
  const setClock = (at: number | null) =>
    setRecordingRetentionTestHooks(f.store, at === null ? {} : { now: () => at })
  return {
    ...f,
    ret,
    ok,
    retentionStatus: status,
    configure,
    disable,
    progress,
    recording,
    pass,
    proposals,
    proposal,
    proposed,
    review,
    hideState,
    operations,
    setClock,
  }
}
