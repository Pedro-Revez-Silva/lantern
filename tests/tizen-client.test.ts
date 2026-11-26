import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Window } from 'happy-dom'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { TvApp } from '../clients/tizen/main.ts'
import type { AvPlay } from '../clients/tizen/avplay.ts'
import { Store, id, digest } from '../src/server/store.ts'
import {
  createAccount,
  attachAccount,
  selectProfile,
  profiles,
  active,
} from '../src/server/domain.ts'
import { approvePairing } from '../src/server/tv-devices.ts'
import { handleRequest } from '../src/server/http.ts'
import { video } from './helpers/acquisition.ts'
import type { KeyManager } from '../clients/tizen/credentials.ts'
import { detachGrant } from '../src/server/sessions.ts'
import { tvFixture, guideXml, listing } from './helpers/tv.ts'
import { refreshTv, tvGuide, classifyChannel } from '../src/server/tv.ts'

test('packaged TV flow pairs, selects a profile, requests a title, opens authenticated AVPlay media and saves progress on remote Back', async () => {
  await mkdir(resolve('.data/test-tmp'), { recursive: true })
  const root = await mkdtemp(resolve('.data/test-tmp/tizen-client-'))
  const store = new Store(':memory:', { mediaRoot: root, playbackCacheRoot: join(root, 'cache') })
  const win = new Window({ url: 'file:///lantern/index.html' })
  const saved = {
    window: Object.getOwnPropertyDescriptor(globalThis, 'window'),
    document: Object.getOwnPropertyDescriptor(globalThis, 'document'),
    fetch: globalThis.fetch,
  }
  let app: TvApp | undefined
  try {
    const password = 'public-tv-dom-fixture',
      account = await createAccount(store, 'native-owner', password, 'Household')
    const raw = id() + id(),
      device = digest(raw)
    store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
    attachAccount(store, device, account)
    const owner = profiles(store, device)[0]
    await selectProfile(store, device, owner.id)
    store.run(
      "INSERT INTO profiles (id,account_id,name,avatar,age_limit) VALUES ('child',?,'Child','blue',8)",
      account,
    )
    store.run(
      "INSERT INTO titles (id,name,age_rating,year) VALUES ('movie','Fixture film',12,2026),('request','Request fixture',12,2026)",
    )
    await video(root, 'eng', 'film.mp4', '640x360')
    store.run(
      "INSERT INTO files (id,title_id,path,mime,duration,resolution) VALUES ('file','movie',?,'video/mp4',0.5,'360p')",
      join(root, 'film.mp4'),
    )
    win.document.body.innerHTML =
      '<main id="app"></main><div id="controls"></div><p id="message"></p><div id="captions"></div><div id="position"></div>'
    Object.defineProperty(globalThis, 'window', { configurable: true, value: win })
    Object.defineProperty(globalThis, 'document', { configurable: true, value: win.document })
    let offline = false
    globalThis.fetch = async (input, init) => {
      if (offline) throw new Error('Isolated fixture is offline')
      const headers = new Headers(init?.headers)
      headers.set('Origin', 'null')
      return handleRequest(store, new Request(String(input), { ...init, headers }))
    }
    let nativeState = 'NONE',
      time = 0,
      media = '',
      cookie = '',
      authenticatedManifest = false
    let listener: Parameters<AvPlay['setListener']>[0] = {}
    const native: AvPlay = {
      open: (url) => {
        media = url
        nativeState = 'IDLE'
      },
      close: () => {
        nativeState = 'NONE'
      },
      stop: () => {
        nativeState = 'IDLE'
      },
      pause: () => {
        nativeState = 'PAUSED'
      },
      play: () => {
        nativeState = 'PLAYING'
      },
      getState: () => nativeState,
      getDuration: () => 500,
      getCurrentTime: () => time,
      setDisplayRect: () => {},
      setDisplayMethod: () => {},
      setStreamingProperty: (name, value) => {
        if (name === 'COOKIE') cookie = value
      },
      setListener: (value) => {
        listener = value
      },
      prepareAsync: (success, failure) => {
        void handleRequest(store, new Request(media, { headers: { Cookie: cookie } }))
          .then(async (response) => {
            authenticatedManifest = response.ok && (await response.text()).startsWith('#EXTM3U')
            if (!authenticatedManifest) {
              failure('media authentication failed')
              return
            }
            nativeState = 'READY'
            success()
          })
          .catch(failure)
      },
      seekTo: (ms) => {
        time = ms
      },
      setSilentSubtitle: () => {},
      getTotalTrackInfo: () => [],
      getCurrentStreamInfo: () => [],
      setSelectTrack: () => {},
    }
    ;(win as unknown as globalThis.Window).webapis = { avplay: native }
    const secrets = new Map<string, string>()
    const keymanager: KeyManager = {
      getData: ({ name }) => {
        if (!secrets.has(name)) throw { name: 'NotFoundError' }
        return secrets.get(name)!
      },
      removeData: ({ name }) => {
        if (!secrets.delete(name)) throw { name: 'NotFoundError' }
      },
      saveData: (name, value, _password, done) => {
        secrets.set(name, value)
        done()
      },
    }
    ;(win as unknown as globalThis.Window).tizen = { keymanager }
    const wait = async (check: () => boolean) => {
      const end = Date.now() + 10000
      while (!check()) {
        if (Date.now() > end)
          assert.fail('TV view did not reach expected state: ' + win.document.body.textContent)
        await new Promise((resolveWait) => setTimeout(resolveWait, 20))
      }
    }
    const button = (text: string) => {
      const value = Array.from(win.document.querySelectorAll('button')).find(
        (el) => el.textContent === text,
      )
      assert.ok(value, `Missing button: ${text}`)
      value.click()
    }
    app = new TvApp('http://lantern.local')
    await app.start()
    const pair = store.one('SELECT code FROM tv_pairing')!
    await approvePairing(store, device, active(store, device), pair.code, password)
    await wait(() => win.document.querySelector('h1')?.textContent === 'Who’s watching?')
    button('Household')
    await wait(
      () =>
        !!Array.from(win.document.querySelectorAll('.card')).find((el) =>
          el.textContent?.includes('Request fixture'),
        ),
    )
    Array.from(win.document.querySelectorAll('button'))
      .find((el) => el.classList.contains('card') && el.textContent?.includes('Request fixture'))!
      .click()
    await wait(() => win.document.querySelector('h1')?.textContent === 'Request fixture')
    button('Request to watch')
    await wait(() => win.document.querySelector('h1')?.textContent === 'Request Request fixture?')
    button('Confirm request')
    await wait(
      () =>
        !!store.one("SELECT id FROM interests WHERE title_id='request' AND profile_id=?", owner.id),
    )
    await wait(
      () =>
        !!Array.from(win.document.querySelectorAll('button')).find(
          (el) => el.textContent === 'Title details',
        ),
    )
    win.document.dispatchEvent(new win.KeyboardEvent('keydown', { keyCode: 10009 }))
    await wait(() => win.document.querySelector('h1')?.textContent === 'My requests.')
    button('Library')
    await wait(
      () =>
        !!Array.from(win.document.querySelectorAll('.card')).find((el) =>
          el.textContent?.includes('Fixture film'),
        ),
    )
    Array.from(win.document.querySelectorAll('button'))
      .find((el) => el.classList.contains('card') && el.textContent?.includes('Fixture film'))!
      .click()
    await wait(() => win.document.querySelector('h1')?.textContent === 'Fixture film')
    button('Play')
    await wait(() => nativeState === 'PLAYING')
    assert.equal(authenticatedManifest, true)
    time = 200
    listener.oncurrentplaytime?.(time)
    win.document.dispatchEvent(new win.KeyboardEvent('keydown', { keyCode: 10009 }))
    await wait(
      () =>
        win.document.querySelector('h1')?.textContent === 'Fixture film' &&
        !win.document.body.classList.contains('playing'),
    )
    assert.equal(
      store.one("SELECT position FROM progress WHERE profile_id=? AND item_id='movie'", owner.id)
        ?.position,
      0.2,
    )
    assert.equal(nativeState, 'NONE')
    assert.equal(
      store.one('SELECT COUNT(*) n FROM viewing_sessions WHERE profile_id=?', owner.id)?.n,
      1,
    )
    button('Resume')
    await wait(() => nativeState === 'PLAYING')
    time = 500
    listener.oncurrentplaytime?.(time)
    listener.onstreamcompleted?.()
    await wait(
      () =>
        store.one("SELECT completed FROM progress WHERE profile_id=? AND item_id='movie'", owner.id)
          ?.completed === 1 && nativeState === 'NONE',
    )
    await wait(
      () =>
        !!Array.from(win.document.querySelectorAll('button')).find(
          (el) => el.textContent === 'Play again',
        ),
    )
    assert.equal(secrets.size, 1)
    await app.dispose()
    app = new TvApp('http://lantern.local')
    offline = true
    await app.start()
    assert.equal(secrets.size, 1)
    offline = false
    button('Retry connection')
    await wait(() => win.document.querySelector('h1')?.textContent === 'Who’s watching?')
    assert.equal(win.document.querySelector('h1')?.textContent, 'Who’s watching?')
    assert.equal(store.one('SELECT COUNT(*) n FROM tv_pairing')!.n, 0)
    assert.equal(store.one('SELECT COUNT(*) n FROM native_devices')!.n, 1)
    assert.equal(
      store.one(
        'SELECT active_profile_id FROM devices WHERE token IN (SELECT device_token FROM native_devices)',
      )!.active_profile_id,
      null,
    )
    button('Household')
    await wait(() => !!win.document.querySelector('.card'))
    const tv = store.one('SELECT device_token FROM native_devices')!
    detachGrant(store, tv.device_token, account)
    button('My requests')
    await wait(() => win.document.querySelector('h1')?.textContent === 'Connect your TV')
    await wait(() => !!store.one('SELECT code FROM tv_pairing'))
    assert.equal(secrets.size, 0)
  } finally {
    await app?.dispose()
    store.close()
    await win.happyDOM.abort()
    for (const name of ['window', 'document'] as const) {
      if (saved[name]) Object.defineProperty(globalThis, name, saved[name]!)
      else Reflect.deleteProperty(globalThis, name)
    }
    globalThis.fetch = saved.fetch
    await rm(root, { recursive: true, force: true })
  }
})

