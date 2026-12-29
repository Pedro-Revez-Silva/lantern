import { test } from 'node:test'
import assert from 'node:assert/strict'
import { requestDescription } from '../src/lib/requests.ts'
import type { RequestItem } from '../src/lib/types.ts'

const queued = 'Your request is queued for automatic acquisition.'
const ready = 'Your request is saved and ready for acquisition.'
const notConnected = 'Your interest is saved. Acquisition is not connected yet.'

function request(overrides: Partial<RequestItem> = {}) {
  return {
    id: 'request',
    status: 'requested',
    simulated: false,
    acquisition: null,
    ...overrides,
  } as RequestItem
}

test('requestDescription orders demo, automation, acquisition and disconnected states', () => {
  assert.equal(
    requestDescription(
      request({
        simulated: true,
        automation: { state: 'queued', message: 'Automation message', nextAt: 0 },
        acquisition: { message: '', connected: true },
      }),
      true,
    ),
    'Demo: queued for another attempt.',
  )
  assert.equal(
    requestDescription(
      request({ automation: { state: 'review', message: 'Review needed', nextAt: 0 } }),
      true,
    ),
    'Review needed',
  )
  assert.equal(
    requestDescription(request({ automation: { state: 'queued', message: '', nextAt: 0 } }), true),
    queued,
  )
  assert.equal(
    requestDescription(request({ automation: { state: 'queued', message: '', nextAt: 0 } }), false),
    queued,
  )
  assert.equal(requestDescription(request(), true), ready)
  assert.equal(
    requestDescription(request({ acquisition: { message: '', connected: true } })),
    ready,
  )
  assert.equal(requestDescription(request()), notConnected)
  assert.equal(
    requestDescription(
      request({ acquisition: { message: 'Still waiting', connected: false } }),
      false,
    ),
    notConnected,
  )
})
