import { XMLParser, XMLValidator } from 'fast-xml-parser'
import type { Profile, TvProgramme, TvManagement } from '../lib/types.ts'
import { Store, digest, fail, id, type Row } from './store.ts'
import { requireManager } from './domain.ts'
import { liveManager } from './tv-sessions.ts'
import { programmeBinding } from './tv-program-selection.ts'
import {
  guideEvidence,
  guideEpisodeLabel,
  guideEvidenceLimits,
  type GuideEpisodeEvidence,
  type RawGuideEvidence,
} from '../lib/guide-evidence.ts'

/** `evidence` is present only when the guide supplied episode/repeat fields. */
export type GuideEntry = TvProgramme & {
  guideId: string
  evidence?: GuideEpisodeEvidence
  /** Server-only source assertion; inference below must never populate this. */
  declaredEnd?: string
}
export type GuideDocument = { channels: { id: string; name: string }[]; programmes: GuideEntry[] }
export function xmltvTime(value: string): string | null {
  const m =
    /^(\d{8}(?:\d{2}){0,3})(?:\s*([+-]\d{4}|UTC|GMT|BST|CET|CEST|EST|EDT|PST|PDT|JST))?$/.exec(
      value.trim(),
    )
  if (!m) return null
  const d = m[1].padEnd(14, '0'),
    y = +d.slice(0, 4),
    month = +d.slice(4, 6),
    day = +d.slice(6, 8),
    hour = +d.slice(8, 10),
    minute = +d.slice(10, 12),
    second = +d.slice(12, 14)
  if (
    y < 1970 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  )
    return null
  const utc = Date.UTC(y, month - 1, day, hour, minute, second)
  if (new Date(utc).getUTCMonth() !== month - 1 || new Date(utc).getUTCDate() !== day) return null
  const tz = m[2] || 'UTC',
    named: Record<string, number> = {
      UTC: 0,
      GMT: 0,
      BST: 60,
      CET: 60,
      CEST: 120,
      EST: -300,
      EDT: -240,
      PST: -480,
      PDT: -420,
      JST: 540,
    }
  let offset = named[tz]
  if (offset == null) {
    const hours = +tz.slice(1, 3),
      minutes = +tz.slice(3, 5)
    if (hours > 23 || minutes > 59) return null
    offset = (hours * 60 + minutes) * (tz[0] === '-' ? -1 : 1)
  }
  return new Date(utc - offset * 60000).toISOString()
}
const array = (value: any): any[] => (value == null ? [] : Array.isArray(value) ? value : [value])
function xmlText(value: any): string {
  const first = array(value)[0]
  return String(first?.['#text'] ?? first ?? '').replace(
    /&(amp|lt|gt|quot|apos|#\d+|#x[\da-f]+);/gi,
    (all, key: string) => {
      const plain: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
      if (plain[key]) return plain[key]
      const code = key.startsWith('#x') ? parseInt(key.slice(2), 16) : parseInt(key.slice(1), 10)
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all
    },
  )
}
/** An EMPTY element: no attributes, children or text. */
const emptyElement = (value: any) => value === '' || (typeof value === 'string' && !value.trim())
/** Attributes only; previously-shown is EMPTY with optional start/channel. */
const attributesOnly = (value: any) =>
  emptyElement(value) ||
  (!!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).every((k) => k.startsWith('@_')))
/**
 * Episode/repeat fields of one programme. Bad optional values only make the
 * evidence unknown, invalid or conflicting; they never reject the guide.
 */
