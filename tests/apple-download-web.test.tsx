import assert from 'node:assert/strict'
import { test } from 'node:test'
import { act } from 'react'
import { QueryClient } from '@tanstack/react-query'
import type { Window } from 'happy-dom'
import { AppleDownloadSection } from '../src/components/apple-download.tsx'
import { AndroidDownloadSection } from '../src/components/android-download.tsx'
import { LibraryPage } from '../src/components/pages.tsx'
import { Route as RootRoute } from '../src/routes/__root.tsx'
import {
  isAppleMobileBrowser,
  makeConnectUrl,
  makeOtaInstallUrl,
  makeStoreLink,
  validateAppleRelease,
  validateAppleStoreGrant,
  validateAppleStoreGrantList,
  validateAppleTicket,
} from '../src/lib/apple-release.ts'
import type { Profile } from '../src/lib/types.ts'
import { browser } from './helpers/combined-web.tsx'

const TOKEN = 'A'.repeat(43)
const SOURCE_TOKEN = `${'B'.repeat(42)}A`
const SHA = 'a'.repeat(64)
const SOURCE_SHA = 'b'.repeat(64)
const GRANT_ID = 'c'.repeat(32)
const ORIGIN = 'https://lantern.local'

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

const other: Profile = {
  ...member,
  id: 'other',
  name: 'Other',
}

const baseRelease = {
  schemaVersion: 1,
  bundleId: 'local.lantern.apple',
  buildNumber: 9,
  versionName: '2026.12.9',
  sha256: SHA,
  sizeBytes: 9 * 1024 * 1024,
  minOSVersion: '17.0',
  ipaPath: `/api/apple-app/9-${SHA}.ipa`,
  manifestPath: '/api/apple-app/manifest/{ticket}.plist',
  altstoreSourcePath: null,
  homeServer: ORIGIN,
  distributionKind: 'adhoc',
}

const ticketResponse = (overrides: Record<string, unknown> = {}) => ({
  buildNumber: 9,
  sha256: SHA,
  manifestPath: `/api/apple-app/manifest/${TOKEN}.plist`,
  expiresAt: Date.now() + 120_000,
  ...overrides,
})

const grantResponse = (overrides: Record<string, unknown> = {}) => ({
  id: GRANT_ID,
  sourcePath: `/api/apple-app/altstore/${SOURCE_TOKEN}.json`,
  expiresAt: Date.now() + 3_600_000,
  buildNumber: 9,
  sha256: SHA,
  ...overrides,
})

const grantItem = (overrides: Record<string, unknown> = {}) => ({
  id: GRANT_ID,
  createdAt: Date.now() - 1000,
  expiresAt: Date.now() + 3_600_000,
  ...overrides,
})

const iphoneSetup = (win: Window) => {
  Object.defineProperty(win.navigator, 'userAgent', {
    value:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
    configurable: true,
  })
  Object.defineProperty(win.navigator, 'platform', { value: 'iPhone', configurable: true })
  Object.defineProperty(win.navigator, 'maxTouchPoints', { value: 5, configurable: true })
}

const ipadDesktopSetup = (win: Window) => {
  Object.defineProperty(win.navigator, 'userAgent', {
    value:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15',
    configurable: true,
  })
  Object.defineProperty(win.navigator, 'platform', { value: 'MacIntel', configurable: true })
  Object.defineProperty(win.navigator, 'maxTouchPoints', { value: 5, configurable: true })
}

type Handler = () => Response | Promise<Response>

type MountOptions = {
  profile?: Profile | null
  profiles?: Profile[]
  url?: string
  setup?: (win: Window) => void
  release?: Handler
  ticket?: Handler
  grant?: Handler
  grantsList?: Handler
  deleteGrant?: (path: string) => Response | Promise<Response>
}

async function mount(options: MountOptions = {}) {
  const profile = options.profile === undefined ? member : options.profile
  const profiles = options.profiles ?? (profile ? [profile] : [])
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const counts = { release: 0, ticket: 0, grant: 0, list: 0, delete: 0, clear: 0 }
  const instance = await browser({ raw: '' } as never, () => <AppleDownloadSection />, {
    queryClient: client,
    url: options.url ?? 'https://lantern.local/',
    setup: options.setup,
    before: (path, method) => {
      if (path === '/api/bootstrap')
        return Response.json({ profiles, activeProfile: profile })
      if (path === '/api/profiles/clear') {
        counts.clear++
        return Response.json({ profiles, activeProfile: null })
      }
      if (path === '/api/apple-app/release') {
        counts.release++
        return options.release ? options.release() : Response.json(baseRelease)
      }
      if (path === '/api/apple-app/install-ticket' && method === 'POST') {
        counts.ticket++
        assert.ok(options.ticket, 'unexpected install ticket request')
        return options.ticket()
      }
      if (path === '/api/apple-app/altstore-grants' && method === 'GET') {
        counts.list++
        return options.grantsList ? options.grantsList() : Response.json({ items: [] })
      }
      if (path === '/api/apple-app/altstore-grants' && method === 'POST') {
        counts.grant++
        assert.ok(options.grant, 'unexpected store grant request')
        return options.grant()
      }
      if (path.startsWith('/api/apple-app/altstore-grants/') && method === 'DELETE') {
        counts.delete++
        return options.deleteGrant ? options.deleteGrant(path) : Response.json({ ok: true })
      }
      assert.fail(`unexpected ${method} ${path}`)
    },
  })
  return {
    ...instance,
    client,
    counts,
    cleanup: async () => {
      await instance.cleanup()
      client.clear()
    },
  }
}

function interceptHandoff(b: Awaited<ReturnType<typeof mount>>) {
  const opened: string[] = []
  let blocked = false
  ;(b.win.location as unknown as { assign: (url: string) => void }).assign = (url: string) => {
    if (blocked) throw new Error('blocked')
    opened.push(url)
  }
  return {
    opened,
    block: () => {
      blocked = true
    },
  }
}

