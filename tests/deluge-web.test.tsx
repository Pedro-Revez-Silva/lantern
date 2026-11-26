/**
 * Deluge identification UI. JSX needs Bun:
 *   bun test --preload ./tests/helpers/bun-vite-url.mjs ./tests/deluge-web.test.tsx
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { renderToStaticMarkup } from 'react-dom/server'
import { DownloaderSummary, JobDownloaderNotice } from '../src/components/downloader-status.tsx'

test('Deluge is named by label only and unsupported selections list it', () => {
  assert.equal(
    renderToStaticMarkup(
      <DownloaderSummary status={{ backend: 'deluge', label: 'Deluge', ready: true }} />,
    ),
    '<p class="field-hint">Downloader: Deluge</p>',
  )
  assert.equal(
    renderToStaticMarkup(
      <DownloaderSummary status={{ backend: 'deluge', label: 'Deluge', ready: false }} />,
    ),
    '<p class="field-hint">Downloader: Deluge · its server configuration needs attention</p>',
  )
  assert.match(
    renderToStaticMarkup(
      <DownloaderSummary
        status={{ backend: null, label: 'Unsupported downloader selection', ready: false }}
      />,
    ),
    /role="status".*Select deluge, qbittorrent or transmission on\s+the server/,
  )
})

test('Deluge jobs explain frozen bindings without addresses or daemon names', () => {
  const changed = renderToStaticMarkup(
    <JobDownloaderNotice
      downloader={{ backend: 'deluge', label: 'Deluge', binding: 'changed', legacy: false }}
    />,
  )
  assert.match(changed, /role="status"/)
  assert.match(changed, /Tracked by Deluge under a different downloader configuration/)
  assert.match(changed, /will not refresh, import or resubmit it until that configuration/)
  assert.equal(
    renderToStaticMarkup(
      <JobDownloaderNotice
        downloader={{ backend: 'deluge', label: 'Deluge', binding: 'current', legacy: false }}
      />,
    ),
    '<p class="field-hint">Tracked by Deluge</p>',
  )
  for (const html of [changed])
    for (const leak of ['http', 'json', '8112', 'host'])
      assert.equal(html.toLowerCase().includes(leak), false, leak)
})
