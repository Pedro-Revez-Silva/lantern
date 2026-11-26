/**
 * Records real provider catch-up replies from the production handler for the
 * Android JVM contract tests (app/src/test/resources/contract/catchup-*.json):
 * an unrestricted and a content-limited page, a verified lease, its renewal,
 * a provider-aligned lease and refusals. File-backed SQLite and a loopback
 * synthetic provider; nothing real is contacted.
 *
 *   cd <task scratch> && node --experimental-strip-types <repo>/clients/android/fixtures/catchup-samples.mts <out-dir>
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

const repo = resolve(import.meta.dirname, '..', '..', '..')
const { catchupFixture } = await import(join(repo, 'tests/helpers/provider-catchup.ts'))
const { selectProfile } = await import(join(repo, 'src/server/domain.ts'))

const out = resolve(process.argv[2] ?? 'catchup-samples')
await mkdir(out, { recursive: true })
const cleanups: (() => unknown)[] = []
const t = { after: (fn: () => unknown) => cleanups.push(fn) }
const written: string[] = []
const save = async (name: string, value: unknown) => {
  await writeFile(join(out, `catchup-${name}.json`), JSON.stringify(value, null, 1) + '\n')
  written.push(name)
}
try {
  const f = await catchupFixture(t)
  f.archive('Family past', [2, 3, 4, 5])
  f.archive('Misaligned past', [6, 7], { pdt: null })
  await f.enable(1)
  const owner = await f.json(`tv/catchup/${f.channel}?limit=4`)
  await save('page-owner', owner.body)
  const all = (await f.json(`tv/catchup/${f.channel}`)).body
  const family = all.programmes.find((p: { title: string }) => p.title === 'Family past')
  const lease = await f.json('tv/catchup/playback', 'POST', {
    channelId: f.channel,
    programmeId: family.id,
  })
  await save('lease', lease.body)
  await save('lease-request', { channelId: f.channel, programme: family, profileId: f.owner.id })
  await save('renewal', (await f.json(`tv/catchup/session/${lease.body.id}`, 'POST', {})).body)
  await f.api(`tv/catchup/session/${lease.body.id}`, 'DELETE')
  await save('after-close', {
    status: (await f.json(`tv/catchup/session/${lease.body.id}`, 'POST', {})).status,
  })
  const misaligned = all.programmes.find((p: { title: string }) => p.title === 'Misaligned past')
  const provider = await f.json('tv/catchup/playback', 'POST', {
    channelId: f.channel,
    programmeId: misaligned.id,
  })
  await save('lease-provider', provider.body)
  await save('lease-provider-request', {
    channelId: f.channel,
    programme: misaligned,
    profileId: f.owner.id,
  })
  await f.api(`tv/catchup/session/${provider.body.id}`, 'DELETE')
  await selectProfile(f.store, f.device, f.child.id)
  await save(
    'page-child',
    (await f.json(`tv/catchup/${f.channel}`, 'GET', undefined, f.child.id)).body,
  )
  const adult = all.programmes.find((p: { title: string }) => p.title === 'Adult past')
  await save(
    'refused-child',
    await f.json(
      'tv/catchup/playback',
      'POST',
      { channelId: f.channel, programmeId: adult.id },
      f.child.id,
    ),
  )
  f.store.options.iptvCatchup = undefined
  await save(
    'page-off',
    (await f.json(`tv/catchup/${f.channel}`, 'GET', undefined, f.child.id)).body,
  )
  console.log(JSON.stringify({ written }))
} finally {
  for (const fn of cleanups.reverse()) await fn()
}
