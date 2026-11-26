/**
 * Downloader identification UI. JSX needs Bun:
 *   bun test --preload ./tests/helpers/bun-vite-url.mjs ./tests/transmission-web.test.tsx
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { renderToStaticMarkup } from 'react-dom/server'
import { DownloaderSummary, JobDownloaderNotice } from '../src/components/downloader-status.tsx'

test('the configured downloader is named without any address and unsupported selections are actionable', () => {
  assert.equal(
    renderToStaticMarkup(
      <DownloaderSummary
        status={{ backend: 'transmission', label: 'Transmission', ready: true }}
      />,
    ),
    '<p class="field-hint">Downloader: Transmission</p>',
  )
  assert.match(
    renderToStaticMarkup(
      <DownloaderSummary
        status={{ backend: 'transmission', label: 'Transmission', ready: false }}
      />,
    ),
    /needs attention/,
  )
  assert.match(
    renderToStaticMarkup(
      <DownloaderSummary
        status={{ backend: null, label: 'Unsupported downloader selection', ready: false }}
      />,
    ),
    /role="status".*qbittorrent or transmission/,
  )
  assert.equal(renderToStaticMarkup(<DownloaderSummary />), '')
})

test('jobs bound to another downloader configuration explain why they are frozen', () => {
  const changed = renderToStaticMarkup(
    <JobDownloaderNotice
      downloader={{
        backend: 'transmission',
        label: 'Transmission',
        binding: 'changed',
        legacy: false,
      }}
    />,
  )
  assert.match(changed, /role="status"/)
  assert.match(changed, /Tracked by Transmission under a different downloader configuration/)
  assert.match(changed, /will not refresh, import or resubmit/)
  assert.match(
    renderToStaticMarkup(
      <JobDownloaderNotice
        downloader={{
          backend: 'qbittorrent',
          label: 'qBittorrent',
          binding: 'current',
          legacy: true,
        }}
      />,
    ),
    /Tracked by qBittorrent \(recorded before downloader selection\)/,
  )
  assert.match(
    renderToStaticMarkup(
      <JobDownloaderNotice
        downloader={{
          backend: 'qbittorrent',
          label: 'qBittorrent',
          binding: 'unconfigured',
          legacy: false,
        }}
      />,
    ),
    /Complete the downloader configuration/,
  )
})
