import { test } from 'node:test'
import assert from 'node:assert/strict'
import { JellyfinMigrationSection } from '../src/components/jellyfin-migration.tsx'
import { JELLYFIN_POLICY_FLAGS, migrationFixture } from './helpers/jellyfin-migration.ts'
import { browser, context } from './helpers/combined-web.tsx'

const TVLESS = '00000000000000000000000000000802'

test('a person whose Jellyfin limits Lantern cannot keep can be accepted from the review', async () => {
  const ctx = context()
  const f = await migrationFixture(ctx.t)
  f.jellyfin.users.push({
    Id: TVLESS,
    Name: 'tvless',
    HasPassword: true,
    Policy: {
      IsAdministrator: false,
      IsDisabled: false,
      EnableAllFolders: true,
      ...JELLYFIN_POLICY_FLAGS,
      EnableLiveTvAccess: false,
    },
    Configuration: {},
  })
  f.store.run('UPDATE profiles SET disabled=1 WHERE id=?', f.member)
  const started = await f.call(`${f.base}/migrations`, 'POST', { libraries: ['films', 'series'] })
  const view = await f.drive(started.body.id)
  const ref = view.users.find((u: { name: string }) => u.name === 'tvless').ref
  await f.call(`${f.base}/migrations/${view.id}/users/${ref}`, 'POST', {
    decision: { kind: 'profile', profileId: f.familyOwner },
  })
  const b = await browser({ raw: f.ownerRaw, store: f.store } as never, () => (
    <JellyfinMigrationSection />
  ))
  try {
    await b.settle(() => (b.container.textContent ?? '').includes('What will change'), 'review')
    assert.match(
      b.container.textContent ?? '',
      /Confirm that you accept the warnings/,
      'policy review must require consent',
    )
    const box = Array.from(b.win.document.querySelectorAll('label'))
      .find((l) => (l.textContent ?? '').includes('I accept this for tvless'))
      ?.querySelector('input') as HTMLInputElement | undefined
    assert.ok(box, 'acceptance control for tvless')
    await b.fire(box, 'click')
    await b.settle(
      () => !(b.container.textContent ?? '').includes('Confirm that you accept the warnings'),
      'accepted',
    )
    const bootstrap = ['/api/profiles/select', '/api/profiles/clear']
    const posted = b.sent.filter((r) => r.method === 'POST' && !bootstrap.includes(r.path))
    assert.deepEqual(
      posted.map((r) => [r.path, (r.body as { decision: { acknowledge?: boolean } }).decision]),
      [
        [
          `/api/manage/jellyfin-migration/migrations/${view.id}/users/${ref}`,
          { kind: 'profile', profileId: f.familyOwner, acknowledge: true },
        ],
      ],
    )
  } finally {
    await b.cleanup()
    await ctx.done()
  }
})
