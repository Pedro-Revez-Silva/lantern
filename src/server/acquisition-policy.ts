import type { AcquisitionPolicy, ReleaseCandidate } from '../lib/types.ts'
import { Store, digest, fail, type Row, type StoreOptions } from './store.ts'
import { matchingSignature, SERIES_WARNING } from './series-matching.ts'

export const normalName = (value: string) =>
  value
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
function tableExists(store: Store, name: string) {
  return !!store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name)
}
function ageLimitedActiveRequest(store: Store, titleId: string) {
  if (!tableExists(store, 'interests') || !tableExists(store, 'request_decisions')) return false
  return !!store.one(
    `SELECT 1 FROM interests i JOIN profiles p ON p.id=i.profile_id
     JOIN accounts a ON a.id=p.account_id
     LEFT JOIN request_decisions d ON d.interest_id=i.id
     WHERE i.title_id=? AND i.withdrawn=0 AND COALESCE(d.state,'approved')<>'declined'
     AND (p.age_limit IS NOT NULL OR a.age_limit IS NOT NULL) LIMIT 1`,
    titleId,
  )
}
export function acquisitionPolicy(store: Store, title: Row): AcquisitionPolicy {
  const override = store.one('SELECT * FROM acquisition_policies WHERE title_id=?', title.id)
  const metadata = store.one('SELECT details FROM title_metadata WHERE title_id=?', title.id)
  const details = metadata ? JSON.parse(metadata.details) : {}
  const genres: string[] = JSON.parse(title.genres)
  const names = [title.name, details.originalName || ''].map(normalName)
  const reasons: string[] = []
  const configuredException = (store.options.ptPtTitleExceptions ?? [])
    .map(normalName)
    .some((name) => name !== '' && names.includes(name))
  const familyGenre = genres.some((g) => ['family', 'animation'].includes(g.toLowerCase()))
  const family =
    title.kind === 'movie' &&
    (configuredException ||
      (title.age_rating != null && title.age_rating < 12) ||
      (title.age_rating == null && familyGenre))
  const unratedSeriesFamily = title.kind === 'series' && title.age_rating == null && familyGenre
  const restricted =
    !family && title.age_rating == null ? ageLimitedActiveRequest(store, title.id) : false
  let audio: AcquisitionPolicy['audio'] = family
    ? 'pt-PT'
    : title.age_rating == null
      ? restricted || unratedSeriesFamily
        ? 'blocked'
        : 'original'
      : 'original'
  if (family)
    reasons.push(
      configuredException
        ? 'A configured PT-PT title exception applies.'
        : title.age_rating == null
          ? 'Missing certification: family/animation metadata uses the PT-PT fallback.'
          : 'Films below age 12 require Portugal Portuguese audio.',
    )
  else if (title.age_rating == null)
    reasons.push(
      restricted || unratedSeriesFamily
        ? 'Classify this title before acquisition; an unknown rating is not an older-audience classification.'
        : 'Unrated non-family title defaults to original audio.',
    )
  if (override?.audio_mode === 'pt-PT') {
    audio = 'pt-PT'
    reasons.push('An explicit PT-PT policy is recorded for this title.')
  }
  const originalLanguage: string = override?.original_language || details.originalLanguage || ''
  if (audio === 'original' && !originalLanguage) {
    audio = 'blocked'
    reasons.push('Record the original audio language before selecting a release.')
  }
  if (audio === 'pt-PT')
    reasons.push(
      'Only the configured PT-PT Prowlarr indexer, with explicit PT-PT release evidence.',
    )
  if (audio === 'original')
    reasons.push(`Original audio required: ${originalLanguage.toUpperCase()}.`)
  const policy = {
    mode: (override?.audio_mode ?? 'auto') as 'auto' | 'pt-PT',
    audio,
    originalLanguage,
    minHeight: override?.min_height ?? 0,
    maxHeight: override?.max_height ?? null,
    reasons,
    note: override?.note ?? '',
    ...(title.kind === 'series' ? { matchingSignature: matchingSignature(store, title.id) } : {}),
  }
  const signed =
    audio === 'pt-PT' ? { ...policy, ptPtIndexer: ptPtIndexerBinding(store.options) } : policy
  return { ...policy, signature: digest(JSON.stringify(signed)) }
}
export function updateAcquisitionPolicy(
  store: Store,
  title: Row,
  input: {
    audioMode: 'auto' | 'pt-PT'
    originalLanguage: string
    minHeight: number
    maxHeight: number | null
    note: string
  },
) {
  if (input.maxHeight != null && input.maxHeight < input.minHeight)
    fail(400, 'Maximum resolution must not be below the minimum.')
  store.run(
    `INSERT INTO acquisition_policies (title_id,audio_mode,original_language,min_height,max_height,note) VALUES (?,?,?,?,?,?)
    ON CONFLICT(title_id) DO UPDATE SET audio_mode=excluded.audio_mode,original_language=excluded.original_language,min_height=excluded.min_height,max_height=excluded.max_height,note=excluded.note`,
    title.id,
    input.audioMode,
    input.originalLanguage,
    input.minHeight,
    input.maxHeight,
    input.note,
  )
  return acquisitionPolicy(store, title)
}
export const ptPtEvidence = (name: string) =>
  /(?:\bpt[ ._-]?pt\b|portugu[eê]s[ ._-]*(?:de[ ._-]*)?portugal|portuguese[ ._-]*portugal|portugal[ ._-]*portuguese)/i.test(
    name,
  )
