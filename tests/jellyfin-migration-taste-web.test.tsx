import { test } from 'node:test'
import assert from 'node:assert/strict'
import { JellyfinMigrationSection } from '../src/components/jellyfin-migration.tsx'
import { JF, USERS, migrationFixture } from './helpers/jellyfin-migration.ts'
import { browser, context } from './helpers/combined-web.tsx'

const LIKES = 'Likes and dislikes where Lantern has none'

async function inReview(likesRead: boolean) {
  const ctx = context()
  const f = await migrationFixture(ctx.t)
  const data = f.jellyfin.userData.get(USERS.pedro)!
  data.set(JF.edited, { Likes: true } as never)
  data.set(JF.blade, { ...data.get(JF.blade), Likes: false } as never)
  f.store.run('UPDATE profiles SET disabled=1 WHERE id=?', f.member)
  const started = await f.call(`${f.base}/migrations`, 'POST', { libraries: ['films', 'series'] })
  if (!likesRead)
    f.store.run('UPDATE jellyfin_migrations SET likes_read=NULL WHERE id=?', started.body.id)
  const view = await f.drive(started.body.id)
  const ref = view.users.find((u: { name: string }) => u.name === 'pedro').ref
  await f.call(`${f.base}/migrations/${view.id}/users/${ref}`, 'POST', {
    decision: { kind: 'profile', profileId: f.owner },
  })
  const b = await browser({ raw: f.ownerRaw, store: f.store } as never, () => (
    <JellyfinMigrationSection />
  ))
  await b.settle(() => (b.container.textContent ?? '').includes('What will change'), 'review')
  return { ctx, f, b, migrationId: view.id as string }
}

const likesBox = (b: Awaited<ReturnType<typeof browser>>) =>
  Array.from(b.win.document.querySelectorAll('label'))
    .find((l) => (l.textContent ?? '').includes(LIKES))
    ?.querySelector('input') as HTMLInputElement | undefined

test('choosing likes posts the explicit option and shows the planned taste counts', async () => {
  const { ctx, b, migrationId } = await inReview(true)
  try {
    const box = likesBox(b)
    assert.ok(box)
    assert.equal(box.checked, false)
    assert.doesNotMatch(b.container.textContent ?? '', /Likes and dislikes only fill gaps/)
    await b.fire(box, 'click')
    await b.settle(
      () => (b.container.textContent ?? '').includes('Likes and dislikes only fill gaps'),
      'taste summary',
    )
    const bootstrap = ['/api/profiles/select', '/api/profiles/clear']
    const posted = b.sent.filter((r) => r.method === 'POST' && !bootstrap.includes(r.path))
    assert.deepEqual(
      posted.map((r) => [r.path, (r.body as { options: { likes?: boolean } }).options.likes]),
      [[`/api/manage/jellyfin-migration/migrations/${migrationId}/options`, true]],
    )
    const text = b.container.textContent ?? ''
    assert.match(text, /1 like and 1 dislike for the people you choose/)
    assert.match(text, /0 kept as they are in Lantern · 0 both a favourite and disliked/)
    assert.equal(likesBox(b)!.checked, true)
  } finally {
    await b.cleanup()
    await ctx.done()
  }
})

test('a migration that did not read likes offers no likes option', async () => {
  const { ctx, b } = await inReview(false)
  try {
    assert.equal(likesBox(b), undefined)
    assert.match(b.container.textContent ?? '', /Favourites/)
  } finally {
    await b.cleanup()
    await ctx.done()
  }
})
