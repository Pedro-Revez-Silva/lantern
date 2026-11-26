import { createHash } from 'node:crypto'
import { Store, fail, type Row } from './store.ts'
import type { TorrentIdentitySummary } from '../lib/torrent.ts'
export type { TorrentIdentitySummary } from '../lib/torrent.ts'

/**
 * BitTorrent identity for v1 (BEP 3), v2 (BEP 52) and hybrid torrents.
 *
 * `v1` is the full 40-hex SHA-1 infohash, `v2` the full 64-hex SHA-256 infohash.
 * `complete` means the set of present hashes was computed from metadata, so an
 * absent hash is proven absent (a v1-only .torrent has no v2, a v2-only one no v1).
 * Magnet links only declare hashes; `complete` stays false for them.
 * `claims` are unverified identifiers asserted by release metadata; they never
 * establish identity but contradicting downloader reports are treated as conflicts.
 */
export type TorrentIdentity = {
  v1: string | null
  v2: string | null
  complete: boolean
  claims: { v1?: string; v2?: string }
}
export type ProvenanceEntry = {
  field: 'v1' | 'v2'
  value: string
  source:
    | 'torrent-file'
    | 'magnet'
    | 'prowlarr-release'
    | 'qbittorrent'
    | 'transmission'
    | 'deluge'
    | 'legacy'
  verified: boolean
  note?: string
  at: string
}

const HEX40 = /^[a-f0-9]{40}$/
const HEX64 = /^[a-f0-9]{64}$/
const invalid = (detail = ''): never =>
  fail(502, `Invalid torrent metadata.${detail ? ` ${detail}` : ''}`)

// ---------------------------------------------------------------- bencode

type BNode =
  | { t: 'i'; v: bigint; s: number; e: number }
  | { t: 's'; v: Buffer; s: number; e: number }
  | { t: 'l'; v: BNode[]; s: number; e: number }
  | { t: 'd'; v: Map<string, BNode>; keys: Buffer[]; sorted: boolean; s: number; e: number }

/**
 * Strict bencode decoder. Integers and length prefixes must be canonical, data
 * must not be truncated or trailing, and dictionary keys must be unique. Key
 * ordering is recorded per dictionary so callers can require canonical order
 * where the bytes are identity-bearing (the info dictionary).
 */
export function bdecode(bytes: Buffer, limits = { depth: 64, nodes: 250000 }): BNode {
  let offset = 0,
    nodes = 0
  const digits = (end: number) => bytes.subarray(offset, end).toString('latin1')
  const str = (): Buffer => {
    const colon = bytes.indexOf(58, offset)
    if (colon < 0 || colon - offset > 10) invalid('Malformed string length.')
    const text = digits(colon)
    if (!/^(?:0|[1-9]\d*)$/.test(text)) invalid('Non-canonical string length.')
    const length = Number(text)
    const start = colon + 1
    if (!Number.isSafeInteger(length) || start + length > bytes.length) invalid('Truncated string.')
    offset = start + length
    return bytes.subarray(start, offset)
  }
  const node = (depth: number): BNode => {
    if (depth > limits.depth || ++nodes > limits.nodes || offset >= bytes.length)
      invalid('Metadata is truncated or too deeply nested.')
    const s = offset,
      ch = bytes[offset]
    if (ch >= 48 && ch <= 57) {
      const v = str()
      return { t: 's', v, s, e: offset }
    }
    if (ch === 105) {
      const end = bytes.indexOf(101, offset + 1)
      if (end < 0 || end - offset > 40) invalid('Malformed integer.')
      offset++
      const text = digits(end)
      if (!/^(?:0|-?[1-9]\d*)$/.test(text)) invalid('Non-canonical integer.')
      offset = end + 1
      return { t: 'i', v: BigInt(text), s, e: offset }
    }
    if (ch === 108) {
      offset++
      const v: BNode[] = []
      while (offset < bytes.length && bytes[offset] !== 101) v.push(node(depth + 1))
      if (bytes[offset++] !== 101) invalid('Unterminated list.')
      return { t: 'l', v, s, e: offset }
    }
    if (ch === 100) {
      offset++
      const v = new Map<string, BNode>(),
        keys: Buffer[] = []
      let sorted = true
      while (offset < bytes.length && bytes[offset] !== 101) {
        if (bytes[offset] < 48 || bytes[offset] > 57) invalid('Dictionary keys must be strings.')
        const key = str()
        const name = key.toString('latin1')
        if (v.has(name)) invalid('Duplicate dictionary key.')
        if (keys.length && Buffer.compare(keys[keys.length - 1], key) >= 0) sorted = false
        keys.push(key)
        v.set(name, node(depth + 1))
      }
      if (bytes[offset++] !== 101) invalid('Unterminated dictionary.')
      return { t: 'd', v, keys, sorted, s, e: offset }
    }
    return invalid()
  }
  if (bytes[0] !== 100) invalid()
  const root = node(0)
  if (offset !== bytes.length) invalid('Trailing data after the metainfo dictionary.')
  return root
}
const canonical = (n: BNode): boolean =>
  n.t === 'd'
    ? n.sorted && [...n.v.values()].every(canonical)
    : n.t === 'l'
      ? n.v.every(canonical)
      : true
