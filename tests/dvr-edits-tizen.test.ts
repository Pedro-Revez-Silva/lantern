import { handleRequest } from '../src/server/http.ts'
// Samsung/Tizen trimmed-copy flow through the packaged TV client, real SQLite,
// the production DVR capture and trim worker. Only the TV boundary (DOM, fetch
// transport, remote keys) is simulated. Trim routes use the production HTTP handler.
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { Window } from 'happy-dom'
import { TvApp } from '../clients/tizen/main.ts'
import { approvePairing } from '../src/server/tv-devices.ts'
import { saveRecordingProgress, recordingDetails } from '../src/server/dvr.ts'
import { settleDvrEdits } from '../src/server/dvr-edits.ts'
import type { Store } from '../src/server/store.ts'
import { capturedFixture } from './helpers/dvr-edits.ts'

async function tvHarness(t: TestContext, store: Store) {
  const win = new Window({ url: 'file:///lantern/index.html' })
  const saved = {
    window: Object.getOwnPropertyDescriptor(globalThis, 'window'),
    document: Object.getOwnPropertyDescriptor(globalThis, 'document'),
    fetch: globalThis.fetch,
  }
  win.document.body.innerHTML =
    '<main id="app"></main><div id="controls"></div><p id="message"></p><div id="captions"></div><div id="position"></div>'
  Object.defineProperty(globalThis, 'window', { configurable: true, value: win })
  Object.defineProperty(globalThis, 'document', { configurable: true, value: win.document })
  const control = {
    hold: null as null | ((path: string, method: string) => Promise<void> | undefined),
    requests: [] as string[],
  }
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input))
    if (url.origin !== 'http://lantern.local') return saved.fetch(input, init)
    const method = init?.method ?? 'GET'
    control.requests.push(`${method} ${url.pathname}`)
    await control.hold?.(url.pathname, method)
    const headers = new Headers(init?.headers)
    headers.set('Origin', 'null')
    return handleRequest(store, new Request(String(input), { ...init, headers }))
  }
  const app = new TvApp('http://lantern.local')
  t.after(async () => {
    control.hold = null
    await app.dispose()
    await win.happyDOM.abort()
    for (const name of ['window', 'document'] as const) {
      if (saved[name]) Object.defineProperty(globalThis, name, saved[name]!)
      else Reflect.deleteProperty(globalThis, name)
    }
    globalThis.fetch = saved.fetch
  })
  const doc = win.document
  const text = () => doc.body.textContent ?? ''
  const h1 = () => doc.querySelector('h1')?.textContent ?? ''
  const message = () => doc.getElementById('message')?.textContent ?? ''
  const buttons = () => Array.from(doc.querySelectorAll('button')).map((b) => b.textContent ?? '')
  const find = (label: string) =>
    Array.from(doc.querySelectorAll('button')).find((b) => b.textContent === label)
  const wait = async (check: () => boolean, what = 'expected state', timeout = 30000) => {
    const end = Date.now() + timeout
    while (!check()) {
      if (Date.now() > end) assert.fail(`TV view did not reach ${what}: ${text()}`)
      await new Promise((done) => setTimeout(done, 15))
    }
  }
  const button = (label: string) => {
    const found = find(label)
    assert.ok(found, `Missing TV button: ${label} in ${buttons().join(' | ')}`)
    found.click()
  }
  const startsWith = (prefix: string) => {
    const found = Array.from(doc.querySelectorAll('button')).find((b) =>
      b.textContent?.startsWith(prefix),
    )
    assert.ok(found, `Missing TV button starting with: ${prefix} in ${buttons().join(' | ')}`)
    return found
  }
  const input = (label: string) =>
    doc.querySelector(`input[aria-label="${label}"]`) as unknown as HTMLInputElement | null
  const setInput = (label: string, value: string) => {
    const found = input(label)
    assert.ok(found, `Missing TV input: ${label}`)
    found.value = value
  }
  const back = () => doc.dispatchEvent(new win.KeyboardEvent('keydown', { keyCode: 10009 }))
  const focused = () => doc.activeElement
  const settle = async () => {
    for (let i = 0; i < 10; i++) await new Promise((done) => setTimeout(done, 10))
  }
  return {
    app,
    control,
    doc,
    text,
    h1,
    message,
    buttons,
    find,
    wait,
    button,
    startsWith,
    input,
    setInput,
    back,
    focused,
    settle,
  }
}

