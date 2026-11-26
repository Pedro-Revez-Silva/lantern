/**
 * Samsung recording media management harness (docs/recording-retention-samsung.md):
 * the packaged TvApp in happy-dom, the production handleRequest and on-disk
 * SQLite. Only the transport (lost, held, refused, rewritten or 404 replies)
 * and the TV key manager (an in-memory fake that can fail or hold corrupt
 * data) are instrumented. Nothing is decoded or played; this is not AVPlay,
 * browser or physical-device acceptance.
 */
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { Window } from 'happy-dom'
import { TvApp } from '../../clients/tizen/main.ts'
import { handleRequest } from '../../src/server/http.ts'
import { approvePairing } from '../../src/server/tv-devices.ts'
import { active, attachAccount } from '../../src/server/domain.ts'
import { digest, id, type Store } from '../../src/server/store.ts'

/** A Tizen key manager stand-in shared across app reloads. */
export function fakeKeyManager() {
  const data = new Map<string, string>()
  const control = { failSave: false, failRead: false }
  return {
    data,
    control,
    api: {
      getData(alias: { name: string }) {
        if (control.failRead) throw Object.assign(new Error('read'), { name: 'UnknownError' })
        const value = data.get(alias.name)
        if (value === undefined)
          throw Object.assign(new Error('missing'), { name: 'NotFoundError' })
        return value
      },
      removeData(alias: { name: string }) {
        if (!data.delete(alias.name))
          throw Object.assign(new Error('missing'), { name: 'NotFoundError' })
      },
      saveData(
        name: string,
        value: string,
        _password: string | null,
        success: () => void,
        failure: (e: unknown) => void,
      ) {
        if (control.failSave || data.has(name)) return void failure(new Error('save'))
        data.set(name, value)
        success()
      },
    },
    /** The unconfirmed-write records currently stored (newest slot). */
    pending() {
      let best: { seq: number; entries: any[] } | null = null
      for (const [name, raw] of data)
        if (name.startsWith('lantern.tv.recording-pending.v1.')) {
          const value = JSON.parse(raw)
          if (!best || value.seq > best.seq) best = value
        }
      return best?.entries ?? []
    },
  }
}
export type FakeKeyManager = ReturnType<typeof fakeKeyManager>

export type Plan = {
  /** Throw after the handler answered (a lost committed reply). */
  lose?: RegExp
  /** Wait before handling. */
  hold?: { path: RegExp; gate: Promise<void> }
  /** Replace the answer body (a crossed or malformed reply). */
  rewrite?: { path: RegExp; body: (original: any) => unknown }
  /** Answer 404 'Unknown endpoint.' without reaching the handler (older server). */
  missing?: RegExp
}