const dict = (n: BNode | undefined, what: string) =>
  n?.t === 'd' ? n : invalid(`${what} must be a dictionary.`)
const int = (n: BNode | undefined, what: string, min = 0n) => {
  if (n?.t !== 'i' || n.v < min || n.v > BigInt(Number.MAX_SAFE_INTEGER))
    invalid(`${what} must be a bounded integer.`)
  return Number((n as { v: bigint }).v)
}
const bytesOf = (n: BNode | undefined, what: string) =>
  n?.t === 's' ? n.v : invalid(`${what} must be a string.`)
const pathElement = (b: Buffer) => {
  const s = b.toString('utf8')
  if (!b.length || s === '.' || s === '..' || b.includes(0) || b.includes(47))
    invalid('Unsafe file path element.')
  return s
}

// ---------------------------------------------------------------- metainfo

export type ParsedTorrent = {
  identity: TorrentIdentity
  version: 'v1' | 'v2' | 'hybrid'
  name: string
  files: { path: string[]; length: number }[]
}

const ZERO = Buffer.alloc(32)
const sha256 = (...parts: Buffer[]) => {
  const h = createHash('sha256')
  for (const p of parts) h.update(p)
  return h.digest()
}
/** Merkle root over a piece layer, padding with zero-subtree hashes (BEP 52). */
function pieceLayerRoot(layer: Buffer, pieceLength: number) {
  let pad = ZERO
  for (let blocks = pieceLength / 16384; blocks > 1; blocks /= 2) pad = sha256(pad, pad)
  let level: Buffer[] = []
  for (let i = 0; i < layer.length; i += 32) level.push(layer.subarray(i, i + 32))
  let width = 1
  while (width < level.length) width *= 2
  while (level.length < width) level.push(pad)
  while (level.length > 1) {
    const next: Buffer[] = []
    for (let i = 0; i < level.length; i += 2) next.push(sha256(level[i], level[i + 1]))
    level = next
  }
  return level[0]
}

