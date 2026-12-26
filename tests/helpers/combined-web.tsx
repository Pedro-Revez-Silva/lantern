/**
 * happy-dom harness for the combined-episode web tests against the production
 * handler (a shared copy of the one in tests/combined-episodes-web.test.tsx).
 * JSX and dynamic imports need Bun:
 *   bun test --preload ./tests/helpers/bun-vite-url.mjs ./tests/<name>-web.test.tsx
 */
import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import { Window } from 'happy-dom'
import { act, type ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from '@tanstack/react-router'
import { handleRequest } from '../../src/server/http.ts'
import type { combinedFixture } from './combined-episodes.ts'

const GLOBALS = [
  'window',
  'document',
  'navigator',
  'location',
  'history',
  'HTMLElement',
  'HTMLIFrameElement',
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
  'HTMLInputElement',
  'HTMLButtonElement',
  'HTMLTextAreaElement',
  'HTMLSelectElement',
  'HTMLFormElement',
  'HTMLFieldSetElement',
  'HTMLLabelElement',
  'HTMLAnchorElement',
  'ShadowRoot',
  'FocusEvent',
  'PointerEvent',
  'InputEvent',
  'NodeFilter',
  'ResizeObserver',
  'matchMedia',
  'getSelection',
]
function install(win: Window) {
  for (const name of GLOBALS) {
    const value = (win as unknown as Record<string, unknown>)[name]
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value: typeof value === 'function' && /^[a-z]/.test(name) ? value.bind(win) : value,
    })
  }
}

