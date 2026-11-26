import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SamsungPlayer, parseVtt, serverOrigin, type AvPlay } from '../clients/tizen/avplay.ts'
import { remoteAction } from '../clients/tizen/remote.ts'
import { nativeTracks, preferredTrack, trackLanguage } from '../clients/tizen/tracks.ts'

function fixture(deferred = false) {
  const calls: string[] = [],
    preparations: (() => void)[] = []
  let state = 'NONE',
    time = 23000,
    listener: Parameters<AvPlay['setListener']>[0] = {}
  const api: AvPlay = {
    open: () => {
      state = 'IDLE'
      calls.push('open')
    },
    close: () => {
      state = 'NONE'
      calls.push('close')
    },
    stop: () => {
      state = 'IDLE'
      calls.push('stop')
    },
    play: () => {
      assert.ok(['READY', 'PAUSED'].includes(state))
      state = 'PLAYING'
      calls.push('play')
    },
    pause: () => {
      state = 'PAUSED'
      calls.push('pause')
    },
    getState: () => state,
    getCurrentTime: () => time,
    getDuration: () => 60000,
    setDisplayRect: () => {},
    setDisplayMethod: () => {},
    setStreamingProperty: (name, value) => {
      assert.equal(state, 'IDLE')
      if (name === 'COOKIE') assert.match(value, /^lantern_device=[a-f0-9]{64}$/)
      calls.push(name)
    },
    setListener: (value) => {
      listener = value
    },
    prepareAsync: (success) => {
      const done = () => {
        state = 'READY'
        success()
      }
      preparations.push(done)
      if (!deferred) done()
    },
    seekTo: (ms) => {
      assert.ok(['IDLE', 'PLAYING', 'PAUSED'].includes(state))
      time = ms
      calls.push('seek:' + ms)
    },
    setSilentSubtitle: () => {},
    getTotalTrackInfo: () => [{ type: 'AUDIO', index: 2, extra_info: '{"language":"por"}' }],
    getCurrentStreamInfo: () => [],
    setSelectTrack: () => {},
  }
  const screensaver: boolean[] = []
  const player = new SamsungPlayer(api, 'https://lantern.example', (enabled) =>
    screensaver.push(enabled),
  )
  const options = {
    url: '/api/playback/fixture/master.m3u8',
    token: 'a'.repeat(64),
    position: 23,
    onTime: (_seconds: number) => {},
    onEnded: () => {},
    onError: (_message: string) => {},
    onBuffer: (_waiting: boolean) => {},
    onSubtitle: (_text: string, _duration: number) => {},
  }
  return { player, api, calls, preparations, options, screensaver, listener: () => listener }
}
test('AVPlay authenticates only to its paired server, seeks before prepare and maps media controls to valid native states', async () => {
  const f = fixture()
  await f.player.open(f.options)
  assert.equal(f.screensaver[f.screensaver.length - 1], false)
  assert.ok(f.calls.indexOf('COOKIE') > f.calls.indexOf('open'))
  assert.ok(f.calls.indexOf('seek:23000') < f.calls.indexOf('play'))
  assert.equal(f.player.position, 23)
  f.player.pause()
  assert.equal(f.screensaver[f.screensaver.length - 1], true)
  f.player.play()
  assert.equal(f.screensaver[f.screensaver.length - 1], false)
  f.player.seek(500)
  assert.equal(f.player.position, 59.9)
  assert.throws(() => f.player.selectTrack('AUDIO', 9), /no longer available/)
  f.player.selectTrack('AUDIO', 2)
  f.player.close()
  assert.equal(f.api.getState(), 'NONE')
  assert.equal(f.screensaver[f.screensaver.length - 1], true)
})
test('a superseded AVPlay preparation cannot restart a disposed player or emit stale progress', async () => {
  const f = fixture(true)
  let progress = 0
  const first = f.player.open({ ...f.options, onTime: () => progress++ })
  const firstListener = f.listener()
  const rejected = assert.rejects(first, /cancelled/)
  const second = f.player.open(f.options)
  await rejected
  f.preparations[0]()
  firstListener.oncurrentplaytime?.(12000)
  assert.equal(progress, 0)
  assert.equal(f.calls.filter((call) => call === 'play').length, 0)
  f.preparations[1]()
  await second
  assert.equal(f.calls.filter((call) => call === 'play').length, 1)
  f.player.close()
})
test('native player refuses foreign URLs, credentials in server URLs and non-API resources without passing a token to AVPlay', async () => {
  const f = fixture()
  for (const url of ['https://foreign.example/api/movie', '/art/poster.jpg'])
    await assert.rejects(f.player.open({ ...f.options, url }), /paired Lantern/)
  assert.equal(f.calls.length, 0)
  for (const url of [
    'file:///etc/passwd',
    'https://user:pass@lantern.example',
    'https://lantern.example/subpath',
    'https://lantern.example?secret=1',
  ])
    assert.throws(() => serverOrigin(url), /server origin/)
})
test('remote media keys and WebVTT cues preserve time units and render subtitle text without executing markup', () => {
  assert.equal(remoteAction(10009), 'back')
  assert.equal(remoteAction(10252), 'toggle')
  assert.equal(remoteAction(417), 'forward')
  const cues = parseVtt(
    'WEBVTT\n\n1\n00:00:01.000 --> 00:00:03.500 align:center\n<b>Portugal</b>\nSecond line\n\nNOTE ignored\n00:01.000 --> 00:02.000\nHidden\n',
  )
  assert.deepEqual(cues, [{ start: 1, end: 3.5, text: 'Portugal\nSecond line' }])
})
test('native language metadata preserves exact regions, recognises subtitle track_lang and rejects unlabelled automatic matches', () => {
  assert.equal(trackLanguage(' POR '), 'pt')
  assert.equal(trackLanguage('por_PT'), 'pt-PT')
  assert.equal(trackLanguage('PT-pt'), 'pt-PT')
  for (const value of [null, {}, '', 'Portuguese (Portugal)', 'off', 'und'])
    assert.equal(trackLanguage(value), 'und')
  const tracks = nativeTracks([
    { type: 'AUDIO', index: 5, extra_info: '{"language":"por"}' },
    { type: 'AUDIO', index: 7, extra_info: '{"language":"pt-BR"}' },
    { type: 'TEXT', index: 2, extra_info: '{"track_lang":"pt_PT"}' },
    { type: 'TEXT', index: 3, extra_info: '{"language":"eng"}' },
    { type: 'TEXT', index: 4, extra_info: 'malformed firmware data' },
    { type: 'TEXT', index: 4, extra_info: '{"track_lang":"pt-PT"}' },
    { type: 'AUDIO', index: -1, extra_info: '{}' },
    { type: 'VIDEO', index: 0, extra_info: '{}' },
  ])
  const prefs = { audioLanguage: 'pt-PT', subtitleLanguage: 'pt-PT' }
  assert.equal(preferredTrack(tracks, 'AUDIO', prefs), undefined)
  assert.equal(preferredTrack(tracks, 'TEXT', prefs)?.index, 2)
  assert.equal(preferredTrack(tracks, 'TEXT', { ...prefs, subtitleLanguage: 'und' }), undefined)
  assert.equal(preferredTrack(tracks, 'TEXT', { ...prefs, subtitleLanguage: 'off' }), undefined)
  assert.equal(tracks.length, 5)
  assert.match(tracks[4].label, /Unknown language/)
})
test('native audio preferences remap language and declared role after reordering without remembering stream indexes', () => {
  const tracks = nativeTracks([
    { type: 'AUDIO', index: 17, extra_info: '{"language":"en","role":"commentary"}' },
    { type: 'AUDIO', index: 11, extra_info: '{"language":"en"}' },
    { type: 'AUDIO', index: 23, extra_info: '{"language":"eng","audio_role":"main"}' },
  ])
  const prefs = { audioLanguage: 'en', subtitleLanguage: 'off' }
  assert.equal(preferredTrack(tracks, 'AUDIO', prefs)?.index, 23)
  assert.equal(preferredTrack(tracks, 'AUDIO', { ...prefs, audioRole: 'commentary' })?.index, 17)
  assert.equal(preferredTrack(tracks, 'AUDIO', { ...prefs, audioRole: 'description' }), undefined)
  assert.equal(preferredTrack(tracks, 'AUDIO', { ...prefs, audioLanguage: 'original' }), undefined)
  const reordered = tracks.map((track) => ({ ...track, index: track.index + 100 })).reverse()
  assert.equal(preferredTrack(reordered, 'AUDIO', prefs)?.index, 123)
})
test('native audio switching requires playing while subtitles may switch paused, and missing metadata does not stop playback', async () => {
  const f = fixture()
  const selected: string[] = []
  f.api.getTotalTrackInfo = () => [
    { type: 'AUDIO', index: 2, extra_info: '{"language":"por"}' },
    { type: 'TEXT', index: 5, extra_info: '{"track_lang":"pt-PT"}' },
  ]
  f.api.getCurrentStreamInfo = () => {
    throw new Error('Unsupported firmware metadata')
  }
  f.api.setSelectTrack = (type, index) => selected.push(`${type}:${index}`)
  await f.player.open(f.options)
  assert.deepEqual(f.player.currentTracks, [])
  f.player.pause()
  assert.throws(() => f.player.selectTrack('AUDIO', 2), /Resume playback/)
  assert.equal(f.api.getState(), 'PAUSED')
  f.player.selectTrack('TEXT', 5)
  assert.deepEqual(selected, ['TEXT:5'])
  f.player.play()
  f.player.selectTrack('AUDIO', 2)
  f.api.getTotalTrackInfo = () => {
    throw new Error('Unavailable track list')
  }
  assert.deepEqual(f.player.tracks, [])
  assert.equal(f.api.getState(), 'PLAYING')
  f.player.close()
})

test('reviewed-range media clock removes AAC priming from native positions and adds it to seeks', async () => {
  const f = fixture(),
    offset = 1024 / 48000,
    observed: number[] = []
  await f.player.open({
    ...f.options,
    position: 5,
    mediaTimeOffset: offset,
    onTime: (s) => observed.push(s),
  })
  assert.ok(f.calls.includes('seek:5021'))
  assert.ok(Math.abs(f.player.position - 5) < 0.001)
  f.listener().oncurrentplaytime?.(7021)
  assert.ok(Math.abs(observed.at(-1)! - 7) < 0.001)
  f.player.seek(3)
  assert.ok(f.calls.includes('seek:3021'))
  f.player.close()
  await f.player.open({ ...f.options, position: 4 })
  assert.equal(f.player.position, 4, 'ordinary playback does not inherit a range clock offset')
  f.player.close()
})
