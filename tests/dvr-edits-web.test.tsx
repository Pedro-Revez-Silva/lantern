import { handleRequest } from '../src/server/http.ts'
/**
 * Web trimmed-copy review/confirm/progress flow. JSX needs Bun:
 *   bun test --preload ./tests/helpers/bun-vite-url.mjs ./tests/dvr-edits-web.test.tsx
 * Real SQLite, DVR capture and FFmpeg trim worker through the production HTTP handler.
 */
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { Window } from 'happy-dom'
import { act } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from '@tanstack/react-router'
import { recordingDetails, editRecordingMetadata } from '../src/server/dvr.ts'
import { settleDvrEdits } from '../src/server/dvr-edits.ts'
import { editRangeProblem } from '../src/lib/dvr-edits.ts'
import { capturedFixture } from './helpers/dvr-edits.ts'

test(
  'web trim dialog reviews exact frames, ignores stale reviews, queues only a confirmed range and links the saved copy',
  { timeout: 180000 },
  async () => {
    assert.equal(editRangeProblem(2 / 24, 26 / 24, 16), '', '24 exact frames remain a valid second')
    assert.match(editRangeProblem(2 / 24, 25 / 24, 16), /at least one second/)
    const cleanups: (() => unknown)[] = []
    const context = { after: (fn: () => unknown) => cleanups.unshift(fn) } as unknown as TestContext
    const previous = new Map<string, PropertyDescriptor | undefined>()
    const savedFetch = globalThis.fetch
    try {
      const f = await capturedFixture(context, { seconds: 16 })
      f.store.run('UPDATE profiles SET disabled=1 WHERE id=?', f.child.id)
      const recording = recordingDetails(f.store, f.owner, f.recording)

      const win = new Window({ url: 'http://lantern.local/recording/x' })
      for (const name of [
        'window',
        'document',
        'navigator',
        'location',
        'history',
        'HTMLElement',
        'HTMLDialogElement',
        'HTMLVideoElement',
        'Element',
        'Node',
        'Text',
        'DocumentFragment',
        'Event',
        'KeyboardEvent',
        'MouseEvent',
        'CustomEvent',
        'MutationObserver',
        'getComputedStyle',
        'scrollTo',
        'requestAnimationFrame',
        'cancelAnimationFrame',
        'localStorage',
        'sessionStorage',
        'CSS',
      ]) {
        previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
        const value = (win as unknown as Record<string, unknown>)[name]
        Object.defineProperty(globalThis, name, {
          configurable: true,
          writable: true,
          value: typeof value === 'function' && /^[a-z]/.test(name) ? value.bind(win) : value,
        })
      }
      ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
      const sent: { path: string; method: string; body: Record<string, unknown> | null }[] = []
      let hold: null | ((path: string) => Promise<void> | undefined) = null
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), 'http://lantern.local')
        if (url.origin !== 'http://lantern.local') return savedFetch(input, init)
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null
        sent.push({ path: url.pathname, method: init?.method ?? 'GET', body })
        await hold?.(url.pathname)
        return handleRequest(
          f.store,
          f.request(
            url.pathname.slice('/api/'.length) + url.search,
            init?.method ?? 'GET',
            body ?? undefined,
          ),
        )
      }) as typeof fetch

      const { createRoot } = await import('react-dom/client')
      const { AppProvider } = await import('../src/lib/client.tsx')
      const { RecordingTrims } = await import('../src/components/dvr-edits.tsx')
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
      })
      const rootRoute = createRootRoute({
        component: () => (
          <AppProvider>
            <video aria-label={`${recording.title} recording player`} />
            <RecordingTrims recording={recording} />
          </AppProvider>
        ),
      })
      const router = createRouter({
        routeTree: rootRoute,
        history: createMemoryHistory({ initialEntries: ['/'] }),
      })
      const container = win.document.createElement('div')
      win.document.body.appendChild(container)
      const reactRoot = createRoot(container as unknown as HTMLElement)
      cleanups.unshift(async () => {
        await act(async () => reactRoot.unmount())
        client.clear()
        await settleDvrEdits(f.store)
        await win.happyDOM.abort()
      })
      await act(async () => {
        reactRoot.render(
          <QueryClientProvider client={client}>
            <RouterProvider router={router as never} />
          </QueryClientProvider>,
        )
      })
      const text = () => win.document.body.textContent ?? ''
      const settle = async (check: () => boolean, what: string, timeout = 20000) => {
        const end = Date.now() + timeout
        while (!check()) {
          if (Date.now() > end) assert.fail(`Web trims did not reach ${what}: ${text()}`)
          await act(async () => {
            await new Promise((r) => setTimeout(r, 20))
          })
        }
      }
      const buttonNamed = (name: string) =>
        Array.from(win.document.querySelectorAll('button')).find(
          (b) => b.textContent?.trim() === name,
        ) as unknown as HTMLButtonElement | undefined
      const click = async (name: string) => {
        const button = buttonNamed(name)
        assert.ok(button, `Missing button ${name}`)
        await act(async () => button.click())
      }
      const input = (label: string) =>
        win.document.querySelector(`input[aria-label="${label}"]`) as unknown as HTMLInputElement
      const type = async (field: HTMLInputElement, value: string) => {
        const setter = Object.getOwnPropertyDescriptor(
          win.HTMLInputElement.prototype,
          'value',
        )!.set!
        await act(async () => {
          setter.call(field, value)
          field.dispatchEvent(new win.Event('input', { bubbles: true }) as unknown as Event)
        })
      }
      const previews = () => sent.filter((r) => r.path === '/api/recording-edits/preview')
      const creates = () =>
        sent.filter((r) => r.path === '/api/recording-edits' && r.method === 'POST')

      await settle(() => !!buttonNamed('Create a trimmed copy'), 'trim action')
      await click('Create a trimmed copy')
      await settle(() => !!input('Trim start'), 'dialog')
      assert.match(text(), /saves the chosen frames as a new recording/)
      assert.match(
        text(),
        /This recording, its\s+media and everyone’s viewing history stay exactly as they are/,
      )

      // Local validation sends nothing.
      await type(input('Trim start'), '5')
      await type(input('Trim end'), '2')
      await click('Review frames')
      await settle(() => /end must be after the start/.test(text()), 'range error')
      assert.equal(previews().length, 0)

      // Player position fills a field.
      const video = win.document.querySelector('video') as unknown as HTMLVideoElement
      Object.defineProperty(video, 'currentTime', { configurable: true, value: 1.02 })
      await click('Start at player position')
      assert.equal(input('Trim start').value, '0:01.020')
      await type(input('Trim end'), '0:03.5')
      await click('Review frames')
      await settle(() => /\(frame 24\)/.test(text()), 'review')
      assert.match(text(), /Starts on the frame shown at 0:01\.000/)
      assert.match(text(), /Stops before the frame shown at 0:03\.500 \(frame 84\)/)
      assert.match(text(), /320×180 H\.264 SDR/)
      assert.match(text(), /English \(en\)/)
      assert.match(text(), /Português \(pt\)/)
      // The safe choice takes focus.
      assert.equal(win.document.activeElement?.textContent, 'Keep original only')
      // Normalised inputs show the actual frame boundaries.
      assert.equal(input('Trim start').value, '0:01.000')

      // Editing after a review invalidates it.
      await type(input('Trim end'), '0:04')
      assert.ok(!buttonNamed('Create trimmed copy'))
      // A slow review overtaken by a newer edit is ignored.
      let release!: () => void
      hold = (path) =>
        path === '/api/recording-edits/preview'
          ? new Promise<void>((r) => (release = r))
          : undefined
      await click('Review frames')
      await settle(() => typeof release === 'function', 'held review')
      await type(input('Trim end'), '0:05')
      hold = null
      await act(async () => release())
      await act(async () => new Promise((r) => setTimeout(r, 100)))
      assert.ok(!buttonNamed('Create trimmed copy'), 'stale review must not appear')
      assert.equal(input('Trim end').value, '0:05')

      await click('Review frames')
      await settle(() => !!buttonNamed('Create trimmed copy'), 'fresh review')
      await click('Start +1 frame')
      await settle(() => /\(frame 25\)/.test(text()), 'nudged review')
      assert.ok(/Stops before the frame shown at 0:05\.000 \(frame 120\)/.test(text()))
      const confirmed = previews().at(-1)!
      await click('Create trimmed copy')
      await settle(() => creates().length === 1 && !input('Trim start'), 'queued')
      assert.equal(creates()[0].body!.start, confirmed.body!.start)
      assert.equal(creates()[0].body!.end, 5)
      assert.match(creates()[0].body!.confirmation as string, /^[a-f0-9]{64}$/)
      assert.match(text(), /Trim queued/)
      assert.ok(!/Saved as a new recording/.test(text()))

      // Progress then the saved copy link, without reloading the page.
      // query-core disables refetchInterval when it loads before a window exists
      // (as here), so the test performs the 4-second poll tick itself.
      const deadline = Date.now() + 120000
      while (!/Saved as a new recording/.test(text())) {
        if (Date.now() > deadline) assert.fail(`Web trims did not reach saved: ${text()}`)
        await act(async () => {
          await new Promise((r) => setTimeout(r, 1000))
          await client.refetchQueries({ queryKey: ['recording-edits'] })
        })
      }
      const job = f.store.one('SELECT * FROM dvr_edit_jobs')!
      assert.equal(job.state, 'complete')
      const link = Array.from(win.document.querySelectorAll('a')).find(
        (a) => a.textContent === 'Open copy',
      )
      assert.equal(link?.getAttribute('href'), `/recording/${job.copy_id}`)
      // Frames 25..119 after the one-frame nudge.
      assert.equal(job.frames, 95)
      assert.match(text(), /95 frames/)

      // A change to the original between review and confirmation is refused readably.
      await click('Create a trimmed copy')
      await settle(() => !!input('Trim start'), 'second dialog')
      await type(input('Trim start'), '3.3')
      await type(input('Trim end'), '9.71')
      await click('Review frames')
      await settle(() => !!buttonNamed('Create trimmed copy'), 'second review')
      assert.match(text(), /about 154 frames/)
      assert.match(text(), /Stops before the frame shown at 0:09\.708 \(frame 233\)/)
      assert.equal(input('Trim end').value, '0:09.708')
      // Editing only the start must retain the exact end, not reparse its rounded display.
      await type(input('Trim start'), '3.3')
      assert.ok(!buttonNamed('Create trimmed copy'))
      await click('Review frames')
      await settle(() => !!buttonNamed('Create trimmed copy'), 'fractional re-review')
      assert.match(text(), /about 154 frames/)
      assert.match(text(), /Stops before the frame shown at 0:09\.708 \(frame 233\)/)
      assert.ok(Math.abs(Number(previews().at(-1)!.body!.end) - 233 / 24) < 1e-9)
      // The other direction, after a frame nudge: 80/24 rounds down to 3.333.
      await click('Start +1 frame')
      await settle(
        () => /Starts on the frame shown at 0:03\.333 \(frame 80\)/.test(text()),
        'fractional nudge',
      )
      await type(input('Trim end'), '9.71')
      await click('Review frames')
      await settle(() => !!buttonNamed('Create trimmed copy'), 'end-only re-review')
      assert.match(text(), /Starts on the frame shown at 0:03\.333 \(frame 80\)/)
      assert.match(text(), /Stops before the frame shown at 0:09\.708 \(frame 233\)/)
      assert.ok(Math.abs(Number(previews().at(-1)!.body!.start) - 80 / 24) < 1e-9)
      editRecordingMetadata(f.store, f.owner, f.recording, {
        title: 'Renamed elsewhere',
        description: recording.description,
      })
      await click('Create trimmed copy')
      await settle(() => /Review the trim again/.test(text()), 'stale confirmation')
      assert.ok(!buttonNamed('Create trimmed copy'))
      assert.equal(f.store.one('SELECT COUNT(*) n FROM dvr_edit_jobs')!.n, 1)
      // Keep original only closes without sending anything.
      await click('Review frames')
      await settle(() => !!buttonNamed('Keep original only'), 'third review')
      const before = sent.length
      await click('Keep original only')
      await settle(() => !input('Trim start'), 'closed')
      assert.equal(
        sent.filter((r) => r.method === 'POST').length,
        sent.slice(0, before).filter((r) => r.method === 'POST').length,
      )
      assert.equal(f.store.one('SELECT COUNT(*) n FROM dvr_recordings')!.n, 2)
    } finally {
      for (const cleanup of cleanups) await cleanup()
      globalThis.fetch = savedFetch
      for (const [name, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor)
        else Reflect.deleteProperty(globalThis, name)
      }
    }
  },
)
