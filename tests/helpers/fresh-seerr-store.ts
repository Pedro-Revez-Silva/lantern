import type { TestContext } from 'node:test'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../../src/server/store.ts'
import { createAccount } from '../../src/server/domain.ts'
import { handleRequest } from '../../src/server/http.ts'

export const FRESH_INSTANCE = '3f9c2b1a-7d4e-4c8b-9a6f-2e1d0c3b4a59'
const FRESH_KEY = 'ZnJlc2gtc3RhcnQtZml4dHVyZS1zZWVyci1rZXk='
const OWNER_PASSWORD = 'fresh fixture owner password'

type Answer = { status: number; body: any }

export const profileChoice = (id: string, name: string, linkedSourceUserId: string | null) => ({
  id,
  name,
  householdName: name,
  ageLimit: null,
  canRequest: true,
  linkedSourceUserId,
})

export async function freshSeerrStore(t: Pick<TestContext, 'after'>) {
  const root = await mkdtemp(join(tmpdir(), 'lantern-seerr-fresh-start-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const seerr = createServer((req, res) => {
    req.resume()
    const path = new URL(req.url!, 'http://fixture').pathname
    if (req.method === 'GET' && path === '/api/v1/settings/public') {
      res.setHeader('Content-Type', 'application/json')
      res.end(
        JSON.stringify({ applicationTitle: 'Fresh Seerr', plexClientIdentifier: FRESH_INSTANCE }),
      )
      return
    }
    res.statusCode = 404
    res.end('{}')
  })
  await new Promise<void>((resolve) => seerr.listen(0, '127.0.0.1', resolve))
  t.after(
    () =>
      new Promise<void>((resolve) => {
        seerr.closeAllConnections()
        seerr.close(() => resolve())
      }),
  )
  const port = (seerr.address() as { port: number }).port
  const store = new Store(join(root, 'lantern.sqlite'), {
    demo: false,
    seerrMigration: {
      url: `http://127.0.0.1:${port}/`,
      apiKey: FRESH_KEY,
      instance: FRESH_INSTANCE,
    },
  } as never)
  t.after(() => {
    if (!store.closed) store.close()
  })
  const ownerAccount = await createAccount(store, 'owner', OWNER_PASSWORD, 'Pedro')
  const familyAccount = await createAccount(
    store,
    'family',
    'fresh fixture family password',
    'Sofia',
  )
  const owner = store.one('SELECT id FROM profiles WHERE account_id=?', ownerAccount)!.id as string
  const sofia = store.one('SELECT id FROM profiles WHERE account_id=?', familyAccount)!.id as string
  let cookie = ''
  const call = async (method: string, path: string, body?: unknown): Promise<Answer> => {
    const headers: Record<string, string> = {
      Origin: 'http://lantern.local',
      'X-Lantern-Request': '1',
      'Content-Type': 'application/json',
      'X-Lantern-Profile': owner,
    }
    if (cookie) headers.Cookie = cookie
    const response = await handleRequest(
      store,
      new Request(`http://lantern.local/api/${path}`, {
        method,
        headers,
        ...(method === 'GET' ? {} : { body: JSON.stringify(body ?? {}) }),
      }),
    )
    const device = /lantern_device=([^;]+)/.exec(response.headers.get('set-cookie') ?? '')
    if (device) cookie = `lantern_device=${device[1]}`
    const text = await response.text()
    return { status: response.status, body: text ? JSON.parse(text) : null }
  }
  const signedIn = await call('POST', 'auth/login', { username: 'owner', password: OWNER_PASSWORD })
  if (signedIn.status !== 200) throw new Error(`sign-in answered ${signedIn.status}`)
  const selected = await call('POST', 'profiles/select', { profileId: owner })
  if (selected.status !== 200) throw new Error(`profile selection answered ${selected.status}`)
  return {
    store,
    owner,
    sofia,
    identityTablePresent: () =>
      !!store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='external_identities'"),
    startMove: () => call('POST', 'manage/seerr-migration/migrations', {}),
  }
}