test('apple release helpers enforce the distribution contract and single encoding', () => {
  assert.ok(validateAppleRelease(baseRelease, ORIGIN))
  assert.ok(
    validateAppleRelease(
      {
        ...baseRelease,
        distributionKind: 'sideload',
        manifestPath: null,
        altstoreSourcePath: '/api/apple-app/altstore/{ticket}.json',
      },
      ORIGIN,
    ),
  )
  assert.ok(
    validateAppleRelease(
      {
        ...baseRelease,
        distributionKind: 'sideload',
        manifestPath: null,
        altstoreSourcePath: null,
      },
      ORIGIN,
    ),
  )
  for (const invalid of [
    { ...baseRelease, schemaVersion: 2 },
    { ...baseRelease, bundleId: 'local.lantern.client' },
    { ...baseRelease, buildNumber: 0 },
    { ...baseRelease, buildNumber: 10_000 },
    { ...baseRelease, buildNumber: 9.5 },
    { ...baseRelease, buildNumber: '9' },
    { ...baseRelease, sizeBytes: 0 },
    { ...baseRelease, sizeBytes: 268_435_457 },
    { ...baseRelease, sha256: SHA.toUpperCase() },
    { ...baseRelease, versionName: '026.12.9' },
    { ...baseRelease, versionName: '2026.12' },
    { ...baseRelease, minOSVersion: '16.0' },
    { ...baseRelease, minOSVersion: '017.0' },
    { ...baseRelease, minOSVersion: '17.100' },
    { ...baseRelease, ipaPath: `https://other.example/api/apple-app/9-${SHA}.ipa` },
    { ...baseRelease, manifestPath: '/api/apple-app/manifest/{source}.plist' },
    { ...baseRelease, altstoreSourcePath: '/api/apple-app/altstore/{ticket}.json' },
    { ...baseRelease, homeServer: 'http://lantern.local' },
    { ...baseRelease, homeServer: 'https://lantern.local/' },
    { ...baseRelease, homeServer: 'https://lantern.local.' },
    { ...baseRelease, homeServer: 'https://lantern_local' },
    { ...baseRelease, homeServer: 'https://-lantern.local' },
    { ...baseRelease, homeServer: 'https://lantern.127.1' },
    { ...baseRelease, homeServer: 'https://lantern.local:443' },
    { ...baseRelease, distributionKind: 'sideload', manifestPath: '/api/apple-app/manifest/{ticket}.plist' },
    {
      ...baseRelease,
      distributionKind: 'sideload',
      manifestPath: null,
      altstoreSourcePath: '/api/apple-app/altstore/{source}.json',
    },
  ])
    assert.equal(validateAppleRelease(invalid, ORIGIN), null)
  assert.equal(validateAppleRelease({ ...baseRelease, homeServer: 'https://other.example' }, ORIGIN), null)
  assert.equal(validateAppleRelease({ ...baseRelease, homeServer: 'https://lantern.example.net.' }, 'https://lantern.example.net.'), null)
  for (const ported of ['https://lantern.example.net:8443', 'https://[2001:db8::1]:8443', 'https://192.0.2.10:8443']) {
    assert.ok(validateAppleRelease({ ...baseRelease, homeServer: ported }, ported), ported)
    assert.equal(validateAppleRelease({ ...baseRelease, homeServer: ported }, ORIGIN), null, ported)
  }
  for (const rejected of [
    'https://lantern.example.net.:8443',
    'https://lantern.example.net:443',
    'https://lantern.example.net:08443',
    'https://lantern.example.net:65536',
    'https://lantern_app.example.net:8443',
    'https://[2001:0db8::1]:8443',
  ]) {
    assert.equal(validateAppleRelease({ ...baseRelease, homeServer: rejected }, rejected), null, rejected)
  }
  assert.equal(makeOtaInstallUrl('/api/apple-app/manifest/short.plist', 'https://lantern.local.'), null)
  assert.equal(validateAppleRelease({ ...baseRelease, homeServer: 'https://[::1]' }, 'https://[::1]') !== null, true)
  assert.equal(validateAppleRelease({ ...baseRelease, homeServer: 'https://[2001:0db8::1]' }, 'https://[2001:0db8::1]'), null)
  assert.equal(validateAppleRelease({ ...baseRelease, extra: true }, ORIGIN), null)

  const manifestPath = `/api/apple-app/manifest/${TOKEN}.plist`
  assert.ok(validateAppleTicket(ticketResponse({ manifestPath }), { buildNumber: 9, sha256: SHA }))
  assert.equal(
    validateAppleTicket(
      ticketResponse({ manifestPath: `/api/apple-app/manifest/${'A'.repeat(42)}B.plist` }),
      { buildNumber: 9, sha256: SHA },
    ),
    null,
  )
  assert.equal(
    validateAppleTicket(ticketResponse({ manifestPath: '/api/apple-app/manifest/short.plist' }), {
      buildNumber: 9,
      sha256: SHA,
    }),
    null,
  )
  assert.equal(
    validateAppleTicket(ticketResponse({ buildNumber: 10 }), { buildNumber: 9, sha256: SHA }),
    null,
  )
  assert.equal(
    validateAppleTicket(ticketResponse({ sha256: SOURCE_SHA }), { buildNumber: 9, sha256: SHA }),
    null,
  )
  assert.equal(
    validateAppleTicket(ticketResponse({ expiresAt: Date.now() - 1 }), { buildNumber: 9, sha256: SHA }),
    null,
  )
  assert.equal(
    validateAppleTicket(ticketResponse({ expiresAt: Date.now() + 3_600_000 }), {
      buildNumber: 9,
      sha256: SHA,
    }),
    null,
  )
  assert.equal(
    validateAppleTicket(ticketResponse({ extra: true }), { buildNumber: 9, sha256: SHA }),
    null,
  )

  assert.ok(validateAppleStoreGrant(grantResponse(), { buildNumber: 9, sha256: SHA }))
  for (const invalid of [
    grantResponse({ id: GRANT_ID.toUpperCase() }),
    grantResponse({ id: 'short' }),
    grantResponse({ sourcePath: `/api/apple-app/altstore/${'B'.repeat(42)}C.json` }),
    grantResponse({ buildNumber: 10 }),
    grantResponse({ sha256: SOURCE_SHA }),
    grantResponse({ expiresAt: Date.now() - 1 }),
    grantResponse({ expiresAt: Date.now() + 100 * 24 * 3600 * 1000 }),
    grantResponse({ extra: true }),
  ])
    assert.equal(validateAppleStoreGrant(invalid, { buildNumber: 9, sha256: SHA }), null)

  const item = grantItem()
  assert.deepEqual(validateAppleStoreGrantList({ items: [item] }), [item])
  assert.equal(validateAppleStoreGrantList({ items: [grantItem(), grantItem()] }), null)
  assert.equal(validateAppleStoreGrantList({ items: [grantItem({ expiresAt: 1 })] }), null)
  assert.equal(validateAppleStoreGrantList({ items: 'nope' }), null)
  assert.equal(validateAppleStoreGrantList({ items: [], extra: true }), null)

  const encoded = encodeURIComponent(`${ORIGIN}${manifestPath}`)
  assert.equal(makeOtaInstallUrl(manifestPath, ORIGIN), `itms-services://?action=download-manifest&url=${encoded}`)
  assert.equal(
    makeOtaInstallUrl(manifestPath, ORIGIN),
    'itms-services://?action=download-manifest&url=https%3A%2F%2Flantern.local%2Fapi%2Fapple-app%2Fmanifest%2FAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA.plist',
  )
  assert.equal(makeOtaInstallUrl(manifestPath, 'http://lantern.local'), null)
  assert.equal(makeOtaInstallUrl('/api/apple-app/manifest/short.plist', ORIGIN), null)

  const sourcePath = `/api/apple-app/altstore/${SOURCE_TOKEN}.json`
  const encodedSource = encodeURIComponent(`${ORIGIN}${sourcePath}`)
  for (const [store, scheme] of [
    ['altstore-classic', 'altstore-classic'],
    ['altstore', 'altstore'],
    ['sidestore', 'sidestore'],
  ] as const) {
    assert.equal(makeStoreLink(store, sourcePath, ORIGIN), `${scheme}://source?url=${encodedSource}`)
  }
  assert.equal(makeStoreLink('sidestore', '/api/apple-app/altstore/short.json', ORIGIN), null)
  assert.equal(makeStoreLink('sidestore', sourcePath, 'http://lantern.local'), null)
  assert.equal(makeConnectUrl(ORIGIN), 'lantern://connect?server=https%3A%2F%2Flantern.local')
  assert.equal(makeConnectUrl('http://lantern.local'), null)

  assert.equal(isAppleMobileBrowser('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)'), true)
  assert.equal(isAppleMobileBrowser('Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)'), true)
  assert.equal(
    isAppleMobileBrowser(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/17.0 Safari/605.1.15',
      5,
      'MacIntel',
    ),
    true,
  )
  assert.equal(
    isAppleMobileBrowser('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15', 0, 'MacIntel'),
    false,
  )
  assert.equal(isAppleMobileBrowser('Mozilla/5.0 (X11; Linux x86_64; Android 16)'), false)
})