function v1Files(info: Extract<BNode, { t: 'd' }>, name: string, pieceLength: number) {
  const pieces = bytesOf(info.v.get('pieces'), 'pieces')
  if (!pieces.length || pieces.length % 20) invalid('v1 pieces must be whole SHA-1 hashes.')
  const single = info.v.get('length'),
    multi = info.v.get('files')
  if (!!single === !!multi) invalid('A v1 torrent needs exactly one of length or files.')
  const files: { path: string[]; length: number; pad: boolean }[] = []
  if (single) files.push({ path: [name], length: int(single, 'length'), pad: false })
  else {
    if (multi!.t !== 'l' || !multi!.v.length) invalid('files must be a non-empty list.')
    for (const entry of (multi as { v: BNode[] }).v) {
      const file = dict(entry, 'A file entry')
      const path = file.v.get('path')
      if (path?.t !== 'l' || !path.v.length) invalid('A file path must be a non-empty list.')
      const attr = file.v.get('attr')
      files.push({
        path: [name, ...(path as { v: BNode[] }).v.map((p) => pathElement(bytesOf(p, 'path')))],
        length: int(file.v.get('length'), 'file length'),
        pad: attr?.t === 's' && attr.v.includes(112),
      })
    }
  }
  const total = files.reduce((sum, f) => sum + f.length, 0)
  if (!Number.isSafeInteger(total) || total <= 0) invalid('The torrent describes no data.')
  if (pieces.length / 20 !== Math.ceil(total / pieceLength))
    invalid('The v1 piece count does not match the content length.')
  return files
}

function v2Files(
  tree: Extract<BNode, { t: 'd' }>,
  layers: Extract<BNode, { t: 'd' }> | undefined,
  pieceLength: number,
) {
  const files: { path: string[]; length: number; root?: Buffer }[] = []
  if (tree.v.has('')) invalid('The file tree root must be a directory.')
  const walk = (node: Extract<BNode, { t: 'd' }>, path: string[]) => {
    if (!node.v.size) invalid('Empty file tree directory.')
    for (const [key, child] of node.v) {
      const element = pathElement(Buffer.from(key, 'latin1'))
      const entry = dict(child, 'A file tree entry')
      const leaf = entry.v.get('')
      if (leaf) {
        if (entry.v.size !== 1) invalid('A file tree file must not have siblings.')
        const props = dict(leaf, 'File properties')
        const length = int(props.v.get('length'), 'file tree length')
        const root = props.v.get('pieces root')
        if (length > 0) {
          const r = bytesOf(root, 'pieces root')
          if (r.length !== 32) invalid('pieces root must be 32 bytes.')
          files.push({ path: [...path, element], length, root: r })
        } else {
          if (root) invalid('Empty files must not carry a pieces root.')
          files.push({ path: [...path, element], length })
        }
      } else walk(entry, [...path, element])
    }
  }
  walk(tree, [])
  const total = files.reduce((sum, f) => sum + f.length, 0)
  if (!Number.isSafeInteger(total) || total <= 0) invalid('The torrent describes no data.')
  const needed = new Map<string, number>()
  for (const f of files)
    if (f.root && f.length > pieceLength)
      needed.set(f.root.toString('latin1'), Math.ceil(f.length / pieceLength))
  if (needed.size && !layers) invalid('piece layers are required for files larger than a piece.')
  for (const [key, layer] of layers?.v ?? []) {
    const count = needed.get(key)
    if (count == null) invalid('piece layers contains an entry for no large file.')
    const hashes = bytesOf(layer, 'piece layer')
    if (hashes.length !== count! * 32) invalid('A piece layer has the wrong length.')
    if (!pieceLayerRoot(hashes, pieceLength).equals(Buffer.from(key, 'latin1')))
      invalid('A piece layer does not match its pieces root.')
    needed.delete(key)
  }
  if (needed.size) invalid('A file larger than one piece is missing its piece layer.')
  return files
}

