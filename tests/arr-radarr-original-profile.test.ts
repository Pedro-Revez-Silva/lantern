import { test } from 'node:test'
import assert from 'node:assert/strict'
import { arrFixture, profile, TMDB } from './helpers/arr-fixture.ts'
import { seriesSetupFixture, setupFixture } from './helpers/arr-setup-fixture.ts'

const POST_MOVIE = 'POST /api/v3/movie'
const SONARR_REFUSAL =
  /^Only Radarr quality profiles can carry Radarr’s “Original” language\. For Sonarr, original-language audio needs a custom format that requires it\.$/
const BY_PROFILE = { original: { profileLanguage: 'original' } }
const ORIGINAL_LANGUAGE = { id: -2, name: 'Original' }

async function originalProfileFixture(t: Parameters<typeof arrFixture>[0]) {
  const f = await arrFixture(t)
  f.radarr.profiles[0] = profile({ language: ORIGINAL_LANGUAGE, formatItems: [] })
  return f
}

const byProfile = (overrides = {}) => ({ qualityProfileId: 1, audio: BY_PROFILE, ...overrides })

test('a quality profile whose Radarr language is Original guarantees original-language audio without a custom format', async (t) => {
  const f = await originalProfileFixture(t)
  const review = await f.call('manage/arr/routes/review', 'POST', {
    translation: f.translation(byProfile()),
  })
  assert.equal(review.status, 200, review.text)
  assert.equal(review.body.review.qualityProfileName, 'HD-1080p')
  assert.deepEqual(review.body.review.translation.audio, BY_PROFILE)
  const semantics = review.body.review.semantics.join(' ')
  assert.match(
    semantics,
    /Original-language audio is required through quality profile “HD-1080p”, whose language is Radarr’s “Original”: Radarr permanently rejects every release it does not parse as the film’s original language according to its own metadata, and no custom format score can override that rejection\. Lantern also checks the imported file’s audio\./,
  )
  assert.doesNotMatch(semantics, /through custom format/)
  assert.match(semantics, /Portugal Portuguese audio are not sent/)
  assert.match(semantics, /does not allow upgrades/)
  const byFormat = await f.call('manage/arr/routes/review', 'POST', {
    translation: f.translation(),
  })
  assert.equal(byFormat.status, 200, byFormat.text)
  assert.notEqual(byFormat.body.review.digest, review.body.review.digest)
  const confirmed = await f.call('manage/arr/routes/confirm', 'POST', {
    translation: f.translation(byProfile()),
    digest: review.body.review.digest,
    acknowledge: true,
  })
  assert.equal(confirmed.status, 200, confirmed.text)
  assert.equal(confirmed.body.route.stale, false)
  assert.equal(confirmed.body.route.translationDigest, review.body.review.digest)
  assert.deepEqual(f.mutatingCalls(), [])
  f.approve('sintel')
  f.automation()
  await f.drive(6)
  assert.deepEqual(f.mutatingCalls(), [POST_MOVIE])
  assert.deepEqual(f.radarr.posts[0], {
    tmdbId: TMDB.sintel,
    title: 'Sintel',
    year: 2010,
    qualityProfileId: 1,
    rootFolderPath: f.films,
    minimumAvailability: 'released',
    monitored: true,
    tags: [1],
    addOptions: { monitor: 'movieOnly', searchForMovie: true },
  })
  assert.equal(f.submission('sintel')!.state, 'searching')
})