test('signed-in iPhone sees the Apple download section without any POST on load', async () => {
  const b = await mount({ setup: iphoneSetup })
  try {
    await b.settle(() => !!b.query('a[download]'), 'Apple download section')
    assert.match(b.container.textContent ?? '', /Get Lantern for iPhone & iPad/)
    assert.match(b.container.textContent ?? '', /Version 2026\.12\.9 · iOS 17\.0 or later · 9 MiB/)
    assert.match(b.container.textContent ?? '', /This iPhone or iPad must be registered for this build\./)
    assert.ok(b.buttonNamed('Install on iPhone / iPad'))
    const download = b.query<HTMLAnchorElement>('a[download]')!
    assert.equal(download.getAttribute('href'), baseRelease.ipaPath)
    assert.equal(download.textContent?.trim(), 'Download IPA')
    assert.equal(download.getAttribute('referrerpolicy'), 'no-referrer')
    assert.equal(download.getAttribute('rel'), 'noreferrer')
    assert.equal(
      b.query<HTMLAnchorElement>('a[href^="lantern:"]')!.getAttribute('href'),
      'lantern://connect?server=https%3A%2F%2Flantern.local',
    )
    assert.equal(b.query<HTMLAnchorElement>('a[href^="lantern:"]')!.getAttribute('referrerpolicy'), 'no-referrer')
    assert.equal(b.query<HTMLAnchorElement>('a[href^="lantern:"]')!.getAttribute('rel'), 'noreferrer')
    assert.match(b.container.textContent ?? '', /pairing with this server still requires approval/i)
    assert.equal(b.counts.ticket, 0)
    assert.equal(b.counts.grant, 0)
    assert.ok(b.sent.every((request) => request.method === 'GET'))
  } finally {
    await b.cleanup()
  }
})

test('an iPad in desktop mode gets the primary install action', async () => {
  const b = await mount({ setup: ipadDesktopSetup })
  try {
    await b.settle(() => !!b.query('a[download]'), 'iPad download section')
    assert.ok(b.buttonNamed('Install on iPhone / iPad'))
    assert.doesNotMatch(b.container.textContent ?? '', /Open this page in Safari on the registered device/)
  } finally {
    await b.cleanup()
  }
})

test('desktop browsers keep the IPA download and Safari fallback copy', async () => {
  const b = await mount()
  try {
    await b.settle(() => !!b.query('a[download]'), 'desktop download section')
    assert.equal(b.buttonNamed('Install on iPhone / iPad'), undefined)
    assert.match(b.container.textContent ?? '', /Open this page in Safari on the registered device\./)
    assert.ok(b.query('a[download]'))
    assert.ok(b.query('a[href^="lantern:"]'))
  } finally {
    await b.cleanup()
  }
})

test('demo, signed-out, picker and non-HTTPS pages do not request a release', async () => {
  for (const options of [
    { profile: null },
    { profile: { ...member, accountId: 'demo-household' } },
    { profile: member, url: 'http://lantern.local/' },
    {
      profile: member,
      profiles: [member, other],
    },
  ] satisfies MountOptions[]) {
    const b = await mount({
      ...options,
      release: () => {
        assert.fail('requested the Apple release without an eligible HTTPS profile')
      },
    })
    try {
      await b.settle(() => !b.client.isFetching() && b.counts.clear >= (options.profiles ? 1 : 0), 'disabled state')
      assert.equal(b.counts.release, 0)
      assert.doesNotMatch(b.container.textContent ?? '', /Get Lantern for iPhone & iPad/)
      assert.equal(b.query('a'), null)
    } finally {
      await b.cleanup()
    }
  }
})

test('unavailable or invalid release metadata hides the section', async () => {
  const metadata: Handler[] = [
    () => Response.json({ code: 'apple-package-unavailable' }, { status: 404 }),
    () => Response.json({ ...baseRelease, homeServer: 'https://other.example' }),
    () => Response.json({ ...baseRelease, schemaVersion: 2 }),
    () => Response.json({ ...baseRelease, ipaPath: 'https://other.example/lantern.ipa' }),
    () => Response.json({ ...baseRelease, distributionKind: 'sideload', manifestPath: '/api/apple-app/manifest/{ticket}.plist' }),
  ]
  for (const release of metadata) {
    const b = await mount({ release })
    try {
      await b.settle(() => b.counts.release === 1 && !b.client.isFetching(), 'release metadata')
      assert.doesNotMatch(b.container.textContent ?? '', /Get Lantern for iPhone & iPad/)
      assert.equal(b.query('a'), null)
      assert.equal(b.counts.ticket, 0)
      assert.equal(b.counts.grant, 0)
    } finally {
      await b.cleanup()
    }
  }
})

test('installing an OTA build posts once, hands off immediately, and keeps a manual anchor', async () => {
  const b = await mount({
    setup: iphoneSetup,
    ticket: () => Response.json(ticketResponse()),
  })
  try {
    await b.settle(() => !!b.buttonNamed('Install on iPhone / iPad'), 'install button')
    const handoff = interceptHandoff(b)
    const button = b.buttonNamed('Install on iPhone / iPad')!
    await b.fire(button, 'click')
    await b.settle(() => !!b.query('a[href^="itms-services://"]'), 'manual install anchor')
    const expected = makeOtaInstallUrl(`/api/apple-app/manifest/${TOKEN}.plist`, ORIGIN)!
    assert.equal(handoff.opened.length, 1)
    assert.equal(handoff.opened[0], expected)
    const anchor = b.query<HTMLAnchorElement>('a[href^="itms-services://"]')!
    assert.equal(anchor.getAttribute('href'), expected)
    assert.equal(anchor.textContent?.trim(), 'Continue installation')
    assert.equal(anchor.getAttribute('referrerpolicy'), 'no-referrer')
    assert.equal(anchor.getAttribute('rel'), 'noreferrer')
    assert.equal(b.counts.ticket, 1)
    assert.deepEqual(
      b.sent.filter((request) => request.path === '/api/apple-app/install-ticket'),
      [
        {
          path: '/api/apple-app/install-ticket',
          method: 'POST',
          body: { buildNumber: 9, sha256: SHA },
        },
      ],
    )
    assert.match(b.container.textContent ?? '', /does not confirm that installation succeeded/i)
    const cache = JSON.stringify(b.client.getQueryCache().getAll().map((query) => query.state.data))
    assert.equal(cache.includes(TOKEN), false)
    assert.equal(cache.includes('itms-services'), false)
    assert.equal(b.win.localStorage.length, 0)
    assert.equal(b.win.sessionStorage.length, 0)
    await b.settle(() => !b.buttonNamed('Install on iPhone / iPad')!.disabled, 'install button re-enabled')
    assert.equal(b.counts.ticket, 1)
  } finally {
    await b.cleanup()
  }
})

test('a blocked handoff keeps the manual anchor and tells the user to use Safari and Retry', async () => {
  const b = await mount({
    setup: iphoneSetup,
    ticket: () => Response.json(ticketResponse()),
  })
  try {
    await b.settle(() => !!b.buttonNamed('Install on iPhone / iPad'), 'install button')
    const handoff = interceptHandoff(b)
    handoff.block()
    await b.fire(b.buttonNamed('Install on iPhone / iPad')!, 'click')
    await b.settle(() => !!b.query('a[href^="itms-services://"]'), 'manual install anchor')
    assert.match(b.container.textContent ?? '', /Open this page in Safari/)
    assert.match(b.container.textContent ?? '', /Retry/)
    assert.ok(b.buttonNamed('Retry'))
    assert.equal(handoff.opened.length, 0)
    assert.ok(b.buttonNamed('Install on iPhone / iPad'))
    await b.fire(b.buttonNamed('Retry')!, 'click')
    await b.settle(() => b.counts.ticket === 2 && !!b.query('a[href^="itms-services://"]'), 'retry ticket')
  } finally {
    await b.cleanup()
  }
})

