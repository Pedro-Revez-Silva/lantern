import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createCipheriv, createHash } from 'node:crypto'
import {
  decryptProviderAes128,
  parseProviderAesKey,
  providerSequenceIv,
  ProviderAesError,
  PROVIDER_AES_LIMITS,
} from '../src/server/provider-hls-aes.ts'
import { parseProviderMedia } from '../src/server/provider-hls-timeshift.ts'

// Public NIST SP800-38A F.2.1 AES-128-CBC vector (not runtime credentials).
// https://nvlpubs.nist.gov/nistpubs/Legacy/SP/nistspecialpublication800-38a.pdf
const key = Buffer.from('2b7e151628aed2a6abf7158809cf4f3c', 'hex')
const iv = Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex')
const encrypt = (bytes: Buffer, vector = iv, pad = true) => {
  const cipher = createCipheriv('aes-128-cbc', key, vector)
  cipher.setAutoPadding(pad)
  return Buffer.concat([cipher.update(bytes), cipher.final()])
}
const errorCode = (code: ProviderAesError['code']) => (e: unknown) =>
  e instanceof ProviderAesError && e.code === code

test('identity key declarations preserve quoted URI boundaries, IVs and version requirements', () => {
  const base = 'https://provider.invalid/channel/media.m3u8?private=fixture'
  assert.equal(parseProviderAesKey('METHOD=NONE', base), null)
  assert.deepEqual(
    parseProviderAesKey('URI="../keys/a,b.key?token=fixture",METHOD=AES-128', base),
    {
      uri: 'https://provider.invalid/keys/a,b.key?token=fixture',
      iv: null,
      minimumVersion: 1,
    },
  )
  assert.deepEqual(parseProviderAesKey('METHOD=AES-128,URI="key.bin",IV=0XAf', base), {
    uri: 'https://provider.invalid/channel/key.bin',
    iv: '000000000000000000000000000000af',
    minimumVersion: 2,
  })
  const declared = parseProviderAesKey(
    'METHOD=AES-128,URI="key.bin",KEYFORMAT="identity",KEYFORMATVERSIONS="1"',
    base,
  )!
  assert.equal(declared.minimumVersion, 5)
  assert.ok(Object.isFrozen(declared))
})

test('key parsing refuses unsupported methods/formats, ambiguous attributes and malformed value types without leaking input', () => {
  const base = 'https://provider.invalid/private-origin/'
  const bad = [
    '',
    'METHOD="NONE"',
    'METHOD=NONE,URI="key"',
    'METHOD=AES-128',
    'METHOD=SAMPLE-AES,URI="key"',
    'METHOD=AES-256,URI="key"',
    'METHOD="AES-128",URI="key"',
    'METHOD=AES-128,URI=key',
    'METHOD=AES-128,URI=""',
    'METHOD=AES-128,URI="key",',
    'METHOD=AES-128,URI="key",URI="other"',
    'METHOD=AES-128,URI="key",METHOD=NONE',
    'METHOD=AES-128,URI="key",KEYFORMAT="com.example.drm"',
    'METHOD=AES-128,URI="key",KEYFORMAT=identity',
    'METHOD=AES-128,URI="key",KEYFORMATVERSIONS="2"',
    'METHOD=AES-128,URI="key",KEYFORMATVERSIONS=1',
    'METHOD=AES-128,URI="key",KEYID=0x01',
    'METHOD=AES-128,URI="data:text/plain,key"',
    'METHOD=AES-128,URI="file:///key"',
    'METHOD=AES-128,URI="key#fragment"',
    'METHOD=AES-128,URI="key\n"',
    'METHOD=AES-128,URI="key",IV=0x',
    'METHOD=AES-128,URI="key",IV=-1',
    'METHOD=AES-128,URI="key",IV=0x' + '1'.repeat(33),
    'METHOD=AES-128,URI="key",IV="0x01"',
    // A fake attribute inside a quoted URI must not satisfy the real IV type.
    'METHOD=AES-128,URI="key,IV=0x01,tail",IV="0x01"',
    'METHOD=AES-128,URI="' + 'a'.repeat(12001) + '"',
    'METHOD=AES-128,URI="' + 'a'.repeat(20000) + '"',
  ]
  for (const value of bad)
    assert.throws(
      () => parseProviderAesKey(value, base),
      (e) =>
        e instanceof ProviderAesError &&
        !e.message.includes('private-origin') &&
        !e.message.includes('com.example.drm'),
    )
})

test('implicit IVs use the full uint64 media sequence in big-endian order', () => {
  assert.equal(providerSequenceIv(0).toString('hex'), '00000000000000000000000000000000')
  assert.equal(providerSequenceIv(1).toString('hex'), '00000000000000000000000000000001')
  assert.equal(providerSequenceIv(4294967297).toString('hex'), '00000000000000000000000100000001')
  assert.equal(
    providerSequenceIv(0xffffffffffffffffn).toString('hex'),
    '0000000000000000ffffffffffffffff',
  )
  for (const n of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, -1n, 1n << 64n])
    assert.throws(() => providerSequenceIv(n), errorCode('sequence'))
})