test('only the numeric Radarr language id -2 proves Original: Any, fixed languages, names and absent languages are refused', async (t) => {
  const f = await arrFixture(t)
  const review = () =>
    f.call('manage/arr/routes/review', 'POST', { translation: f.translation(byProfile()) })
  const cases: [string, unknown, RegExp][] = [
    [
      'any',
      { id: -1, name: 'Any' },
      /“HD-1080p” accepts releases in any language, so it cannot guarantee original-language audio\./,
    ],
    [
      'fixed English',
      { id: 1, name: 'English' },
      /“HD-1080p” asks Radarr for one fixed language \(Radarr language 1\), not each film’s own original language, so it cannot guarantee original-language audio\./,
    ],
    [
      'fixed named Original',
      { id: 1, name: 'Original' },
      /asks Radarr for one fixed language \(Radarr language 1\)/,
    ],
    [
      'generic Portuguese',
      { id: 18, name: 'Portuguese' },
      /asks Radarr for one fixed language \(Radarr language 18\)/,
    ],
    [
      'absent',
      null,
      /Radarr did not report a language for quality profile “HD-1080p”, so it cannot guarantee original-language audio\./,
    ],
  ]
  for (const [label, language, refusal] of cases) {
    f.radarr.profiles[0] = profile({ language, formatItems: [] })
    const answer = await review()
    assert.equal(answer.status, 409, label)
    assert.match(answer.body.error, refusal, label)
  }
  f.radarr.profiles[0] = profile({ language: { id: '-2', name: 'Original' }, formatItems: [] })
  const coerced = await review()
  assert.notEqual(coerced.status, 200)
  f.radarr.profiles[0] = profile({ language: ORIGINAL_LANGUAGE, formatItems: [] })
  assert.equal((await review()).status, 200)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM arr_routes')!.n, 0)
  assert.deepEqual(f.mutatingCalls(), [])
})

test('the existing custom-format route and its unchanged configuration keep working beside the profile-language form', async (t) => {
  const f = await arrFixture(t)
  f.radarr.profiles[2] = profile({
    id: 3,
    name: 'Original required',
    minFormatScore: 10,
    language: ORIGINAL_LANGUAGE,
  })
  const byFormat = await f.call('manage/arr/routes/review', 'POST', {
    translation: f.translation(),
  })
  assert.equal(byFormat.status, 200, byFormat.text)
  const semantics = byFormat.body.review.semantics.join(' ')
  assert.match(semantics, /required through custom format “Original audio”/)
  assert.doesNotMatch(semantics, /whose language is Radarr’s “Original”/)
  assert.deepEqual(byFormat.body.review.translation.audio, { original: { customFormatId: 1 } })
  assert.equal((await f.enableRoute()).status, 200)
  const none = await f.call('manage/arr/routes/review', 'POST', {
    translation: f.translation({ qualityProfileId: 1, audio: {} }),
  })
  assert.equal(none.status, 200, none.text)
  assert.match(
    none.body.review.semantics.join(' '),
    /Films that need their original-language audio are not sent to Radarr\./,
  )
  const both = await f.call('manage/arr/routes/review', 'POST', {
    translation: f.translation({
      audio: { original: { customFormatId: 1, profileLanguage: 'original' } },
    }),
  })
  assert.equal(both.status, 400)
  const unknown = await f.call('manage/arr/routes/review', 'POST', {
    translation: f.translation({ audio: { original: { profileLanguage: 'any' } } }),
  })
  assert.equal(unknown.status, 400)
  assert.deepEqual(f.mutatingCalls(), [])
})

test('changing the profile language after confirmation refuses the add with nothing sent, and review then refuses it', async (t) => {
  const f = await originalProfileFixture(t)
  const enabled = await f.enableRoute(byProfile())
  assert.equal(enabled.status, 200, enabled.text)
  f.radarr.profiles[0] = profile({ language: { id: -1, name: 'Any' }, formatItems: [] })
  f.approve('sintel')
  f.automation()
  await f.drive(4)
  assert.equal(f.radarr.posts.length, 0)
  assert.deepEqual(f.mutatingCalls(), [])
  assert.equal(f.submission('sintel'), undefined)
  assert.match(f.job('sintel')!.message, /settings or folders changed/)
  const status = await f.call('manage/arr')
  assert.equal(status.body.routes[0].stale, true)
  const rereview = await f.call('manage/arr/routes/review', 'POST', {
    translation: f.translation(byProfile()),
  })
  assert.equal(rereview.status, 409)
  assert.match(rereview.body.error, /accepts releases in any language/)
  assert.deepEqual(f.mutatingCalls(), [])
})