test('stale profile, unmount, hidden visibility and expiry discard installation tokens', async () => {
  let resolveTicket!: (response: Response) => void
  const pending = new Promise<Response>((done) => {
    resolveTicket = done
  })
  const b = await mount({
    setup: iphoneSetup,
    ticket: () => pending,
  })
  try {
    await b.settle(() => !!b.buttonNamed('Install on iPhone / iPad'), 'install button')
    const button = b.buttonNamed('Install on iPhone / iPad')!
    const handoff = interceptHandoff(b)
    await b.fire(button, 'click')
    await b.settle(() => button.disabled, 'disabled install button')
    await act(async () => {
      b.client.setQueryData(['bootstrap'], { profiles: [other], activeProfile: other, accounts: [] })
    })
    await b.settle(() => b.counts.release >= 2, 'release for new profile')
    resolveTicket(Response.json(ticketResponse()))
    await b.settle(() => !b.buttonNamed('Install on iPhone / iPad')?.disabled, 'stale response ignored')
    assert.equal(handoff.opened.length, 0)
    assert.equal(b.query('a[href^="itms-services://"]'), null)
  } finally {
    await b.cleanup()
  }

  let resolveUnmount!: (response: Response) => void
  const pendingUnmount = new Promise<Response>((done) => {
    resolveUnmount = done
  })
  const unmounted = await mount({
    setup: iphoneSetup,
    ticket: () => pendingUnmount,
  })
  try {
    await unmounted.settle(() => !!unmounted.buttonNamed('Install on iPhone / iPad'), 'install button')
    const handoff = interceptHandoff(unmounted)
    await unmounted.fire(unmounted.buttonNamed('Install on iPhone / iPad')!, 'click')
    await unmounted.settle(() => unmounted.buttonNamed('Install on iPhone / iPad')!.disabled, 'pending ticket')
    await unmounted.unmount()
    resolveUnmount(Response.json(ticketResponse()))
    await new Promise((done) => setTimeout(done, 30))
    assert.equal(handoff.opened.length, 0)
    assert.equal(unmounted.win.document.querySelector('a[href^="itms-services://"]'), null)
  } finally {
    await unmounted.cleanup()
  }

  const hidden = await mount({
    setup: iphoneSetup,
    ticket: () => Response.json(ticketResponse()),
  })
  try {
    await hidden.settle(() => !!hidden.buttonNamed('Install on iPhone / iPad'), 'install button')
    interceptHandoff(hidden)
    await hidden.fire(hidden.buttonNamed('Install on iPhone / iPad')!, 'click')
    await hidden.settle(() => !!hidden.query('a[href^="itms-services://"]'), 'manual install anchor')
    Object.defineProperty(hidden.win.document, 'hidden', { configurable: true, get: () => true })
    await hidden.fire(hidden.win.document, 'visibilitychange')
    await hidden.settle(() => !hidden.query('a[href^="itms-services://"]'), 'hidden token discard')
    assert.equal(hidden.query('a[href^="itms-services://"]'), null)
  } finally {
    await hidden.cleanup()
  }

  const expiring = await mount({
    setup: iphoneSetup,
    ticket: () => Response.json(ticketResponse({ expiresAt: Date.now() + 250 })),
  })
  try {
    await expiring.settle(() => !!expiring.buttonNamed('Install on iPhone / iPad'), 'install button')
    interceptHandoff(expiring)
    await expiring.fire(expiring.buttonNamed('Install on iPhone / iPad')!, 'click')
    await expiring.settle(() => !!expiring.query('a[href^="itms-services://"]'), 'manual install anchor')
    await expiring.settle(() => !expiring.query('a[href^="itms-services://"]'), 'expired token discard')
  } finally {
    await expiring.cleanup()
  }
})

test('409 release-changed refetches metadata and requires another tap', async () => {
  const nextRelease = {
    ...baseRelease,
    buildNumber: 10,
    versionName: '2026.12.10',
    sha256: SOURCE_SHA,
    ipaPath: `/api/apple-app/10-${SOURCE_SHA}.ipa`,
  }
  let current = baseRelease
  const b = await mount({
    setup: iphoneSetup,
    release: () => {
      const response = Response.json(current)
      if (current === baseRelease) current = nextRelease
      return response
    },
    ticket: () =>
      b.counts.ticket === 1
        ? Response.json({ error: 'Release changed', code: 'apple-release-changed' }, { status: 409 })
        : Response.json({
            buildNumber: 10,
            sha256: SOURCE_SHA,
            manifestPath: `/api/apple-app/manifest/${TOKEN}.plist`,
            expiresAt: Date.now() + 120_000,
          }),
  })
  try {
    await b.settle(() => b.counts.release === 1 && !!b.buttonNamed('Install on iPhone / iPad'), 'initial release')
    interceptHandoff(b)
    await b.fire(b.buttonNamed('Install on iPhone / iPad')!, 'click')
    await b.settle(() => b.counts.ticket === 1 && b.counts.release >= 2, 'release refetch')
    await b.settle(() => !b.buttonNamed('Install on iPhone / iPad')!.disabled, 'install button ready again')
    assert.match(b.container.textContent ?? '', /2026\.12\.10/)
    assert.match(b.container.textContent ?? '', /available release changed/i)
    assert.equal(b.counts.ticket, 1)
    assert.equal(b.query('a[href^="itms-services://"]'), null)
    b.win.localStorage.clear()
    await b.fire(b.buttonNamed('Install on iPhone / iPad')!, 'click')
    await b.settle(() => b.counts.ticket === 2 && !!b.query('a[href^="itms-services://"]'), 'fresh ticket')
    assert.equal(b.sent.filter((request) => request.path === '/api/apple-app/install-ticket').length, 2)
  } finally {
    await b.cleanup()
  }
})

test('invalid ticket responses never open or render a handoff', async () => {
  const b = await mount({
    setup: iphoneSetup,
    ticket: () => Response.json(ticketResponse({ manifestPath: `/api/apple-app/manifest/${'A'.repeat(42)}B.plist` })),
  })
  try {
    await b.settle(() => !!b.buttonNamed('Install on iPhone / iPad'), 'install button')
    const handoff = interceptHandoff(b)
    await b.fire(b.buttonNamed('Install on iPhone / iPad')!, 'click')
    await b.settle(() => /not valid/i.test(b.container.textContent ?? ''), 'invalid ticket message')
    assert.equal(handoff.opened.length, 0)
    assert.equal(b.query('a[href^="itms-services://"]'), null)
  } finally {
    await b.cleanup()
  }
})

