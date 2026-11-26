/**
 * Helpers for reviewed attachment-extension tests. Builds on the attachment
 * fixture (on-disk SQLite, production `handleRequest`, loopback synthetic TMDB).
 */
import { createHash } from 'node:crypto'
import type { Row } from '../../src/server/store.ts'
import { call, confirm, prepare, type AttachmentFixture } from './metadata-attachment.ts'

/** Tables an extension review/confirmation may write (beyond the attachment's own). */
export const EXTENSION_TABLES = [
  'metadata_attachment_generations',
  'metadata_attachment_extension_episodes',
  'metadata_attachment_baselines',
  'metadata_attachment_extension_previews',
]
export const EVIDENCE = 'Checked each new episode synopsis and runtime against the provider.'

/** Deterministic stable provider episode ids for every listed episode that has none. */
export function stamp(f: AttachmentFixture, providerId = 500) {
  const entry = f.provider.catalogue.get(providerId)!
  for (const [season, episodes] of Object.entries(entry.seasons))
    for (const e of episodes as Row[])
      e.id ??= providerId * 10000 + Number(season) * 1000 + e.episode_number
}
/** Adds (or replaces) one provider episode and keeps the season summary consistent. */
export function addProvider(
  f: AttachmentFixture,
  season: number,
  episode: number,
  name: string,
  id?: number,
) {
  const entry = f.provider.catalogue.get(500)!
  const list = (entry.seasons[season] ??= [])
  const at = list.findIndex((e) => e.episode_number === episode)
  const value = { episode_number: episode, name, ...(id ? { id } : {}) }
  if (at >= 0) list[at] = value
  else list.push(value)
  list.sort((a, b) => a.episode_number - b.episode_number)
  entry.details.seasons = Object.entries(entry.seasons).map(([n, episodes]) => ({
    season_number: Number(n),
    name: Number(n) === 0 ? 'Specials' : `Provider season ${n}`,
    episode_count: episodes.length,
  }))
}
/** A native episode that appeared later (e.g. a newly acquired file), local numbering. */
export function addNative(f: AttachmentFixture, season: number, number: number, name: string) {
  const id = `native-${season}-${number}-${Math.random().toString(36).slice(2, 8)}`
  f.store.run(
    'INSERT INTO episodes(id,title_id,season,number,name) VALUES(?,?,?,?,?)',
    id,
    f.titleId,
    season,
    number,
    name,
  )
  return id
}
/** A different language bypasses the shared provider cache, so changed facts are read. */
export function bust(f: AttachmentFixture) {
  f.store.options.metadataLanguage = `x-${Math.random().toString(36).slice(2, 8)}`
}
export async function attach(f: AttachmentFixture) {
  const { preview } = await prepare(f)
  const receipt = await confirm(f, preview.body)
  if (receipt.status !== 200) throw new Error(receipt.text)
  return { preview: preview.body as Row, receipt: receipt.body as Row }
}
export const context = (f: AttachmentFixture) => call(f, `metadata-attachment/titles/${f.titleId}`)
export const facts = (f: AttachmentFixture) =>
  call(f, `metadata-attachment/titles/${f.titleId}/extensions/provider`)

type Decision = { season: number; episode: number; episodeId?: string }
/** Loads context and facts, then previews explicit decisions (ids taken from the facts). */
export async function review(f: AttachmentFixture, decisions: Decision[], overrides: Row = {}) {
  const ctx = await context(f)
  const loaded = await facts(f)
  if (loaded.status !== 200) return { ctx, facts: loaded, preview: loaded }
  const idOf = (d: Decision) =>
    (loaded.body.candidates as Row[]).find((c) => c.season === d.season && c.episode === d.episode)
      ?.providerEpisodeId ?? 999999
  const body = {
    providerDigest: loaded.body.providerDigest,
    nativeRevision: ctx.body.nativeRevision,
    revision: ctx.body.attachment.effective.revision,
    baselineChecked: loaded.body.baselineRequired,
    links: decisions
      .filter((d) => d.episodeId)
      .map((d) => ({
        season: d.season,
        episode: d.episode,
        providerEpisodeId: idOf(d),
        episodeId: d.episodeId,
      })),
    unlinked: decisions
      .filter((d) => !d.episodeId)
      .map((d) => ({ season: d.season, episode: d.episode, providerEpisodeId: idOf(d) })),
    evidence: EVIDENCE,
    ...overrides,
  }
  const preview = await call(
    f,
    `metadata-attachment/titles/${f.titleId}/extensions/previews`,
    'POST',
    body,
  )
  return { ctx, facts: loaded, preview, body }
}
export const confirmExtension = (f: AttachmentFixture, preview: Row) =>
  call(
    f,
    `metadata-attachment/titles/${f.titleId}/extensions/previews/${preview.id}/confirm`,
    'POST',
    {
      digest: preview.digest,
      acknowledge: true,
    },
  )

/** Byte-level hash of the original attachment tables, which must never change. */
export function originalRows(f: AttachmentFixture) {
  const hash = createHash('sha256')
  for (const table of [
    'metadata_attachments',
    'metadata_attachment_episodes',
    'metadata_attachment_changes',
    'title_metadata',
  ])
    hash.update(JSON.stringify(f.store.all(`SELECT * FROM ${table} ORDER BY rowid`)))
  return hash.digest('hex')
}
export const episodeNames = (f: AttachmentFixture) =>
  Object.fromEntries(
    f.store
      .all('SELECT id,name FROM episodes WHERE title_id=?', f.titleId)
      .map((e) => [e.id as string, e.name as string]),
  )
export const titleFacts = (f: AttachmentFixture) =>
  JSON.stringify(
    f.store.one(
      'SELECT name,year,age_rating,duration,overview,genres,poster,backdrop,external_ids FROM titles WHERE id=?',
      f.titleId,
    ),
  )
