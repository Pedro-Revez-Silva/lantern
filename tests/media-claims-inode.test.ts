import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Store, HttpError } from '../src/server/store.ts'
import {
  acquireMediaClaim,
  ensureMediaClaimSchema,
  mediaClaimConflict,
  mediaClaimPhysicalKey,
  type MediaClaimResource,
} from '../src/server/media-claims.ts'

const file = (inode: string, id = 'source', device = '42'): MediaClaimResource => ({
  kind: 'file',
  id,
  libraryId: id === 'source' ? 'films' : 'another-library',
  device,
  inode,
})
const conflict = (error: unknown) => error instanceof HttpError && error.status === 409

test('signed Node inode observations keep their complete unsigned 64-bit physical identity', () => {
  const store = new Store(':memory:')
  try {
    for (const [observed, canonical] of [
      ['-1', '18446744073709551615'],
      ['-9223372036854775808', '9223372036854775808'],
      ['9223372036854775807', '9223372036854775807'],
      ['0', '0'],
    ]) {
      const owner = acquireMediaClaim(store, 'playback', [file(observed)])
      assert.equal(store.one('SELECT inode FROM media_claim_resources')!.inode, canonical)
      const key = mediaClaimPhysicalKey('42', observed)
      assert.equal(
        store.one(
          'SELECT COUNT(*) n FROM media_claim_resources WHERE device=? AND inode=?',
          key.device,
          key.inode,
        )!.n,
        1,
        'direct physical-index readers use the same canonical key',
      )
      owner.check()
      assert.equal(owner.release(), true)
    }
    assert.equal(store.one('SELECT COUNT(*) n FROM media_claims')!.n, 0)
  } finally {
    store.close()
  }
})

test('both signed and unsigned observations fence physical aliases, including expired owners', () => {
  const store = new Store(':memory:')
  try {
    for (const [held, queried] of [
      ['-1', '18446744073709551615'],
      ['18446744073709551615', '-1'],
    ]) {
      const playing = acquireMediaClaim(store, 'playback', [file(held)])
      const alias = file(queried, 'different-file-id')
      assert.equal(mediaClaimConflict(store, 'lifecycle', [alias]), true)
      assert.throws(() => acquireMediaClaim(store, 'lifecycle', [alias]), conflict)
      store.run('UPDATE media_claims SET lease_until=0')
      assert.equal(mediaClaimConflict(store, 'lifecycle', [alias]), true)
      assert.throws(playing.check, conflict)
      assert.equal(playing.release(), true)
      const removing = acquireMediaClaim(store, 'lifecycle', [alias])
      assert.throws(() => acquireMediaClaim(store, 'playback', [file(held)]), conflict)
      removing.release()
    }
  } finally {
    store.close()
  }
})

test('normalization does not merge distinct high inodes or device numbers through Number rounding', () => {
  const store = new Store(':memory:')
  try {
    const owners = [
      acquireMediaClaim(store, 'lifecycle', [file('9007199254740992')]),
      acquireMediaClaim(store, 'lifecycle', [file('9007199254740993', 'neighbour')]),
      acquireMediaClaim(store, 'lifecycle', [file('9007199254740992', 'other-device', '43')]),
    ]
    assert.equal(store.one('SELECT COUNT(*) n FROM media_claims')!.n, 3)
    assert.deepEqual(
      store
        .all('SELECT device,inode FROM media_claim_resources ORDER BY rowid')
        .map((r) => [r.device, r.inode]),
      [
        ['42', '9007199254740992'],
        ['42', '9007199254740993'],
        ['43', '9007199254740992'],
      ],
    )
    for (const owner of owners) owner.release()
  } finally {
    store.close()
  }
})

test('overflow and malformed observations are refused, and equivalent scopes cannot appear twice', () => {
  const store = new Store(':memory:')
  try {
    ensureMediaClaimSchema(store)
    for (const invalid of [
      '18446744073709551616',
      '-9223372036854775809',
      '-18446744073709551615',
      '',
      '1.5',
      '1e3',
      '+1',
      ' 1',
      '1 ',
      '--1',
      'NaN',
    ]) {
      assert.throws(() => acquireMediaClaim(store, 'playback', [file(invalid)]), /protection scope/)
      assert.throws(
        () => acquireMediaClaim(store, 'playback', [file('1', 'source', invalid)]),
        /protection scope/,
      )
    }
    assert.throws(
      () => acquireMediaClaim(store, 'playback', [file('-1'), file('18446744073709551615')]),
      /Duplicate/,
    )
    assert.equal(store.one('SELECT COUNT(*) n FROM media_claims')!.n, 0)
    assert.equal(store.one('SELECT COUNT(*) n FROM media_claim_resources')!.n, 0)
  } finally {
    store.close()
  }
})
