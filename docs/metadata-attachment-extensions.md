# Reviewed extension of an attached series

A series attached through the [reviewed local-series attachment](metadata-attachment.md)
keeps its native numbering, and provider season loading stays frozen. When the
provider later lists episodes that were not part of any earlier review (new
aired episodes, or episodes left undecided) and the matching Lantern episodes
already exist, a native administrator can **extend** the attachment: review
those previously unseen provider coordinates and link each one to an exact
already-existing Lantern episode, or leave it unlinked.

An extension is additive and append-only. It never creates native episodes or
seasons, never renumbers, never replaces or removes the provider identity and
never changes an earlier decision.

## What changes and what never does

Confirming an extension writes, in one transaction:

- the **name only** of each newly linked Lantern episode, to the reviewed
  provider name;
- one extension generation: its decisions, the reviewed provider baseline when
  one was needed (below) and an audit row.

Never changed: the provider identity (TMDB id, `title_metadata`); the title's
name, year, duration, classification, overview, genres, artwork and external
ids; **every earlier decision** — linked or deliberately unlinked — of the
original attachment and every earlier extension; native episode ids, seasons,
numbers and every other native name; files, their bytes, bindings, provenance,
version labels and subtitles; progress, viewing history, history-import
mappings, requests and their season scope, lists, favourites, collections and
every other profile's state. No provider season summaries are written. Refresh
stays title-only and season loading stays refused.

## Identity rules

Each decision is about one provider coordinate (season, episode) and, for new
work, its stable TMDB episode id. Across the original attachment and all
extension generations:

- a coordinate is decided at most once; an earlier "left unlinked" is final;
- a Lantern episode is the target of at most one decision;
- a provider episode id belongs to at most one decision.

The current listing must agree with every earlier decision before anything new
can be reviewed. If an earlier coordinate is no longer listed, now lists a
different provider episode id, or its recorded id moved to another coordinate,
the whole review is refused with the conflicting coordinates named. Lantern
never relinks anything after a reorder. A provider **rename** of an episode
whose stable id still matches is shown next to the saved name and is not a
conflict; earlier Lantern names stay as they are. Every listed episode must
carry a unique positive TMDB id (1…2147483647); otherwise the review is
refused (502).

### Attachments made before stable ids were recorded (legacy baseline)

Original attachments confirmed before this feature recorded only coordinate,
name and decision. Old coordinates do not prove current order, so Lantern does
not infer or backfill ids. Instead, the **first extension** of such an
attachment includes an explicit recheck of **all** original decisions:

- each original coordinate must still be listed, with exactly the recorded
  provider name, and that name must appear only once in the current listing;
  any missing, renamed or ambiguous coordinate refuses the review, and
  extension stays impossible while the listing disagrees;
- the panel shows every saved decision and name next to the current provider
  episode id and name, and the administrator must tick **I rechecked all N
  earlier decisions**;
- confirmation records, per original decision, the current id that was
  rechecked (`metadata_attachment_baselines`). Each decision keeps its
  coordinate and its Lantern episode or unlinked outcome.

Same name and coordinate are evidence for the operator, not proof. The baseline
records what the operator rechecked at that time; **it does not prove what the
provider listed when the original attachment was made.** Later extensions
compare against the recorded ids.

Attachments confirmed now record the reviewed ids with the original decisions
(`metadata_attachment_episode_ids`) when the provider listed a unique id for
every episode, so their first extension needs no baseline. The original
attachment routes, request bodies and numbering rules are unchanged.

## Workflow (web title page, native administrators)

The attached-series summary (**Reviewed provider attachment**) shows the
original and cumulative counts, the decisions (searchable, 20 per page), the
newest 20 extension generations with their total, and **Review new provider
episodes** when an extension is possible (otherwise the reason, such as every
Lantern episode already being linked).

1. **Load current provider episodes** for the fixed TMDB identity (no editable
   provider id). Lantern fetches bounded facts (same limits as the attachment:
   40 seasons, 300 episodes per season, 1500 episodes) and writes nothing.
