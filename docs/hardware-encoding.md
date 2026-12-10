# Hardware encoding (VAAPI)

Movie and episode **Auto** playback converts requested eight-second segments to H.264/AAC ([playback](playback.md)). By default it uses software libx264. An operator can opt in to H.264 through VAAPI on one DRM render node for whole-file SDR sources. Software stays the default, and nothing switches between the two automatically.

## Configuration

| Variable               | Values                                    | Effect                                                                                                                   |
| ---------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `LANTERN_VOD_ENCODER`  | unset/empty/`software` (default), `vaapi` | Any other value is a configuration error: Auto is refused for every source until corrected. Original and Remux continue. |
| `LANTERN_VAAPI_DEVICE` | `/dev/dri/renderD<number>`                | Default `/dev/dri/renderD128`. Primary `card` nodes and other paths are refused; the encoder needs no display control.   |

Both are read at startup. A running playback session keeps the backend it started with; if the setting differs on a later segment request, that session is refused with "The video encoder setting changed. Reopen playback." It never mixes backends.

## Availability and failure

VAAPI counts as available only after a real test encode succeeded in this server process. The test checks that the node is a character device the server account can read and write, then encodes one second of generated video with the production encoder settings (High profile, explicit level, capped VBR, fixed closed GOP, no B-frames) and decodes the output back as 320x240 H.264 with FFprobe. It runs in one shared media-processing slot and stops at shutdown. Each of its two subprocesses has a 20-second execution limit; waiting for the shared slot uses the existing queue/cancellation rules. Startup starts one check in the background. The first hardware Auto start runs it if needed, and concurrent starts share it.

- A successful check holds for the process lifetime.
- A failed check is reused for 60 seconds before an on-demand recheck. The administrator can force one from **Server status → Video encoding → Check hardware encoder** (rate-limited).
- With an unavailable device, whole-file SDR Auto starts are refused with a viewer-safe message. Lantern does not encode them in software instead. Original (and Remux for H.264) remain available.
- If an individual hardware segment encode fails, that request fails with a hardware-specific retryable error and is counted. It is not re-encoded in software.
- Waiting for the check is followed by fresh active-profile, source fingerprint/binding and setting checks before the session opens. A segment re-checks the session, setting and device state before its encode, and again after waiting for a slot. Cancellation, timeouts and processing slot/queue/cache limits are the same as for software.

Status (`GET /api/manage/encoder`, native administrators only) reports the setting, the device path, check state and time, a fixed failure cause, and the counts of completed and failed hardware segment encodes in this process. Driver and FFmpeg output are used only to classify the failure. They are never returned, logged or shown. Viewers never see device paths or diagnostics.

## What stays on software

| Media                   | Reason                                                                              |
| ----------------------- | ----------------------------------------------------------------------------------- |
| HDR (PQ/HLG) sources    | Tone mapping uses the existing zscale/tonemap software chain and is never uploaded. |
| Burned-in PGS captions  | Bitmap captions are composited in the software filter graph before encoding.        |
| Reviewed episode ranges | Frame-exact trims keep their verified `-copyts` clock and software encoder.         |

Original and Remux copy video. These choices are made per session, so the same captioned file uses hardware with captions off and software with burned-in captions on.

## Encoder pipeline and cache identity

The hardware pipeline decodes in software, applies the same scale and `setsar` as software, converts to 8-bit NV12 and uploads with `hwupload`. It then encodes with `h264_vaapi`, using the software path's frame rate, GOP length, bitrate/maxrate/bufsize ladder, H.264 level, AAC audio, MPEG-TS timeline offset and selected audio track. The availability check reads the actual H.264 SPS profile/constraint bytes. The master playlist and capability offer use those bytes plus the rung’s level; VAAPI may emit `avc1.640cxx` while software emits `avc1.6400xx`. Hardware tests compare actual segment SPS bytes with the offer. Whole-file Auto uses the shared [source clock revision](whole-file-vod-clock.md), which rebuilds affected derived segments for both backends. Hardware keys add the encoder contract (`vaapi-h264-v1`) and the render node, so hardware and software outputs never share an entry.

## FFmpeg and driver requirements