test('a profile-language route still refuses a per-title original language that differs from the metadata, and still checks the imported audio', async (t) => {
  const f = await originalProfileFixture(t)
  assert.equal((await f.enableRoute(byProfile())).status, 200)
  f.store.run(
    "UPDATE title_metadata SET details=? WHERE title_id='heat'",
    JSON.stringify({ originalLanguage: 'fr' }),
  )
  f.approve('heat')
  f.approve('sintel')
  f.automation()
  await f.drive(6)
  assert.match(f.job('heat')!.message, /not the one in its provider metadata/)
  assert.deepEqual(f.mutatingCalls(), [POST_MOVIE])
  assert.equal(f.radarr.posts[0].tmdbId, TMDB.sintel)
  assert.equal(f.submission('sintel')!.state, 'searching')
  const movie = f.radarr.movies[0]
  const wrong = await f.video('Sintel (2010)/Sintel (2010).mkv', 'fra')
  f.radarr.files.push({ id: 1, movieId: movie.id, path: wrong.path, size: wrong.size })
  await f.drive(3)
  assert.match(f.job('sintel')!.message, /does not show EN audio/)
  assert.equal(f.store.one("SELECT COUNT(*) n FROM files WHERE title_id='sintel'")!.n, 0)
  assert.deepEqual(f.mutatingCalls(), [POST_MOVIE])
})

test('Seerr setup review offers only Original-language profiles for the profile-language form', async (t) => {
  const f = await setupFixture(t)
  f.radarr.profiles[0] = profile({ language: ORIGINAL_LANGUAGE, formatItems: [] })
  assert.equal((await f.refresh()).status, 200)
  const link = await f.link()
  assert.equal(link.status, 200, link.text)
  const answer = await f.review({
    qualityProfileId: 1,
    rootFolderPath: f.films,
    tags: [1],
    audio: BY_PROFILE,
  })
  assert.equal(answer.status, 200, answer.text)
  const review = answer.body.review
  assert.equal(review.state, 'pending')
  assert.deepEqual(review.translation.audio, BY_PROFILE)
  const options = review.options.filter((o: { kind: string }) => o.kind === 'qualityProfile')
  assert.deepEqual(
    options.map((o: { label: string; eligible: boolean }) => [o.label, o.eligible]),
    [
      ['HD-1080p', true],
      ['Any upgrades', false],
      ['Original required', false],
    ],
  )
  assert.match(options[2].reason, /asks Radarr for one fixed language \(Radarr language 1\)/)
  const confirmed = await f.confirm(review)
  assert.equal(confirmed.status, 200, confirmed.text)
  const raw = await f.call('manage/arr/routes/review', 'POST', {
    translation: review.translation,
  })
  assert.equal(raw.status, 200, raw.text)
  assert.equal(confirmed.body.route.translationDigest, raw.body.review.digest)
  assert.notEqual(review.digest, raw.body.review.digest)
  const unlinkedSonarr = await f.review(
    { qualityProfileId: 1, rootFolderPath: f.films, tags: [1], audio: BY_PROFILE },
    0,
    'sonarr',
  )
  assert.equal(unlinkedSonarr.status, 409)
  assert.match(unlinkedSonarr.body.error, SONARR_REFUSAL)
  assert.deepEqual(f.mutatingCalls(), [])
})

test('a linked Sonarr server refuses the profile-language form and stores no review, while its custom-format form still works', async (t) => {
  const f = await seriesSetupFixture(t)
  const choice = (audio: unknown) => ({
    qualityProfileId: 1,
    rootFolderPath: f.sonarrRoot,
    tags: [1],
    audio,
  })
  assert.equal((await f.setup.refresh()).status, 200)
  const linked = await f.setup.link(0, 'sonarr', 'sonarr')
  assert.equal(linked.status, 200, linked.text)
  const reviews = () => f.store.one('SELECT COUNT(*) n FROM arr_setup_reviews')!.n
  const before = reviews()
  const refused = await f.setup.review(choice(BY_PROFILE), 0, 'sonarr')
  assert.equal(refused.status, 409)
  assert.match(refused.body.error, SONARR_REFUSAL)
  assert.equal(reviews(), before)
  const byFormat = { original: { customFormatId: 1 } }
  const formatChoice = await f.setup.review(
    { ...choice(byFormat), qualityProfileId: 3 },
    0,
    'sonarr',
  )
  assert.equal(formatChoice.status, 200, formatChoice.text)
  assert.equal(formatChoice.body.review.state, 'pending')
  assert.deepEqual(formatChoice.body.review.translation.audio, byFormat)
  assert.deepEqual(f.writes(), [])
  assert.deepEqual(f.mutatingCalls(), [])
})
