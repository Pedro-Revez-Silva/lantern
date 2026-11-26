/**
 * TV settings aggregate of shared provider reads. JSX needs Bun:
 *   bun test --preload ./tests/helpers/bun-vite-url.mjs ./tests/provider-hls-pooling-web.test.tsx
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { renderToStaticMarkup } from 'react-dom/server'
import { ProviderHlsStatus } from '../src/components/tv-settings.tsx'
import type { TvTuners } from '../src/lib/types.ts'

const tuners = (providerHls: TvTuners['providerHls']): TvTuners => ({
  limit: 2,
  used: 1,
  viewers: 2,
  cacheBytes: 0,
  cacheLimit: 0,
  videoMode: 'adaptive',
  videoModeError: null,
  channels: [],
  providerHls,
})

test('TV settings show only aggregate shared-read counts, and nothing before the first read', () => {
  assert.equal(renderToStaticMarkup(<ProviderHlsStatus tuners={tuners(null)} />), '')
  assert.equal(renderToStaticMarkup(<ProviderHlsStatus tuners={tuners(undefined)} />), '')
  const html = renderToStaticMarkup(
    <ProviderHlsStatus
      tuners={tuners({
        entries: 2,
        inFlight: 1,
        waiting: 1,
        readers: 2,
        reservedBytes: 3 * 1048576,
        limits: {
          entries: 64,
          subscribers: 256,
          perEntry: 32,
          bytes: 64 * 1048576,
          resourceBytes: 16 * 1048576,
          manifestBytes: 4_000_000,
        },
        started: 9,
        shared: 5,
        declined: 1,
        bypassed: 2,
      })}
    />,
  )
  const text = html.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ')
  assert.match(
    text,
    /1 in progress · 3 requests attached · 3 of 64 MB reserved · 5 requests served/,
  )
  assert.match(text, /2 sent directly while sharing was full/)
  assert.match(text, /does not limit provider connections/)
})