test('sideload mode creates, discloses, lists, copies and revokes store grants explicitly', async () => {
  const copied: string[] = []
  const release = {
    ...baseRelease,
    distributionKind: 'sideload',
    manifestPath: null,
    altstoreSourcePath: '/api/apple-app/altstore/{ticket}.json',
  }
  let items = [grantItem()]
  const b = await mount({
    setup: (win) => {
      Object.defineProperty(win.navigator, 'clipboard', {
        value: {
          writeText: async (text: string) => {
            copied.push(text)
          },
        },
        configurable: true,
      })
    },
    release: () => Response.json(release),
    grantsList: () => Response.json({ items }),
    grant: () => {
      items = [grantItem()]
      return Response.json(grantResponse(), { status: 201 })
    },
    deleteGrant: () => {
      items = []
      return Response.json({ ok: true })
    },
  })
  try {
    await b.settle(
      () => !!b.query('a[download]') && !!b.buttonNamed('Add to AltStore') && !!b.buttonNamed('Revoke'),
      'sideload section with its grant list',
    )
    assert.match(
      b.container.textContent ?? '',
      /Anyone with this private link can download future Lantern builds until it expires or you revoke it\./,
    )
    assert.ok(b.buttonNamed('Add to SideStore'))
    assert.equal(b.buttonNamed('Install on iPhone / iPad'), undefined)
    assert.ok(b.query('a[download]'))
    assert.ok(b.buttonNamed('Revoke'))
    assert.equal(b.counts.grant, 0)
    assert.equal(copied.length, 0)
    const handoff = interceptHandoff(b)
    await b.fire(b.buttonNamed('Add to AltStore')!, 'click')
    await b.settle(() => !!b.query('a[href^="altstore-classic://"]'), 'manual store anchor')
    const sourceUrl = `${ORIGIN}/api/apple-app/altstore/${SOURCE_TOKEN}.json`
    const expected = `altstore-classic://source?url=${encodeURIComponent(sourceUrl)}`
    assert.equal(handoff.opened[0], expected)
    assert.equal(b.query<HTMLAnchorElement>('a[href^="altstore-classic://"]')!.getAttribute('href'), expected)
    assert.equal(b.counts.grant, 1)
    assert.equal(copied.length, 0)
    assert.deepEqual(
      b.sent.filter((request) => request.path === '/api/apple-app/altstore-grants' && request.method === 'POST')[0]
        .body,
      { buildNumber: 9, sha256: SHA },
    )
    assert.ok(b.counts.list >= 2)
    await b.settle(() => !!b.buttonNamed('Copy source link'), 'copy button')
    await b.fire(b.buttonNamed('Copy source link')!, 'click')
    await b.settle(() => copied.length === 1, 'explicit clipboard write')
    assert.equal(copied[0], sourceUrl)
    await b.fire(b.buttonNamed('Revoke')!, 'click')
    await b.settle(() => !b.query('a[href^="altstore-classic://"]'), 'revoked grant cleared')
    assert.equal(b.counts.delete, 1)
    assert.equal(
      b.sent.find((request) => request.method === 'DELETE')!.path,
      `/api/apple-app/altstore-grants/${GRANT_ID}`,
    )
    assert.match(b.container.textContent ?? '', /No active store links\./)
    await b.settle(() => !b.buttonNamed('Add to AltStore')!.disabled, 'store button ready')
  } finally {
    await b.cleanup()
  }
})

test('SideStore handoff uses sidestore scheme and legacy AltStore fallback is user-selected', async () => {
  const release = {
    ...baseRelease,
    distributionKind: 'sideload',
    manifestPath: null,
    altstoreSourcePath: '/api/apple-app/altstore/{ticket}.json',
  }
  const b = await mount({
    release: () => Response.json(release),
    grant: () => Response.json(grantResponse(), { status: 201 }),
  })
  try {
    await b.settle(() => !!b.buttonNamed('Add to SideStore'), 'sideload section')
    const handoff = interceptHandoff(b)
    await b.fire(b.buttonNamed('Add to SideStore')!, 'click')
    await b.settle(() => !!b.query('a[href^="sidestore://"]'), 'SideStore anchor')
    const sourceUrl = `${ORIGIN}/api/apple-app/altstore/${SOURCE_TOKEN}.json`
    const expected = `sidestore://source?url=${encodeURIComponent(sourceUrl)}`
    assert.equal(handoff.opened[0], expected)
    await b.settle(() => !b.buttonNamed('Add to AltStore')!.disabled, 'AltStore ready')
    const checkbox = b.query<HTMLInputElement>('input[type="checkbox"]')!
    assert.ok(checkbox)
    await act(async () => {
      checkbox.click()
    })
    await b.settle(() => !!b.buttonNamed('Add to AltStore') && !b.buttonNamed('Add to AltStore')!.disabled, 'legacy toggle')
    await b.fire(b.buttonNamed('Add to AltStore')!, 'click')
    await b.settle(() => !!b.query('a[href^="altstore://"]'), 'legacy AltStore anchor')
    assert.equal(handoff.opened.at(-1), `altstore://source?url=${encodeURIComponent(sourceUrl)}`)
    assert.equal(b.counts.grant, 2)
  } finally {
    await b.cleanup()
  }
})

test('sideload without a source template keeps Download IPA and manual guidance', async () => {
  const release = {
    ...baseRelease,
    distributionKind: 'sideload',
    manifestPath: null,
    altstoreSourcePath: null,
  }
  const b = await mount({ release: () => Response.json(release) })
  try {
    await b.settle(() => !!b.query('a[download]') && b.counts.list === 1 && !b.client.isFetching(), 'sideload download')
    assert.ok(b.query('a[download]'))
    assert.match(b.container.textContent ?? '', /Private store updates are unavailable on this server/)
    assert.equal(b.buttonNamed('Add to AltStore'), undefined)
    assert.equal(b.buttonNamed('Add to SideStore'), undefined)
    assert.equal(b.counts.grant, 0)
    assert.equal(b.counts.list, 1)
    assert.equal(b.counts.ticket, 0)
    assert.match(b.container.textContent ?? '', /No active store links\./)
  } finally {
    await b.cleanup()
  }
})

test('grant 409 refetches release metadata without retrying the POST', async () => {
  const nextRelease = {
    ...baseRelease,
    distributionKind: 'sideload',
    buildNumber: 10,
    versionName: '2026.12.10',
    sha256: SOURCE_SHA,
    ipaPath: `/api/apple-app/10-${SOURCE_SHA}.ipa`,
    manifestPath: null,
    altstoreSourcePath: '/api/apple-app/altstore/{ticket}.json',
  }
  let current = { ...nextRelease, buildNumber: 9, versionName: '2026.12.9', sha256: SHA, ipaPath: `/api/apple-app/9-${SHA}.ipa` }
  const b = await mount({
    release: () => {
      const response = Response.json(current)
      if (current.sha256 === SHA) current = nextRelease
      return response
    },
    grant: () => Response.json({ error: 'Release changed', code: 'apple-release-changed' }, { status: 409 }),
  })
  try {
    await b.settle(() => !!b.buttonNamed('Add to SideStore'), 'sideload section')
    interceptHandoff(b)
    await b.fire(b.buttonNamed('Add to SideStore')!, 'click')
    await b.settle(() => b.counts.grant === 1 && b.counts.release >= 2, 'grant release refetch')
    await b.settle(() => !b.buttonNamed('Add to SideStore')!.disabled, 'grant button ready')
    assert.equal(b.counts.grant, 1)
    assert.match(b.container.textContent ?? '', /available release changed/i)
    assert.equal(b.query('a[href^="sidestore://"]'), null)
  } finally {
    await b.cleanup()
  }
})