2. **Earlier decisions (read-only)** list every earlier decision with the
   current provider id/name (20 per page, searchable). When a baseline is
   required, the recheck checkbox appears with the baseline explanation.
3. **New provider episodes** start as **Not decided (stays unreviewed)**.
   Choose an exact Lantern episode or **Leave unlinked permanently**. Lantern
   episodes used by any earlier decision are disabled ("already linked"), and a
   choice made in this draft is unavailable to other rows, also across pages
   and searches. Provider rows: 20 per page; Lantern choices: 25 per page plus
   each row's current choice, so at most 560 options are rendered. Undecided
   coordinates are not recorded and can be reviewed later.
4. Add evidence (5–2000 characters) and **Review extension**. At least one
   new link is required; a review that would change nothing is refused. The
   review lists the new links with renames, the provider episodes left
   unlinked, undecided ones, the baseline, earlier decisions kept and the
   cumulative result, all bounded. **Keep current attachment** is first and
   focused; **Confirm extension** needs the acknowledgement.
5. A lost reply offers **Confirm this review again** (applied at most once) or
   **Reload series**; no success is shown until the server answers. Close,
   Escape and backdrop dismissal are blocked while confirmation is pending or
   its outcome is unknown, so the exact review and recovery controls stay available. A refusal
   (expired, changed) keeps the draft for another review. After success the
   title and summary reload, so viewers (web and Samsung, which use the same
   native episode ids) see only the new names.

## Review binding and refusals

A review expires after 10 minutes and is bound (digest) to the administrator
profile and household, the title, the provider identity and the original
attachment change, a digest of the exact provider facts (names, dates and
stable ids), the native episode revision (ids, seasons, numbers, names), the
**effective generation revision** (the original attachment change and every
extension change, in order), the generation it would create, the baseline,
every stored title fact plus classification-lock state, the series source
revisions, the metadata configuration (language, country, endpoint — never the
credential), the decisions and the evidence. One pending review is kept per
profile and title.

Rights, the active profile, age access, extension eligibility and identity
ownership are checked before the request body is read, after it arrives and
after the provider waits; preview also rechecks the native and generation
revisions. Confirmation makes no provider call and rechecks all of the above,
plus expiry and digest, inside its single transaction. Two administrators
reviewing concurrently, also through separate server connections, cannot both
apply: the second confirmation is refused because the generation chain moved
(and the database refuses an out-of-order generation). Status codes follow the
attachment: 400 invalid decisions or missing recheck, 403 authority or demo
household, 404 unavailable/hidden/another profile's review, 409 changed,
expired, conflicting or already decided, 413 body too large, 422/502/503
provider limits, malformed or unavailable.

A replayed confirmation returns the original receipt (its own generation and
counts) together with what is stored now — current revision, latest
generation, cumulative counts — and `superseded: true` when a later generation
or identity change followed, so an old reply is never presented as current.

## Integration

- `attachedProviderEpisode` (historical helper) reads the effective union of
  the original attachment and every extension. It does not establish current
  provider order and authorizes nothing.
- **History import** is unchanged: an attached series still needs an explicit
  native-episode choice per source item, including coordinates added by an
  extension and after any provider reorder; earlier confirmed history mappings
  are reused as before and never rewritten.
- Season loading and background automatic acquisition stay frozen; refresh
  stays title-only. Library scans and acquisition behave as after the
  attachment.

## Storage

Created lazily by `src/server/metadata-attachment-effective.ts`; the original
attachment tables and triggers are untouched.

- `metadata_attachment_episode_ids` — stable ids recorded with new attachments.
- `metadata_attachment_generations` — one audit row per extension: actor,
  preview, previous and new revision, provider/native revisions, counts
  (linked, unlinked, renamed), whether it recorded the baseline, evidence, time.
- `metadata_attachment_extension_episodes` — decisions of extensions
  (coordinate, stable id, provider name/date, native target or null, native
  numbers and name before/after).
