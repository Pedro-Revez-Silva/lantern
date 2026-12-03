import assert from 'node:assert/strict'
import { test } from 'node:test'
import { QueryClient } from '@tanstack/react-query'
import { AndroidDownloadSection } from '../src/components/android-download.tsx'
import type { Profile } from '../src/lib/types.ts'
import { browser } from './helpers/combined-web.tsx'

const release = {
  schemaVersion: 1,
  packageName: 'local.lantern.client',
  versionCode: 12,
  versionName: '2026.12.2',
  sizeBytes: 9 * 1024 * 1024,
  sha256: 'a'.repeat(64),
  apkPath: `/api/android-app/12-${'a'.repeat(64)}.apk`,
}
const member: Profile = {
  id: 'member',
  name: 'Member',
  accountId: 'home',
  accountName: 'Home',
  avatar: 'blue',
  ageLimit: null,
  canRequest: false,
  canRecord: false,
  locked: false,
  isManager: false,
}

async function mount(profile: Profile | null, metadata: () => Response | Promise<Response>) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const instance = await browser({ raw: '' } as never, () => <AndroidDownloadSection />, {
    queryClient: client,
    before: (path) => {
      if (path === '/api/bootstrap')
        return Response.json({ profiles: profile ? [profile] : [], activeProfile: profile })
      assert.equal(path, '/api/android-app/release')
      return metadata()
    },
  })
  return {
    ...instance,
    client,
    cleanup: async () => {
      await instance.cleanup()
      client.clear()
    },
  }
}

test('a household member can download the versioned APK on desktop', async () => {
  const b = await mount(member, () => Response.json(release))
  try {
    await b.settle(() => !!b.query('a[download]'), 'Android download')
    const link = b.query<HTMLAnchorElement>('a[download]')!
    assert.equal(link.getAttribute('href'), release.apkPath)
    assert.equal(link.textContent, 'Download Android app')
    assert.match(b.container.textContent ?? '', /Version 2026\.12\.2.*9 MiB/)
    assert.equal(b.query('a[href^="lantern:"]'), null)
  } finally {
    await b.cleanup()
  }
})

test('an Android browser on HTTPS can suggest only the server origin to the new app', async () => {
  let resolve!: (response: Response) => void
  const pending = new Promise<Response>((done) => {
    resolve = done
  })
  const b = await mount(member, () => pending)
  try {
    b.win.happyDOM.setURL('https://lantern.local/library?test=discard')
    Object.defineProperty(b.win.navigator, 'userAgent', { value: 'Mozilla/5.0 (Android 16)' })
    resolve(Response.json(release))
    await b.settle(() => !!b.query('a[href^="lantern:"]'), 'Open Lantern')
    assert.equal(
      b.query<HTMLAnchorElement>('a[href^="lantern:"]')!.getAttribute('href'),
      'lantern://connect?server=https%3A%2F%2Flantern.local',
    )
  } finally {
    await b.cleanup()
  }
})

test('missing packages and external download paths leave the offer hidden', async () => {
  for (const metadata of [
    () => Response.json({ code: 'android-package-unavailable' }, { status: 404 }),
    () => Response.json({ ...release, apkPath: 'https://other.example/lantern.apk' }),
  ]) {
    let calls = 0
    const b = await mount(member, () => {
      calls++
      return metadata()
    })
    try {
      await b.settle(() => calls === 1 && !b.client.isFetching(), 'release lookup')
      assert.equal(b.query('a'), null)
    } finally {
      await b.cleanup()
    }
  }
})

test('signed-out and demo visitors are not offered the APK', async () => {
  for (const profile of [null, { ...member, accountId: 'demo-household' }]) {
    const b = await mount(profile, () => {
      assert.fail('requested the release without a household profile')
    })
    try {
      await b.settle(() => !b.client.isFetching(), 'bootstrap')
      assert.equal(b.query('a'), null)
      assert.ok(b.sent.every((r) => r.path !== '/api/android-app/release'))
    } finally {
      await b.cleanup()
    }
  }
})
