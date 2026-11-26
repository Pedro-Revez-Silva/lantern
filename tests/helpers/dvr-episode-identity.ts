// Synthetic fixture for reviewed guide-to-native episode links and
// native-episode rules (docs/dvr-episode-identity.md): two playlist channels
// sharing one guide channel, a guide whose provider episode identifiers
// deliberately disagree with native numbering (guide S1E2 → native S3E7), and
// a tiny native series. No real provider, metadata service or user data.
import type { TestContext } from 'node:test'
import { join } from 'node:path'
import { Store, id, digest } from '../../src/server/store.ts'
import { attachAccount, createAccount, profileDto, selectProfile } from '../../src/server/domain.ts'
import { refreshTv, tvGuide, classifyChannel } from '../../src/server/tv.ts'
import { handleRequest } from '../../src/server/http.ts'
import { settleDvrEpisodeRules } from '../../src/server/dvr-episode-rules.ts'
import { settleDvrRules } from '../../src/server/dvr-rules.ts'
import type { Profile } from '../../src/lib/types.ts'
import { tvFixture, guideXml, listing } from './tv.ts'

export const hour = 3600000
export const six = '<rating system="age"><value>6+</value></rating>'
export const ep42 = '<episode-num system="dd_progid">EP01234567.0042</episode-num>'
export const ep43 = '<episode-num system="dd_progid">EP01234567.0043</episode-num>'
export const ns = (season: number, episode: number) =>
  `<episode-num system="xmltv_ns">${season - 1}.${episode - 1}.</episode-num>`
export const loadProfile = (store: Store, profileId: string): Profile =>
  profileDto(
    store.one(
      'SELECT p.*,a.name account_name,a.age_limit account_age_limit,a.can_request account_can_request,a.can_record account_can_record FROM profiles p JOIN accounts a ON a.id=p.account_id WHERE p.id=?',
      profileId,
    )!,
  )
/** Catalogue, files, personal progress and viewing history: never changed by this feature. */
export const protectedState = (store: Store) =>
  JSON.stringify([
    store.all('SELECT * FROM titles ORDER BY id'),
    store.all('SELECT * FROM episodes ORDER BY id'),
    store.all('SELECT * FROM files ORDER BY id'),
    store.all('SELECT * FROM progress ORDER BY profile_id,title_id'),
    store.all('SELECT * FROM viewing_sessions ORDER BY id'),
    store.all('SELECT * FROM interests ORDER BY rowid'),
    store.all('SELECT * FROM request_events ORDER BY rowid'),
    store.all('SELECT * FROM title_metadata ORDER BY title_id'),
    store.all('SELECT * FROM episode_aliases ORDER BY rowid'),
    store.all('SELECT * FROM dvr_progress ORDER BY rowid'),
  ])
export const streamRequests = (requests: string[]) =>
  requests.filter((path) => /\/(?:master|media)\.m3u8|\/segment\.ts/.test(path)).length

/** Default guide: one identifier on both channels twice (renamed later), a distinct one, and decoys. */
export function defaultGuide(base: number) {
  return (
    listing(base + hour, base + 1.5 * hour, 'One episode', six + ep42 + ns(1, 2)) +
    listing(base + 3 * hour, base + 3.5 * hour, 'One episode (renamed)', six + ep42 + ns(1, 2)) +
    listing(base + 5 * hour, base + 5.5 * hour, 'Another episode', six + ep43 + ns(1, 3)) +
    // Same display numbering as the native target, but no identifier: never a match.
    listing(base + 7 * hour, base + 7.5 * hour, 'Native series', six + ns(3, 7)) +
    // Series-level identifier: never episode identity.
    listing(
      base + 9 * hour,
      base + 9.5 * hour,
      'Show level',
      six + '<episode-num system="dd_progid">SH01234567.0000</episode-num>',
    )
  )
}

