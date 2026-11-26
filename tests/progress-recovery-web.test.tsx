/**
 * AppProvider's progress manager (src/lib/client.tsx, src/lib/playback-progress.ts):
 * a queued save recovers access with the generation captured when it was made.
 * A late failure of an old profile's save never recovers or resets a newer
 * profile; a same-generation failure still recovers as `request` does.
 * Real AppProvider in happy-dom; the transport is scripted (no server needed).
 *   bun test --timeout 60000 --preload ./tests/helpers/bun-vite-url.mjs ./tests/progress-recovery-web.test.tsx
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { act } from 'react'
import { useApp } from '../src/lib/client.tsx'
import { browser, context } from './helpers/combined-web.tsx'

const profile = (id: string) => ({
  id,
  accountId: 'acct',
  accountName: 'Household',
  name: id.toUpperCase(),
  avatar: 'blue',
  ageLimit: null,
  canRequest: true,
  canRecord: true,
  locked: false,
  isManager: true,
})
const boot = (id: string) => ({ activeProfile: profile(id), profiles: [profile(id)], accounts: [] })
let app: ReturnType<typeof useApp> | null = null
function Probe() {
  app = useApp()
  return <p>{app.profile?.id ?? 'none'}</p>
}

for (const switched of [true, false])
  test(
    `progress recovery: ${switched ? 'a late old-profile failure after a switch recovers nothing' : 'a same-generation failure recovers once (control)'}`,
    { timeout: 60000 },
    async () => {
      const c = context()
      let current = 'p1'
      let release!: () => void
      const gate = new Promise<void>((r) => (release = r))
      const b = await browser({ store: null, raw: 'unused' } as never, () => <Probe />, {
        before: async (path, method) => {
          if (path === '/api/bootstrap') return Response.json(boot(current))
          if (path === '/api/profiles/select' && method === 'POST') {
            current = 'p2'
            return Response.json(boot('p2'))
          }
          if (path === '/api/progress/title' && method === 'POST') {
            await gate
            return Response.json({ error: 'The active profile changed.' }, { status: 409 })
          }
          return Response.json({ error: 'Unexpected.' }, { status: 500 })
        },
      })
      try {
        await b.settle(() => app?.profile?.id === 'p1', 'p1 active')
        const result = app!.progress.enqueue({
          owner: 'attempt-1',
          profile: 'p1',
          path: 'progress/title',
          body: JSON.stringify({ position: 6, completed: false }),
          kind: 'final',
        })
        await b.settle(
          () => b.sent.some((s) => s.path === '/api/progress/title'),
          'save sent and held',
        )
        if (switched) {
          await act(async () => {
            await app!.select('p2')
          })
          await b.settle(() => app?.profile?.id === 'p2', 'p2 active')
        }
        const bootstrapsBefore = b.sent.filter((s) => s.path === '/api/bootstrap').length
        release()
        const outcome = await result
        assert.equal(outcome.state, 'failed')
        assert.equal(outcome.write.profile, 'p1', 'the write kept its original profile')
        await act(async () => {
          await new Promise((r) => setTimeout(r, 100))
        })
        const recoveries =
          b.sent.filter((s) => s.path === '/api/bootstrap').length - bootstrapsBefore
        if (switched) {
          assert.equal(recoveries, 0, 'an old actor’s failure never recovers a newer profile')
          assert.equal(app!.profile?.id, 'p2')
        } else assert.equal(recoveries, 1, 'a current-generation failure recovers as request does')
        assert.equal(
          b.sent.filter((s) => s.path === '/api/progress/title').length,
          1,
          'no automatic repeat',
        )
      } finally {
        release()
        app = null
        await b.cleanup()
        await c.done()
      }
    },
  )