test('long-lived store grants keep manual handoff and copy visible with bounded UI timers', async () => {
  for (const days of [30, 90]) {
    for (const blocked of [false, true]) {
      const copied: string[] = []
      const expiresAt = Date.now() + days * 24 * 60 * 60 * 1000
      const release = {
        ...baseRelease,
        distributionKind: 'sideload',
        manifestPath: null,
        altstoreSourcePath: '/api/apple-app/altstore/{ticket}.json',
      }
      const b = await mount({
        setup: (win) => {
          Object.defineProperty(win.navigator, 'clipboard', {
            value: {
              writeText: async (text: string) => {
                copied.push(text)
              },
            },
            configurable: true,
          })
        },
        release: () => Response.json(release),
        grant: () => Response.json(grantResponse({ expiresAt })),
      })
      try {
        await b.settle(() => !!b.buttonNamed('Add to AltStore'), 'sideload section')
        const handoff = interceptHandoff(b)
        if (blocked) handoff.block()
        await b.fire(b.buttonNamed('Add to AltStore')!, 'click')
        await b.settle(() => !!b.query('a[href^="altstore-classic://"]'), 'store handoff')
        await new Promise((resolve) => setTimeout(resolve, 80))
        const anchor = b.query<HTMLAnchorElement>('a[href^="altstore-classic://"]')
        assert.ok(anchor, `${days}-day grant lost its manual handoff`)
        assert.equal(anchor.getAttribute('referrerpolicy'), 'no-referrer')
        assert.equal(anchor.getAttribute('rel'), 'noreferrer')
        assert.ok(b.buttonNamed('Copy source link'))
        assert.match(b.container.textContent ?? '', new RegExp(new Date(expiresAt).toLocaleString().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
        await b.fire(b.buttonNamed('Copy source link')!, 'click')
        await b.settle(() => copied.length === 1, 'explicit copy')
        assert.equal(copied[0], `${ORIGIN}/api/apple-app/altstore/${SOURCE_TOKEN}.json`)
        if (blocked) assert.equal(handoff.opened.length, 0)
        else assert.equal(handoff.opened.length, 1)
      } finally {
        await b.cleanup()
      }
    }
  }
})

test('hidden and pagehide invalidate in-flight handoffs and overlapping clicks post once', async () => {
  for (const event of ['visibilitychange', 'pagehide'] as const) {
    let resolveTicket!: (response: Response) => void
    const pending = new Promise<Response>((done) => {
      resolveTicket = done
    })
    const b = await mount({
      setup: iphoneSetup,
      ticket: () => pending,
    })
    try {
      await b.settle(() => !!b.buttonNamed('Install on iPhone / iPad'), 'install button')
      const handoff = interceptHandoff(b)
      const button = b.buttonNamed('Install on iPhone / iPad')!
      await b.fire(button, 'click')
      await b.fire(button, 'click')
      await b.settle(() => b.counts.ticket === 1 && button.disabled, 'single pending request')
      assert.equal(b.counts.ticket, 1)
      if (event === 'visibilitychange') {
        Object.defineProperty(b.win.document, 'hidden', { configurable: true, get: () => true })
        await b.fire(b.win.document, 'visibilitychange')
        Object.defineProperty(b.win.document, 'hidden', { configurable: true, get: () => false })
        await b.fire(b.win.document, 'visibilitychange')
      } else {
        await b.fire(b.win, 'pagehide')
      }
      await b.settle(() => !b.buttonNamed('Install on iPhone / iPad')!.disabled, 'button after hide')
      resolveTicket(Response.json(ticketResponse()))
      await new Promise((resolve) => setTimeout(resolve, 80))
      assert.equal(handoff.opened.length, 0)
      assert.equal(b.query('a[href^="itms-services://"]'), null)
      assert.equal(b.buttonNamed('Install on iPhone / iPad')!.disabled, false)
    } finally {
      await b.cleanup()
    }
  }
})

test('a store grant interrupted by leaving the page is reconciled on return without a handoff or a second POST', async () => {
  const release = {
    ...baseRelease,
    distributionKind: 'sideload',
    manifestPath: null,
    altstoreSourcePath: '/api/apple-app/altstore/{ticket}.json',
  }
  for (const scenario of ['late success after pageshow', 'committed before pageshow', 'hidden then visible', 'late failure after pageshow', 'interrupted revoke'] as const) {
    let items: ReturnType<typeof grantItem>[] = scenario === 'interrupted revoke' ? [grantItem()] : []
    let respond!: (response: Response) => void
    const pending = new Promise<Response>((done) => {
      respond = done
    })
    const b = await mount({
      release: () => Response.json(release),
      grantsList: () => Response.json({ items }),
      grant: () => pending,
      deleteGrant: () => pending,
    })
    try {
      const handoff = interceptHandoff(b)
      const show = async (visible: boolean) => {
        Object.defineProperty(b.win.document, 'hidden', { configurable: true, get: () => !visible })
        Object.defineProperty(b.win.document, 'visibilityState', { configurable: true, get: () => (visible ? 'visible' : 'hidden') })
        await b.fire(b.win.document, 'visibilitychange')
      }
      const leave = () => (scenario === 'hidden then visible' ? show(false) : b.fire(b.win, 'pagehide'))
      const comeBack = () => (scenario === 'hidden then visible' ? show(true) : b.fire(b.win, 'pageshow'))
      const quiet = () => {
        const until = Date.now() + 80
        return b.settle(() => Date.now() >= until, 'quiet period')
      }
      if (scenario === 'interrupted revoke') {
        await b.settle(() => !!b.buttonNamed('Revoke'), 'listed grant')
        assert.equal(b.counts.list, 1)
        await b.fire(b.buttonNamed('Revoke')!, 'click')
        await b.settle(() => b.counts.delete === 1, 'revoke request')
        await leave()
        items = []
        await quiet()
        assert.equal(b.counts.list, 1, `${scenario}: no refetch while the page is away`)
        await comeBack()
        await b.settle(() => b.counts.list === 2 && !b.buttonNamed('Revoke'), 'revoked grant reconciled on return')
        respond(Response.json({ ok: true }))
        await b.settle(() => b.counts.list === 3, 'late revoke completion reconciled')
        await quiet()
        assert.equal(b.counts.list, 3)
        assert.equal(b.counts.delete, 1)
        assert.equal(b.container.textContent?.includes('Private store access revoked.'), false)
        continue
      }
      await b.settle(() => !!b.buttonNamed('Add to AltStore'), 'store actions')
      await b.settle(() => b.counts.list === 1, 'initial grant list')
      assert.equal(b.buttonNamed('Revoke'), undefined)
      await b.fire(b.buttonNamed('Add to AltStore')!, 'click')
      await b.settle(() => b.counts.grant === 1, 'grant request')
      await leave()
      if (scenario === 'committed before pageshow' || scenario === 'hidden then visible') items = [grantItem()]
      await quiet()
      assert.equal(b.counts.list, 1, `${scenario}: no refetch while the page is away`)
      await comeBack()
      await b.settle(() => b.counts.list >= 2, 'grant list refetched on return')
      await quiet()
      const returned = b.counts.list
      if (scenario !== 'hidden then visible') assert.equal(returned, 2, scenario)
      if (scenario === 'late success after pageshow') {
        assert.equal(b.buttonNamed('Revoke'), undefined)
        items = [grantItem()]
        respond(Response.json(grantResponse(), { status: 201 }))
        await b.settle(() => b.counts.list === returned + 1 && !!b.buttonNamed('Revoke'), 'late grant listed')
      } else if (scenario === 'late failure after pageshow') {
        items = [grantItem()]
        respond(Response.json({ error: 'Lantern is busy right now. Try again in a moment.' }, { status: 503 }))
        await b.settle(() => b.counts.list === returned + 1 && !!b.buttonNamed('Revoke'), 'committed grant listed after a failed response')
      } else {
        await b.settle(() => !!b.buttonNamed('Revoke'), 'committed grant listed on return')
        respond(Response.json(grantResponse(), { status: 201 }))
        await b.settle(() => b.counts.list === returned + 1, 'late completion reconciled again')
      }
      await quiet()
      assert.equal(b.counts.list, returned + 1, scenario)
      assert.equal(b.counts.grant, 1, 'the POST is never replayed')
      assert.equal(handoff.opened.length, 0, 'the suppressed handoff stays suppressed')
      assert.equal(b.query('a[href^="altstore"]'), null)
      assert.equal(b.query('a[href^="sidestore"]'), null)
      assert.equal(b.container.textContent?.includes('Handed to'), false)
      assert.equal(b.container.textContent?.includes('could not be created'), false)
      assert.equal(b.buttonNamed('Add to AltStore')!.disabled, false)
    } finally {
      await b.cleanup()
    }
  }
})

test('returning to the page refetches the grant list only when a grant write was interrupted', async () => {
  const release = {
    ...baseRelease,
    distributionKind: 'sideload',
    manifestPath: null,
    altstoreSourcePath: '/api/apple-app/altstore/{ticket}.json',
  }
  const b = await mount({ release: () => Response.json(release) })
  try {
    await b.settle(() => !!b.buttonNamed('Add to AltStore') && b.counts.list === 1, 'store actions')
    await b.fire(b.win, 'pagehide')
    await b.fire(b.win, 'pageshow')
    await b.fire(b.win, 'pagehide')
    await b.fire(b.win, 'pageshow')
    const until = Date.now() + 80
    await b.settle(() => Date.now() >= until, 'quiet period')
    assert.equal(b.counts.list, 1)
    assert.equal(b.counts.grant, 0)
  } finally {
    await b.cleanup()
  }
})

test('store link management is decoupled from sideload enrollment and reports failures distinctly', async () => {
  let items = [grantItem()]
  const b = await mount({
    release: () => Response.json(baseRelease),
    grantsList: () => Response.json({ items }),
    deleteGrant: () => {
      items = []
      return Response.json({ ok: true })
    },
  })
  try {
    await b.settle(() => !!b.buttonNamed('Revoke') && b.counts.list === 1, 'adhoc grants list')
    assert.ok(b.query('a[download]'))
    assert.equal(b.buttonNamed('Add to AltStore'), undefined)
    await b.fire(b.buttonNamed('Revoke')!, 'click')
    await b.settle(() => b.counts.delete === 1 && !b.buttonNamed('Revoke'), 'revoke from adhoc release')
    assert.match(b.container.textContent ?? '', /No active store links\./)
  } finally {
    await b.cleanup()
  }

  for (const handler of [
    () => Response.json({ error: 'Unavailable' }, { status: 503 }),
    () => Response.json({ items: 'malformed' }),
  ]) {
    const failed = await mount({ release: () => Response.json(baseRelease), grantsList: handler })
    try {
      await failed.settle(() => failed.counts.list === 1 && !failed.client.isFetching(), 'failed grants list')
      assert.match(failed.container.textContent ?? '', /Active store links could not be loaded\./)
      assert.doesNotMatch(failed.container.textContent ?? '', /No active store links\./)
      assert.equal(failed.buttonNamed('Revoke'), undefined)
    } finally {
      await failed.cleanup()
    }
  }

  const release = {
    ...baseRelease,
    distributionKind: 'sideload',
    manifestPath: null,
    altstoreSourcePath: '/api/apple-app/altstore/{ticket}.json',
  }
  let listCalls = 0
  const refreshing = await mount({
    release: () => Response.json(release),
    grantsList: () => {
      listCalls++
      if (listCalls === 1) return Response.json({ items: [grantItem()] })
      return Response.json({ error: 'Unavailable' }, { status: 503 })
    },
    grant: () => Response.json(grantResponse(), { status: 201 }),
  })
  try {
    await refreshing.settle(() => !!refreshing.buttonNamed('Revoke'), 'initial grants')
    interceptHandoff(refreshing)
    await refreshing.fire(refreshing.buttonNamed('Add to SideStore')!, 'click')
    await refreshing.settle(() => refreshing.counts.list >= 2 && !refreshing.client.isFetching(), 'failed refresh')
    assert.match(refreshing.container.textContent ?? '', /Active store links could not be loaded\./)
    assert.doesNotMatch(refreshing.container.textContent ?? '', /No active store links\./)
  } finally {
    await refreshing.cleanup()
  }
})

test('failed release refresh hides stale actions and enrollment changes clear handoff state', async () => {
  let releaseCalls = 0
  const stale = await mount({
    setup: iphoneSetup,
    release: () => {
      releaseCalls++
      if (releaseCalls === 1) return Response.json(baseRelease)
      return Response.json({ error: 'Not found' }, { status: 404 })
    },
    ticket: () => Response.json({ error: 'Changed', code: 'apple-release-changed' }, { status: 409 }),
  })
  try {
    await stale.settle(() => releaseCalls === 1 && !!stale.buttonNamed('Install on iPhone / iPad'), 'initial release')
    interceptHandoff(stale)
    await stale.fire(stale.buttonNamed('Install on iPhone / iPad')!, 'click')
    await stale.settle(() => releaseCalls >= 2 && !stale.client.isFetching(), 'failed release refetch')
    assert.equal(stale.query('a[download]'), null)
    assert.doesNotMatch(stale.container.textContent ?? '', /Get Lantern for iPhone & iPad/)
    assert.equal(stale.buttonNamed('Install on iPhone / iPad'), undefined)
  } finally {
    await stale.cleanup()
  }

  const sideload = {
    ...baseRelease,
    distributionKind: 'sideload',
    manifestPath: null,
    altstoreSourcePath: '/api/apple-app/altstore/{ticket}.json',
  }
  let sideloadCalls = 0
  const b = await mount({
    release: () => {
      sideloadCalls++
      if (sideloadCalls === 1) return Response.json(sideload)
      return Response.json({ ...sideload, altstoreSourcePath: null })
    },
    grant: () => Response.json(grantResponse(), { status: 201 }),
  })
  try {
    await b.settle(() => !!b.buttonNamed('Add to AltStore'), 'sideload with source')
    interceptHandoff(b)
    await b.fire(b.buttonNamed('Add to AltStore')!, 'click')
    await b.settle(() => !!b.query('a[href^="altstore-classic://"]'), 'store handoff')
    await act(async () => {
      await b.client.invalidateQueries({ queryKey: ['apple-app-release', 'home', 'member'] })
    })
    await b.settle(() => sideloadCalls >= 2 && b.query('a[href^="altstore-classic://"]') === null, 'enrollment change')
    assert.match(b.container.textContent ?? '', /Private store updates are unavailable on this server/)
    assert.equal(b.buttonNamed('Add to AltStore'), undefined)
  } finally {
    await b.cleanup()
  }
})

test('manual copy failure reveals a selectable live source link only while the grant is visible', async () => {
  const release = {
    ...baseRelease,
    distributionKind: 'sideload',
    manifestPath: null,
    altstoreSourcePath: '/api/apple-app/altstore/{ticket}.json',
  }
  const b = await mount({
    setup: (win) => {
      Object.defineProperty(win.navigator, 'clipboard', {
        value: {
          writeText: async () => {
            throw new Error('denied')
          },
        },
        configurable: true,
      })
    },
    release: () => Response.json(release),
    grant: () => Response.json(grantResponse(), { status: 201 }),
  })
  try {
    await b.settle(() => !!b.buttonNamed('Add to AltStore'), 'sideload section')
    interceptHandoff(b)
    await b.fire(b.buttonNamed('Add to AltStore')!, 'click')
    await b.settle(() => !!b.buttonNamed('Copy source link'), 'copy control')
    await b.fire(b.buttonNamed('Copy source link')!, 'click')
    await b.settle(() => !!b.query('input[aria-label="Private source link"]'), 'manual copy fallback')
    const input = b.query<HTMLInputElement>('input[aria-label="Private source link"]')!
    assert.equal(input.value, `${ORIGIN}/api/apple-app/altstore/${SOURCE_TOKEN}.json`)
    assert.match(b.container.textContent ?? '', /Select the source link below\./)
    assert.ok(b.buttonNamed('Select source link'))
    Object.defineProperty(b.win.document, 'hidden', { configurable: true, get: () => true })
    await b.fire(b.win.document, 'visibilitychange')
    await b.settle(() => !b.query('input[aria-label="Private source link"]'), 'hidden fallback discard')
    assert.equal(b.query('input[aria-label="Private source link"]'), null)
  } finally {
    await b.cleanup()
  }
})

test('signed releases with OTA disabled keep IPA downloads and store grant revocation working', async () => {
  for (const kind of ['adhoc', 'enterprise'] as const) {
    const release = { ...baseRelease, distributionKind: kind, manifestPath: null }
    assert.ok(validateAppleRelease(release, ORIGIN), kind)
    let grants = [{ id: GRANT_ID, createdAt: Date.now() - 60_000, expiresAt: Date.now() + 86_400_000 }]
    let revoked = 0
    const b = await mount({
      setup: iphoneSetup,
      release: () => Response.json(release),
      grantsList: () => Response.json({ items: grants }),
      deleteGrant: (path) => {
        assert.equal(path, `/api/apple-app/altstore-grants/${GRANT_ID}`)
        revoked++
        grants = []
        return Response.json({ ok: true })
      },
    })
    try {
      await b.settle(() => !!b.buttonNamed('Revoke'), `${kind} revoke`)
      assert.equal(b.buttonNamed('Install on iPhone / iPad'), undefined)
      assert.doesNotMatch(b.container.textContent ?? '', /Open this page in Safari on the registered device/)
      const download = b.query<HTMLAnchorElement>('a[download]')!
      assert.equal(download.getAttribute('href'), release.ipaPath)
      await b.fire(b.buttonNamed('Revoke')!, 'click')
      await b.settle(() => revoked === 1 && /No active store links\./.test(b.container.textContent ?? ''), `${kind} revoked`)
    } finally {
      await b.cleanup()
    }
  }
})

test('same-build OTA availability loss clears an open handoff and Refresh links reloads grants', async () => {
  let manifestPath: string | null = '/api/apple-app/manifest/{ticket}.plist'
  let grants: Array<{ id: string; createdAt: number; expiresAt: number }> = []
  let grantGets = 0
  const b = await mount({
    setup: iphoneSetup,
    release: () => Response.json({ ...baseRelease, manifestPath }),
    ticket: () => Response.json(ticketResponse()),
    grantsList: () => {
      grantGets++
      return Response.json({ items: grants })
    },
  })
  try {
    await b.settle(() => !!b.buttonNamed('Install on iPhone / iPad') && !!b.buttonNamed('Refresh links'), 'initial ota')
    interceptHandoff(b)
    await b.fire(b.buttonNamed('Install on iPhone / iPad')!, 'click')
    await b.settle(() => !!b.query('a[href^="itms-services://"]'), 'handoff visible')
    manifestPath = null
    await b.client.refetchQueries({ queryKey: ['apple-app-release'] })
    await b.settle(() => !b.query('a[href^="itms-services://"]') && !b.buttonNamed('Install on iPhone / iPad'), 'handoff cleared')
    grants = [{ id: GRANT_ID, createdAt: Date.now() - 10_000, expiresAt: Date.now() + 86_400_000 }]
    const before = grantGets
    await b.fire(b.buttonNamed('Refresh links')!, 'click')
    await b.settle(() => grantGets > before && !!b.buttonNamed('Revoke'), 'refreshed grants')
  } finally {
    await b.cleanup()
  }
})

test('Android download section continues to render its existing copy', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const instance = await browser({ raw: '' } as never, () => <AndroidDownloadSection />, {
    queryClient: client,
    before: (path) => {
      if (path === '/api/bootstrap') return Response.json({ profiles: [member], activeProfile: member })
      assert.equal(path, '/api/android-app/release')
      return Response.json({
        schemaVersion: 1,
        packageName: 'local.lantern.client',
        versionCode: 12,
        versionName: '2026.12.2',
        sizeBytes: 9 * 1024 * 1024,
        sha256: SHA,
        apkPath: `/api/android-app/12-${SHA}.apk`,
      })
    },
  })
  try {
    await instance.settle(() => !!instance.query('a[download]'), 'Android download')
    assert.match(instance.container.textContent ?? '', /Get Lantern for Android/)
  } finally {
    await instance.cleanup()
    client.clear()
  }
})

const pause = (milliseconds: number) =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, milliseconds))
  })

