import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chooseInitialAutoQuality, VodAutoQualityHealth } from '../src/lib/vod-auto-quality.ts'

const rung = (height: number, bitrate: number) => ({ height, bitrate })
const ladder = [rung(240, 550000), rung(480, 1700000), rung(720, 4200000)]

const fragment = (sequence: number, start: number, bodyMs = 9000, bufferSeconds = 1) => ({
  sequence,
  requestedAt: start,
  headersAt: start + 500,
  completedAt: start + 500 + bodyMs,
  durationSeconds: 8,
  bufferSeconds,
  playbackRate: 1,
})

test('Auto chooses the highest eligible rendition within the startup bandwidth budget', () => {
  assert.equal(chooseInitialAutoQuality(ladder, 12000000)?.height, 720)
  assert.equal(chooseInitialAutoQuality(ladder, 4000000)?.height, 480)
  assert.equal(chooseInitialAutoQuality(ladder.slice(0, 2), 12000000)?.height, 480)
  assert.equal(chooseInitialAutoQuality(ladder, null)?.height, 240)
  assert.equal(chooseInitialAutoQuality(ladder, 200000)?.height, 240)
  assert.equal(chooseInitialAutoQuality([], 12000000), undefined)
})

test('fast bodies and one slow fragment hold the quality even after a stall', () => {
  const health = new VodAutoQualityHealth()
  assert.equal(health.shouldStepDown(fragment(0, 20000, 50, 20), true), false)
  assert.equal(health.shouldStepDown(fragment(1, 28000, 26000, 0), true), false)
  assert.equal(health.shouldStepDown(fragment(2, 55000, 100, 0), true), false)
  assert.equal(health.shouldStepDown(fragment(3, 56000, 9000, 0), true), false)
  assert.equal(health.shouldStepDown(fragment(4, 66000, 9000, 0), true), false)
})

test('slow first fragments and encode waits are excluded', () => {
  const health = new VodAutoQualityHealth()
  health.interrupt(1000)
  assert.equal(health.shouldStepDown(fragment(0, 1000), true), false)
  assert.equal(health.shouldStepDown(fragment(1, 11000), true), false)
  for (const [sequence, start] of [21000, 31300, 41600].entries()) {
    const encoded = {
      ...fragment(sequence + 2, start),
      headersAt: start + 10000,
      completedAt: start + 10100,
    }
    assert.equal(health.shouldStepDown(encoded, true), false)
  }
})

test('three distinct slow bodies with a sustained buffer deficit step down, then recovery holds', () => {
  const health = new VodAutoQualityHealth()
  assert.equal(health.shouldStepDown(fragment(0, 20000), true), false)
  assert.equal(health.shouldStepDown(fragment(0, 30000), true), false)
  assert.equal(health.shouldStepDown(fragment(1, 40000), true), false)
  assert.equal(health.shouldStepDown(fragment(2, 50000, 9000, 8), true), false)
  assert.equal(health.shouldStepDown(fragment(3, 60000), true), true)
  health.stepDown(69500)
  for (const [offset, start] of [70000, 80000, 90000, 100000, 110000].entries())
    assert.equal(health.shouldStepDown(fragment(offset + 4, start), true), false)
  for (const [offset, start] of [120000, 130000, 140000].entries())
    assert.equal(health.shouldStepDown(fragment(offset + 9, start, 100, 12), true), false)
  assert.equal(health.shouldStepDown(fragment(12, 150000, 18000), true), false)
})

test('seek and pause reset evidence and discard requests that were already in flight', () => {
  const health = new VodAutoQualityHealth()
  assert.equal(health.shouldStepDown(fragment(0, 20000), true), false)
  assert.equal(health.shouldStepDown(fragment(1, 30000), true), false)
  health.interrupt(41000)
  assert.equal(health.shouldStepDown(fragment(2, 40000, 19000), true), false)
  assert.equal(health.shouldStepDown(fragment(40, 54000), true), false)
  assert.equal(health.shouldStepDown(fragment(41, 64000), true), false)
  assert.equal(health.shouldStepDown(fragment(42, 74000), true), false)
  assert.equal(health.shouldStepDown(fragment(43, 84000), true), true)
})

test('manual selection is never stepped down', () => {
  const health = new VodAutoQualityHealth()
  for (const [sequence, start] of [20000, 30000, 40000, 50000, 60000].entries())
    assert.equal(health.shouldStepDown(fragment(sequence, start), false), false)
})