export type Hooks = {
  queryClient?: QueryClient
  /** Called before the handler; return a Response to answer instead. */
  before?: (path: string, method: string) => Promise<Response | void> | Response | void
  /** Called with the handler's answer; may throw to simulate a lost reply. */
  after?: (path: string, method: string, response: Response) => Promise<Response> | Response
  initialEntry?: string
  url?: string
  setup?: (win: Window) => void
}
export async function browser(
  f: Awaited<ReturnType<typeof combinedFixture>>,
  element: () => ReactNode,
  hooks: Hooks = {},
) {
  const win = new Window({ url: hooks.url ?? 'http://lantern.local/' })
  hooks.setup?.(win)
  const origin = win.location.origin
  const media = win.HTMLMediaElement.prototype as unknown as Record<string, unknown>
  // happy-dom shares these prototypes across windows and test files.
  // Restore every stub so later live-player tests retain real paused state.
  const mediaDescriptors = new Map(
    ['canPlayType', 'play', 'pause', 'load'].map((name) => [
      name,
      Object.getOwnPropertyDescriptor(media, name),
    ]),
  )
  media.canPlayType = () => 'maybe'
  media.play = () => Promise.resolve()
  media.pause = () => {}
  media.load = () => {}
  const dialog = win.HTMLDialogElement.prototype as unknown as Record<string, unknown>
  const dialogDescriptors = new Map(
    ['showModal', 'close'].map((name) => [name, Object.getOwnPropertyDescriptor(dialog, name)]),
  )
  dialog.showModal = function (this: { open: boolean }) {
    this.open = true
  }
  dialog.close = function (this: { open: boolean }) {
    this.open = false
  }
  const previous = new Map(
    GLOBALS.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]),
  )
  install(win)
  ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
  const savedFetch = globalThis.fetch
  const sent: { path: string; method: string; body: Record<string, unknown> | null }[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), origin)
    const headers = new Headers(init?.headers)
    headers.set('Cookie', `lantern_device=${f.raw}`)
    headers.set('Origin', origin)
    const method = init?.method ?? 'GET'
    sent.push({
      path: url.pathname + url.search,
      method,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
    })
    const early = await hooks.before?.(url.pathname, method)
    if (early) return early
    const { signal: _signal, keepalive: _keepalive, ...rest } = init ?? {}
    const response = await handleRequest(f.store, new Request(url.href, { ...rest, headers }))
    return hooks.after ? hooks.after(url.pathname, method, response) : response
  }) as typeof fetch
  // Loaded after the DOM exists, like the other web tests (React DOM detects
  // `input` event support when it first loads).
  const { createRoot } = await import('react-dom/client')
  const { AppProvider } = await import('../../src/lib/client.tsx')
  const client =
    hooks.queryClient ??
    new QueryClient({
      defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
    })
  const router = createRouter({
    routeTree: createRootRoute({ component: () => <AppProvider>{element()}</AppProvider> }),
    history: createMemoryHistory({ initialEntries: [hooks.initialEntry ?? '/'] }),
  })
  const container = win.document.createElement('div')
  win.document.body.appendChild(container)
  const root = createRoot(container as unknown as HTMLElement)
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <RouterProvider router={router as never} />
      </QueryClientProvider>,
    )
  })
  const settle = async (check: () => boolean, what: string) => {
    const end = Date.now() + 20000
    while (!check()) {
      if (Date.now() > end) assert.fail(`Did not reach ${what}: ${container.textContent}`)
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20))
      })
    }
  }
  const query = <T,>(selector: string) =>
    win.document.querySelector(selector) as unknown as T | null
  const fire = async (target: unknown, type: string, init: Record<string, unknown> = {}) => {
    await act(async () => {
      ;(target as EventTarget).dispatchEvent(
        new win.MouseEvent(type, { bubbles: true, ...init }) as unknown as Event,
      )
    })
  }
  const buttonNamed = (text: string | RegExp) =>
    Array.from(win.document.querySelectorAll('button')).find((b) =>
      typeof text === 'string' ? b.textContent?.trim() === text : text.test(b.textContent ?? ''),
    ) as unknown as HTMLButtonElement | undefined
  const click = async (text: string | RegExp) => {
    const button = buttonNamed(text)
    assert.ok(
      button,
      `Missing button ${text}: ${Array.from(win.document.querySelectorAll('button'))
        .map((b) => b.textContent)
        .join(' | ')}`,
    )
    await act(async () => button.click())
  }
  const type = async (input: HTMLInputElement | HTMLSelectElement, value: string) => {
    const select = input.tagName === 'SELECT'
    const setter = Object.getOwnPropertyDescriptor(
      select ? win.HTMLSelectElement.prototype : win.HTMLInputElement.prototype,
      'value',
    )!.set!
    await act(async () => {
      setter.call(input, value)
      input.dispatchEvent(
        new win.Event(select ? 'change' : 'input', { bubbles: true }) as unknown as Event,
      )
    })
  }
  let mounted = true
  /** Unmounts the app (like leaving the page) while the fetch hooks stay installed. */
  const unmount = async () => {
    if (!mounted) return
    mounted = false
    await act(async () => root.unmount())
  }
  const cleanup = async () => {
    await unmount()
    if (!hooks.queryClient) client.clear()
    await win.happyDOM.abort()
    for (const [prototype, descriptors] of [
      [media, mediaDescriptors],
      [dialog, dialogDescriptors],
    ] as const) {
      for (const [name, descriptor] of descriptors) {
        if (descriptor) Object.defineProperty(prototype, name, descriptor)
        else Reflect.deleteProperty(prototype, name)
      }
    }
    globalThis.fetch = savedFetch
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
  }
  return {
    win,
    container,
    router,
    sent,
    settle,
    query,
    fire,
    click,
    type,
    buttonNamed,
    unmount,
    cleanup,
  }
}
/** The web app asks to pick a profile when a device sees several; keep exactly one. */
export function singleProfile(f: Awaited<ReturnType<typeof combinedFixture>>) {
  f.store.run("UPDATE profiles SET disabled=1 WHERE id='child'")
  f.store.run(
    'DELETE FROM device_accounts WHERE device_token=? AND account_id=(SELECT account_id FROM profiles WHERE id=?)',
    f.device,
    f.guestId,
  )
}
/** Bun's node:test shim: collect cleanups ourselves. */
export function context() {
  const cleanups: (() => unknown)[] = []
  return {
    t: { after: (fn: () => unknown) => cleanups.push(fn) } as unknown as TestContext,
    done: async () => {
      for (const fn of cleanups.reverse()) await fn()
    },
  }
}
