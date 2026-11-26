import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { Store } from '../../src/server/store.ts'
import { handleJellyfinRequest } from '../../src/server/jellyfin-compat/router.ts'
import type { JellyfinCompatOptions } from '../../src/server/jellyfin-compat/config.ts'
import { SERVER_ID } from './jellyfin-compat-fixture.ts'

export const TICKS = 10_000_000

export const HLS_ONLY_PROFILE = {
  DirectPlayProfiles: [],
  TranscodingProfiles: [
    {
      Container: 'ts',
      Type: 'Video',
      VideoCodec: 'h264',
      AudioCodec: 'aac',
      Protocol: 'hls',
      Context: 'Streaming',
    },
  ],
}

export const DIRECT_ONLY_PROFILE = {
  DirectPlayProfiles: [
    { Container: 'mp4,m4v,mkv,mov', Type: 'Video', VideoCodec: 'h264', AudioCodec: 'aac' },
  ],
  TranscodingProfiles: [],
}

export const DIRECT_AND_HLS_PROFILE = {
  DirectPlayProfiles: DIRECT_ONLY_PROFILE.DirectPlayProfiles,
  TranscodingProfiles: HLS_ONLY_PROFILE.TranscodingProfiles,
}

export type CompatResponse = { status: number; body: any; text: string; headers: Headers }

export function enableCompat(store: Store, options: JellyfinCompatOptions = {}) {
  store.options.jellyfinCompat ??= { enabled: true, serverId: SERVER_ID, ...options }
}

export function compatClient(
  store: Store,
  deviceId = 'tv-device-1',
  options: JellyfinCompatOptions = {},
) {
  enableCompat(store, options)
  const request = (
    method: string,
    path: string,
    init: { token?: string; body?: unknown; base?: string } = {},
  ) => {
    const headers = new Headers({
      Authorization: `MediaBrowser Client="Android TV", Device="Fixture TV", DeviceId="${deviceId}", Version="0.19.10"${init.token ? `, Token="${init.token}"` : ''}`,
    })
    if (init.body !== undefined) headers.set('Content-Type', 'application/json')
    const base = init.base ?? '/jellyfin'
    return handleJellyfinRequest(
      store,
      new Request(`http://lantern.test${base}${path}`, {
        method,
        headers,
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
      }),
      base,
    )
  }
  const json = async (
    method: string,
    path: string,
    init: { token?: string; body?: unknown } = {},
  ): Promise<CompatResponse> => {
    const response = await request(method, path, init)
    const text = await response.text()
    return {
      status: response.status,
      body:
        text && (response.headers.get('Content-Type') ?? '').includes('json')
          ? JSON.parse(text)
          : null,
      text,
      headers: response.headers,
    }
  }
  const login = async (username: string, password: string) => {
    const result = await json('POST', '/Users/AuthenticateByName', {
      body: { Username: username, Pw: password },
    })
    assert.equal(result.status, 200, result.text)
    return result.body.AccessToken as string
  }
  const bytes = async (path: string, token?: string, range?: string) => {
    const headers = new Headers({
      Authorization: `MediaBrowser Client="Android TV", Device="Fixture TV", DeviceId="${deviceId}", Version="0.19.10"${token ? `, Token="${token}"` : ''}`,
    })
    if (range) headers.set('Range', range)
    const url = new URL(path, 'http://lantern.test/jellyfin/')
    const response = await handleJellyfinRequest(
      store,
      new Request(
        `http://lantern.test/jellyfin${url.pathname.replace(/^\/jellyfin/, '')}${url.search}`,
        {
          headers,
        },
      ),
      '/jellyfin',
    )
    return {
      status: response.status,
      bytes: Buffer.from(await response.arrayBuffer()),
      headers: response.headers,
    }
  }
  return { request, json, login, bytes }
}

export type CompatClient = ReturnType<typeof compatClient>

export const sha256File = async (path: string) =>
  createHash('sha256')
    .update(await readFile(path))
    .digest('hex')
export const sha256Bytes = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

export async function playbackInfo(
  client: CompatClient,
  token: string,
  itemId: string,
  body: Record<string, unknown>,
) {
  return client.json('POST', `/Items/${itemId}/PlaybackInfo`, { token, body })
}

export async function report(
  client: CompatClient,
  token: string,
  phase: '' | '/Progress' | '/Stopped',
  body: Record<string, unknown>,
) {
  return client.json('POST', `/Sessions/Playing${phase}`, { token, body })
}

export function extinfTotal(playlist: string) {
  return [...playlist.matchAll(/#EXTINF:([\d.]+),/g)].reduce((sum, m) => sum + Number(m[1]), 0)
}

export async function levelPlaylist(client: CompatClient, token: string, transcodingUrl: string) {
  const master = await client.bytes(transcodingUrl, token)
  assert.equal(master.status, 200, master.bytes.toString())
  const level = /^(?!#)(\S+\.m3u8\S*)$/m.exec(master.bytes.toString())?.[1]
  assert.ok(level, master.bytes.toString())
  const base = new URL(transcodingUrl, 'http://lantern.test/jellyfin/')
  const levelUrl = new URL(level!, base)
  const playlist = await client.bytes(`${levelUrl.pathname}${levelUrl.search}`, token)
  assert.equal(playlist.status, 200, playlist.bytes.toString())
  return { master: master.bytes.toString(), level: playlist.bytes.toString(), url: levelUrl }
}
