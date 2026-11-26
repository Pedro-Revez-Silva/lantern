// Offline programme-search fixture: a loopback synthetic M3U/XMLTV provider
// (tests/helpers/tv.ts), isolated SQLite, a native adult owner and a child
// profile (age 12). No external provider, downloader or real media is used.
import type { TestContext } from 'node:test'
import { join } from 'node:path'
import { digest } from '../../src/server/store.ts'
import { refreshTv, classifyChannel } from '../../src/server/tv.ts'
import { handleRequest } from '../../src/server/http.ts'
import { tvFixture, listing } from './tv.ts'

export const minute = 60000
export const hour = 3600000
const age = (value: number) => `<rating system="age"><value>${value}+</value></rating>`
export const channelId = (guideId: string, name: string) =>
  `tv-${digest(`${guideId}:${name}`).slice(0, 24)}`

export const channels = [
  { guide: 'guide-a', name: 'Alpha', group: 'News', age: 6 },
  { guide: 'guide-b', name: 'Beta', group: 'Family', age: 6 },
  { guide: 'guide-c', name: 'Gamma', group: 'Late', age: 18 },
  { guide: 'guide-missing', name: 'Delta', group: 'Other', age: 6 },
] as const

/** Guide entries relative to `base` (a whole minute in the near future). */
export function searchGuide(base: number, extra = '') {
  const p = (guide: string, start: number, end: number | null, title: string, rating = 6) =>
    listing(base + start, end == null ? null : base + end, title, age(rating), guide)
  let programmes =
    // Same title on two channels, seven hours ahead (beyond the six-hour channel window).
    p('guide-a', 7 * hour, 8 * hour, 'Quiz Night') +
    p('guide-b', 7 * hour, 8 * hour, 'Quiz Night') +
    p('guide-c', 7 * hour, 8 * hour, 'Quiz Night', 18) +
    // Literal wildcard characters and Unicode.
    p('guide-a', 2 * hour, 3 * hour, '100% Wild_Life \\ Docs') +
    p('guide-a', 3 * hour, 4 * hour, 'Café Ünïcode') +
    p('guide-a', 4 * hour, 5 * hour, 'Late Adult Quiz', 18) +
    // Out of scope: on now, ended, too long, beyond seven days.
    p('guide-a', -10 * minute, 20 * minute, 'Quiz Now') +
    p('guide-a', -2 * hour, -hour, 'Quiz Past') +
    p('guide-b', 9 * hour, 18 * hour + minute, 'Quiz Marathon') +
    p('guide-a', 8 * 24 * hour, 8 * 24 * hour + hour, 'Quiz Far') +
    // Open-ended final entry (unknown end).
    p('guide-b', 6 * 24 * hour, null, 'Quiz Open')
  // Sixty slots of ten minutes on two channels from day two: equal starts tie on channel.
  for (let i = 0; i < 60; i++) {
    const start = 30 * hour + i * 10 * minute
    programmes +=
      i % 3 === 0
        ? p('guide-a', start, start + 10 * minute, `Paging show ${i} secret`, 18)
        : p('guide-a', start, start + 10 * minute, `Paging show ${i}`)
    programmes += p('guide-b', start, start + 10 * minute, `Paging show ${i}`)
  }
  return `<tv>${['guide-a', 'guide-b', 'guide-c']
    .map((g) => `<channel id="${g}"><display-name>${g}</display-name></channel>`)
    .join('')}${programmes}${extra}</tv>`
}

export async function searchFixture(t: TestContext, options: { recordings?: boolean } = {}) {
  const f = await tvFixture(t, true)
  const base = Math.ceil(Date.now() / minute) * minute + minute
  f.state.playlist =
    '#EXTM3U\n' +
    channels
      .map(
        (c) =>
          `#EXTINF:-1 tvg-id="${c.guide}" group-title="${c.group}",${c.name}\n${f.origin}/master.m3u8?token=public-provider-fixture&c=${c.guide}`,
      )
      .join('\n')
  f.state.guide = searchGuide(base)
  await refreshTv(f.store, true)
  const ids = Object.fromEntries(channels.map((c) => [c.name, channelId(c.guide, c.name)])) as {
    Alpha: string
    Beta: string
    Gamma: string
    Delta: string
  }
  for (const c of channels) classifyChannel(f.store, f.owner, channelId(c.guide, c.name), c.age)
  if (options.recordings !== false) f.store.options.recordingsRoot = join(f.root, 'archive')
  const call = async (path: string, method = 'GET', body?: unknown, profile?: string) => {
    const response = await handleRequest(f.store, f.request(path, method, body, profile))
    const text = await response.text()
    return { status: response.status, text, body: text ? JSON.parse(text) : null }
  }
  /** Programme ID of an exact title on one channel. */
  const programme = (channel: string, title: string) =>
    f.store.one('SELECT id FROM tv_programmes WHERE channel_id=? AND title=?', channel, title)!
      .id as string
  return { ...f, base, ids, call, programme }
}
