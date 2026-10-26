# Series source matching

A native episode keeps its ID independently of the filename, torrent, source numbering or file presence. Source S06E13 and native S05E13 can be the same episode without changing either coordinate. Native S06E13 can still refer to different content. Unknown source numbering never implies that those coordinates are interchangeable.

## Administrator workflow

A native administrator opens **Episode numbering and source aliases** on the series acquisition panel. A source is a library namespace or Prowlarr indexer ID, optionally restricted to a literal `-GROUP` suffix. Names are case-insensitive and optional container extensions/site brackets are ignored for suffix matching. The longest matching suffix takes precedence. A specific review-only rule overrides a broad native rule.

**Native numbering** matches known native season/episode coordinates, with explicit aliases or blocked coordinates taking precedence. **Aliases only** has no identity fallback: each coordinate must map to a known native episode. **Review before matching** pauses automatic interpretation. Source identity fields are immutable in the editor; add another source and set the old rule to review when changing namespace. Evidence is required for rule, alias and season-coverage changes. Every change is audited with its revision.

The episode form creates or replaces one source coordinate. Choosing Block prevents that coordinate from falling back to native numbering. One source cannot map two coordinates to the same native episode; split/combined content requires segment-aware review. All targets must belong to the same native series.

## Release planning and packs

The planner supports single `SxxExx` and `NxM` episodes and explicitly numbered seasons/ranges. Title identity text is excluded from numbering interpretation. Pack coverage must be complete: native mode requires known episode metadata/counts, while alias mode also requires a reviewed source-season count and every source episode mapped. Extra native seasons outside the approved scope, missing metadata, duplicate targets and unknown coordinates cannot dispatch automatically.

Missing native episodes are translated back to their source season for search. A source S06E13 → native S05E13 alias therefore searches S06, not an invented native S05 query. Identity/year, enabled source, audio, quality and seed gates still apply. The best eligible candidate stays in the bounded private release cache across multiple source queries. No provider credentials or private download URLs are returned to clients.

Configured native metadata loads missing requested seasons, two per worker pass, before planning. Completed healthy payloads do not block later missing seasons. Every selected completed video must have one unique mapping inside the reviewed release scope before an automatic import batch starts. Batches contain at most 100 files and retain the existing FFprobe audio/quality checks. The downloader and its seeding settings are unchanged. File inspection accepts media containers rather than nested playlists/concat scripts, so a permitted filename cannot authorize secondary media references outside its root.

## Persistence and playback

`file_episode_sources` snapshots the source coordinate, native episode, source revision and evidence. Download imports also retain acquisition audit records. Library rescans preserve existing file bindings; changed source rules affect future bindings. Their historical revisions remain available in the matching audit. This preserves the source coordinate for a future subtitle-provider lookup without forcing native/broadcast numbers into it.

Provider-linked new library files require a reviewed source rule. Failed/ambiguous scans do not clear old file presence. An unlinked local series may establish its own filename-based catalogue, but merging that identity/history with provider metadata remains a separate explicit migration. These rules do not merge catalogues, renumber existing files or transfer viewing history automatically.

Request Watch links select an available native episode within that profile's requested seasons. Automatic next-episode behavior still stops at a missing chronological episode. General home/catalogue resume anchors for later seasons remain tracked follow-up work.

## Remaining limits

Combined episode files, absolute/date numbering, split editions and unknown/unmarked packs need review; playback boundaries cannot be invented. Bulk alias editing, existing-file correction, provider-identity migration, automatic edition upgrades, live indexer/metadata validation and subtitle verification are not established by the local fixtures. Generic Portuguese still cannot prove pt-PT. No source media/audio, seeding policy or retention behavior is changed by saving mappings.