test('strict IPv4 home servers accept the highest octet and refuse the next value', () => {
  for (const accepted of ['https://192.0.2.255', 'https://192.0.2.255:8443']) {
    assert.ok(validateAppleRelease({ ...baseRelease, homeServer: accepted }, accepted), accepted)
  }
  for (const rejected of ['https://192.0.2.256', 'https://192.0.2.256:8443']) {
    assert.equal(validateAppleRelease({ ...baseRelease, homeServer: rejected }, rejected), null, rejected)
  }
})

test('a signed-in profile on plain HTTP still requests no release once bootstrap has settled', async () => {
  const b = await mount({
    url: 'http://lantern.local/',
    release: () => {
      assert.fail('requested the Apple release over plain HTTP')
    },
  })
  try {
    await b.settle(() => b.sent.some((request) => request.path === '/api/bootstrap'), 'bootstrap request')
    await pause(250)
    assert.equal(b.counts.release, 0)
    assert.doesNotMatch(b.container.textContent ?? '', /Get Lantern for iPhone & iPad/)
  } finally {
    await b.cleanup()
  }
})

test('the manual install anchor stays available after the handoff while the ticket is live', async () => {
  const b = await mount({
    setup: iphoneSetup,
    ticket: () => Response.json(ticketResponse()),
  })
  try {
    await b.settle(() => !!b.buttonNamed('Install on iPhone / iPad'), 'install button')
    interceptHandoff(b)
    await b.fire(b.buttonNamed('Install on iPhone / iPad')!, 'click')
    await b.settle(() => !!b.query('a[href^="itms-services://"]'), 'manual install anchor')
    await pause(250)
    assert.ok(b.query('a[href^="itms-services://"]'))
  } finally {
    await b.cleanup()
  }
})