test(
  'Samsung recording details review a frame-exact trim, ignore stale replies after Back, follow the job in place and open an independent copy',
  { timeout: 180000 },
  async (t) => {
    const f = await capturedFixture(t, { seconds: 8 })
    saveRecordingProgress(f.store, f.owner, f.recording, { position: 5, completed: false })
    const ui = await tvHarness(t, f.store)
    await ui.app.start()
    await approvePairing(
      f.store,
      f.device,
      f.owner,
      f.store.one('SELECT code FROM tv_pairing')!.code,
      'public-guide-fixture',
    )
    await ui.wait(() => ui.h1() === 'Who’s watching?', 'profile picker')
    ui.button('Guide admin')
    await ui.wait(() => ui.h1() === 'Your library.', 'library')
    ui.button('Recordings')
    const title = recordingDetails(f.store, f.owner, f.recording).title
    await ui.wait(() => !!ui.find(`${title} · partial · Resume`), 'recording list')
    ui.button(`${title} · partial · Resume`)
    await ui.wait(() => !!ui.find('Create trimmed copy'), 'trim action')
    assert.ok(ui.find('Resume recording'))
    ui.button('Create trimmed copy')
    await ui.wait(() => ui.h1() === 'Create a trimmed copy', 'range page')
    assert.equal(ui.focused(), ui.input('Trim start'))
    assert.match(ui.text(), /stay exactly as they are/)
    // Defaults to the whole recording (its longest track, here audio).
    assert.match(ui.input('Trim end')!.value, /^0:08\.0\d\d$/)

    // Invalid input is refused locally: no review request.
    ui.setInput('Trim start', '5')
    ui.setInput('Trim end', '2')
    const sent = ui.control.requests.length
    ui.button('Review frames')
    await ui.wait(() => /end must be after the start/.test(ui.message()), 'range error')
    assert.equal(ui.control.requests.length, sent)

    ui.setInput('Trim start', '1.02')
    ui.setInput('Trim end', '0:03.5')
    ui.button('Review frames')
    await ui.wait(() => ui.h1() === 'Review trimmed copy', 'review page')
    assert.match(ui.text(), /frame shown at 0:01\.000 \(frame 24\)/)
    assert.match(ui.text(), /Stops before the frame shown at 0:03\.500 \(frame 84\)/)
    assert.match(ui.text(), /320×180 H\.264 SDR/)
    assert.match(ui.text(), /English \(en\) · Re-encoded/)
    assert.match(ui.text(), /Português \(pt\) · Re-encoded/)
    // The safe choice is first and focused.
    assert.equal(ui.focused()?.textContent, 'Keep original only')
    assert.equal(ui.buttons()[0], 'Keep original only')

    // A slow one-frame nudge must not replace the page the viewer went Back to.
    let release!: () => void
    ui.control.hold = (path, method) =>
      path === '/api/recording-edits/preview' && method === 'POST'
        ? new Promise<void>((done) => (release = done))
        : undefined
    ui.button('Start +1 frame')
    await ui.wait(() => typeof release === 'function', 'held nudge')
    ui.back()
    await ui.wait(() => ui.h1() === 'Create a trimmed copy', 'back to range')
    const rangeHeading = ui.doc.querySelector('h1')
    ui.control.hold = null
    release()
    await ui.settle()
    assert.equal(ui.doc.querySelector('h1'), rangeHeading)
    assert.equal(ui.h1(), 'Create a trimmed copy')
    assert.equal(ui.input('Trim start')!.value, '1.02')

    // Confirm; a slow confirmation after Back does not navigate either.
    ui.button('Review frames')
    await ui.wait(() => ui.h1() === 'Review trimmed copy', 'review again')
    let confirm!: () => void
    ui.control.hold = (path, method) =>
      path === '/api/recording-edits' && method === 'POST'
        ? new Promise<void>((done) => (confirm = done))
        : undefined
    ui.button('Create trimmed copy')
    await ui.wait(() => typeof confirm === 'function', 'held confirmation')
    ui.back()
    await ui.wait(() => ui.h1() === 'Create a trimmed copy', 'back during confirmation')
    const heading = ui.doc.querySelector('h1')
    ui.control.hold = null
    confirm()
    await ui.wait(() => f.store.one('SELECT COUNT(*) n FROM dvr_edit_jobs')!.n === 1, 'job row')
    await ui.settle()
    assert.equal(ui.doc.querySelector('h1'), heading)
    assert.ok(!/Trim queued/.test(ui.message()))

    // Recording details follow the job in place and offer the copy without moving focus.
    ui.button('Cancel')
    await ui.wait(() => !!ui.doc.querySelector('[data-trim-job]'), 'job line')
    const detailsHeading = ui.doc.querySelector('h1')
    const focusBefore = ui.focused()
    await ui.wait(() => !!ui.find('Open copy · 0:01.000–0:03.500'), 'copy button', 90000)
    await settleDvrEdits(f.store)
    assert.equal(ui.doc.querySelector('h1'), detailsHeading)
    assert.equal(ui.focused(), focusBefore)
    assert.match(ui.doc.querySelector('[data-trim-job]')!.textContent!, /Saved as a new recording/)
    ui.button('Open copy · 0:01.000–0:03.500')
    const job = f.store.one('SELECT * FROM dvr_edit_jobs')!
    await ui.wait(() => ui.h1() === job.copy_title, 'copy details')
    assert.match(ui.text(), /Trimmed copy \(0:01\.000–0:03\.500\) of/)
    // The copy has its own (empty) position: no inherited resume point.
    assert.ok(ui.find('Play recording'))
    assert.ok(!ui.find('Resume recording'))
    assert.equal(recordingDetails(f.store, f.owner, job.copy_id).position, 0)
    ui.button('Open original recording')
    await ui.wait(() => ui.h1() === title && !!ui.find('Resume recording'), 'original details')
    assert.equal(recordingDetails(f.store, f.owner, f.recording).position, 5)
  },
)

test(
  'Samsung trim controls are only offered to profiles that may trim',
  { timeout: 120000 },
  async (t) => {
    const f = await capturedFixture(t, { seconds: 6 })
    const ui = await tvHarness(t, f.store)
    await ui.app.start()
    await approvePairing(
      f.store,
      f.device,
      f.owner,
      f.store.one('SELECT code FROM tv_pairing')!.code,
      'public-guide-fixture',
    )
    await ui.wait(() => ui.h1() === 'Who’s watching?', 'profile picker')
    ui.button('Child')
    await ui.wait(() => ui.h1() === 'Your library.', 'library')
    ui.button('Recordings')
    const title = recordingDetails(f.store, f.owner, f.recording).title
    await ui.wait(() => !!ui.find(`${title} · partial`), 'recording list')
    ui.button(`${title} · partial`)
    await ui.wait(() => !!ui.find('Play recording'), 'details')
    await ui.settle()
    assert.ok(!ui.find('Create trimmed copy'))
    assert.ok(!/Trimming unavailable/.test(ui.text()))
  },
)
