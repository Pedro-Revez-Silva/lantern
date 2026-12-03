import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Window } from 'happy-dom'
import { handlePlaybackKey } from '../src/lib/playback-keyboard'

test('Space toggles playback from the page and prevents scrolling', async () => {
  const win = new Window()
  let playing = true
  win.addEventListener('keydown', (event) => {
    handlePlaybackKey(
      event as unknown as KeyboardEvent,
      () => {
        playing = !playing
      },
      () => {},
    )
  })

  for (const expected of [false, true]) {
    const event = new win.KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true })
    win.document.body.dispatchEvent(event)
    assert.equal(playing, expected)
    assert.equal(event.defaultPrevented, true)
  }
  await win.happyDOM.close()
})

test('playback keys leave controls, editing, modifiers and repeats alone', async () => {
  const win = new Window()
  win.document.body.innerHTML = `
      <input><textarea></textarea><select><option>Auto</option></select>
      <div contenteditable><span>Editing</span></div>
      <button><span>Control</span></button><a href="/">Link</a><div role="slider" tabindex="0"></div>
      <video controls></video>
    `
  let toggles = 0
  win.addEventListener('keydown', (event) => {
    handlePlaybackKey(
      event as unknown as KeyboardEvent,
      () => toggles++,
      () => toggles++,
    )
  })
  const press = (
    target: EventTarget,
    options: Pick<KeyboardEventInit, 'key' | 'repeat' | 'ctrlKey' | 'altKey' | 'metaKey'> = {},
  ) => {
    const event = new win.KeyboardEvent('keydown', {
      key: ' ',
      bubbles: true,
      cancelable: true,
      ...options,
    })
    target.dispatchEvent(event as unknown as Event)
    assert.equal(event.defaultPrevented, false)
    assert.equal(toggles, 0)
  }

  for (const target of win.document.querySelectorAll(
    'input, textarea, select, span, a, video, [role]',
  )) {
    press(target as unknown as EventTarget)
    press(target as unknown as EventTarget, { key: 'ArrowUp' })
  }
  const body = win.document.body as unknown as EventTarget
  for (const options of [
    { repeat: true },
    { ctrlKey: true },
    { altKey: true },
    { metaKey: true },
  ]) {
    press(body, options)
  }
  await win.happyDOM.close()
})

test('Up and Down keep the focused video volume steps at page level', async () => {
  const win = new Window()
  const changes: number[] = []
  win.addEventListener('keydown', (event) => {
    handlePlaybackKey(
      event as unknown as KeyboardEvent,
      () => {},
      (delta) => changes.push(delta),
    )
  })

  for (const key of ['ArrowUp', 'ArrowDown']) {
    const event = new win.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
    win.document.body.dispatchEvent(event)
    assert.equal(event.defaultPrevented, true)
  }
  assert.deepEqual(changes, [0.05, -0.05])
  await win.happyDOM.close()
})
