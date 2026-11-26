import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  programmeFailureMessage,
  programmeMessages,
  unselectedProgrammeMessage,
} from '../src/lib/tv-program-selection.ts'

test('HLS failure wording shows only known programme refusals from bounded failed response bodies', () => {
  for (const error of [...Object.values(programmeMessages), unselectedProgrammeMessage]) {
    const text = JSON.stringify({ error })
    assert.equal(
      programmeFailureMessage({ status: 502, responseType: 'text', responseText: text }),
      error,
    )
    assert.equal(
      programmeFailureMessage({
        status: 502,
        responseType: 'arraybuffer',
        response: new TextEncoder().encode(text).buffer,
      }),
      error,
    )
  }
  for (const value of [
    null,
    {},
    { status: 200, responseText: JSON.stringify({ error: programmeMessages.missing }) },
    { status: 502, responseText: '<html>Proxy failure</html>' },
    { status: 502, responseText: JSON.stringify({ error: 'secret provider URL' }) },
    { status: 502, responseText: ' '.repeat(4097) },
    { status: 502, response: new ArrayBuffer(4097) },
    {
      get status() {
        throw new Error('unavailable loader')
      },
    },
  ])
    assert.equal(programmeFailureMessage(value), null)
})
