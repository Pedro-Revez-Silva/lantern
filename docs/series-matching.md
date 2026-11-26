# Series source matching

A native episode keeps its ID independently of the filename, torrent, source numbering or file presence. Source S06E13 and native S05E13 can be the same episode without changing either coordinate. Native S06E13 can still refer to different content. Unknown source numbering never implies that those coordinates are interchangeable.

## Administrator workflow

A native administrator opens **Episode numbering and source aliases** on the series acquisition panel. A source is a library namespace or Prowlarr indexer ID, optionally restricted to a literal `-GROUP` suffix. Names are case-insensitive and optional container extensions/site brackets are ignored for suffix matching. The longest matching suffix takes precedence. A specific review-only rule overrides a broad native rule.

**Native numbering** matches known native season/episode coordinates, with explicit aliases or blocked coordinates taking precedence. **Aliases only** has no identity fallback: each coordinate must map to a known native episode. **Review before matching** pauses automatic interpretation. Source identity fields are immutable in the editor; add another source and set the old rule to review when changing namespace. Evidence is required for rule, alias and season-coverage changes. Every change is audited with its revision.

The episode form creates or replaces one source coordinate. Choosing Block prevents that coordinate from falling back to native numbering. One source cannot map two coordinates to the same native episode; split/combined content requires segment-aware review. All targets must belong to the same native series.

## Release planning and packs

The planner supports single `SxxExx` and `NxM` episodes and explicitly numbered seasons/ranges. Single absolute-number and air-date coordinates match only through [reviewed source-coordinate aliases](source-coordinate-aliases.md). Title identity text is excluded from numbering interpretation. Pack coverage must be complete: native mode requires known episode metadata/counts, while alias mode also requires a reviewed source-season count and every source episode mapped. Extra native seasons outside the approved scope, missing metadata, duplicate targets and unknown coordinates cannot dispatch automatically.

Missing native episodes are translated back to their source season for search. A source S06E13 → native S05E13 alias therefore searches S06, not an invented native S05 query. Identity/year, enabled source, audio, quality and seed gates still apply. The best eligible candidate stays in the bounded private release cache across multiple source queries. No provider credentials or private download URLs are returned to clients.

Configured native metadata loads missing requested seasons, two per worker pass, before planning. Completed healthy payloads do not block later missing seasons. Every selected completed video must have one unique mapping inside the reviewed release scope before an automatic import batch starts. Batches contain at most 100 files and retain the existing FFprobe audio/quality checks. The downloader and its seeding settings are unchanged. File inspection accepts media containers rather than nested playlists/concat scripts, so a permitted filename cannot authorize secondary media references outside its root.

## Persistence and playback

`file_episode_sources` snapshots the source coordinate, native episode, source revision and evidence. Download imports also retain acquisition audit records. Library rescans preserve existing file bindings; changed source rules affect future bindings. Their historical revisions remain available in the matching audit. This preserves the source coordinate for a future subtitle-provider lookup without forcing native/broadcast numbers into it.

Provider-linked new library files require a reviewed source rule. Failed/ambiguous scans do not clear old file presence. An unlinked local series may establish its own filename-based catalogue. [Reviewed provider attachment](metadata-attachment.md) can attach one provider identity with explicit provider-to-native episode decisions while keeping native numbering and history; it creates no episodes and freezes provider season loading. Catalogue merging and replacing an established identity remain separate explicit migrations. These rules do not merge catalogues, renumber existing files or transfer viewing history automatically.

Request Watch links select an available native episode within that profile's requested seasons. Automatic next-episode behavior still stops at a missing chronological episode. Home/catalogue resume and next-up anchors follow the profile’s actual native episode, including later seasons; see [personal series playback](series-progress.md).

## Remaining limits

Combined episode files, absolute/date packs or ranges, split editions and unknown/unmarked packs need review (single absolute/date coordinates use [reviewed aliases](source-coordinate-aliases.md)); playback boundaries cannot be invented. [Reviewed single-file binding correction](file-bindings.md) updates existing catalogue links with revision, file-identity and authority checks while retaining original numbering/import proof and native viewing state. Bulk alias editing, provider-identity replacement/attachment extension, automatic edition upgrades, live indexer/metadata validation and subtitle generation/repair remain separate follow-up work. Optional [read-only subtitle evidence](subtitle-evidence.md) is implemented for matching existing caption bytes; it does not generate or repair captions. Generic Portuguese still cannot prove pt-PT. No source media/audio, seeding policy or retention behavior is changed by saving mappings.
