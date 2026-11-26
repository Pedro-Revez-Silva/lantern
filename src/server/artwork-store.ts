/**
 * Imported title artwork, kept inside Lantern's own SQLite database.
 *
 * Bytes are content-addressed (`artwork_blobs`, SHA-256) and the artwork a
 * title currently shows from an import is `title_artwork`. Keeping them in the
 * database means the existing SQLite online backup carries them, a restore
 * brings them back with the catalogue, and publication is a single committed
 * transaction (no file renames shared between processes).
 *
 * Only bounded JPEG, PNG and WebP images whose header dimensions parse are
 * accepted; SVG, GIF, AVIF and anything else is refused. Images are served
 * only through the authenticated, age-checked `/api/artwork/...` route, with
 * no credential or source address in the URL.
 */
import { createHash } from 'node:crypto'
import { METADATA_SOURCES_LIMITS as LIMITS, type ArtworkSlot } from '../lib/metadata-sources.ts'
import { fail, type Store } from './store.ts'
import type { Profile } from '../lib/types.ts'
import { titleRow } from './domain.ts'

export type ImageMime = 'image/jpeg' | 'image/png' | 'image/webp'
export type CheckedImage = {
  mime: ImageMime
  width: number
  height: number
  sha256: string
  bytes: Uint8Array
}

const u16be = (b: Uint8Array, i: number) => (b[i] << 8) | b[i + 1]
const u16le = (b: Uint8Array, i: number) => b[i] | (b[i + 1] << 8)
const u24le = (b: Uint8Array, i: number) => b[i] | (b[i + 1] << 8) | (b[i + 2] << 16)
const u32be = (b: Uint8Array, i: number) =>
  ((b[i] << 24) >>> 0) + (b[i + 1] << 16) + (b[i + 2] << 8) + b[i + 3]
const ascii = (b: Uint8Array, i: number, n: number) =>
  String.fromCharCode(...Array.from(b.subarray(i, i + n)))

function jpegSize(b: Uint8Array) {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8 || b[2] !== 0xff) return null
  let i = 2
  for (let guard = 0; guard < 4096 && i + 3 < b.length; guard++) {
    if (b[i] !== 0xff) return null
    let marker = b[i + 1]
    while (marker === 0xff && i + 2 < b.length) marker = b[++i + 1]
    i += 2
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue
    if (marker === 0xd9 || marker === 0xda) return null
    if (i + 1 >= b.length) return null
    const length = u16be(b, i)
    if (length < 2) return null
    const sof =
      marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
    if (sof) {
      if (i + 7 > b.length || length < 7) return null
      return { height: u16be(b, i + 3), width: u16be(b, i + 5) }
    }
    i += length
  }
  return null
}
function pngSize(b: Uint8Array) {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  if (b.length < 33 || signature.some((v, i) => b[i] !== v)) return null
  if (u32be(b, 8) !== 13 || ascii(b, 12, 4) !== 'IHDR') return null
  return { width: u32be(b, 16), height: u32be(b, 20) }
}
function webpSize(b: Uint8Array) {
  if (b.length < 30 || ascii(b, 0, 4) !== 'RIFF' || ascii(b, 8, 4) !== 'WEBP') return null
  const chunk = ascii(b, 12, 4)
  if (chunk === 'VP8 ') {
    if (b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null
    return { width: u16le(b, 26) & 0x3fff, height: u16le(b, 28) & 0x3fff }
  }
  if (chunk === 'VP8L') {
    if (b[20] !== 0x2f) return null
    const bits = b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24)
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }
  }
  if (chunk === 'VP8X') return { width: u24le(b, 24) + 1, height: u24le(b, 27) + 1 }
  return null
}

/** Parses and bounds an image. Returns null for anything Lantern will not keep. */
export function checkImage(bytes: Uint8Array, declared?: string | null): CheckedImage | null {
  if (bytes.length < 24 || bytes.length > LIMITS.imageBytes) return null
  const formats: [ImageMime, (b: Uint8Array) => { width: number; height: number } | null][] = [
    ['image/jpeg', jpegSize],
    ['image/png', pngSize],
    ['image/webp', webpSize],
  ]
  for (const [mime, size] of formats) {
    const dims = size(bytes)
    if (!dims) continue
    const type = (declared ?? '').split(';')[0].trim().toLowerCase()
    // The declared type, when present, must agree with the bytes.
    if (type && type !== mime && !(mime === 'image/jpeg' && type === 'image/jpg')) return null
    const { width, height } = dims
    if (
      !Number.isInteger(width) ||
      !Number.isInteger(height) ||
      width < LIMITS.imageMinSide ||
      height < LIMITS.imageMinSide ||
      width > LIMITS.imageMaxSide ||
      height > LIMITS.imageMaxSide ||
      width * height > LIMITS.imageMaxPixels
    )
      return null
    return {
      mime,
      width,
      height,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      bytes,
    }
  }
  return null
}

