# Explicit MPEG-TS programme selection

Some raw HTTP MPEG transport stream (TS) channels carry a multiplex: several programmes in one stream. Without configuration Lantern refuses them ("This source contains multiple TV programmes"), because playing the first programme, or mixing tracks, could show one channel's pictures with another's audio. An operator may instead select exactly one MPEG `programme_number` for one existing channel. Then only that programme's supported video and audio reach Lantern's existing adaptive or strict copy pipeline, and through it web and Samsung playback, native DVR capture and the opt-in pause buffer.

Nothing else changes: unconfigured multiplexes are still refused, and single-programme sources without a selection keep their behaviour and every source/configuration key byte for byte.

Not included: automatic programme discovery, channel import or scanning, choosing by service name or position, sharing one multiplex ingest across logical channels, provider-HLS or UDP sources, audio-only TV, subtitle/teletext burn-in, hardware processing, a Samsung admin screen and any web write route. Selections are server configuration.

## Operator workflow

1. Open **TV settings** as a native administrator. Each channel row shows its **Channel ID** and **Source revision**. Reading this page never opens a stream, probes a source, claims a tuner or creates a pipeline.
2. Find the wanted MPEG programme number (`programme_number` in the PAT, often called service ID) from the provider's documentation or your own offline inspection, for example `ffprobe -show_programs` on a sample you are permitted to fetch. Lantern offers no probe or discovery endpoint.
3. Set `LANTERN_IPTV_PROGRAM_SELECTIONS` and restart Lantern:

   ```sh
   LANTERN_IPTV_PROGRAM_SELECTIONS='[{"channelId":"tv-0123456789abcdef01234567","sourceRevision":"0123456789abcdef0123456789abcdef","programmeId":101}]'
   ```