function rawEvidence(p: any): RawGuideEvidence {
  const numbers = array(p['episode-num'])
  return {
    episodeNumberCount: numbers.length,
    episodeNumbers: numbers.slice(0, guideEvidenceLimits.episodeNumbers).map((n) => ({
      system:
        n && typeof n === 'object' && !Array.isArray(n)
          ? String(n['@_system'] ?? '').slice(0, 100)
          : '',
      // Child elements or a missing text node are not an understood value.
      text:
        n &&
        typeof n === 'object' &&
        (Array.isArray(n) ||
          !('#text' in n) ||
          Object.keys(n).some((k) => k !== '#text' && !k.startsWith('@_')))
          ? '\u0000'
          : xmlText(n),
    })),
    newLabels: array(p.new).map(emptyElement),
    repeatLabels: array(p['previously-shown']).map(attributesOnly),
    premiere: p.premiere !== undefined,
  }
}
export function parseXmltv(contents: string): GuideEntry[] {
  return parseXmltvDocument(contents).programmes
}
export function parseXmltvDocument(contents: string): GuideDocument {
  if (contents.length > 40_000_000 || /<!ENTITY\b/i.test(contents))
    fail(400, 'Use an XMLTV guide smaller than 40 MB without entity declarations.')
  if (XMLValidator.validate(contents) !== true) fail(400, 'The XMLTV guide is not valid XML.')
  const parsed = new XMLParser({
    ignoreAttributes: false,
    parseTagValue: false,
    processEntities: false,
  }).parse(contents)
  if (!parsed.tv) fail(400, 'The guide must contain an XMLTV tv element.')
  const channelNames = new Map<string, string>()
  const checkedId = (value: unknown) => {
    const valueString = xmlText(value)
    if (valueString.length > 512) fail(400, 'An XMLTV channel identifier exceeds 512 characters.')
    return valueString
  }
  for (const channel of array(parsed.tv.channel)) {
    const id = checkedId(channel['@_id'])
    if (!id || channelNames.has(id)) fail(400, 'XMLTV channels need unique, nonempty identifiers.')
    channelNames.set(id, xmlText(channel['display-name']).slice(0, 200) || id)
  }
  const result: GuideEntry[] = []
  const entries = array(parsed.tv.programme)
  if (entries.length > 100000) fail(400, 'This guide exceeds the 100,000-programme limit.')
  for (const p of entries) {
    const start = xmltvTime(String(p['@_start'] ?? '')),
      end = p['@_stop'] ? xmltvTime(String(p['@_stop'])) : null,
      title = xmlText(p.title).slice(0, 300),
      guideId = checkedId(p['@_channel'] ?? '')
    if (!start || !title || !guideId || (p['@_stop'] && !end) || (end && end <= start)) continue
    if (!channelNames.has(guideId)) channelNames.set(guideId, guideId)
    const ratings = array(p.rating).map((r) => ({
      system: String(r?.['@_system'] ?? '').trim(),
      value: xmlText(r?.value).trim(),
    }))
    if (ratings.some((r) => r.system.length > 100 || r.value.length > 100))
      fail(400, 'An XMLTV rating exceeds 100 characters.')
    if (ratings.length > 32) fail(400, 'A programme has too many content ratings.')
    const evidence = guideEvidence(rawEvidence(p))
    result.push({
      ...(evidence ? { evidence } : {}),
      id: digest(`${guideId}:${start}:${title}`).slice(0, 32),
      guideId,
      title,
      description: xmlText(p.desc).slice(0, 3000),
      start,
      end,
      ...(end ? { declaredEnd: end } : {}),
      category: xmlText(p.category).slice(0, 100),
      ratings,
      ageRating: null,
      restricted: false,
    })
  }
  result.sort((a, b) => a.guideId.localeCompare(b.guideId) || a.start.localeCompare(b.start))
  for (let i = 0; i < result.length; i++)
    if (
      !result[i].end &&
      result[i + 1]?.guideId === result[i].guideId &&
      result[i + 1].start > result[i].start
    )
      result[i].end = result[i + 1].start
  if (channelNames.size > 10000) fail(400, 'This guide exceeds the 10,000-channel limit.')
  return { channels: [...channelNames].map(([id, name]) => ({ id, name })), programmes: result }
}

export const guideKey = (store: Store) => digest(store.options.iptvGuide ?? 'no-guide')
/**
 * Trust namespace of guide episode evidence: the configured guide source and
 * the guide channel that supplied it. Stable across ordinary refreshes of the
 * same feed; a different feed or a remapped guide channel is a different
 * namespace. Not derived from guide content and never exposed.
 */
export const guideEvidenceNamespace = (store: Store, guideId: string, channelId?: string) =>
  digest(
    `guide-episode-evidence:${guideKey(store)}:${guideId}${channelId ? programmeBinding(store, channelId) : ''}`,
  ).slice(0, 32)
