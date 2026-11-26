/**
 * Web display tests. JSX needs Bun:
 *   bun test --preload ./tests/helpers/bun-vite-url.mjs ./tests/subtitle-evidence-web.test.tsx
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { Window } from 'happy-dom'
import { act } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { handleRequest } from '../src/server/http.ts'
import { routeSubtitleEvidence } from '../src/server/subtitle-evidence.ts'
import { parseSubtitleEvidence, type SubtitleEvidence } from '../src/lib/subtitle-evidence.ts'
import {
  captionBytes,
  evidenceFixture,
  mediaBytes,
  sha256,
  writeOwner,
} from './helpers/subtitle-evidence.ts'

const GLOBALS = [
  'window',
  'document',
  'navigator',
  'location',
  'history',
  'HTMLElement',
  'Element',
  'Node',
  'Text',
  'DocumentFragment',
  'Event',
  'CustomEvent',
  'MutationObserver',
  'getComputedStyle',
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'localStorage',
  'sessionStorage',
]

test('evidence note and live HTTP hook render conservative wording for the selected caption only', async () => {
  const fx = await evidenceFixture('web')
  const win = new Window({ url: 'http://lantern.local/' })
  const previous = new Map<string, PropertyDescriptor | undefined>()
  for (const name of GLOBALS) {
    previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
    const value = (win as unknown as Record<string, unknown>)[name]
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value: typeof value === 'function' && /^[a-z]/.test(name) ? value.bind(win) : value,
    })
  }
  ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
  const savedFetch = globalThis.fetch
  const sent: string[] = []
  try {
    fx.store.run(
      "INSERT INTO titles (id,name,kind,age_rating,year) VALUES ('film','Fixture film','movie',12,2026)",
    )
    const media = await mediaBytes(join(fx.root, 'Film', 'a.mp4'), 'a')
    fx.store.run(
      "INSERT INTO files (id,title_id,path,mime) VALUES ('film-a','film',?,'video/mp4')",
      media,
    )
    const en = await captionBytes(join(fx.root, 'Film', 'a.subtitler.en.srt'), 'Hello.')
    const pt = await captionBytes(join(fx.root, 'Film', 'a.pt-PT.srt'), 'Olá.')
    fx.store.run(
      "INSERT INTO subtitles (id,file_id,path,language,label) VALUES ('en','film-a',?,'en','English'),('pt','film-a',?,'pt-PT','Português (Portugal)')",
      en,
      pt,
    )
    writeOwner(fx.catalogue, [
      { path: media, language: 'en', output: en, sha: await sha256(en) },
      {
        path: media,
        language: 'pt-PT',
        output: pt,
        sha: await sha256(pt),
        data: {
          content: { status: 'translated_text_unverified' },
          timing: { method: 'ffsubsync_vad' },
        },
      },
    ])
    const routed = await routeSubtitleEvidence({
      store: fx.store,
      current: fx.profile(),
      fresh: () => fx.profile(),
      method: 'GET',
      path: 'subtitle-evidence/film',
      query: new URLSearchParams('file=film-a'),
    })
    const evidence = parseSubtitleEvidence(routed!.body)
    assert.deepEqual([...evidence.keys()], ['en', 'pt'])

    const { createRoot } = await import('react-dom/client')
    const { SubtitleEvidenceNote, useSubtitleEvidence } =
      await import('../src/components/subtitle-evidence.tsx')
    const { AppProvider } = await import('../src/lib/client.tsx')
    const container = win.document.createElement('div')
    win.document.body.appendChild(container)
    const root = createRoot(container as unknown as HTMLElement)
    const show = async (
      map: Map<string, SubtitleEvidence>,
      captionId: string,
      language: string,
    ) => {
      await act(async () =>
        root.render(
          <SubtitleEvidenceNote evidence={map} captionId={captionId} language={language} />,
        ),
      )
      return container.textContent ?? ''
    }
    const sampled = await show(evidence, 'en', 'en')
    assert.match(sampled, /Sampled check/)
    assert.match(sampled, /a few short samples\. Not every line was checked\./)
    assert.equal(container.querySelector('[role=note]')?.getAttribute('data-evidence'), 'sampled')
    const translated = await show(evidence, 'pt', 'pt-PT')
    assert.match(translated, /Translation not checked/)
    assert.match(translated, /words were not checked against the audio/)
    assert.match(translated, /speech patterns, which does not check the words/)
    assert.match(translated, /Regional spelling and vocabulary were not checked/)
    for (const text of [sampled, translated]) {
      assert.ok(!/verified/i.test(text), text)
      assert.ok(!/\.srt|\.mp4|subtitler|opensubtitles|secret|sha/i.test(text), text)
    }
    assert.equal(await show(evidence, 'off', 'en'), '', 'off renders nothing')
    assert.equal(await show(evidence, 'embedded-2', 'en'), '', 'embedded tracks render nothing')
    assert.equal(await show(new Map(), 'en', 'en'), '', 'disabled evidence renders nothing')
    const unavailable = await show(
      parseSubtitleEvidence({
        enabled: true,
        captions: [
          { captionId: 'en', status: 'unavailable', timing: 'unknown', reason: 'changed' },
        ],
      }),
      'en',
      'en',
    )
    assert.match(
      unavailable,
      /No check record · The video or subtitle changed after it was checked\./,
    )
    assert.ok(!/Regional/.test(unavailable))

    // The mounted route and hook use the actual authenticated HTTP handler.
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://lantern.local')
      sent.push(`${init?.method ?? 'GET'} ${url.pathname}${url.search}`)
      const headers = new Headers(init?.headers)
      headers.set('Origin', 'http://lantern.local')
      headers.set('Cookie', `lantern_device=${fx.raw}`)
      return handleRequest(fx.store, new Request(url.href, { ...init, headers }))
    }) as typeof fetch
    let seen: Map<string, SubtitleEvidence> | undefined
    function Probe() {
      seen = useSubtitleEvidence('film', null, 'film-a')
      return <SubtitleEvidenceNote evidence={seen} captionId="en" language="en" />
    }
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <AppProvider>
            <Probe />
          </AppProvider>
        </QueryClientProvider>,
      ),
    )
    const end = Date.now() + 10000
    while (seen?.size !== 2 && Date.now() < end)
      await act(async () => new Promise((r) => setTimeout(r, 20)))
    const request = sent.find((s) => s.startsWith('GET /api/subtitle-evidence/'))
    assert.equal(request, 'GET /api/subtitle-evidence/film?file=film-a')
    assert.equal(seen?.size, 2)
    assert.match(container.textContent ?? '', /Sampled check/)
    assert.equal(
      sent.filter((s) => s.startsWith('GET /api/subtitle-evidence/')).length <= 1,
      true,
      'no retries',
    )
    await act(async () => root.unmount())
  } finally {
    fx.store.close()
    globalThis.fetch = savedFetch
    for (const [name, descriptor] of previous)
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else delete (globalThis as Record<string, unknown>)[name]
    await win.happyDOM.close()
    await rm(fx.scratch, { recursive: true, force: true })
  }
})