const languageWords: Record<string, string[]> = {
  en: ['english', 'eng'],
  pt: ['portuguese', 'portugues', 'por'],
  es: ['spanish', 'spa', 'espanol'],
  fr: ['french', 'fra', 'fre'],
  de: ['german', 'deu', 'ger'],
  ja: ['japanese', 'jpn'],
  ko: ['korean', 'kor'],
  zh: ['chinese', 'zho', 'chi'],
  it: ['italian', 'ita'],
  ru: ['russian', 'rus'],
}
export function audioLanguageMatches(tags: string[], language: string) {
  return tags.some(
    (t) =>
      t.toLowerCase() === language.toLowerCase() ||
      (languageWords[language] ?? []).includes(t.toLowerCase()),
  )
}
type PtPtIndexerSettings = Pick<StoreOptions, 'ptPtIndexerId' | 'ptPtIndexerName'>
export const ptPtIndexerBinding = ({ ptPtIndexerId, ptPtIndexerName }: PtPtIndexerSettings) => [
  ptPtIndexerId || null,
  ...(ptPtIndexerName?.trim() ? [normalName(ptPtIndexerName)] : []),
]
function matchesPtPtIndexer(
  { ptPtIndexerId, ptPtIndexerName }: PtPtIndexerSettings,
  release: Row,
  indexer: Row | undefined,
) {
  if (!ptPtIndexerId || release.indexerId !== ptPtIndexerId || indexer?.id !== ptPtIndexerId)
    return false
  if (!ptPtIndexerName?.trim()) return true
  const expected = normalName(ptPtIndexerName)
  return expected !== '' && normalName(indexer.definitionName || indexer.name || '') === expected
}
export function assessRelease(
  title: Row,
  policy: AcquisitionPolicy,
  release: Row,
  indexer: Row | undefined,
  ptPtIndexer: PtPtIndexerSettings,
): Omit<ReleaseCandidate, 'id'> {
  const rejected: string[] = [],
    warnings: string[] = [],
    evidence: string[] = []
  const name = typeof release.title === 'string' ? release.title.slice(0, 500) : ''
  const height = /\b(2160|1080|720|576|480)[pi]\b/i.exec(name)
  const resolution = height ? Number(height[1]) : null
  if (!name) rejected.push('Release title is missing.')
  if (!indexer?.enable || !['torrent', 1].includes(indexer?.protocol))
    rejected.push('An enabled Prowlarr torrent indexer is required.')
  if (!['torrent', 1].includes(release.protocol))
    rejected.push('This downloader supports torrent releases.')
  if (policy.audio === 'blocked') rejected.push(...policy.reasons)
  if (/\b(?:hdcam|camrip|telesync|hdts|cam|ts)\b/i.test(name))
    rejected.push('Camera/telesync recordings are excluded.')
  if (policy.minHeight > 0 && (resolution == null || resolution < policy.minHeight))
    rejected.push(`At least ${policy.minHeight}p is required.`)
  if (policy.maxHeight != null && (resolution == null || resolution > policy.maxHeight))
    rejected.push(`The ${policy.maxHeight}p cap requires an explicit matching resolution.`)
  let external: Row = {}
  try {
    external = JSON.parse(title.external_ids)
  } catch {}
  const idsMatch = !!external.tmdb && Number(release.tmdbId) === Number(external.tmdb)
  const titleNames = [title.name, title.original_name || ''].filter(Boolean).map(normalName)
  // Compare the complete name before a bounded year token, including titles such as “1917 (2019)”.
  const namesMatch = [...name.matchAll(/(?:^|[\s._(\[-])((?:19|20)\d{2})(?=$|[\s._)\]-])/g)].some(
    (match) =>
      Number(match[1]) === title.year &&
      titleNames.includes(normalName(name.slice(0, match.index))),
  )
  if (!idsMatch && !(title.year > 0 && namesMatch))
    rejected.push('Provider identity or exact title/year evidence is missing.')
  if (
    external.tmdb &&
    Number(release.tmdbId) > 0 &&
    Number(release.tmdbId) !== Number(external.tmdb)
  )
    rejected.push('This release has a different TMDB identity.')
  if (idsMatch) evidence.push('TMDB identity matches.')
  else if (namesMatch) evidence.push('Exact title and year match.')
  // A film title containing “English” or “PT-PT” is identity text, not audio evidence.
  let labelText = ''
  for (let end = 1; end <= name.length; end++) {
    if (titleNames.includes(normalName(name.slice(0, end)))) {
      labelText = name.slice(end)
      break
    }
  }
  if (policy.audio === 'pt-PT') {
    if (!matchesPtPtIndexer(ptPtIndexer, release, indexer))
      rejected.push('The configured PT-PT Prowlarr indexer is required.')
    if (!ptPtEvidence(labelText))
      rejected.push(
        'Explicit PT-PT evidence is required; generic Portuguese/pt-BR does not qualify.',
      )
    else evidence.push('Explicit PT-PT release label.')
  } else if (policy.audio === 'original') {
    const tokens = labelText.toLowerCase().split(/[^a-z0-9]+/)
    if (
      tokens.some((t) =>
        [policy.originalLanguage, ...(languageWords[policy.originalLanguage] ?? [])].includes(t),
      )
    )
      evidence.push(`Original-language release label: ${policy.originalLanguage.toUpperCase()}.`)
    else
      warnings.push(
        'Original audio is not explicit in the release name. Record release-page evidence before dispatch.',
      )
  }
  if (title.kind === 'series') warnings.push(SERIES_WARNING)
  return {
    name,
    indexer: String(indexer?.name || release.indexer || 'Unknown indexer').slice(0, 100),
    size: Number.isSafeInteger(release.size) && release.size >= 0 ? release.size : 0,
    seeders: Number.isInteger(release.seeders) ? Math.max(0, release.seeders) : null,
    height: resolution,
    rejected,
    warnings,
    evidence,
  }
}
