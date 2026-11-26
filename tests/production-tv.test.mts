/**
 * Run against a deliberately started isolated production fixture, not the
 * direct handleRequest adapter. Pairing creates one pending fixture challenge.
 * LANTERN_TEST_ORIGIN=http://127.0.0.1:<fixture-port> bun run test:production-tv
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

const configured = process.env.LANTERN_TEST_ORIGIN
if (!configured) throw new Error('Set LANTERN_TEST_ORIGIN to the isolated production fixture.')
const origin = new URL(configured)
if (!['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname))
  throw new Error('The production TV smoke test requires a local fixture.')
const tvOrigin = 'http://127.0.0.1:4365'

test('production routing dispatches native pairing and authenticated API CORS preflights', async () => {
  for (const [path, method, headers] of [
    ['tv-pairing', 'POST', 'content-type,x-lantern-request'],
    ['tv-pairing/status', 'GET', 'authorization,x-lantern-request'],
    [
      'requests/fixture-title',
      'POST',
      'authorization,content-type,x-lantern-profile,x-lantern-request',
    ],
    [
      'requests/fixture-title',
      'DELETE',
      'authorization,content-type,x-lantern-profile,x-lantern-request',
    ],
  ]) {
    const response = await fetch(new URL(`/api/${path}`, origin), {
      method: 'OPTIONS',
      headers: {
        Origin: tvOrigin,
        'Access-Control-Request-Method': method,
        'Access-Control-Request-Headers': headers,
      },
    })
    assert.equal(response.status, 204, `${method} ${path} preflight`)
    assert.equal(response.headers.get('Access-Control-Allow-Origin'), '*')
    assert.equal(response.headers.has('Access-Control-Allow-Credentials'), false)
    const methods = (response.headers.get('Access-Control-Allow-Methods') ?? '').split(',')
    assert.ok(methods.includes(method))
    const allowed = (response.headers.get('Access-Control-Allow-Headers') ?? '')
      .toLowerCase()
      .split(',')
    for (const name of headers.split(',')) assert.ok(allowed.includes(name), name)
    assert.doesNotMatch(response.headers.get('Content-Type') ?? '', /text\/html/)
    assert.equal(await response.text(), '')
  }
})

test('production pairing POST answers JSON with CORS after preflight', async () => {
  const response = await fetch(new URL('/api/tv-pairing', origin), {
    method: 'POST',
    headers: { Origin: tvOrigin, 'Content-Type': 'application/json', 'X-Lantern-Request': '1' },
    body: JSON.stringify({ label: 'Production route smoke fixture' }),
  })
  assert.equal(response.status, 201)
  assert.equal(response.headers.get('Access-Control-Allow-Origin'), '*')
  assert.match(response.headers.get('Content-Type') ?? '', /application\/json/)
  const result = await response.json()
  // Never put the issued fixture credential in test output or artifacts.
  assert.equal(typeof result.token === 'string' && /^[a-f0-9]{64}$/.test(result.token), true)
  assert.equal(typeof result.code === 'string' && /^[A-Z2-9]{8}$/.test(result.code), true)
  assert.equal(typeof result.expiresAt === 'number' && result.expiresAt > Date.now(), true)
})
