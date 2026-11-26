import { createDecipheriv } from 'node:crypto'
import { attributeList } from './hls-quality.ts'

/** RFC 8216 identity keys; no DRM, SAMPLE-AES, persistence or key cache. */
export const PROVIDER_AES_LIMITS = Object.freeze({
  keyBytes: 16,
  cipherBytes: 8 * 1048576,
  tagBytes: 16384,
  uriLength: 12000,
})
export type ProviderAesKey = Readonly<{
  uri: string
  /** Canonical 128-bit hexadecimal IV, or media-sequence-derived when null. */
  iv: string | null
  minimumVersion: 1 | 2 | 5
}>

const descriptions = {
  tag: 'the provider encryption declaration is malformed',
  method: 'the provider encryption method or key format is not supported',
  uri: 'the provider key address is not a supported HTTP resource',
  iv: 'the provider encryption IV is not a 128-bit hexadecimal value',
  sequence: 'the provider media sequence cannot form an encryption IV',
  key: 'the provider encryption key is not exactly 16 bytes',
  bounds: 'the encrypted segment exceeds the bounded input allowance',
  cipher: 'the provider segment could not be decrypted with valid padding',
} as const
/** Fixed safe text only: never retain a key, provider address or OpenSSL error. */
export class ProviderAesError extends Error {
  readonly code: keyof typeof descriptions
  constructor(code: keyof typeof descriptions) {
    super(descriptions[code])
    this.code = code
  }
}
const invalid = (code: keyof typeof descriptions): never => {
  throw new ProviderAesError(code)
}

/** Parse one EXT-X-KEY value. NONE clears the current media key. */
export function parseProviderAesKey(value: string, base: string): ProviderAesKey | null {
  if (
    !value ||
    Buffer.byteLength(value) > PROVIDER_AES_LIMITS.tagBytes ||
    /[\u0000-\u001f\u007f]/.test(value) ||
    value.endsWith(',')
  )
    invalid('tag')
  const attributes = attributeList(value)
  if (!attributes) invalid('tag')
  const attrs = attributes!
  if (
    [...attrs.keys()].some(
      (k) => !['METHOD', 'URI', 'IV', 'KEYFORMAT', 'KEYFORMATVERSIONS'].includes(k),
    )
  )
    invalid('method')
  // attributeList preserves insertion order and strips only the quote pair.
  // Retain the original value types without confusing commas inside a URI
  // with separators (or matching a fake IV attribute inside that URI).
  const quoted = new Set<string>()
  let cursor = 0
  for (const [name, decoded] of attrs) {
    cursor += name.length + 1
    const isQuoted = value[cursor] === '"'
    if (isQuoted) quoted.add(name)
    cursor += decoded.length + (isQuoted ? 2 : 0) + 1
  }
  const method = attrs.get('METHOD')
  if (method !== 'NONE' && method !== 'AES-128') invalid('method')
  if (quoted.has('METHOD')) invalid('tag')
  if (method === 'NONE') {
    if (attrs.size !== 1) invalid('tag')
    return null
  }
  const uri = attrs.get('URI')
  if (!uri || !quoted.has('URI') || uri.length > PROVIDER_AES_LIMITS.uriLength) invalid('uri')
  if (attrs.has('KEYFORMAT') && (attrs.get('KEYFORMAT') !== 'identity' || !quoted.has('KEYFORMAT')))
    invalid('method')
  if (
    attrs.has('KEYFORMATVERSIONS') &&
    (attrs.get('KEYFORMATVERSIONS') !== '1' || !quoted.has('KEYFORMATVERSIONS'))
  )
    invalid('method')
  let resolved: URL
  try {
    resolved = new URL(uri!, base)
  } catch {
    return invalid('uri')
  }
  if (
    !['http:', 'https:'].includes(resolved!.protocol) ||
    resolved!.hash ||
    resolved!.href.length > PROVIDER_AES_LIMITS.uriLength
  )
    invalid('uri')
  let iv: string | null = null
  if (attrs.has('IV')) {
    const match = /^0[xX]([0-9A-Fa-f]{1,32})$/.exec(attrs.get('IV')!)
    if (!match || quoted.has('IV')) invalid('iv')
    iv = match![1].toLowerCase().padStart(32, '0')
  }
  const minimumVersion = attrs.has('KEYFORMAT') || attrs.has('KEYFORMATVERSIONS') ? 5 : iv ? 2 : 1
  return Object.freeze({ uri: resolved!.href, iv, minimumVersion })
}

/** Big-endian uint64 media sequence, left-zero-padded to 128 bits (§5.2). */
export function providerSequenceIv(sequence: number | bigint): Buffer {
  if (typeof sequence !== 'number' && typeof sequence !== 'bigint') invalid('sequence')
  if (typeof sequence === 'number' && (!Number.isSafeInteger(sequence) || sequence < 0))
    invalid('sequence')
  const integer = BigInt(sequence)
  if (integer < 0n || integer > 0xffffffffffffffffn) invalid('sequence')
  const iv = Buffer.alloc(16)
  iv.writeBigUInt64BE(integer, 8)
  return iv
}

/**
 * One bounded AES-128-CBC segment, with mandatory PKCS#7 padding. No input is
 * mutated. The caller owns/disposes the key and must validate the returned media
 * before publishing it. Decrypting and removing padding allocate one input-sized
 * plaintext buffer, rather than a second full-size concatenation.
 */
export function decryptProviderAes128(ciphertext: Buffer, key: Buffer, iv: Buffer): Buffer {
  if (key.length !== PROVIDER_AES_LIMITS.keyBytes) invalid('key')
  if (iv.length !== 16) invalid('iv')
  if (ciphertext.length > PROVIDER_AES_LIMITS.cipherBytes) invalid('bounds')
  if (!ciphertext.length || ciphertext.length % 16) invalid('cipher')
  let plaintext: Buffer | null = null
  try {
    const decipher = createDecipheriv('aes-128-cbc', key, iv)
    decipher.setAutoPadding(false)
    plaintext = decipher.update(ciphertext)
    if (decipher.final().length || plaintext.length !== ciphertext.length) invalid('cipher')
    const padding = plaintext.at(-1)!
    let bad = padding < 1 || padding > 16 ? 1 : 0
    // Check a fixed full final block; no plaintext or padding detail is exposed.
    for (let i = 0; i < 16; i++)
      if (i < padding && plaintext[plaintext.length - 1 - i] !== padding) bad = 1
    if (bad) invalid('cipher')
    return plaintext.subarray(0, plaintext.length - padding)
  } catch {
    plaintext?.fill(0)
    return invalid('cipher')
  }
}