/** Validate a .torrent and compute its exact v1/v2 identity from the raw info bytes. */
export function parseTorrent(bytes: Buffer): ParsedTorrent {
  const root = dict(bdecode(bytes), 'Metainfo')
  const infoNode = dict(root.v.get('info'), 'info')
  // BEP 52: check meta version before any other validation.
  const meta = infoNode.v.get('meta version')
  let v2 = false
  if (meta) {
    if (meta.t !== 'i') invalid('meta version must be an integer.')
    const version = (meta as { v: bigint }).v
    if (version > 2n)
      fail(502, 'This torrent uses a newer BitTorrent metadata version than Lantern supports.')
    if (version !== 2n) invalid('Unsupported meta version.')
    v2 = true
  }
  if (!canonical(infoNode)) invalid('The info dictionary is not canonically encoded.')
  const name = bytesOf(infoNode.v.get('name'), 'name').toString('utf8')
  const pieceLength = int(infoNode.v.get('piece length'), 'piece length', 1n)
  const hasV1 = infoNode.v.has('pieces')
  if (!v2 && !hasV1) invalid('A BitTorrent v1 torrent needs pieces.')
  const raw = bytes.subarray(infoNode.s, infoNode.e)
  let files: { path: string[]; length: number }[] = []
  let v2List: { path: string[]; length: number }[] | undefined
  if (v2) {
    if (pieceLength < 16384 || (pieceLength & (pieceLength - 1)) !== 0)
      invalid('v2 piece length must be a power of two of at least 16 KiB.')
    const layers = root.v.get('piece layers')
    v2List = v2Files(
      dict(infoNode.v.get('file tree'), 'file tree'),
      layers ? dict(layers, 'piece layers') : undefined,
      pieceLength,
    )
    // libtorrent 2.0 (extract_files2): file tree paths are relative to the torrent
    // directory `name`, except one top-level file in a torrent without a v1 file list.
    const single = v2List.length === 1 && v2List[0].path.length === 1 && !infoNode.v.has('files')
    if (!single) v2List = v2List.map((f) => ({ ...f, path: [name, ...f.path] }))
    files = v2List.map(({ path, length }) => ({ path, length }))
  } else if (infoNode.v.has('file tree')) invalid('A file tree requires meta version 2.')
  if (hasV1) {
    const list = v1Files(infoNode, name, pieceLength)
    if (v2List) {
      // BEP 52 upgrade path: both descriptions must cover identical, piece-aligned content.
      const real = list.filter((f) => !f.pad)
      const v2Paths = v2List.map((f) => f.path.join('/'))
      if (
        real.length !== v2List.length ||
        real.some((f, i) => f.length !== v2List![i].length || f.path.join('/') !== v2Paths[i])
      )
        invalid('The hybrid v1 and v2 file descriptions differ.')
      let offset = 0
      for (const f of list) {
        if (!f.pad && f.length > 0 && offset % pieceLength !== 0)
          invalid('Hybrid files must be piece-aligned with pad files.')
        offset += f.length
      }
    } else files = list.filter((f) => !f.pad).map(({ path, length }) => ({ path, length }))
  }
  const identity: TorrentIdentity = {
    v1: hasV1 ? createHash('sha1').update(raw).digest('hex') : null,
    v2: v2 ? createHash('sha256').update(raw).digest('hex') : null,
    complete: true,
    claims: {},
  }
  return { identity, version: v2 ? (hasV1 ? 'hybrid' : 'v2') : 'v1', name, files }
}

// ---------------------------------------------------------------- magnets

function base32Hex(value: string) {
  let bits = 0,
    acc = 0
  const out: number[] = []
  for (const c of value.toUpperCase()) {
    const n = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c)
    if (n < 0) return null
    acc = ((acc << 5) | n) & 0xffff
    bits += 5
    if (bits >= 8) {
      bits -= 8
      out.push((acc >> bits) & 255)
    }
  }
  return out.length === 20 ? Buffer.from(out).toString('hex') : null
}
/** Normalize a v1 btih value: 40 hex or 32 base32 → 40 lower-case hex. */
export function btih(value: string) {
  if (/^[a-f0-9]{40}$/i.test(value)) return value.toLowerCase()
  if (/^[a-z2-7]{32}$/i.test(value)) return base32Hex(value)
  return null
}
/** Normalize a btmh value: SHA2-256 multihash (`1220` + 64 hex) → 64 lower-case hex. */
export function btmh(value: string) {
  const v = value.toLowerCase()
  if (!/^[a-f0-9]+$/.test(v) || v.length % 2) return null
  if (!v.startsWith('12')) return 'unsupported' as const
  if (v.length !== 68 || !v.startsWith('1220')) return null
  return v.slice(4)
}