test('TV client schedules a padded guide programme, stops it with confirmation and browses recording pages through the native API', async (t) => {
  const f = await tvFixture(t)
  f.store.options.recordingsRoot = join(f.root, 'archive')
  f.state.playlistId = 'guide-family'
  const start = Math.ceil(Date.now() / 1000) * 1000 + 600000
  f.state.guide = guideXml(listing(start, start + 1800000, 'Future family'))
  await refreshTv(f.store, true)
  const channel = (await tvGuide(f.store, f.owner)).channels[0]
  classifyChannel(f.store, f.owner, channel.id, 6)
  const win = new Window({ url: 'file:///lantern/index.html' })
  const saved = {
    window: Object.getOwnPropertyDescriptor(globalThis, 'window'),
    document: Object.getOwnPropertyDescriptor(globalThis, 'document'),
    fetch: globalThis.fetch,
  }
  let app: TvApp | undefined
  try {
    win.document.body.innerHTML =
      '<main id="app"></main><div id="controls"></div><p id="message"></p><div id="captions"></div><div id="position"></div>'
    Object.defineProperty(globalThis, 'window', { configurable: true, value: win })
    Object.defineProperty(globalThis, 'document', { configurable: true, value: win.document })
    globalThis.fetch = async (input, init) => {
      if (new URL(String(input)).origin !== 'http://lantern.local') return saved.fetch(input, init)
      const headers = new Headers(init?.headers)
      headers.set('Origin', 'null')
      return handleRequest(f.store, new Request(String(input), { ...init, headers }))
    }
    const wait = async (check: () => boolean) => {
      const end = Date.now() + 10000
      while (!check()) {
        if (Date.now() > end)
          assert.fail('TV DVR view did not reach expected state: ' + win.document.body.textContent)
        await new Promise((done) => setTimeout(done, 20))
      }
    }
    const button = (text: string) => {
      const found = Array.from(win.document.querySelectorAll('button')).find(
        (b) => b.textContent === text,
      )
      assert.ok(found, `Missing TV DVR button: ${text}`)
      found.click()
    }
    app = new TvApp('http://lantern.local')
    await app.start()
    await approvePairing(
      f.store,
      f.device,
      f.owner,
      f.store.one('SELECT code FROM tv_pairing')!.code,
      'public-guide-fixture',
    )
    await wait(() => win.document.querySelector('h1')?.textContent === 'Who’s watching?')
    button('Guide admin')
    await wait(() => win.document.querySelector('h1')?.textContent === 'Your library.')
    button('Live TV')
    await wait(() => !!win.document.querySelector('.grid button'))
    ;(win.document.querySelector('.grid button') as unknown as HTMLButtonElement).click()
    await wait(
      () =>
        !!Array.from(win.document.querySelectorAll('button')).find(
          (b) => b.textContent === 'Record Future family',
        ),
    )
    button('Record Future family')
    await wait(() => win.document.querySelector('h1')?.textContent === 'Record Future family?')
    Array.from(win.document.querySelectorAll('input')).find(
      (input) => input.getAttribute('aria-label') === 'Minutes before',
    )!.value = '2'
    Array.from(win.document.querySelectorAll('input')).find(
      (input) => input.getAttribute('aria-label') === 'Minutes after',
    )!.value = '5'
    ;(
      win.document.querySelector(
        'input[aria-label="Recording priority (0–100)"]',
      ) as unknown as HTMLInputElement
    ).value = '75'
    button('Confirm recording')
    await wait(() => !!f.store.one('SELECT id FROM dvr_recordings'))
    await wait(
      () =>
        !!Array.from(win.document.querySelectorAll('button')).find(
          (b) => b.textContent === 'Stop recording',
        ),
    )
    const row = f.store.one('SELECT * FROM dvr_recordings')!
    assert.equal(row.padding_before, 120)
    assert.equal(row.padding_after, 300)
    assert.equal(row.starts_at, start - 120000)
    assert.equal(row.priority, 75)
    button('Change recording priority')
    await wait(() => win.document.querySelector('h1')?.textContent === 'Recording priority')
    ;(
      win.document.querySelector(
        'input[aria-label="Recording priority (0–100)"]',
      ) as unknown as HTMLInputElement
    ).value = '90'
    button('Save priority')
    await wait(
      () => f.store.one('SELECT priority FROM dvr_recordings WHERE id=?', row.id)!.priority === 90,
    )
    await wait(() => win.document.querySelector('h1')?.textContent === 'Future family')
    button('Stop recording')
    await wait(() => win.document.querySelector('h1')?.textContent === 'Stop this recording?')
    button('Confirm')
    await wait(
      () =>
        f.store.one('SELECT state FROM dvr_recordings WHERE id=?', row.id)!.state === 'cancelled',
    )
    await wait(() => win.document.querySelector('h1')?.textContent === 'Future family')
    for (let i = 0; i < 55; i++)
      f.store.run(
        "INSERT INTO dvr_recordings (id,profile_id,channel_id,title,starts_at,ends_at,age_rating,source_key,state,created_at,updated_at) VALUES (?,?,?,?,0,1000,6,'fixture','complete',0,0)",
        id(),
        f.owner.id,
        channel.id,
        'Older ' + i,
      )
    win.document.dispatchEvent(new win.KeyboardEvent('keydown', { keyCode: 10009 }))
    await wait(
      () =>
        !!Array.from(win.document.querySelectorAll('button')).find(
          (b) => b.textContent === 'Older recordings',
        ),
    )
    button('Older recordings')
    await wait(
      () =>
        !!Array.from(win.document.querySelectorAll('button')).find(
          (b) => b.textContent === 'Newer recordings',
        ),
    )
    assert.equal(
      Array.from(win.document.querySelectorAll('button')).filter((b) =>
        b.textContent?.startsWith('Older '),
      ).length,
      6,
    )
  } finally {
    await app?.dispose()
    await win.happyDOM.abort()
    for (const name of ['window', 'document'] as const) {
      if (saved[name]) Object.defineProperty(globalThis, name, saved[name]!)
      else Reflect.deleteProperty(globalThis, name)
    }
    globalThis.fetch = saved.fetch
  }
})