- `metadata_attachment_baselines` — the reviewed provider id baseline of
  original decisions.
- `metadata_attachment_extension_previews` — expiring reviews; confirmed ones
  answer repeated confirmations for 24 hours.

All but the previews refuse UPDATE and DELETE. Insert triggers enforce the
cross-generation rules above, generation order, and that a baseline row
rechecks an original decision without a recorded id. Backups include these
tables automatically; snapshots taken before they existed still open and can
be extended. An isolated **restore** deletes pending (unconfirmed) extension
reviews, so a restored instance never confirms a review prepared before the
backup (`src/server/operations.ts`, inline SQL); confirmed receipts and all
generations are kept. Responses and audit contain catalogue names, ids,
numbers, provider names/dates/ids and evidence only — no credential, endpoint,
path or filename. Stable provider ids appear only in these administrator
responses, never in viewer title data.

## API (native administrators)

| Method | Path                                                                       | Result         |
| ------ | -------------------------------------------------------------------------- | -------------- |
| GET    | `/api/metadata-attachment/titles/:titleId`                                 | context        |
| GET    | `/api/metadata-attachment/titles/:titleId/extensions/provider`             | provider facts |
| POST   | `/api/metadata-attachment/titles/:titleId/extensions/previews`             | review (201)   |
| POST   | `/api/metadata-attachment/titles/:titleId/extensions/previews/:id/confirm` | receipt        |

The context's `attachment` keeps its original fields (`linked`, `unlinked`,
`links` describe the original attachment) and adds `effective`: revision,
generation and count, cumulative counts, used Lantern episodes, extension
decisions, the newest 20 generations, `baselineRequired`, `extendable` and
`reason`. Preview body (strict, ≤192 KiB): `{ providerDigest, nativeRevision,
revision, baselineChecked, links: [{ season, episode, providerEpisodeId,
episodeId }], unlinked: [{ season, episode, providerEpisodeId }], evidence }`
— there is no provider id field. Confirm body: `{ digest, acknowledge: true }`.
The routes share the attachment's per-device rate limits.

## Limits

No combined or split episodes (one provider episode ↔ one Lantern episode), no
change or removal of any earlier decision, no provider identity replacement or
removal, no native episode creation or renumbering, no title-fact refresh as
part of an extension (Refresh stays title-only), no history authorization. An
attachment whose current listing disagrees with an earlier decision cannot be
extended until the listing agrees again. A legacy baseline records the
operator's recheck, not historical continuity. Verified with synthetic loopback
TMDB only; real TMDB, production-browser and physical TV acceptance remain
unverified.

## Verification

`tests/metadata-attachment-extensions.test.ts` (9 Node tests, production
handler, on-disk SQLite, loopback synthetic TMDB): legacy baseline recheck and
two generations with protected-table, original-row, title-fact, native-identity
and file-byte preservation, the union helper, append-only tables, truthful
replays of extension and original receipts after later generations; changed,
missing, ambiguous, moved and reused coordinates/ids, unlinked-decision edits,
reused targets, strict/bounded bodies, no-op refusal and database guards;
native/title/source/configuration/identity/season/expiry/digest drift and a
concurrent generation through a separate connection; rights/profile/age during
provider and body waits and at confirmation; manual history import after
extension and reorder with earlier mappings reused, refresh and season freeze;
new attachments recording ids; restart, backup, restore (pending reviews
discarded) and extension of a pre-extension snapshot; roles, demo households,
privacy and rate limits; 24 generations with a bounded summary.

`tests/metadata-attachment-extensions-web.test.tsx` (4 web tests, real
AppProvider and MetadataManager): read-only earlier decisions, no
preselection, disabled earlier targets, baseline recheck, focused keep/cancel,
confirmation with title reload; discarded late answer, expiry with retained
draft, lost reply with exact retry and no false success, stale generation with
reload path; generic dismissal during pending and unknown confirmation keeps recovery; the supported 1500/1500 maximum with bounded baseline, options,
review and summary.