/** The globals before any TV app existed; every cleanup restores exactly these. */
const original = {
  window: Object.getOwnPropertyDescriptor(globalThis, 'window'),
  document: Object.getOwnPropertyDescriptor(globalThis, 'document'),
  fetch: globalThis.fetch,
}
export async function tvApp(
  t: TestContext,
  f: { store: Store; device: string },
  options: { profile: string; password: string; keys?: FakeKeyManager | null },
) {
  const win = new Window({ url: 'file:///lantern/index.html' })
  win.document.body.innerHTML =
    '<main id="app"></main><div id="controls"></div><p id="message"></p><div id="captions"></div><div id="position"></div>'
  if (options.keys) {
    ;(win as any).tizen = { keymanager: options.keys.api }
    // A remembered native TV credential in the key manager, so the app skips
    // pairing (TV pairing is rate limited per process, 10 per minute).
    if (!options.keys.data.has('lantern.tv.device.v1')) {
      const raw = id() + id(),
        token = digest(raw),
        expiresAt = Date.now() + 86400000
      f.store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', token, expiresAt)
      f.store.run('INSERT INTO native_devices VALUES (?,?)', token, Date.now())
      attachAccount(f.store, token, active(f.store, f.device).accountId)
      options.keys.data.set(
        'lantern.tv.device.v1',
        JSON.stringify({ version: 1, origin: 'http://lantern.local', token: raw, expiresAt }),
      )
    }
  }
  Object.defineProperty(globalThis, 'window', { configurable: true, value: win })
  Object.defineProperty(globalThis, 'document', { configurable: true, value: win.document })
  const plan: Plan = {}
  const sent: { path: string; method: string; body: string | null; profile: string | null }[] = []
  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    const method = init?.method ?? 'GET'
    const key = `${url.pathname}${url.search} ${method}`
    const headers = new Headers(init?.headers)
    sent.push({
      path: url.pathname + url.search,
      method,
      body: typeof init?.body === 'string' ? init.body : null,
      profile: headers.get('X-Lantern-Profile'),
    })
    if (plan.missing?.test(key))
      return new Response(JSON.stringify({ error: 'Unknown endpoint.' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      })
    if (plan.hold?.path.test(key)) await plan.hold.gate
    headers.set('Origin', 'null')
    const response = await handleRequest(f.store, new Request(url, { ...init, headers }))
    if (plan.lose?.test(key)) {
      plan.lose = undefined
      throw new TypeError('Failed to fetch')
    }
    if (plan.rewrite?.path.test(key)) {
      const original = await response.json()
      return new Response(JSON.stringify(plan.rewrite.body(original)), {
        status: response.status,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    return response
  }
  globalThis.fetch = transport
  const app = new TvApp('http://lantern.local')
  t.after(async () => {
    // Several apps may share one test: each disposes inside its own window
    // and transport, then the pre-test globals come back.
    Object.defineProperty(globalThis, 'window', { configurable: true, value: win })
    Object.defineProperty(globalThis, 'document', { configurable: true, value: win.document })
    globalThis.fetch = transport
    try {
      await app.dispose()
      await win.happyDOM.abort()
    } finally {
      for (const name of ['window', 'document'] as const) {
        if (original[name]) Object.defineProperty(globalThis, name, original[name]!)
        else Reflect.deleteProperty(globalThis, name)
      }
      globalThis.fetch = original.fetch
    }
  })
  const doc = win.document
  const text = () => doc.body.textContent ?? ''
  const h1 = () => doc.querySelector('h1')?.textContent ?? ''
  const message = () => doc.getElementById('message')?.textContent ?? ''
  const all = () => Array.from(doc.querySelectorAll('button'))
  const buttons = () => all().map((b) => b.textContent ?? '')
  const wait = async (check: () => boolean, what: string, timeout = 15000) => {
    const end = Date.now() + timeout
    while (!check()) {
      if (Date.now() > end) assert.fail(`TV did not reach ${what}: ${text()}`)
      await new Promise((done) => setTimeout(done, 15))
    }
  }
  const find = (label: string | RegExp) =>
    all().find((b) =>
      typeof label === 'string' ? b.textContent === label : label.test(b.textContent ?? ''),
    )
  /** Remote OK on a control: it takes focus, then activates. */
  const press = (label: string | RegExp) => {
    const found = find(label)
    assert.ok(found, `Missing TV button: ${label} in ${buttons().join(' | ')}`)
    found.focus()
    found.click()
  }
  const focused = () => (doc.activeElement as unknown as HTMLElement | null)?.textContent ?? ''
  const back = () => doc.dispatchEvent(new win.KeyboardEvent('keydown', { keyCode: 10009 }))
  const management = (prefix = '/api/manage/recording-') =>
    sent.filter((s) => s.path.startsWith(prefix))
  const writes = () => management().filter((s) => s.method === 'POST')
  await app.start()
  // A reload with a remembered TV credential (same fake key manager) skips pairing.
  const end = Date.now() + 500
  while (h1() !== 'Who’s watching?' && Date.now() < end)
    await new Promise((done) => setTimeout(done, 15))
  if (h1() !== 'Who’s watching?')
    await approvePairing(
      f.store,
      f.device,
      active(f.store, f.device),
      f.store.one('SELECT code FROM tv_pairing ORDER BY rowid DESC LIMIT 1')!.code,
      options.password,
    )
  await wait(() => h1() === 'Who’s watching?', 'profile picker')
  press(options.profile)
  await wait(() => buttons().includes('Recordings'), 'home')
  const schedule = async () => {
    press('Recordings')
    await wait(() => buttons().includes('Recording conflicts and priorities'), 'recordings')
    press('Recording conflicts and priorities')
    await wait(
      () => h1() === 'Recording schedule' && buttons().includes('Refresh schedule'),
      'schedule',
    )
  }
  const manage = async () => {
    await schedule()
    press('Recording media management')
    await wait(
      () => h1() === 'Recording media management' && buttons().includes('Refresh'),
      'management',
    )
  }
  return {
    app,
    win,
    plan,
    sent,
    text,
    h1,
    message,
    buttons,
    wait,
    find,
    press,
    focused,
    back,
    management,
    writes,
    schedule,
    manage,
  }
}
