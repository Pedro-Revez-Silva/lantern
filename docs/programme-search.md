# Upcoming programme search and reviewed recording

**Live TV → Find a programme** searches upcoming programme titles across the channels the active profile may see. One exact airing is reviewed. It is recorded only after explicit confirmation. The journey exists on the web and on Samsung/Tizen. It uses Lantern's stored, already-matched guide; it adds no provider, guide format or catalogue matching.

## Scope

- **Title only.** The trimmed query has 2–100 characters (Unicode code points); control characters are rejected. Matching is a literal, case-insensitive substring of the programme title. Both sides are compared in canonical NFC form with locale-independent lower-casing, so `%`, `_` and `\` are ordinary characters, and precomposed/decomposed accents match. Descriptions, categories and fuzzy or phonetic matching are not searched.
- **Future airings only.** A programme qualifies when its start is after the server's current time and no more than seven days ahead. Its end must be known, after its start and no more than eight hours later. Broadcasts on air, ended, open-ended, overlong or later programmes are excluded. Recurring rules are a separate feature ([recording rules](dvr-rules.md)).
- **Channels.** Present, non-demo channels with a configured playlist. Restricted profiles also need a current channel classification at or below their effective (household and profile) limit. The channel needs a current matched guide, a loaded current source and a current programme selection when one is configured. Invalid tuner-group or programme-selection settings refuse the whole search; nothing falls back to unconstrained or unselected channels.

## API

Both routes require an authenticated active profile and honour the global `X-Lantern-Profile`/`profile` guard. Query parameters are strict: unknown or repeated parameters are rejected with `400`.

### `GET /api/tv/programmes?q=<title>[&cursor=<opaque>]`

Returns `TvProgrammeSearch` (`src/lib/types.ts`):

- `state`: `ok` means the search ran (`results` may be truly empty). `not-configured` means no IPTV playlist. `no-guide` means no visible channel has a current matched guide. `unavailable` means the source never loaded or the live settings are invalid. Only `ok` can carry results.
- `results`: at most 40 `{ channel, programme }` entries. `channel` is `{ id, name, number, group, ageRating }`; `programme` is the existing classified `TvProgramme`, including safe guide episode labels. Restricted programmes are never present, not even masked.
- `serverTime`, `horizonEnd`, `updatedAt` (last source refresh), `warning` (refresh warning), `message` (non-ok explanation), `nextCursor`.

Order is deterministic: start time, channel number, channel ID, then programme ID. The cursor is opaque base64url (≤1,024 characters). It holds the last key, the frozen horizon end and a binding digest of the query, profile, account, effective age limit, guide and playlist source keys, last refresh time, visible-channel set (number, name, classification and key, guide mapping, recording source binding) and the guide's rating rules. A malformed cursor gets `400`. A cursor from another query or profile, a changed guide, mapping, classification, rating rule or source, or an expired horizon gets `409`; clients offer **Refresh results**.

Access is decided before matching and before paging. A restricted programme is excluded whatever its title. Pagination scans the complete filtered set, so allowed airings are never lost behind restricted rows, and the response gives no hidden count, title, label or time. A search matching only hidden programmes returns exactly the true-empty response.

### `GET /api/tv/programmes/:channelId/:programmeId`

Returns `TvProgrammeReview`: `channel`, the classified `programme` with a known `end`, `serverTime`, `updatedAt`, `warning`, `recording: { allowed, reason }` and `review`. Recording is allowed when storage is configured and the profile/household may record. Browsing works without recording permission.

The airing must currently satisfy every search rule for this profile. Any failure (malformed, unknown, removed, hidden, restricted, wrong channel, started, ended or out of scope) returns the same `404` body.

`review` is server-issued reviewed-airing evidence: a random nonce plus a SHA-256 seal over the nonce and the exact facts shown. These are the profile and its effective limit, the channel's identity and number, name and group, its classification and classification key, the guide source and mapping, the channel's recording source binding (configuration, origin, video mode, tuner group, programme selection), and every programme field (ID, title, description, category, start, end, raw content labels, episode evidence and resolved age). Each review issues a new nonce.

### Reviewed recording: `POST /api/recordings/:channelId/schedule`

The existing route takes an optional `review`. With `review`, the body must contain exactly `programmeId`, `paddingBeforeSeconds`, `paddingAfterSeconds` and `priority` as well. `durationSeconds` and any other field are rejected. Limits, padding, priority, the ten-schedule cap and forecasts are unchanged. The response is the ordinary `Recording` plus `reviewOutcome`: `201`/`created`, or `200`/`existing` for a retry. Requests without `review` behave exactly as before, so older packaged clients keep working.

The scheduler (`scheduleRecording`, `src/server/dvr.ts`) re-resolves the owner after its asynchronous channel refresh. It then checks the active device profile, recording permission and storage, the channel source and programme selection, and the programme's own restrictions. After acquiring the insert transaction, it resolves owner/device authority and the effective age limit again: another SQLite connection may have committed a revocation while the write lock was being acquired. Immediately before the insert, it recomputes the seal from the current database facts. A guide edit or replacement, remap, rating rule, classification, source or configuration change, profile access change or a started airing yields `409` (“Review the programme again before recording”). A changed airing is never scheduled silently. Client times and sources are never read: times come from the stored programme. No transaction is held across a wait.

**Duplicates and lost replies.** A successful insert records a receipt for (seal digest, owner profile, channel, programme, padding, priority) in the same transaction. A repeated identical confirmation, whether a double press or a retry after a lost reply, returns that recording's current state with `reviewOutcome: 'existing'`. It never inserts again, including when the recording was stopped elsewhere; the reply then says so. Different options for the same active airing reach the ordinary duplicate check (`409`). A new review is needed to schedule an airing again after cancelling it. Receipts older than eight days are pruned on insert. Nothing retries automatically.

## Side effects

Search and review may run the existing guide refresh policy (`refreshTv` without force: at most hourly, with a one-minute retry cooldown). That ordinary guide ingestion can write channels, guide snapshots and recording classification updates. It is their only write. They never force a refresh and contact no metadata or media provider; channel streams are not opened. They create no playback session, live lease, progress, viewing history, request, favourite, rule or recording. A confirmed reviewed schedule creates only the existing recording, its event and the small receipt (`tv_programme_review_receipts`). Both GETs share a per-device limit of 120 requests per minute.

## Clients

**Web** (`src/components/programme-search.tsx`, mounted from `src/components/tv.tsx`): **Find a programme** sits beside channel search and opens a panel. It searches only on explicit submit and shows busy, empty, non-ok and error/**Try again** states. **Show more airings** appends a page; a stale cursor offers **Refresh results**. Late replies from a superseded search are ignored, and the panel is keyed by profile. A result opens the review in place. The review shows channel, full start and end dates, title, description, labels and the future-only scope; it never mounts `LiveContent`/`TvVideo`. **Back to results** keeps the query, every loaded page and focus. **Record this airing** uses the existing `RecordChannel`/`ScheduleRecording` dialog with the review evidence. A synchronous guard prevents a double submit. A refusal offers **Review the programme again**. Success links to the exact recording (`/recording/:id`), and a retry reports **Already scheduled** or the recording's actual state.

**Samsung** (`clients/tizen/main.ts`, helpers in `clients/tizen/programme-search.ts`): **Find a programme** on the Live TV page leads to a query field and **Search programmes**. Results are remote-focusable lines: date and time window, channel number and name, title, age. **More airings** appends and focuses the first new result. Review shows the complete window and labels. **Record this airing** asks for explicit minutes before/after and priority (0–100). **Confirm recording** stays disabled while sending; **Cancel** and remote Back schedule nothing. Remote Back from a review restores query, results and focused result without a request. Every reply is guarded by page generation, profile and search-operation generation on both success and rejection. A newer search supersedes an older pending page, including while navigation is waiting. A changed airing offers **Review again**. Success opens the recording's details, with a notice when the outcome was an existing recording. Playback, timeshift, version, PGS and remote-key handling are unchanged.

## Limits

The data are provider guide data, not content recognition. A provider that edits a slot keeps the same programme ID when title and start are unchanged; the review seal detects such edits. A changed title or start is a different programme. There is no description, category or group/favourite search, no catch-up or past search, no series identity, and no relevance ranking beyond time order. The 40-row page is fixed. Searching scans up to the guide's 250,000 mapped rows in memory per request. The receipt deduplicates one confirmation; it is not a general idempotency framework. Physical Samsung focus, the on-screen keyboard and firmware behaviour are not established by these tests.

## Verification

Offline, through the production `handleRequest`, isolated SQLite and the loopback synthetic M3U/XMLTV provider (`tests/helpers/programme-search.ts`):

- `tests/programme-search.test.ts`: cross-channel results beyond six hours; same titles on different channels; deterministic 40/40/40 pages through ties; literal wildcards, backslashes, Unicode case and NFC; query, parameter and cursor tampering; not-configured, no-guide, retained-snapshot, invalid-settings and true-empty states. It also covers restricted title, count and paging leaks (40/40/20 child pages), uniform 404s, classification and rating-rule changes, review facts and recording permission, unchanged protected state, and no stream fetches. Reviewed schedules are tested for exact windows, duplicate presses, lost replies, stop-then-retry and legacy/manual compatibility. The suite covers a guide edit during the scheduler's refresh wait, remaps, reclassification and source changes. It covers profile switches, disabled profiles, stricter profile and household limits, and recording revocation during refresh waits.
- `tests/programme-search-authority.test.ts`: real worker-thread SQLite writers hold the transaction while committing recording revocation, an active-profile switch or a stricter household age limit. Confirmation resolves the committed authority after acquiring its lock, refuses every case and inserts no schedule or receipt.
- `tests/programme-search-web.test.tsx` (Bun): the real web page and client against the real handler. It covers explicit submit only, late-reply suppression, pagination and stale-cursor refresh, review facts, Back with focus, cancel, stale refusal and re-review, the one-request double press and lost-reply retry. It also checks the recording link, and that no video, live request, session or favourite is created.
- `tests/programme-search-tizen.test.ts`: the packaged TV client against the real handler. It covers explicit submit, double press, Back focus, a slow review after Back, paging focus, stale refresh, unavailable state and Retry. Two concurrent-query cases verify that the latest search wins over an older pending page in either response order. It also covers cancel and Back before confirmation, stale refusal and Review again, the slow double press, lost-reply retry, a server-side profile switch with no stale write, and no playback requests.

Scratch mutations confirmed that removing the transaction recheck, the receipt replay, the pre-match access filter, NFC matching, the web submit or late-reply guards, or the Samsung rejection guard makes these tests fail.