/** Parse BEP 9 v1, v2 and hybrid magnets, rejecting conflicting or malformed exact topics. */
export function parseMagnet(uri: string): TorrentIdentity {
  let url: URL
  try {
    url = new URL(uri.trim())
  } catch {
    return fail(502, 'Invalid magnet link.')
  }
  if (url.protocol !== 'magnet:') return fail(502, 'Unsupported download artifact.')
  const topics = [...url.searchParams.entries()]
    .filter(([key]) => key === 'xt' || /^xt\.\d+$/.test(key))
    .map(([, value]) => value)
  const v1 = new Set<string>(),
    v2 = new Set<string>()
  for (const topic of topics) {
    const match = /^urn:(btih|btmh):(.+)$/i.exec(topic)
    if (!match) continue
    if (match[1].toLowerCase() === 'btih') {
      const value = btih(match[2])
      if (!value) fail(502, 'The magnet link has a malformed BitTorrent v1 info hash.')
      v1.add(value!)
    } else {
      const value = btmh(match[2])
      if (value === 'unsupported')
        fail(502, 'The magnet link uses an unsupported BitTorrent v2 hash function.')
      if (!value) fail(502, 'The magnet link has a malformed BitTorrent v2 multihash.')
      v2.add(value!)
    }
  }
  if (v1.size > 1 || v2.size > 1)
    fail(502, 'The magnet link declares conflicting BitTorrent info hashes.')
  if (!v1.size && !v2.size)
    fail(502, 'A BitTorrent info hash (btih or btmh) is required for tracked dispatch.')
  return { v1: [...v1][0] ?? null, v2: [...v2][0] ?? null, complete: false, claims: {} }
}

// ---------------------------------------------------------------- claims and matching

/** Interpret a release `infoHash` claim; unrecognized values are ignored as before. */
export function releaseClaim(value: unknown): { v1?: string; v2?: string; truncated?: string } {
  if (typeof value !== 'string') return {}
  const v = value
    .trim()
    .replace(/^urn:bt(?:ih|mh):/i, '')
    .toLowerCase()
  if (HEX64.test(v)) return { v2: v }
  if (/^1220[a-f0-9]{64}$/.test(v)) return { v2: v.slice(4) }
  const short = btih(v)
  return short ? { truncated: short } : {}
}

/**
 * Check a release claim against an artifact identity. Returns the identity with
 * any unverifiable claim recorded, plus provenance evidence. Contradictions fail
 * before any client mutation.
 */
export function applyReleaseClaim(identity: TorrentIdentity, value: unknown) {
  const claim = releaseClaim(value)
  const evidence: Omit<ProvenanceEntry, 'at'>[] = []
  const mismatch = () =>
    fail(502, 'The downloaded torrent hash does not match the selected release.')
  const next: TorrentIdentity = { ...identity, claims: { ...identity.claims } }
  if (claim.v2) {
    if (identity.v2) {
      if (identity.v2 !== claim.v2) mismatch()
      evidence.push({ field: 'v2', value: claim.v2, source: 'prowlarr-release', verified: true })
    } else if (identity.complete) mismatch()
    else {
      next.claims.v2 = claim.v2
      evidence.push({ field: 'v2', value: claim.v2, source: 'prowlarr-release', verified: false })
    }
  }
  if (claim.truncated) {
    const c = claim.truncated
    if (identity.v1 === c)
      evidence.push({ field: 'v1', value: c, source: 'prowlarr-release', verified: true })
    else if (identity.v2 && identity.v2.slice(0, 40) === c)
      evidence.push({
        field: 'v2',
        value: c,
        source: 'prowlarr-release',
        verified: false,
        note: 'Truncated v2 identifier; consistent but not proof of the full hash.',
      })
    else if (identity.v1 || identity.complete) mismatch()
    else {
      // A btmh-only magnet cannot prove or disprove a 40-hex claim: it may be the hybrid v1.
      next.claims.v1 = c
      evidence.push({ field: 'v1', value: c, source: 'prowlarr-release', verified: false })
    }
  }
  return { identity: next, evidence }
}

