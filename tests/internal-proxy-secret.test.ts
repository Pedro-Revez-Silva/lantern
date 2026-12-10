import assert from 'node:assert/strict'
import test from 'node:test'
import { startProductionEntry } from './helpers/production-entry.ts'

const secret = '0123456789abcdef0123456789abcdef'
const attempts = async (
  call: Awaited<ReturnType<typeof startProductionEntry>>,
  username: string,
  headers: Record<string, string>,
) => {
  const statuses = []
  for (let attempt = 0; attempt < 12; attempt++) {
    const response = await call('/api/auth/login', {
      method: 'POST',
      headers,
      body: JSON.stringify({ username, password: 'wrong password' }),
    })
    await response.arrayBuffer()
    statuses.push(response.status)
  }
  return statuses
}
const limited = [...Array(10).fill(401), 429, 429]
const unlimited = Array(12).fill(401)

test(
  'a direct Node server ignores a client-supplied rate-limit count',
  { timeout: 60_000 },
  async (t) => {
    const call = await startProductionEntry(t)
    const spoofed = { 'X-Lantern-Counted-Rate-Limit': 'login' }
    assert.deepEqual(await attempts(call, 'first', spoofed), limited)
    for (const guess of ['', 'undefined', secret])
      assert.deepEqual(
        await attempts(call, `guess-${guess}`, {
          ...spoofed,
          'X-Lantern-Internal-Proxy-Secret': guess,
        }),
        limited,
      )
  },
)

test(
  'Node trusts a rate-limit count only with the matching proxy secret',
  { timeout: 60_000 },
  async (t) => {
    const call = await startProductionEntry(t, { LANTERN_INTERNAL_PROXY_SECRET: secret })
    const counted = { 'X-Lantern-Counted-Rate-Limit': 'login' }
    assert.deepEqual(await attempts(call, 'missing', counted), limited)
    for (const wrong of [
      secret.slice(0, -1),
      `${secret}0`,
      secret.toUpperCase(),
      `${secret}, ${secret}`,
    ])
      assert.deepEqual(
        await attempts(call, `wrong-${wrong}`, {
          ...counted,
          'X-Lantern-Internal-Proxy-Secret': wrong,
        }),
        limited,
      )
    const trusted = { ...counted, 'X-Lantern-Internal-Proxy-Secret': secret }
    assert.deepEqual(await attempts(call, 'trusted', trusted), unlimited)
    assert.deepEqual(
      await attempts(call, 'other-family', {
        ...trusted,
        'X-Lantern-Counted-Rate-Limit': 'registration',
      }),
      limited,
    )
  },
)