export async function identityFixture(
  t: TestContext,
  options: { guide?: (base: number) => string } = {},
) {
  const f = await tvFixture(t, true)
  f.store.options.recordingsRoot = join(f.root, 'archive')
  t.after(async () => {
    await settleDvrEpisodeRules(f.store)
    await settleDvrRules(f.store)
  })
  const base = Math.floor(Date.now() / 1000) * 1000
  f.state.playlist =
    '#EXTM3U\n' +
    `#EXTINF:-1 tvg-id="guide-family",Alpha\n${f.origin}/master.m3u8?a\n` +
    `#EXTINF:-1 tvg-id="guide-family",Beta\n${f.origin}/master.m3u8?b\n`
  f.state.guide = guideXml((options.guide ?? defaultGuide)(base))
  await refreshTv(f.store, true)
  const channels = (await tvGuide(f.store, f.owner)).channels
  for (const c of channels) classifyChannel(f.store, f.owner, c.id, 6)
  const [alpha, beta] = channels
  f.store.run(
    "INSERT INTO titles(id,name,kind,age_rating) VALUES ('native-series','Native series','series',6)",
  )
  f.store.run(
    "INSERT INTO episodes(id,title_id,season,number,name) VALUES ('native-episode','native-series',3,7,'Native target'),('native-other','native-series',3,8,'Native other')",
  )
  const programme = (channelId: string, title: string, start?: number) =>
    f.store.one(
      `SELECT * FROM tv_programmes WHERE channel_id=? AND title=?${start === undefined ? '' : ' AND starts_at=?'} ORDER BY starts_at LIMIT 1`,
      channelId,
      title,
      ...(start === undefined ? [] : [new Date(start).toISOString()]),
    )!
  const api = async (path: string, method = 'GET', body?: unknown, profile?: string) => {
    const response = await handleRequest(f.store, f.request(path, method, body, profile))
    const text = await response.text()
    return { status: response.status, body: text ? JSON.parse(text) : null, text }
  }
  const setGuide = async (xml: string) => {
    f.state.guide = guideXml(xml)
    await refreshTv(f.store, true)
  }
  /** Reviews and confirms one link through the production HTTP handler. */
  const link = async (title: string, episodeId: string | null, slot = 0) => {
    const handle = `${programme(alpha.id, title).id}.${slot}`
    const preview = await api('dvr-episodes/links/previews', 'POST', { handle, episodeId })
    if (preview.status !== 201) throw new Error(`link preview ${preview.status}: ${preview.text}`)
    const receipt = await api(`dvr-episodes/links/previews/${preview.body.id}/confirm`, 'POST', {
      digest: preview.body.digest,
      acknowledge: true,
    })
    if (receipt.status !== 200) throw new Error(`link confirm ${receipt.status}: ${receipt.text}`)
    return { preview: preview.body, receipt: receipt.body }
  }
  const rule = async (draft: Record<string, unknown>, profile?: string) => {
    const preview = await api(
      'dvr-episodes/rules/previews',
      'POST',
      {
        titleId: 'native-series',
        channelIds: [alpha.id, beta.id],
        scope: { kind: 'all' },
        airingPolicy: 'all-airings',
        paddingBeforeSeconds: 0,
        paddingAfterSeconds: 0,
        priority: 50,
        ...draft,
      },
      profile,
    )
    if (preview.status !== 201) return { preview, receipt: null }
    const receipt = await api(
      `dvr-episodes/rules/previews/${preview.body.id}/confirm`,
      'POST',
      { digest: preview.body.digest, acknowledge: true },
      profile,
    )
    return { preview, receipt }
  }
  /** A second household with one recording-permitted profile on its own device. */
  const household = async (username: string) => {
    const account = await createAccount(f.store, username, 'public-household-fixture', username)
    const profileId = f.store.one('SELECT id FROM profiles WHERE account_id=?', account)!.id
    const raw = id() + id(),
      device = digest(raw)
    f.store.run(
      'INSERT INTO devices (token,expires_at) VALUES (?,?)',
      device,
      Date.now() + 30 * 86400000,
    )
    attachAccount(f.store, device, account)
    await selectProfile(f.store, device, profileId)
    const request = (path: string, method = 'GET', body?: unknown) =>
      new Request(`http://lantern.local/api/${path}`, {
        method,
        headers: {
          Cookie: `lantern_device=${raw}`,
          'X-Lantern-Request': '1',
          'Content-Type': 'application/json',
          Origin: 'http://lantern.local',
        },
        ...(['GET', 'HEAD'].includes(method) ? {} : { body: JSON.stringify(body ?? {}) }),
      })
    const call = async (path: string, method = 'GET', body?: unknown) => {
      const response = await handleRequest(f.store, request(path, method, body))
      const text = await response.text()
      return { status: response.status, body: text ? JSON.parse(text) : null, text }
    }
    return { account, profileId, device, call }
  }
  const recordings = () =>
    f.store.all("SELECT * FROM dvr_recordings WHERE state<>'cancelled' ORDER BY starts_at,rowid")
  return {
    ...f,
    base,
    alpha,
    beta,
    programme,
    api,
    setGuide,
    link,
    rule,
    household,
    recordings,
  }
}
export { guideXml, listing }