/** qBittorrent TorrentIDs that may currently identify this payload (`hashes=` filter values). */
export function candidateIds(identity: TorrentIdentity) {
  return [
    ...new Set(
      [
        identity.v2?.slice(0, 40),
        identity.v1,
        identity.claims.v2?.slice(0, 40),
        identity.claims.v1,
      ].filter((x): x is string => !!x),
    ),
  ]
}
/** The qBittorrent TorrentID libtorrent 2 assigns (`info_hash_t::get_best()`). */
export const expectedDownloaderId = (identity: TorrentIdentity) =>
  identity.v2 ? identity.v2.slice(0, 40) : identity.v1
export const primaryKey = (identity: TorrentIdentity) => identity.v1 ?? identity.v2!

export type TorrentMatch =
  | { status: 'verified'; learned: { v1?: string; v2?: string }; id: string }
  | { status: 'truncated'; id: string }
  | { status: 'conflict'; reason: string }
  | { status: 'unrelated' }

/** Classify one qBittorrent `torrents/info` entry against a tracked identity. */
export function matchTorrent(identity: TorrentIdentity, torrent: Row): TorrentMatch {
  const id = String(torrent?.hash ?? '').toLowerCase()
  const fields = 'infohash_v1' in (torrent ?? {}) || 'infohash_v2' in (torrent ?? {})
  const tv1 = String(torrent?.infohash_v1 ?? '').toLowerCase()
  const tv2 = String(torrent?.infohash_v2 ?? '').toLowerCase()
  if ((tv1 && !HEX40.test(tv1)) || (tv2 && !HEX64.test(tv2)) || !HEX40.test(id))
    return { status: 'unrelated' }
  const ids = candidateIds(identity)
  const related =
    ids.includes(id) ||
    (!!tv1 && (tv1 === identity.v1 || tv1 === identity.claims.v1)) ||
    (!!tv2 && (tv2 === identity.v2 || tv2 === identity.claims.v2))
  if (!related) return { status: 'unrelated' }
  if (fields && (tv1 || tv2)) {
    const conflict = (reason: string) => ({ status: 'conflict' as const, reason })
    if (identity.v1 && tv1 && tv1 !== identity.v1)
      return conflict('The downloader reports a different full v1 info hash.')
    if (identity.v2 && tv2 && tv2 !== identity.v2)
      return conflict('The downloader reports a different full v2 info hash for this identifier.')
    if (identity.claims.v1 && tv1 && tv1 !== identity.claims.v1)
      return conflict('The downloader v1 hash contradicts the release metadata.')
    if (identity.claims.v2 && tv2 && tv2 !== identity.claims.v2)
      return conflict('The downloader v2 hash contradicts the release metadata.')
    if (identity.complete && !identity.v2 && tv2)
      return conflict('The downloader reports a v2 hash for a torrent proven to be v1-only.')
    if (identity.complete && !identity.v1 && tv1)
      return conflict('The downloader reports a v1 hash for a torrent proven to be v2-only.')
    if ((identity.v1 && tv1 === identity.v1) || (identity.v2 && tv2 === identity.v2)) {
      const learned: { v1?: string; v2?: string } = {}
      if (!identity.v1 && tv1) learned.v1 = tv1
      if (!identity.v2 && tv2) learned.v2 = tv2
      return { status: 'verified', learned, id }
    }
    // Related only through a 40-character identifier or an unverified claim.
    return { status: 'truncated', id }
  }
  // Clients without infohash fields (qBittorrent < 4.4 / libtorrent 1.2) cannot hold
  // v2 torrents and report the full v1 hash as `hash`.
  if (identity.v1 && id === identity.v1) return { status: 'verified', learned: {}, id }
  return { status: 'truncated', id }
}

