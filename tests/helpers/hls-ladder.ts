// A provider-style multivariant ladder served by the tvFixture origin. It mixes
// declared and undeclared resolutions, an audio-only variant, alternate audio,
// subtitles, closed captions, a session key and I-frame playlists.
export const ladderMaster = [
  '#EXTM3U',
  '#EXT-X-VERSION:6',
  '#EXT-X-INDEPENDENT-SEGMENTS',
  '#EXT-X-SESSION-KEY:METHOD=AES-128,URI="/key.bin"',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="en",NAME="English",DEFAULT=YES,AUTOSELECT=YES,URI="/audio-en.m3u8"',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="pt-PT",NAME="Português",AUTOSELECT=YES,URI="/audio-pt.m3u8"',
  '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",LANGUAGE="pt-PT",NAME="Português",URI="/subs-pt.m3u8"',
  '#EXT-X-MEDIA:TYPE=CLOSED-CAPTIONS,GROUP-ID="cc",LANGUAGE="en",NAME="CC",INSTREAM-ID="CC1"',
  '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2",AUDIO="aud",SUBTITLES="subs",CLOSED-CAPTIONS="cc"',
  '/v1080.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720,CODECS="avc1.64001f,mp4a.40.2",AUDIO="aud",SUBTITLES="subs",CLOSED-CAPTIONS="cc"',
  '/v720.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=854x480,CODECS="avc1.4d401e,mp4a.40.2",AUDIO="aud",SUBTITLES="subs",CLOSED-CAPTIONS="cc"',
  '/v480.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=900000,CODECS="avc1.4d401e,mp4a.40.2",AUDIO="aud"',
  '/unknown.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=128000,CODECS="mp4a.40.2",AUDIO="aud"',
  '/audio-only.m3u8',
  '#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=500000,RESOLUTION=1920x1080,URI="/iframe1080.m3u8"',
  '#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=100000,RESOLUTION=854x480,URI="/iframe480.m3u8"',
  '',
].join('\n')

export const ladderMedia = [
  'v1080',
  'v720',
  'v480',
  'unknown',
  'audio-only',
  'audio-en',
  'audio-pt',
  'subs-pt',
  'iframe1080',
  'iframe480',
]

export function serveLadder(resources: Map<string, Buffer | string>, path = '/ladder.m3u8') {
  resources.set(path, ladderMaster)
  resources.set('/key.bin', Buffer.alloc(16, 7))
  for (const name of ladderMedia) {
    const segment = name.startsWith('subs') ? `/${name}.vtt` : `/${name}.ts`
    resources.set(
      `/${name}.m3u8`,
      `#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\n${segment}\n#EXT-X-ENDLIST\n`,
    )
    resources.set(segment, name.startsWith('subs') ? 'WEBVTT\n\n' : `public-${name}-fixture`)
  }
  return path
}

/** Declared heights of variants (not I-frame playlists) in a playlist. */
export const variantHeights = (text: string) =>
  text
    .split('\n')
    .filter((line) => line.startsWith('#EXT-X-STREAM-INF:'))
    .map((line) => Number(/RESOLUTION=\d+x(\d+)/.exec(line)?.[1] ?? 0))