const ensured = new WeakSet<Store>()
/** Idempotent; new tables only. */
export function ensureArtworkSchema(store: Store) {
  if (ensured.has(store)) return
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS artwork_blobs (
      sha256 TEXT PRIMARY KEY, mime TEXT NOT NULL CHECK(mime IN ('image/jpeg','image/png','image/webp')),
      width INTEGER NOT NULL, height INTEGER NOT NULL, size INTEGER NOT NULL, bytes BLOB NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS title_artwork (
      title_id TEXT NOT NULL REFERENCES titles(id), slot TEXT NOT NULL CHECK(slot IN ('poster','backdrop')),
      sha256 TEXT NOT NULL REFERENCES artwork_blobs(sha256), source TEXT NOT NULL,
      source_server TEXT NOT NULL, source_item TEXT NOT NULL, change_id TEXT NOT NULL, at INTEGER NOT NULL,
      PRIMARY KEY(title_id,slot)
    );
    CREATE INDEX IF NOT EXISTS title_artwork_blob ON title_artwork(sha256);
  `)
  if (!store.db.isTransaction) ensured.add(store)
}
export const artworkSchemaPresent = (store: Store) =>
  ensured.has(store) ||
  !!store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='title_artwork'")

/** The URL a title row stores for imported art. Same-origin, no credential, no source detail. */
export const artworkUrl = (titleId: string, slot: ArtworkSlot, sha256: string) =>
  `/api/artwork/${encodeURIComponent(titleId)}/${slot}/${sha256.slice(0, 32)}`

/** Publishes one image for a title. Call inside the caller's transaction. */
export function publishArtwork(
  store: Store,
  input: {
    titleId: string
    slot: ArtworkSlot
    image: Omit<CheckedImage, 'bytes'> & { bytes: Uint8Array }
    source: string
    server: string
    item: string
    changeId: string
    at: number
  },
) {
  const { image } = input
  store.run(
    'INSERT OR IGNORE INTO artwork_blobs (sha256,mime,width,height,size,bytes,created_at) VALUES (?,?,?,?,?,?,?)',
    image.sha256,
    image.mime,
    image.width,
    image.height,
    image.bytes.length,
    image.bytes,
    input.at,
  )
  const previous = store.one<{ sha256: string }>(
    'SELECT sha256 FROM title_artwork WHERE title_id=? AND slot=?',
    input.titleId,
    input.slot,
  )
  store.run(
    `INSERT INTO title_artwork (title_id,slot,sha256,source,source_server,source_item,change_id,at) VALUES (?,?,?,?,?,?,?,?)
     ON CONFLICT(title_id,slot) DO UPDATE SET sha256=excluded.sha256,source=excluded.source,
       source_server=excluded.source_server,source_item=excluded.source_item,change_id=excluded.change_id,at=excluded.at`,
    input.titleId,
    input.slot,
    image.sha256,
    input.source,
    input.server,
    input.item,
    input.changeId,
    input.at,
  )
  // Replaced bytes no title refers to any more are released.
  if (previous && previous.sha256 !== image.sha256)
    store.run(
      'DELETE FROM artwork_blobs WHERE sha256=? AND NOT EXISTS (SELECT 1 FROM title_artwork WHERE sha256=?)',
      previous.sha256,
      previous.sha256,
    )
  return artworkUrl(input.titleId, input.slot, image.sha256)
}

export const artworkStoreBytes = (store: Store) =>
  artworkSchemaPresent(store)
    ? Number(store.one('SELECT COALESCE(SUM(size),0) n FROM artwork_blobs')!.n)
    : 0

const ROUTE = /^artwork\/([a-zA-Z0-9._:-]{1,100})\/(poster|backdrop)\/([a-f0-9]{32})$/
const MISSING = 'This artwork is not available.'

/**
 * `GET|HEAD /api/artwork/:titleId/:slot/:version`. The active profile must be
 * able to see the title (age limits apply on every request; `no-cache` makes a
 * browser revalidate), and the version must be what the title shows now.
 */
export function routeArtwork(
  store: Store,
  current: Profile,
  method: string,
  path: string,
  request: Request,
): Response | null {
  const match = ROUTE.exec(path)
  if (!match) return null
  if (method !== 'GET' && method !== 'HEAD') return fail(405, 'Artwork is read-only.')
  const [, titleId, slot, version] = match
  const title = titleRow(store, current, titleId)
  if (!artworkSchemaPresent(store)) return fail(404, MISSING)
  const row = store.one(
    `SELECT b.mime,b.size,b.bytes,b.sha256 FROM title_artwork a JOIN artwork_blobs b ON b.sha256=a.sha256
     WHERE a.title_id=? AND a.slot=?`,
    titleId,
    slot,
  )
  if (
    !row ||
    !String(row.sha256).startsWith(version) ||
    title[slot] !== artworkUrl(titleId, slot as ArtworkSlot, row.sha256)
  )
    return fail(404, MISSING)
  const headers = {
    'Content-Type': row.mime,
    'Cache-Control': 'private, no-cache',
    ETag: `"${row.sha256}"`,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Content-Disposition': 'inline',
  }
  if (request.headers.get('If-None-Match') === `"${row.sha256}"`)
    return new Response(null, { status: 304, headers })
  return new Response(method === 'HEAD' ? null : new Uint8Array(row.bytes), {
    status: 200,
    headers: { ...headers, 'Content-Length': String(row.size) },
  })
}