export const playlistKey = (store: Store) => digest(store.options.iptvPlaylist ?? 'no-playlist')
/**
 * Programme selections (docs/tv-program-selection.md) change what a channel
 * carries, so a selected channel's age classification and guide mapping are
 * bound to its selection. Unselected channels keep the historical keys; a
 * former programme's review never applies to a newly selected one.
 */
export function channelClassificationKey(store: Store, channelId: string) {
  const binding = programmeBinding(store, channelId)
  return binding ? digest(`${playlistKey(store)}${binding}`) : playlistKey(store)
}
function guideMappingKey(store: Store, channelId: string) {
  const binding = programmeBinding(store, channelId)
  return binding ? digest(`${guideKey(store)}${binding}`) : guideKey(store)
}
function guideRevision(store: Store) {
  const selections = store.options.iptvProgramSelections?.trim()
  const signature = digest(
    `${playlistKey(store)}:${guideKey(store)}${selections ? `:${digest(selections)}` : ''}`,
  )
  const prior = store.one("SELECT value FROM settings WHERE key='tv_config_revision'")
  const saved = prior ? JSON.parse(prior.value) : null
  if (saved?.signature === signature) return saved.revision as string
  const revision = id()
  store.run(
    "INSERT INTO settings (key,value) VALUES ('tv_config_revision',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    JSON.stringify({ signature, revision }),
  )
  return revision
}
export function guideCurrent(store: Store) {
  return (
    store.one("SELECT value FROM settings WHERE key='tv_guide_source'")?.value === guideKey(store)
  )
}
export function classificationAge(store: Store, row: Row): number | null {
  return row.sample || row.source_key === channelClassificationKey(store, row.id)
    ? row.age_rating
    : null
}
export function saveGuideDocument(store: Store, document: GuideDocument) {
  const labels = new Map<string, { system: string; value: string; programmes: number }>()
  for (const p of document.programmes)
    for (const r of new Map(
      p.ratings.map((r) => [JSON.stringify([r.system, r.value]), r]),
    ).values()) {
      const key = JSON.stringify([r.system, r.value]),
        prior = labels.get(key)
      if (prior) prior.programmes++
      else labels.set(key, { ...r, programmes: 1 })
    }
  if (labels.size > 5000) fail(400, 'This guide exceeds the 5,000-rating-label limit.')
  store.run('DELETE FROM tv_guide_programmes')
  store.run('DELETE FROM tv_guide_channels')
  store.run('DELETE FROM tv_guide_ratings')
  for (const r of labels.values())
    store.run('INSERT INTO tv_guide_ratings VALUES (?,?,?)', r.system, r.value, r.programmes)
  for (const c of document.channels)
    store.run('INSERT INTO tv_guide_channels VALUES (?,?)', c.id, c.name)
  for (const p of document.programmes) {
    store.run(
      'INSERT INTO tv_guide_programmes VALUES (?,?,?,?,?,?,?,?)',
      p.id,
      p.guideId,
      p.title,
      p.description,
      p.start,
      p.end,
      p.category,
      JSON.stringify(p.ratings),
    )
    if (p.declaredEnd && p.declaredEnd === p.end)
      store.run('INSERT INTO tv_guide_declared_ends VALUES (?,?)', p.id, p.declaredEnd)
    if (p.evidence)
      store.run(
        'INSERT INTO tv_guide_episode_evidence VALUES (?,?,?)',
        p.id,
        p.evidence.newness,
        JSON.stringify(p.evidence),
      )
  }
  store.run(
    "INSERT INTO settings (key,value) VALUES ('tv_guide_source',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    guideKey(store),
  )
}
export function guideState(store: Store, row: Row) {
  const mapping = store.one(
    'SELECT * FROM tv_channel_mapping WHERE channel_id=? AND source_key=?',
    row.id,
    guideMappingKey(store, row.id),
  )
  // A selected programme never inherits the playlist guide ID implicitly: its
  // guide stays unmapped until an administrator saves a mapping for it.
  const review = !row.sample && !mapping && !!programmeBinding(store, row.id)
  const mode: 'auto' | 'manual' | 'none' = mapping?.mode ?? 'auto'
  const guideId =
    review || mode === 'none' ? null : mode === 'manual' ? mapping!.guide_id : row.guide_id
  const current = guideCurrent(store)
  const guide =
    current && guideId
      ? store.one('SELECT * FROM tv_guide_channels WHERE id=?', guideId)
      : undefined
  const status: 'matched' | 'unmapped' | 'disabled' | 'unavailable' | 'demo' = row.sample
    ? 'demo'
    : !store.options.iptvGuide || mode === 'none'
      ? 'disabled'
      : !current
        ? 'unavailable'
        : guide
          ? 'matched'
          : 'unmapped'
  return { mode, guideId, guide, status, review }
}
export function rebuildGuide(store: Store) {
  const rows = store.all('SELECT * FROM tv_channels WHERE present=1 AND sample=0')
  const plans = rows.map((row) => ({ row, state: guideState(store, row) }))
  const total = plans.reduce(
    (n, p) =>
      n +
      (p.state.status === 'matched'
        ? store.one(
            'SELECT COUNT(*) count FROM tv_guide_programmes WHERE guide_id=?',
            p.state.guideId,
          )!.count
        : 0),
    0,
  )
  if (total > 250000) fail(400, 'This guide produces too many channel programme entries.')
  store.run(
    'DELETE FROM tv_programmes WHERE channel_id IN (SELECT id FROM tv_channels WHERE sample=0)',
  )
  for (const { row, state } of plans) {
    if (state.status !== 'matched') continue
    store.run(
      `INSERT INTO tv_programmes (id,channel_id,title,description,starts_at,ends_at,category)
      SELECT ?||'-'||id,?,title,description,starts_at,ends_at,category FROM tv_guide_programmes WHERE guide_id=?`,
      row.id,
      row.id,
      state.guideId,
    )
    store.run(
      `INSERT INTO tv_programme_declared_ends (programme_id,declared_end)
       SELECT ?||'-'||g.id,d.declared_end FROM tv_guide_programmes g
       JOIN tv_guide_declared_ends d ON d.programme_id=g.id AND d.declared_end=g.ends_at
       WHERE g.guide_id=?`,
      row.id,
      state.guideId,
    )
    store.run(
      `INSERT INTO tv_programme_ratings (programme_id,ratings) SELECT ?||'-'||id,ratings FROM tv_guide_programmes WHERE guide_id=?`,
      row.id,
      state.guideId,
    )
    store.run(
      `INSERT INTO tv_programme_episode_evidence (programme_id,namespace,newness,evidence)
      SELECT ?||'-'||e.programme_id,?,e.newness,e.evidence FROM tv_guide_episode_evidence e
      JOIN tv_guide_programmes g ON g.id=e.programme_id WHERE g.guide_id=?`,
      row.id,
      guideEvidenceNamespace(store, state.guideId!, row.id),
      state.guideId,
    )
  }
  refreshRecordingClassifications(store)
}
function builtinAge(system: string, value: string): number | null {
  // Only explicit numeric age systems are automatic. Named classifications such
  // as PG/R stay unknown until the administrator reviews the provider's system.
  if (
    !['age', 'age rating', 'age-rating', 'igac', 'pt', 'pt-pt', 'portugal'].includes(
      system.toLowerCase(),
    )
  )
    return null
  const match = /^(?:M\/)?(\d{1,2})(?:\+)?$/i.exec(value)
  return match && Number(match[1]) <= 21 ? Number(match[1]) : null
}
function ratingAge(
  store: Store,
  ratings: TvProgramme['ratings'],
): { age: number | null; unknown: boolean } {
  const ages = ratings.map(
    (r) =>
      store.one(
        'SELECT age FROM tv_rating_rules WHERE source_key=? AND system=? AND value=?',
        guideKey(store),
        r.system,
        r.value,
      )?.age ?? builtinAge(r.system, r.value),
  )
  return {
    age: ages.length && ages.every((a) => a != null) ? Math.max(...(ages as number[])) : null,
    unknown: ages.some((a) => a == null),
  }
}
export function classifyProgramme(
  store: Store,
  profile: Profile,
  row: Row,
  programme: TvProgramme,
): TvProgramme {
  const rating = ratingAge(store, programme.ratings),
    floor = classificationAge(store, row)
  const age = rating.unknown ? null : rating.age == null ? floor : Math.max(floor ?? 0, rating.age)
  const restricted = profile.ageLimit != null && (age == null || age > profile.ageLimit)
  // Guide episode labels are masked exactly like the title and description.
  const { guideEpisode: _masked, ...visible } = programme
  return restricted
    ? {
        ...visible,
        title: 'Restricted programme',
        description: '',
        category: '',
        ratings: [],
        ageRating: null,
        restricted: true,
      }
    : { ...programme, ageRating: age, restricted: false }
}
export function storedProgramme(row: Row): TvProgramme {
  const label = row.episode_evidence
    ? guideEpisodeLabel(JSON.parse(row.episode_evidence) as GuideEpisodeEvidence)
    : null
  return {
    ...(label ? { guideEpisode: label } : {}),
    id: row.id,
    title: row.title,
    description: row.description,
    start: row.starts_at,
    end: row.ends_at,
    category: row.category,
    ratings: JSON.parse(row.ratings ?? '[]'),
    ageRating: null,
    restricted: false,
  }
}
export function channelProgrammes(store: Store, profile: Profile, row: Row, at: number) {
  if (!['matched', 'demo'].includes(guideState(store, row).status)) return []
  return store
    .all(
      `SELECT p.*,r.ratings,e.evidence episode_evidence FROM tv_programmes p LEFT JOIN tv_programme_ratings r ON r.programme_id=p.id
    LEFT JOIN tv_programme_episode_evidence e ON e.programme_id=p.id
    WHERE p.channel_id=? AND (p.ends_at>? OR p.ends_at IS NULL) AND p.starts_at<? ORDER BY p.starts_at,p.id LIMIT 100`,
      row.id,
      new Date(at).toISOString(),
      new Date(at + 6 * 3600000).toISOString(),
    )
    .map((p) => classifyProgramme(store, profile, row, storedProgramme(p)))
}
export function playbackPolicy(store: Store, profile: Profile, row: Row, at = Date.now()) {
  const state = guideState(store, row),
    floor = classificationAge(store, row)
  let allowed = profile.ageLimit == null || (floor != null && floor <= profile.ageLimit)
  if (profile.ageLimit != null && ['unmapped', 'unavailable'].includes(state.status))
    allowed = false
  const current =
    state.status === 'matched'
      ? store.all(
          `SELECT p.*,r.ratings FROM tv_programmes p LEFT JOIN tv_programme_ratings r ON r.programme_id=p.id
    WHERE p.channel_id=? AND p.starts_at<=? AND (p.ends_at>? OR p.ends_at IS NULL)`,
          row.id,
          new Date(at).toISOString(),
          new Date(at).toISOString(),
        )
      : []
  if (
    profile.ageLimit != null &&
    state.status === 'matched' &&
    (!current.length || current.some((p) => !p.ends_at))
  )
    allowed = false
  if (current.some((p) => classifyProgramme(store, profile, row, storedProgramme(p)).restricted))
    allowed = false
  const boundary =
    store.one(
      `SELECT MIN(time) time FROM (SELECT starts_at time FROM tv_programmes WHERE channel_id=? AND starts_at>? UNION ALL SELECT ends_at time FROM tv_programmes WHERE channel_id=? AND ends_at>?)`,
      row.id,
      new Date(at).toISOString(),
      row.id,
      new Date(at).toISOString(),
    )?.time ?? null
  return { allowed, changeAt: boundary }
}
function audit(
  store: Store,
  profile: Profile,
  kind: string,
  channelId: string | null,
  detail: Record<string, unknown>,
) {
  store.run(
    'INSERT INTO tv_guide_events VALUES (?,?,?,?,?,?)',
    id(),
    profile.id,
    channelId,
    kind,
    JSON.stringify(detail),
    Date.now(),
  )
}
export function setGuideMapping(
  store: Store,
  profile: Profile,
  channelId: string,
  input: {
    mode: 'auto' | 'manual' | 'none'
    guideId?: string
    reason: string
    sourceRevision: string
  },
) {
  requireManager(store, profile, true)
  if (input.sourceRevision !== guideRevision(store))
    fail(409, 'The TV source changed. Reload guide settings before saving.')
  const row =
    store.one('SELECT * FROM tv_channels WHERE id=? AND present=1 AND sample=0', channelId) ??
    fail(404, 'This channel is unavailable.')
  if (
    input.mode === 'manual' &&
    (!guideCurrent(store) ||
      !store.one('SELECT id FROM tv_guide_channels WHERE id=?', input.guideId ?? ''))
  )
    fail(409, 'Choose a channel from the current programme guide.')
  store.transaction(() => {
    store.run(
      'INSERT INTO tv_channel_mapping VALUES (?,?,?,?) ON CONFLICT(channel_id) DO UPDATE SET source_key=excluded.source_key,mode=excluded.mode,guide_id=excluded.guide_id',
      row.id,
      guideMappingKey(store, row.id),
      input.mode,
      input.mode === 'manual' ? input.guideId! : null,
    )
    rebuildGuide(store)
    audit(store, profile, 'guide-mapping', row.id, {
      mode: input.mode,
      guideId: input.mode === 'manual' ? input.guideId : null,
      reason: input.reason,
    })
  })
}
export function setRatingRule(
  store: Store,
  profile: Profile,
  input: {
    system: string
    value: string
    age: number | null
    reason: string
    sourceRevision: string
  },
) {
  requireManager(store, profile, true)
  if (input.sourceRevision !== guideRevision(store))
    fail(409, 'The TV source changed. Reload guide settings before saving.')
  if (!guideCurrent(store)) fail(409, 'Refresh the current programme guide first.')
  store.transaction(() => {
    if (input.age === null)
      store.run(
        'DELETE FROM tv_rating_rules WHERE source_key=? AND system=? AND value=?',
        guideKey(store),
        input.system,
        input.value,
      )
    else {
      if (
        !store.one(
          'SELECT system FROM tv_guide_ratings WHERE system=? AND value=?',
          input.system,
          input.value,
        )
      )
        fail(409, 'Choose a rating present in the current programme guide.')
      store.run(
        'INSERT INTO tv_rating_rules VALUES (?,?,?,?) ON CONFLICT(source_key,system,value) DO UPDATE SET age=excluded.age',
        guideKey(store),
        input.system,
        input.value,
        input.age,
      )
    }
    audit(store, profile, 'rating-rule', null, {
      system: input.system,
      value: input.value,
      age: input.age,
      reason: input.reason,
    })
  })
  refreshRecordingClassifications(store)
}
export function tvManagement(
  store: Store,
  profile: Profile,
  filters: Record<string, string> = {},
): TvManagement {
  requireManager(store, profile, true)
  const all = store.all(
    'SELECT * FROM tv_channels WHERE present=1 AND sample=0 ORDER BY number,name',
  )
  const relevant = all.filter(
    (c) =>
      !filters.q ||
      `${c.name} ${c.guide_id}`.toLocaleLowerCase().includes(filters.q.toLocaleLowerCase()),
  )
  const guides = guideCurrent(store)
    ? store.all(
        'SELECT g.*,(SELECT COUNT(*) FROM tv_guide_programmes p WHERE p.guide_id=g.id) programmes FROM tv_guide_channels g ORDER BY name,id',
      )
    : []
  const filtered = guides.filter(
    (g) =>
      !filters.guideq ||
      `${g.id} ${g.name}`.toLocaleLowerCase().includes(filters.guideq.toLocaleLowerCase()),
  )
  const ratings = guideCurrent(store)
    ? store
        .all(
          `SELECT l.system,l.value,l.programmes,r.age custom_age FROM tv_guide_ratings l LEFT JOIN tv_rating_rules r ON r.source_key=? AND r.system=l.system AND r.value=l.value
    UNION ALL SELECT r.system,r.value,0,r.age FROM tv_rating_rules r WHERE r.source_key=? AND NOT EXISTS (SELECT 1 FROM tv_guide_ratings l WHERE l.system=r.system AND l.value=r.value)`,
          guideKey(store),
          guideKey(store),
        )
        .map((r) => ({
          system: r.system,
          value: r.value,
          programmes: r.programmes,
          custom: r.custom_age != null,
          age: r.custom_age ?? builtinAge(r.system, r.value),
        }))
        .filter(
          (r) =>
            !filters.ratingq ||
            `${r.system} ${r.value}`
              .toLocaleLowerCase()
              .includes(filters.ratingq.toLocaleLowerCase()),
        )
    : []
  const limit = Math.min(500, Math.max(1, Number(filters.limit) || 60))
  return {
    tuners: liveManager(store).stats(),
    sourceRevision: guideRevision(store),
    configured: !!store.options.iptvPlaylist,
    guideConfigured: !!store.options.iptvGuide,
    guideCurrent: guideCurrent(store),
    total: relevant.length,
    channels: relevant.slice(0, limit).map((row) => {
      const state = guideState(store, row)
      return {
        id: row.id,
        name: row.name,
        providerGuideId: row.guide_id,
        mode: state.mode,
        guideId: state.guideId,
        guideName: state.guide?.name ?? null,
        programmes:
          state.status === 'matched'
            ? store.one(
                'SELECT COUNT(*) count FROM tv_guide_programmes WHERE guide_id=?',
                state.guideId,
              )!.count
            : 0,
        ageRating: classificationAge(store, row),
        classificationStale:
          !row.sample && row.source_key !== channelClassificationKey(store, row.id),
        ...(state.review ? { guideReviewRequired: true } : {}),
      }
    }),
    guides: filtered
      .slice(0, 100)
      .map((g) => ({ id: g.id, name: g.name, programmes: g.programmes })),
    guideTotal: filtered.length,
    ratingTotal: ratings.length,
    ratings: ratings
      .sort((a, b) => Number(a.age != null) - Number(b.age != null) || b.programmes - a.programmes)
      .slice(0, 100),
    events: store
      .all('SELECT * FROM tv_guide_events ORDER BY at DESC,rowid DESC LIMIT 30')
      .map((e) => ({ id: e.id, kind: e.kind, detail: JSON.parse(e.detail), at: e.at })),
  }
}