4. Review the channel in TV settings: its age classification and guide match are unreviewed for the selected programme (see [Content and guide trust](#content-and-guide-trust)). Content-limited profiles cannot see it until both are reviewed.
5. Watch the channel as an unrestricted profile to confirm the picture and audio are the intended service.

TV settings then shows `Programme N selected`, or `stale` when the revision no longer matches.

## Setting

A JSON array (unset, empty or `[]` means no selections) of at most 256 objects, at most 32 KiB in UTF-8. Each object has exactly these fields:

| Field            | Rule                                                                                     |
| ---------------- | ---------------------------------------------------------------------------------------- |
| `channelId`      | An existing Lantern channel id (`tv-` + 24 lowercase hex), at most once in the array     |
| `sourceRevision` | The 32-character lowercase hex revision shown in TV settings                             |
| `programmeId`    | JSON integer 1–65535: the MPEG `programme_number`, never a position, PID or service name |

Errors name a position and rule only (for example `selection 2 programmeId must be an integer…`), never a value.

Error scope, chosen to fail closed:

- **Invalid setting** (size, JSON, shape, unknown or missing field, type, range, duplicate channel): a damaged entry cannot be attributed to its intended channel, so every live open, heartbeat, resource request, schedule and capture is refused with HTTP 503, exactly like an invalid tuner-group setting. Existing leases are revoked. TV settings shows the safe error. No channel falls back to unselected playback.
- **Stale entry** (well-formed, but its revision does not match the channel's current source): only that channel refuses playback, scheduling and capture (HTTP 409, "This channel's programme selection no longer matches its source"). Other channels are unaffected.
- **Unknown channel** (the channel is not in the current playlist): no effect beyond a count in TV settings.
- **Provider-HLS or non-TS channel with a selection**: refused (HTTP 409); its provider playlist is never handed out unselected.

## Source revision

`HMAC-SHA256(installation key, "lantern-programme-source-v1\0" + channel id + "\0" + original configured channel address)`, first 32 hex characters. The installation key is 32 random bytes created once in the `settings` table (`tv_programme_source_salt`); this is the only data the feature persists. The revision:

- does not depend on the selection setting itself (no circular binding), the video mode, tuner groups or the playlist location;
- changes when the channel's original address changes, including a provider token rotation, which makes the selection stale until the operator checks the programme again;
- differs per channel even for the same multiplex address;
- stays stable across restarts and across a restore of the same database; a fresh database has a new key, so every selection becomes stale and must be reviewed.

It is opaque: an address with guessable parts cannot be confirmed from it without the installation key. Revisions are shown only to native administrators.

## Bindings

A selection changes what a channel means, so it is part of every identity that already carries the video mode and tuner group. For a selected channel the binding component is `:programme=<number>:<revision>` (with `:stale` added for live/DVR keys while stale); an invalid setting gives every channel one fixed invalid component; channels without a selection contribute nothing.

| Identity                                                             | Effect of selecting, changing or removing a selection                                                     |
| -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Live source key (leases, slot key, resource tokens, pause snapshots) | Old leases and snapshots are revoked at their next check; a new pipeline is built for the new selection   |
| DVR configuration key (schedules, rules)                             | Existing schedules and rules are blocked until scheduled again or re-reviewed, as for a mode change       |
| Channel classification (`tv_channels.source_key`)                    | The former age classification no longer applies                                                           |
| Guide mapping (`tv_channel_mapping.source_key`)                      | No mapping applies until an administrator saves one for this selection; the playlist guide id is not used |
| Guide episode evidence namespace                                     | New-only DVR evidence from before the change cannot qualify a later airing                                |
| Guide settings revision                                              | Guide dialogs opened under another selection setting are refused on save                                  |

The live pipeline also re-reads the effective selection after the provider response and after the startup probe, and `LiveManager.transport` refuses to hand a session a running pipeline built for a different programme (or for no programme). The DVR `beforeAcquire` gate and per-hop provider callbacks are unchanged; the capture check simply compares keys that now include the selection.

Bounded by: a binding change revokes access; it never rewrites history. Recordings keep their captured media, fragments and classification (refreshes can only make them stricter, as before). No catalogue, viewing, request or provenance data is touched.

## Stream identity and filtering

For a selected channel the provider body passes through a bounded packet filter (`src/server/tv-program-filter.ts`) before ffprobe and FFmpeg see any byte:

- **Packets.** Only 188-byte packets are accepted. Alignment is found in the first bytes (five consecutive `0x47` sync bytes, at most 187 leading bytes skipped); 192-byte (timecode) and 204-byte (Reed-Solomon) packetization, or no alignment, refuse with "needs a 188-byte MPEG transport stream". Losing alignment later stops the stream. Packets with `transport_error_indicator` are dropped, because their PID may be corrupt.
- **PAT.** Sections on PID 0 are reassembled (pointer field, multi-packet sections, continuity counter with one permitted duplicate, `section_length` ≤ 1021, CRC-32/MPEG-2). Only `current_next_indicator=1` tables are used; a multi-section PAT is evaluated once every section of one version is present. The programme must be listed exactly once with a PMT PID in 0x0010–0x1FFE.
- **PMT.** On that PID only, the single-section PMT whose `program_number` is the selection is parsed: PCR PID, programme and ES descriptor lengths, and each `(stream_type, elementary_PID)`. PIDs must be unique, in range and different from the PMT PID; another programme's PMT (or the NIT) on a selected PID refuses. Sections for other programmes sharing the PMT PID are ignored.
- **Binding.** The first valid PAT+PMT bind the programme. Only packets on the selected elementary PIDs and the PCR PID are forwarded verbatim. The PAT is replaced by a one-entry PAT naming only this programme, and the PMT PID carries only the bound PMT section, so FFmpeg never sees another programme's tables, streams, service information (SDT/EIT/NIT/CAT are dropped) or PIDs. Packets before binding are dropped.
- **Probe check.** The filtered startup prefix (the existing 1 MiB / 1.2 s bound) must bind the programme; otherwise "The selected programme was not found". The ffprobe result must then list exactly one programme with this number, a video stream, and only bound PIDs.
- **Maps.** FFmpeg maps the selected programme's streams by exact PID (`-map 0:i:<pid>`), not by index. Unselected single-programme sources keep their index maps.

Missing, duplicated or invalid programme entries, an absent video stream and a truncated source refuse; nothing falls back to the first programme, a matching name, array order or unselected playback, even when the input happens to be single-programme.

Codec validation applies to the selected programme only, because nothing else reaches ffprobe: an unselected HEVC, MP2, interlaced or otherwise unsupported programme can neither be mixed in nor block the selection. Within the selected programme the existing rules apply unchanged: adaptive mode uses its first video and up to eight audio tracks with their languages and roles; copy mode keeps every accepted track and refuses (never drops) an unsupported one; quality caps, truthful resolutions and codec strings describe that programme only.

## Changing tables

Startup PIDs are not trusted to stay valid. FFmpeg's own demuxer creates new streams on PMT changes (its `merge_pmt_versions` option defaults to off) and also accepts PMTs of programmes absent from the PAT (`skip_unknown_pmt` defaults to off) — see `ffmpeg -h demuxer=mpegts` and the FFmpeg formats documentation — so neither index nor PID maps alone could prevent a remap from feeding another programme's media. Instead the filter keeps parsing PID 0 and the bound PMT PID for the whole session and stops the stream, before one more packet is forwarded, when a complete valid table:

- removes, duplicates or moves the programme's PMT PID, or changes the `transport_stream_id`;
- assigns another programme's PMT to a bound PID;
- changes the selected PMT in any way other than its version number and CRC: elementary PIDs, stream types, PCR PID, descriptors (including language), added or removed tracks.

The pipeline then fails with "The selected programme's stream tables changed. Retry the channel…" (HTTP 502). Every live resource, pause-buffer snapshot and DVR read of that pipeline is refused from then on; the last lease releases its cache directory. The client's existing Retry builds a new pipeline that binds the tables current at that time. A change that arrives within the startup prefix refuses the open the same way.

Kept running: a PMT version bump with identical content, PAT changes that only affect other programmes, and other programmes' PMT changes.

Ignored, never trusted: sections with a bad CRC, malformed lengths, pointer overruns, a continuity gap or `current_next_indicator=0`. Such a section can prove neither a change nor its absence; a real change is repeated by the provider with a valid CRC.

A section completed before a PSI pointer target is processed even when stuffing follows it. The padding cannot hide a valid changed PMT. Incomplete sections are still discarded at that boundary, and CRC and length checks still apply.

Limits that cannot be verified from PSI: a provider that switches content on an unchanged PID without changing its tables, a PMT that stops being sent (without a PAT change), and scrambled payload. Payload in bound PIDs is never inspected.

Memory is bounded: one partial packet carried between chunks, at most about 1.1 KiB searched for alignment, one 1024-byte section per parsed PID and one PAT version's entries.

## Content and guide trust

Selecting programme B where the channel previously meant programme A changes what viewers see. Lantern therefore treats a selected programme as a different channel identity for classification and guide purposes:

- The channel's previous age classification no longer applies; content-limited profiles cannot see or play the channel until an administrator classifies it for this selection (existing channel classification control).
- The playlist guide id is not used for a selected programme. Until an administrator saves a guide mapping (auto, manual or none) for this selection in TV settings, the guide is unmapped, which also blocks content-limited profiles (existing rule).
- New-only DVR evidence is namespaced by the selection, so evidence gathered for a former programme cannot qualify a capture of the new one (such schedules are already blocked by their changed DVR configuration key).
- Unrestricted profiles can watch the selected programme to check it.

Channel details include an opaque `classificationRevision` for native administrators only. A classification save sends the revision shown when the rating was chosen; background refreshes retain that revision with the draft. The server checks it in the classification transaction and rechecks the active profile and administrator authority after reading the request body. A changed source returns 409 without writing. Selected channels require an explicit revision, including for pages left open across a restart. Legacy unselected clients may omit it, but their request cannot cross a source change while its body is being read.

Selecting a programme does not prove which XMLTV channel describes it. Lantern never guesses or copies a guide. Matching the right guide channel, keeping the selection current when the provider renumbers services, and checking broadcast/guide alignment remain the operator's responsibility and real-provider acceptance.

## Sharing, retention and clients

Viewers and DVR captures of the same channel and selection share one provider ingest, one encoder and one tuner slot, under the existing global and provider tuner-group budgets. Different logical channels stay separately budgeted even when they name the same multiplex address; cross-channel multiplex sharing is a separate feature. The opt-in pause buffer and DVR capture consume the same filtered pipeline, so they hold only the selected programme; DVR records the live head as before; a binding change revokes snapshots and closes the pipeline.

Web and Samsung playback controls consume the selected output through their existing tune, audio, quality-cap and retry paths. Server errors are shown verbatim. The web classification form sends the source revision with its rating draft. When the HLS loader exposes a failed response body, the player preserves the fixed programme-selection refusal messages (including missing programmes and table changes); unknown bodies keep the generic playback error. Raw loader/provider diagnostics are never displayed. Viewer DTOs and errors contain no provider address, programme number or setting value.

## Admin status

`GET /api/tv/manage` (native administrators only) adds, without probing or allocating anything:

- per channel `programmeSource`: `{ revision, programme, state }`, with `state` `unselected`, `active`, `stale` or `invalid`; and `guideReviewRequired` when a selected programme has no reviewed guide mapping;
- `programmeSelection`: `{ state, error, selections, unknownChannels, staleChannels }`;
- per running tuner slot, `programme` (the selected number or null).

The web TV settings page shows these read-only, with the workflow above.

## Persistence

No schema change and no migration. The only stored datum is the installation key row; bindings are recomputed from configuration. Existing classification, mapping and recording rows are never rewritten by selection changes (an administrator's later classify/map action updates them as before).

## Verification

`tests/tv-program-filter.test.ts` drives the parser with hand-built PSI: CRC check value, split/multi-section/duplicate/discontinuous sections, pointer stuffing at a completed-section boundary, malformed lengths and pointers, packet sizes and alignment, TEI, shared PMT PIDs, every table-change kind and bounded carry.

`tests/tv-program-selection.test.ts` uses real FFmpeg multiplexes (`tests/helpers/mpts.ts`; programme 7 luma ramp 320×240 440 Hz English 48 kHz, programme 3 bright ramp 640×360 1000 Hz Portuguese 44.1 kHz, programme 3 listed first, interleaved stream indices, noncontiguous PIDs) through the production handler, loopback HTTP and SQLite. It decodes frames and tones to prove each selection's adaptive and copy output, caps, an unselected HEVC/MP2 programme, refusals without fallback, mid-stream remap/type/removal changes with no replacement media, startup/lease/capture binding changes, two viewers plus DVR on one ingest with a selected-only pause buffer, admin status safety and selection-bound classification/guide trust. `tests/tv-program-selection-tizen.test.ts` runs the Samsung app (recording fake AVPlay, no decoding) against the same server output; `tests/tv-program-selection-web.test.tsx` renders the status.

Not verified: real providers, real multiplex service layouts, physical Samsung decoding and broadcast/guide alignment.

`tests/tv-classification-boundaries.test.ts` exercises delayed bodies, stale source reviews, missing selected-source revisions, fresh saves, profile/authority changes, viewer privacy and legacy unselected requests through the production handler. The web suite also checks that a draft chosen under one programme cannot classify its replacement. Real FFmpeg tests cover pointer-stuffed startup through the production handler and detection of PID remapping.

`tests/tv-program-errors.test.ts` checks the bounded fixed-message projection from failed text/binary HLS responses. The real-player web regression carries a production-handler missing-programme response into the loader event and verifies the visible reason and released lease. Unknown response bodies retain the generic error.

Explicit retunes, including Samsung’s source-quality choice after a cap refusal, wait for cleanup of the same source’s closing pipeline. The old slot stays charged until cleanup, and profile/access/source checks run again before admission. Implicit stream and DVR retry behavior is unchanged. `tests/tv-retune.test.ts` holds cleanup deliberately to cover capacity and access/source changes during that wait.