test('media parsing snapshots key rotation and NONE per segment and enforces declared versions', () => {
  const base = 'https://provider.invalid/live/index.m3u8'
  const listing = (version: number, tags: string) =>
    `#EXTM3U\n#EXT-X-VERSION:${version}\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:4294967297\n${tags}`
  const keyA = '#EXT-X-KEY:METHOD=AES-128,URI="../keys/a"\n'
  const keyB = '#EXT-X-KEY:METHOD=AES-128,URI="../keys/b",IV=0X02\n'
  const media = parseProviderMedia(
    listing(
      3,
      `${keyA}#EXTINF:1,\na.ts\n${keyB}#EXTINF:1,\nb.ts\n#EXT-X-KEY:METHOD=NONE\n#EXTINF:1,\nc.ts\n`,
    ),
    base,
  )
  assert.equal(media.segments[0].seq, 4294967297)
  assert.equal(media.segments[0].encryption!.uri, 'https://provider.invalid/keys/a')
  assert.equal(media.segments[0].encryption!.iv, null)
  assert.equal(media.segments[1].encryption!.iv, '00000000000000000000000000000002')
  assert.ok(!('encryption' in media.segments[2]))
  assert.ok(Object.isFrozen(media.segments[0].encryption))
  assert.throws(
    () => parseProviderMedia(listing(1, `${keyB}#EXTINF:1,\nb.ts\n`), base),
    /malformed/,
  )
  const formatted = `${keyA.trim()},KEYFORMAT="identity",KEYFORMATVERSIONS="1"\n#EXTINF:1,\na.ts\n`
  assert.throws(() => parseProviderMedia(listing(3, formatted), base), /malformed/)
  assert.equal(parseProviderMedia(listing(5, formatted), base).segments.length, 1)
})

test('decryption matches the published CBC blocks and removes a complete HLS padding block', () => {
  const plain = Buffer.from(
    '6bc1bee22e409f96e93d7e117393172aae2d8a571e03ac9c9eb76fac45af8e5130c81c46a35ce411e5fbc1191a0a52eff69f2445df4f9b17ad2b417be66c3710',
    'hex',
  )
  const cipher = encrypt(plain)
  assert.equal(
    cipher.subarray(0, 64).toString('hex'),
    '7649abac8119b246cee98e9b12e9197d5086cb9b507219ee95db113a917678b273bed6b8e3c1743b7116e69e222295163ff1caa1681fac09120eca307586e1a7',
  )
  const before = Buffer.from(cipher),
    beforeKey = Buffer.from(key),
    beforeIv = Buffer.from(iv)
  assert.deepEqual(decryptProviderAes128(cipher, key, iv), plain)
  assert.ok(cipher.equals(before), 'ciphertext is not mutated or shared with plaintext')
  assert.ok(key.equals(beforeKey), 'the caller retains key ownership')
  assert.ok(iv.equals(beforeIv))
})

test('every valid padding length is accepted, and each malformed padding byte is refused', () => {
  for (let length = 1; length <= 16; length++) {
    const block = Buffer.concat([Buffer.alloc(16 - length, 0x45), Buffer.alloc(length, length)])
    assert.deepEqual(
      decryptProviderAes128(encrypt(block, iv, false), key, iv),
      block.subarray(0, 16 - length),
    )
    for (let offset = 0; offset < length; offset++) {
      const broken = Buffer.from(block)
      broken[15 - offset] = offset ? length ^ 1 : 0
      assert.throws(
        () => decryptProviderAes128(encrypt(broken, iv, false), key, iv),
        errorCode('cipher'),
      )
    }
  }
  assert.throws(
    () => decryptProviderAes128(encrypt(Buffer.alloc(16, 17), iv, false), key, iv),
    errorCode('cipher'),
  )
})

test('cipher/key/IV sizes are bounded before decrypting and the maximum input roundtrips', () => {
  const sample = encrypt(Buffer.from('small fixture'))
  for (const n of [0, 1, 15, 17, 31])
    assert.throws(() => decryptProviderAes128(Buffer.alloc(n), key, iv), errorCode('cipher'))
  for (const n of [0, 15, 17, 32])
    assert.throws(() => decryptProviderAes128(sample, Buffer.alloc(n), iv), errorCode('key'))
  assert.throws(() => decryptProviderAes128(sample, key, Buffer.alloc(15)), errorCode('iv'))
  assert.throws(
    () => decryptProviderAes128(Buffer.alloc(PROVIDER_AES_LIMITS.cipherBytes + 16), key, iv),
    errorCode('bounds'),
  )
  const source = Buffer.alloc(PROVIDER_AES_LIMITS.cipherBytes - 1, 0x51)
  const encrypted = encrypt(source)
  assert.equal(encrypted.length, PROVIDER_AES_LIMITS.cipherBytes)
  const decrypted = decryptProviderAes128(encrypted, key, iv)
  assert.equal(decrypted.length, source.length)
  assert.equal(
    createHash('sha256').update(decrypted).digest('hex'),
    createHash('sha256').update(source).digest('hex'),
  )
})