The runtime image uses the FFmpeg 7.1 package from Debian 13 (Trixie). The VAAPI options are described in the [FFmpeg VAAPI guide](https://trac.ffmpeg.org/wiki/Hardware/VAAPI) and [codec documentation](https://ffmpeg.org/ffmpeg-codecs.html#VAAPI-encoders). The earlier Debian 12 opt-in image passed all four real-device tests with FFmpeg 5.1 and its packaged Intel driver, plus a compiled-handler hardware render and startup-environment check.

VAAPI also needs a userspace driver matching the GPU. Use `intel-media-va-driver-non-free` for Intel Gen9+ or `mesa-va-drivers` for AMD. Neither the default two-process image nor the standalone image installs a VAAPI driver unless you ask for one. Debian's free `intel-media-va-driver` omits the non-free media kernels, so standard (non-low-power) H.264 encoding may not be available. Low-power mode on the verified Intel GPU supports only constant-QP rate control, which cannot honour the bitrate ladder, so Lantern does not use it.

### Container

[`compose.vaapi.yaml`](../compose.vaapi.yaml) is a separate, explicit override. `compose.yaml` and the default image remain software-only.

```sh
LANTERN_RENDER_GID="$(getent group render | cut -d: -f3)" \
  docker compose -f compose.yaml -f compose.vaapi.yaml up -d --build
```

It builds with `LANTERN_VAAPI_PACKAGES` (default `intel-media-va-driver-non-free`) and `LANTERN_VAAPI_NONFREE=true`, which enables Debian's non-free component for that package. It passes through one render node, adds only the host render group so the unprivileged `node` user can open it, and sets `LANTERN_VOD_ENCODER=vaapi`. No capability, privilege or `card` node is added; the read-only root filesystem and dropped capabilities are kept. `LANTERN_VAAPI_HOST_DEVICE` selects another host node. For AMD, set `LANTERN_VAAPI_PACKAGES=mesa-va-drivers LANTERN_VAAPI_NONFREE=false`. The packaged Intel hardware image is built and exercised on the host GPU in isolated read-only containers. Verify the deployed environment again with **Check hardware encoder**; its device permissions and driver may differ.

The standalone image takes the same build arguments:

```sh
docker build --build-arg LANTERN_IMAGE_VARIANT=standalone \
  --build-arg LANTERN_VAAPI_PACKAGES=intel-media-va-driver-non-free \
  --build-arg LANTERN_VAAPI_NONFREE=true -t lantern:standalone .
```

The [Android release builder](android.md#build-a-signed-apk-with-the-standalone-image) passes both values through when they are set in its environment.

## Verification on 2026-11-09

Host: Intel i915 GPU, PCI 8086:8a53, `/dev/dri/renderD128`, Intel iHD 26.3.5 (VA-API 1.24), FFmpeg n9.0.2.

- `tests/vod-encoder-vaapi.test.ts` is opt-in with `LANTERN_TEST_VAAPI_DEVICE=/dev/dri/renderD128`; without it, its tests are reported as skipped. Its four tests pass on this host through the production handler. Segments decode as High-profile level 3.1 H.264 at 1280x720, 640x360 and 256x144, 24/1, with 192/48 frames and MPEG-TS starts at index×8+1.4 s. Audio is 48 kHz stereo AAC of the selected 880 Hz track. The stream carries the encoder's own `VAAPI … Intel iHD driver` identifier and no x264 identifier. Caps bound the ladder, and repeats hit the cache. Hardware and software outputs of the same segment render separately and are reused only by their own backend. HDR and burned-in caption sessions use x264 with a working device, while the same file with captions off uses VAAPI. A start delayed through a profile switch is refused after its real check.
- Container checkpoint: all four hardware tests pass under Node 24 / Debian FFmpeg 5.1 with the packaged Intel non-free driver and one explicit render node. A separate compiled-handler probe confirms startup environment mapping, native owner status/check and an actual 48-frame 144p VAAPI segment, with zero viewing sessions fabricated. Exact containers and volumes are removed. The image is `lantern-agent-qa:goals-vaapi-final-20261109` (`sha256:b8cbef917a93c76039ddabb02bed225c97660dbe44260ce520cf2356ffdce1d2`). This is API and decoded GPU acceptance, not a production-browser or physical-TV run.
- `tests/vod-encoder.test.ts` (portable, no GPU) covers strict parsing, software cache reuse, invalid-setting refusal, and an unavailable node refused without substitution or software rendering. It also covers HDR/caption sessions remaining software, failure reuse and forced checks, owner-only status/check, profile and source races around the check, and mid-session setting changes.
- `tests/vod-encoder-web.test.tsx` mounts Server status with the production handler. It covers the software default, an explicit failed check, the invalid-setting alert, a status error without polling, and check replies discarded after a profile switch or unmount.

## Limits

- Encoder selection is independent of the device check in [playback capabilities](playback-capabilities.md): that check can only narrow the Auto ladder and never selects or switches the backend. Neither establishes Samsung, browser or other client decoding on physical devices ([implementation goals](implementation-goals.md)).
- Only H.264 VAAPI encoding is implemented: no hardware decoding, scaling, HDR tone mapping, HEVC/AV1 output, QSV/NVENC, or multiple devices. Output quality per bitrate differs from libx264 and has not been compared perceptually.
- Interlaced, variable-frame-rate and 10-bit SDR sources are converted to 8-bit 4:2:0 as in software, but not separately verified on hardware.
