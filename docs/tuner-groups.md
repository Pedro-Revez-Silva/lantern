# Provider tuner groups

Some IPTV accounts limit concurrent channels per provider or per CDN, not just
across the whole playlist. `LANTERN_IPTV_TUNER_GROUPS` declares those provider
budgets. Live TV and DVR captures share them, alongside the existing global
`LANTERN_IPTV_TUNERS` safety limit, which still applies.

## Setting

`LANTERN_IPTV_TUNER_GROUPS` is optional raw JSON, read by the server at
startup (`StoreOptions.iptvTunerGroups`). An unset, empty or whitespace-only
value means no groups.

```json
[
  {
    "id": "main",
    "name": "Main provider",
    "origins": ["https://streams.example", "https://cdn.example:8443"],
    "tuners": 2
  },
  { "id": "sports", "name": "Sports add-on", "origins": ["https://sports.example"], "tuners": 1 }
]
```

The parser in `src/server/tv-tuner-groups.ts` is strict:

- The value is at most 16 KiB (UTF-8) and is a JSON array of 1–16 groups.
  An empty array is invalid: unset the variable instead.
- Each group is a plain object with exactly the keys `id`, `name`, `origins`
  and `tuners`. Unknown or missing keys, and wrong types, are rejected.
- `id` is 1–32 lowercase ASCII letters, digits or inner hyphens, unique
  across groups.
- `name` is a display name of 1–80 printable characters with no surrounding
  whitespace.
- `tuners` is an integer from 1 to 16.
- `origins` lists 1–16 exact HTTP(S) origins, each at most 512 characters.
  A trailing `/` is allowed. Paths, query strings, fragments, userinfo,
  whitespace and backslashes are rejected. Origins are normalized as
  WHATWG URL origins: the host is lower-cased and default ports are dropped,
  so `HTTPS://Streams.Example:443/` is `https://streams.example`.
- After normalization, an origin may appear only once across all groups.
  Overlaps and duplicates are rejected.

Group origins do not grant network access. A stream host must still be
allowed by the playlist/guide origins or `LANTERN_IPTV_ALLOWED_ORIGINS`.

## Matching and fallback

The server assigns a channel's group from the origin of the channel's
original configured playlist address, as loaded by the last successful
refresh. That address is kept only in server runtime memory. Nothing else
assigns a group:

- the M3U `group-title`/`#EXTGRP` display group, channel name, guide title or
  any other playlist metadata;
- redirect targets. A channel whose provider redirects to another CDN keeps
  its original group, even when the CDN is listed in another group;
- HLS child playlists, segments, keys and resource tokens;
- client query parameters, headers, sessions or requested resource URLs.

Several origins can share one group when a provider serves from more than one
host.

Unmatched channels use the fallback: the global limit only. They cannot select
a group, use a group's budget or bypass the global limit. Demo channels do not
use provider tuners.

## Units

A tuner is one logical slot: a distinct active source binding and channel.
Every viewer and capture of the same channel and binding shares one slot, so
they consume one unit of both the group budget and the global limit. Budgets
do not limit HTTP/TCP connections. The separate [provider HLS read pool](provider-hls-pooling.md) shares overlapping eligible requests without reusing completed responses. Direct fallbacks and nonoverlapping requests can still use many connections; tuner-group budgets do not bound those connections.

## Admission

Each new slot is admitted only when both limits have room:

1. the global limit (`LANTERN_IPTV_TUNERS`, 1–16, default 2), counting every
   slot in every group and the fallback;
2. for a grouped channel, its group's `tuners`, counting that group's slots.

Every live path admits through the same server-owned assignment: explicit
`POST tv/playback/:id`, an implicit `GET tv/stream/:id`, and `resource`
requests, which reuse their session's slot. DVR captures admit through
`openRecordingSource` in the same way. Live TV and DVR share capacity, and
first come is first served. Groups do not change recording priorities, do not
reserve future capacity and never preempt a viewer or capture.

Viewers and captures of a channel that already has a slot attach to it without
a new allocation. They can do this even when its budget has since been lowered.
In one group, different channels compete for the group's budget. Another group
can still admit when its own budget and the global limit allow.

Starting and probing pipelines count from admission. A closing native pipeline
keeps both units until its cleanup finishes, matching the existing global
accounting. A slot releases both units once, when it is removed. This happens
when the last viewer stops or expires, the lease or permission is revoked, the
source changes, a retry replaces a failed pipeline, a capture ends or fails, or
the store closes. The group is fixed when the slot is admitted and released
with it. Releasing is idempotent and never affects another group.

Refusals happen before the provider is contacted:

- Global limit full: `409` "All live TV tuners are busy. Stop another channel
  and retry."
- Group budget full: `409` "All live TV tuners for this channel’s provider are
  busy. Stop another channel from this provider and retry." The DVR worker
  treats this like global busy: the schedule stays scheduled and retries after
  the existing delay. A new capture attempt clears the previous current-status message; the earlier refusal remains in capture history.