test('the settings page offers the Apple app beside the Android one', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const instance = await browser({ raw: '' } as never, () => <LibraryPage />, {
    queryClient: client,
    url: 'https://lantern.local/settings',
    before: (path) => {
      if (path === '/api/bootstrap')
        return Response.json({
          accounts: [{ id: 'home', name: 'Home', username: 'home', isAdmin: false }],
          profiles: [member],
          activeProfile: member,
          demo: false,
          acquisition: false,
          jellyfinMigration: false,
          recordingsConfigured: false,
          allowSignup: false,
        })
      if (path === '/api/apple-app/release') return Response.json(baseRelease)
      if (path === '/api/apple-app/altstore-grants') return Response.json({ items: [] })
      return Response.json({ error: 'Not found.' }, { status: 404 })
    },
  })
  try {
    await instance.settle(
      () => /Get Lantern for iPhone & iPad/.test(instance.container.textContent ?? ''),
      'Apple section on the settings page',
    )
  } finally {
    await instance.cleanup()
    client.clear()
  }
})

test('the document asks browsers to send no referrer', () => {
  const head = (RootRoute.options.head as () => { meta: Array<Record<string, string>> })()
  assert.ok(head.meta.some((entry) => entry.name === 'referrer' && entry.content === 'no-referrer'))
})