/** Combine matches for one lookup: one verified torrent, or the strongest ambiguity. */
export function classify(identity: TorrentIdentity, torrents: Row[]) {
  const matches = torrents.map((t) => ({ t, m: matchTorrent(identity, t) }))
  const conflict = matches.find((x) => x.m.status === 'conflict')
  const verified = matches.filter((x) => x.m.status === 'verified')
  if (conflict)
    return { status: 'conflict' as const, reason: (conflict.m as { reason: string }).reason }
  if (new Set(verified.map((x) => x.m.status === 'verified' && x.m.id)).size > 1)
    return {
      status: 'conflict' as const,
      reason: 'Several downloader entries match this payload. Review the downloader.',
    }
  if (verified.length) {
    const m = verified[0].m as Extract<TorrentMatch, { status: 'verified' }>
    return { status: 'verified' as const, torrent: verified[0].t, learned: m.learned, id: m.id }
  }
  const truncated = matches.find((x) => x.m.status === 'truncated')
  if (truncated)
    return {
      status: 'truncated' as const,
      torrent: truncated.t,
      id: (truncated.m as { id: string }).id,
    }
  return { status: 'absent' as const }
}

// ---------------------------------------------------------------- persistence

export const TORRENT_IDENTITY_SCHEMA = `
  CREATE TABLE IF NOT EXISTS acquisition_torrent_identities (
    job_id TEXT PRIMARY KEY REFERENCES download_jobs(id),title_id TEXT NOT NULL REFERENCES titles(id),
    v1 TEXT,v2 TEXT,complete INTEGER NOT NULL DEFAULT 0,claims TEXT NOT NULL DEFAULT '{}',
    downloader_id TEXT,confirmed INTEGER NOT NULL DEFAULT 0,provenance TEXT NOT NULL DEFAULT '[]',
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CHECK (v1 IS NULL OR (length(v1)=40 AND v1 NOT GLOB '*[^0-9a-f]*')),
    CHECK (v2 IS NULL OR (length(v2)=64 AND v2 NOT GLOB '*[^0-9a-f]*')),
    CHECK (v1 IS NOT NULL OR v2 IS NOT NULL)
  );
  CREATE UNIQUE INDEX IF NOT EXISTS acquisition_torrent_identities_v1 ON acquisition_torrent_identities(title_id,v1);
  CREATE UNIQUE INDEX IF NOT EXISTS acquisition_torrent_identities_v2 ON acquisition_torrent_identities(title_id,v2);
`
const ready = new WeakSet<Store>()
export function ensureTorrentIdentitySchema(store: Store) {
  if (ready.has(store)) return
  store.db.exec(TORRENT_IDENTITY_SCHEMA)
  ready.add(store)
}

/** Identity for a job; rows created before v2 support are read as an incomplete v1 identity. */
export function loadIdentity(store: Store, job: Row) {
  ensureTorrentIdentitySchema(store)
  const row = store.one('SELECT * FROM acquisition_torrent_identities WHERE job_id=?', job.id)
  if (row)
    return {
      identity: {
        v1: row.v1,
        v2: row.v2,
        complete: !!row.complete,
        claims: JSON.parse(row.claims),
      } as TorrentIdentity,
      row,
    }
  const key = String(job.info_hash).toLowerCase()
  return {
    identity: {
      v1: HEX40.test(key) ? key : null,
      v2: HEX64.test(key) ? key : null,
      complete: false,
      claims: {},
    } as TorrentIdentity,
    row: undefined,
  }
}

/** Merge two identities for the same payload; contradictions fail. */
export function mergeIdentity(a: TorrentIdentity, b: TorrentIdentity): TorrentIdentity {
  const pick = (x: string | null, y: string | null, what: string) => {
    if (x && y && x !== y) fail(409, `This release conflicts with the tracked ${what} identity.`)
    return x ?? y
  }
  const v1 = pick(a.v1, b.v1, 'v1'),
    v2 = pick(a.v2, b.v2, 'v2')
  const complete = a.complete || b.complete
  if ((a.complete && !a.v1 && b.v1) || (b.complete && !b.v1 && a.v1))
    fail(409, 'This release conflicts with a tracked v2-only identity.')
  if ((a.complete && !a.v2 && b.v2) || (b.complete && !b.v2 && a.v2))
    fail(409, 'This release conflicts with a tracked v1-only identity.')
  const claims: TorrentIdentity['claims'] = {}
  for (const field of ['v1', 'v2'] as const) {
    const known = field === 'v1' ? v1 : v2
    const claim = a.claims[field] ?? b.claims[field]
    if (a.claims[field] && b.claims[field] && a.claims[field] !== b.claims[field])
      fail(409, 'Release metadata declares conflicting identifiers for this payload.')
    if (claim && known && claim !== known)
      fail(409, 'Release metadata contradicts the tracked identity.')
    if (claim && !known) claims[field] = claim
  }
  return { v1, v2, complete, claims }
}