- Invalid setting: `503` "Live TV tuner groups are misconfigured. An
  administrator must correct LANTERN_IPTV_TUNER_GROUPS and restart Lantern."

## Changes to the setting

Group identity is part of the existing live and DVR source bindings for
grouped channels. The bound value is the channel's assigned group `id`.
Unconfigured settings and unmatched channels contribute nothing, so their
live source keys, resource tokens, leases and DVR rule or schedule bindings
are byte-for-byte unchanged.

- Changing only `tuners` or `name` changes no binding. Admitted slots are
  kept, even above a lowered budget, and new slots use the current limits.
  DVR rules and schedules are not cancelled, rebound or re-reviewed.
- Changing a channel's assignment is a source change. Examples are moving an
  origin to another group, renaming a group `id`, adding an unmatched origin to
  a group or removing a grouped one. Old leases and resource tokens are refused
  and their slots are released. They are never moved to the new group or kept
  as unaccounted slots. New claims are charged to the current group. Affected
  DVR rules block with the existing "channel source changed" message until
  reviewed and enabled again. Affected schedules fail with the existing
  source-changed result and must be scheduled again.
- An invalid setting matches no admitted binding. Every live and DVR open,
  including implicit stream and resource requests and recording captures,
  fails with 503 before any provider is opened. Scheduling a recording and
  creating or enabling a rule also fail with 503. Existing leases are revoked
  on their next check. Rules that bind grouped channels block until the
  setting is corrected. Lantern never falls back to unconstrained provider
  admission.

Media admission bindings are rechecked before every upstream fetch and after response headers arrive, including every redirect hop. If the setting or assignment changes while a provider is responding, the request or capture is refused before following the redirect, the response is cancelled and the slot is released. DVR nested resources and profile-bound live resource tokens use the same guard. Playlist/guide refresh fetches remain independent of media admission.

In production the setting is read once at startup, so changes take effect on
restart. Running sessions do not survive a restart.

## Status and privacy

The native administrator's TV guide settings page (`GET tv/manage`, field
`tuners.tunerGroups`) shows read-only status:

- each group's name, id, used and limit;
- the fallback's usage. Slots admitted under a group that no longer exists
  are counted here until they are released;
- the global used/limit, and each active channel's group;
- for an invalid setting, a configuration alert naming only the position and
  rule that failed, such as `group 2 origin 1 must be an exact HTTP(S) origin`.

The status and all client errors omit origins, provider addresses, source keys,
credentials and the raw setting. Viewer errors also omit group names. Groups
are configured only in server settings. The web app, Samsung TV app and API
cannot edit them, and existing viewer and Samsung APIs are unchanged.

Operational metrics are unchanged. They keep aggregate totals with fixed
cardinality and no group, provider or channel labels. Reading them is
side-effect free and never creates live state.

## DVR forecasts

`GET recordings/plan` applies group budgets as well as the global limit and
same-slot sharing, with the existing priority and non-preemption rules. Active
captures keep their slot even above a reduced budget. Each schedule's group
comes only from the current runtime source, and the forecast never contacts a
provider. With groups configured, the plan includes `tunerGroups: true`. When
a group cannot be trusted, the plan returns `complete: false` with no items and
a safe `reason`:

- `tuner-groups-invalid`: the setting is invalid.
- `source-unresolved`: the current source is not loaded, for example after a
  restart before any refresh, or a schedule's binding no longer matches the
  current source or assignment.

The older global-overflow case now reports `reason: 'overflow'`. Clients
treat a missing reason as overflow. Without groups, forecasts are unchanged.
The existing caveats still apply: live viewers, provider failures, retry delays
and permissions can change the outcome.

## Limits

- Budgets count logical channel slots, not HTTP/TCP connections. The separate
  [provider HLS read pool](provider-hls-pooling.md) only coalesces overlapping eligible reads.
- Assignment is by exact original origin only. There is no wildcard,
  subdomain, path or credential matching.
- Groups do not reserve capacity, preempt viewers or captures, or prioritize
  live TV over DVR.
- Forecasts stay optimistic about live viewers and provider failures, and are
  unavailable until the current source is loaded.

Tests are in `tests/tuner-groups.test.ts` and `tests/tuner-groups-web.test.tsx`.

## Acceptance checkpoint · 2026-11-08

The post-redirect integration checkpoint passes 538 Node tests and 29 web tests. Independent source review covered admission, forecast and identity boundaries; a redirect-hop race is fixed with six failing-before regressions. Production-browser acceptance passed decoded synthetic live playback, budget and global contention, same-channel sharing, original-source redirects, DVR retry/release, future conflicts, profiles and mobile layout. Its stale retry-status finding is fixed with a real worker/API captured-fragment regression that preserves history. Final affected checks pass 50 Node / 29 web after that status-only change, with TypeScript, formatting and rebuilt production/package evidence; the full 538 checkpoint predates it. Original-image browser evidence is distinct from both final fixes. All temporary environments were removed. Real-provider, contractual TCP and physical Samsung acceptance remain separate.