/** Archive classifications may become stricter as guide/channel evidence is corrected. */
export function recordingClassification(store: Store, recording: Row): number | null {
  if (recording.age_rating == null) return null
  const channel = store.one('SELECT * FROM tv_channels WHERE id=?', recording.channel_id)
  if (!channel) return recording.age_rating
  let age = Math.max(recording.age_rating, classificationAge(store, channel) ?? 0)
  if (guideState(store, channel).status !== 'matched') return age
  const bounds = store.one(
    'SELECT MIN(f.starts_at) start,MAX(f.starts_at+f.duration*1000) end FROM dvr_fragments f JOIN dvr_tracks t ON t.id=f.track_id WHERE t.recording_id=? AND f.starts_at IS NOT NULL',
    recording.id,
  )!
  const start =
      bounds.start ??
      (['scheduled', 'recording'].includes(recording.state) ? recording.starts_at : null),
    end = bounds.end ?? recording.ends_at
  if (start == null) return age
  const programmes = store.all(
    'SELECT p.*,r.ratings FROM tv_programmes p LEFT JOIN tv_programme_ratings r ON r.programme_id=p.id WHERE p.channel_id=? AND p.starts_at<? AND (p.ends_at>? OR p.ends_at IS NULL) LIMIT 101',
    channel.id,
    new Date(end).toISOString(),
    new Date(start).toISOString(),
  )
  if (programmes.length > 100) return null
  for (const row of programmes) {
    const value = classifyProgramme(
      store,
      { ageLimit: null } as Profile,
      channel,
      storedProgramme(row),
    ).ageRating
    if (value == null) return null
    age = Math.max(age, value)
  }
  return age
}
export function refreshRecordingClassifications(store: Store, channelId?: string) {
  for (const r of store.all(
    'SELECT * FROM dvr_recordings WHERE age_rating IS NOT NULL' +
      (channelId ? ' AND channel_id=?' : ''),
    ...(channelId ? [channelId] : []),
  )) {
    const age = recordingClassification(store, r)
    if (age == null || age > r.age_rating) {
      store.run(
        'UPDATE dvr_recordings SET age_rating=?,updated_at=? WHERE id=?',
        age,
        Date.now(),
        r.id,
      )
      store.run(
        'INSERT INTO dvr_events VALUES (?,?,?,?,?)',
        id(),
        r.id,
        'classification',
        'A stricter channel or programme classification was applied. Captured media is retained.',
        Date.now(),
      )
    }
  }
}