export function saveIdentity(
  store: Store,
  jobId: string,
  titleId: string,
  identity: TorrentIdentity,
  evidence: Omit<ProvenanceEntry, 'at'>[],
  confirmed?: { downloaderId: string },
) {
  ensureTorrentIdentitySchema(store)
  const prior = store.one('SELECT * FROM acquisition_torrent_identities WHERE job_id=?', jobId)
  const at = new Date().toISOString()
  const provenance: ProvenanceEntry[] = [
    ...(prior ? JSON.parse(prior.provenance) : []),
    ...evidence.map((e) => ({ ...e, at })),
  ].slice(-50)
  store.run(
    `INSERT INTO acquisition_torrent_identities (job_id,title_id,v1,v2,complete,claims,downloader_id,confirmed,provenance) VALUES (?,?,?,?,?,?,?,?,?)
     ON CONFLICT(job_id) DO UPDATE SET v1=excluded.v1,v2=excluded.v2,complete=excluded.complete,claims=excluded.claims,
     downloader_id=COALESCE(excluded.downloader_id,acquisition_torrent_identities.downloader_id),
     confirmed=MAX(excluded.confirmed,acquisition_torrent_identities.confirmed),provenance=excluded.provenance,updated_at=CURRENT_TIMESTAMP`,
    jobId,
    titleId,
    identity.v1,
    identity.v2,
    identity.complete ? 1 : 0,
    JSON.stringify(identity.claims),
    confirmed?.downloaderId ?? null,
    confirmed ? 1 : 0,
    JSON.stringify(provenance),
  )
}

/** Provenance entries describing how an artifact identity was established. */
export function artifactEvidence(identity: TorrentIdentity, source: 'torrent-file' | 'magnet') {
  const evidence: Omit<ProvenanceEntry, 'at'>[] = []
  if (identity.v1)
    evidence.push({ field: 'v1', value: identity.v1, source, verified: source === 'torrent-file' })
  if (identity.v2)
    evidence.push({ field: 'v2', value: identity.v2, source, verified: source === 'torrent-file' })
  return evidence
}

/** Jobs for this title that share any exact identifier with the identity. */
export function jobsByIdentity(store: Store, titleId: string, identity: TorrentIdentity) {
  ensureTorrentIdentitySchema(store)
  const v1 = identity.v1 ?? '',
    v2 = identity.v2 ?? ''
  return store.all(
    `SELECT j.* FROM download_jobs j LEFT JOIN acquisition_torrent_identities i ON i.job_id=j.id
     WHERE j.title_id=? AND (j.info_hash IN (?,?) OR i.v1=? OR i.v2=?) ORDER BY j.created_at,j.rowid`,
    titleId,
    v1,
    v2,
    v1,
    v2,
  )
}

export function identitySummary(store: Store, job: Row): TorrentIdentitySummary {
  const { identity, row } = loadIdentity(store, job)
  return {
    version:
      identity.v1 && identity.v2
        ? 'hybrid'
        : identity.complete
          ? identity.v2
            ? 'v2'
            : 'v1'
          : identity.v2
            ? 'v2-or-hybrid'
            : 'v1-or-hybrid',
    v1: identity.v1,
    v2: identity.v2,
    downloaderId: row?.downloader_id ?? null,
    confirmed: !!row?.confirmed,
  }
}
