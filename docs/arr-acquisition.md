# Radarr acquisition for approved films (Arr S1)

Lantern can hand approved film requests to an existing Radarr instead of its own Prowlarr and torrent client. Radarr then chooses the release, uses its own download client, imports the file into its root folder. Routed films use a quality profile without upgrades. Lantern keeps who asked, approval, allowances, history and playback, and it only calls a film available after it has found, read and checked the file in its own library.

It is off until an operator configures a target **and** an administrator reviews and enables the film route. Every other title, and every film while no route is enabled, keeps Lantern's own acquisition unchanged. Lantern never falls back from Radarr to its own downloader, or back again.

Code: `src/server/arr-config.ts` (operator configuration, key file), `arr-client.ts` (bounded Radarr v3 client), `arr-store.ts` (schema), `arr-targets.ts` (observation, fingerprint, route review and enable), `arr-fence.ts` (routing, native fence, status readers), `arr-submissions.ts` (submission state machine), `arr-local.ts` (local file proof), `arr-http.ts` (routes); `src/lib/arr.ts`. Tests: `tests/arr-radarr.test.ts`, fixture `tests/helpers/arr-fixture.ts`.

## Configuration

Operator runtime only, never an HTTP field:

| Variable                | Meaning                                                                                                                                                                                                                                                            |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `LANTERN_ARR_TARGETS`   | JSON array of at most 8 `{ "id", "app": "radarr", "url", "apiKeyFile" }`. `url` is plain http(s) without credentials, query or fragment; `apiKeyFile` is an absolute path                                                                                          |
| `LANTERN_ARR_PATH_MAPS` | Optional JSON array of at most 32 `{ "target", "arrRoot", "library" }`: a Radarr root folder exactly as that target reports it (absolute, normalised, no trailing slash) and the id of the Lantern film or mixed library that is the same folder seen from Lantern |

The key is read from the file each time it is needed and sent only as `X-Api-Key`. It is never stored, returned, logged or part of any revision or digest. A target's configuration revision covers its id, app and address. Unset: nothing changes and no new table is created.

Supported: Radarr 6.4 to 7.x (API v3), checked from `GET /api/v3/system/status` (`appName` must be `Radarr`). Contracts were verified against Radarr `v6.4.4.10685` (`a96bf7c3`): `GET /api/v3/movie?tmdbId=`, `POST /api/v3/movie` (201 with the created movie; an existing TMDB id answers 400 with a validation error `This movie has already been added` on `TmdbId`), `GET /api/v3/moviefile?movieId=`, `GET /api/v3/queue?movieIds=`, `GET /api/v3/qualityprofile`, `rootfolder`, `tag` and `customformat`.

## Route review and enable

`GET /api/manage/arr` shows targets, the last observation of each, problems, the route and recent submissions. Every `manage/arr` route requires an unrestricted native server administrator (not demo, not age-limited) and answers `Cache-Control: private, no-store`; writes are rate limited and covered by the usual same-origin `X-Lantern-Request` check.

`POST /api/manage/arr/routes/review {translation}` reads Radarr afresh and answers the exact semantics and a digest. `translation` is `{ targetId, kind: "movie", tier: "standard", qualityProfileId, rootFolderPath, tags: number[], minimumAvailability: "announced"|"inCinemas"|"released", searchOnAdd, audio: { original?: { customFormatId } | { profileLanguage: "original" } } }`. It is refused when:

- the quality profile, root folder or a tag does not exist in Radarr;
- the root folder is not the same directory (device and inode) as an online, non-legacy Lantern film or mixed library;
- an original-language assertion names a custom format that does not provably require Radarr's `Original` language. Its Language conditions must include `Original` (id −2), not negated and not "except", and either required or the only Language condition; Radarr matches a format only when every condition group has no failing required condition and at least one match.
- the quality profile could reach its minimum format score without that format: the other positive format scores must stay below the minimum.
- an original-language assertion made through the profile itself (`{ profileLanguage: "original" }`) names a quality profile whose language Radarr does not report as the numeric id −2 (`Original`). Radarr 6.4 rejects every release whose parsed languages do not include the film's metadata original language when a profile's language is `Original`, as a permanent rejection that no custom format score can override, so no custom format is needed. A profile language of `Any` (−1), any fixed language, or no reported language is refused; the language's display name is never read. This form is Radarr-only: Sonarr setup and series routes keep the custom-format rule. It is available through this API and the Seerr setup review `choice` only; no native Settings control offers it yet.
- Portugal Portuguese is never guaranteed: Radarr's language conditions cannot prove the explicit PT-PT evidence Lantern's policy requires. Such films are always refused.
- An original-language film is also refused when its Lantern original language differs from its provider metadata, which is what Radarr's `Original` means.

`POST /api/manage/arr/routes/confirm {translation, digest, acknowledge: true, acknowledgeUpgradeReplacement?}` reads Radarr again and enables the route only if the digest is unchanged. The optional `acknowledgeUpgradeReplacement` is still accepted for existing clients, as `true` or `false`, but authorizes nothing. The review answer keeps `requiresUpgradeAcknowledgement`, now always `false`.

A quality profile with `upgradeAllowed` is refused in both review and confirm. Radarr would replace a routed film's file and delete the earlier one, and Lantern keeps versions and watching positions per file path. The operator chooses or creates a profile without upgrades in Radarr; Lantern never changes it. Turning upgrades on for a reviewed profile changes the fingerprint, so the route goes stale and no add is sent. The same holds for a profile's language: every profile's language id is part of the observation fingerprint, which the route digest includes, so changing it after review or confirmation stales the route and refuses the add with nothing sent. The final admission also refuses a translation whose profile allows upgrades. Enabling is refused while any film still has an active Lantern download or an active upgrade policy. Lantern never edits Radarr's profiles, folders or tags.

`POST /api/manage/arr/routes/movie/standard/disable {}` stops new films going to Radarr. Films already bound to Radarr stay bound.

Before rolling back to a Lantern version without the profile-language form, disable a route confirmed with `{ profileLanguage: "original" }`: an older version cannot review or confirm that stored form again.

Radarr has no unique instance identity. The fingerprint describes what Lantern observed: app name, instance name, URL base, major version, every quality profile (items, format scores, cutoffs, language, upgrades), root folders, tags and custom formats including their conditions. Any change makes the route stale and refuses further adds until it is reviewed again.

## What happens to an approved film

The background worker (with acquisition automation on) handles a film the route covers, or one already bound to Radarr, instead of Lantern's own search. A pending, declined, held or withdrawn request does nothing.

Before anything is sent, Lantern refuses with a reason and no Radarr write when:

- the film has no TMDB identity;
- it was asked for in 4K (there is no 4K route);
- its audio policy is unclassified, or needs Portugal Portuguese or original-language audio the route cannot guarantee;
- the profile allows resolutions outside the film's policy;
- Lantern already catalogues media for it;
- its own downloader or an upgrade policy is active for it;
- Radarr's observation no longer matches the reviewed one.

Then Lantern looks the film up by TMDB id:

- **Radarr already has it**: Lantern adopts it as it is. It writes nothing and does not search. If Radarr is not monitoring it, or it uses a different profile or folder, Lantern reports that for review and still changes nothing.
- **Radarr does not have it**: Lantern records a durable intent (`planned`) and then, in one transaction that rechecks approval, the route and native work, claims it (`submitting`). Only then does it send exactly one `POST /api/v3/movie` with `monitored: true` and `addOptions: { monitor: "movieOnly", searchForMovie: <searchOnAdd> }`. Lantern never sends a separate search command.

Outcomes:

| Radarr answer                                   | Submission                                                                                              |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| 201 with the film                               | `added`                                                                                                 |
| 400 "already been added"                        | `unknown`, then adopted by reading it back                                                              |
| other 4xx, or connection refused before sending | `failed`: definite, nothing was added; retried only on an explicit job retry or changed approval/policy |
| timeout, dropped reply, 5xx, unreadable 201     | `unknown`                                                                                               |

**Unknown is sticky.** Lantern only reads Radarr by TMDB id. If the film is there, it is adopted (and any search Radarr started on add counts as done). If it is absent, the submission stays unknown: it is never added again automatically, after a restart, a lease expiry or a restore. An administrator can release it after checking Radarr (`POST /api/manage/arr/submissions/:id/release {acknowledge: true, updatedAt}`), which ends this binding without touching Radarr; the route then starts afresh, beginning with a lookup. A worker that stopped mid-add leaves `submitting`, which becomes `unknown` once its claim expires. A restored backup turns every open `planned`, `submitting` or `failed` submission into `unknown`, because a later run may already have sent it. Before any add, the claim transaction rechecks approval, route, native work and the film's full refusal rules, and requires the request and policy to be the ones the intent was recorded for.

Progress comes from Radarr's queue (`downloading`, with progress from `size` and `sizeleft`; `importing`). With no queue item it shows `searching`.

## Path mappings

Radarr and Lantern may see the same folder at different paths (for example Radarr on the host and Lantern in a container). Without `LANTERN_ARR_PATH_MAPS`, a Radarr root folder is usable only when Lantern can see it at the very same path and it is the same directory (device and inode) as a Lantern library. That behaviour is unchanged.

A mapping says, for one target, that one Radarr root folder is one Lantern library. Lantern never guesses it from names or titles.

- **It must match.** The mapping applies only when the root folder is one Radarr currently reports for that target (a trailing slash in Radarr's answer is ignored) and the library is a configured, online, valid film or mixed library.
- **Invalid configurations refuse with the reason instead of falling back.** Invalid JSON, a malformed entry or an unknown target refuse every target. A root that is not absolute and normalised, an unknown library, the same root mapped twice, overlapping roots of one target, or two roots of one target mapped to one library refuse the affected target, including its identity-mapped root folders. Any two reported root folders that resolve to the same Lantern library, whether mapped or identity, are refused at review and confirm, and before any add.
- **Radarr always sees its own paths.** Lookups, the root folder in an add, and adoption checks all use Radarr's path, never Lantern's. Lantern never stats Radarr's path.
- **Pinning.** The review shows the mapping, and the review digest includes the mapping's revision for mapped roots, so adding or removing a mapping between review and confirm is refused. The route pins the library's current real path identity (device and inode) and the mapping's revision, and so does every submission. Any change to the mapping or the library folder makes the route stale: route status reports it, and adds are refused. The pinned root is rechecked once more inside the claim, right before an add, and the bridge refuses before reading the file and again inside the commit.
- **How a reported file is mapped.** It must be absolute, normalised and strictly inside the mapped root. Only the remaining suffix is appended to the library's real folder, and the result then goes through the same local proof below: realpath inside the library, size, read authorisation, lifecycle, claims, FFprobe and policy.
- **Stored identity.** The stored path and file id are what the library scanner records for that local file.
- **Existing ownership.** Removing or changing a mapping never releases or re-adds an existing submission. An unknown add stays unknown and fenced.

## Local proof

When Radarr reports a file, Lantern links it to the film only if all of these hold:

- the reported path is inside the reviewed root folder;
- that folder is still the same directory as the Lantern library;
- the file resolves inside the library and has the size Radarr reports;
- it passes the library's normal read authorisation, lifecycle and combined/parts refusals;
- it is not catalogued under another title, and no other Lantern version of the film shares its folder;
- FFprobe finds a valid video stream and the file meets the film's resolution and audio policy.

The file is recorded exactly as the library scanner would record it (`file-<digest>`, source `library`, the library's id). Later scans keep the same id and binding, and watching positions belong to it. A file replaced under a different name shows the old version as missing and the new file as a new version, with no position carried across. Until that proof, the request is not ready, whatever Radarr says.

**Fulfilment is pinned to the proved bytes.** A routed film's request is `ready` only while its submission is `available`, the proved file is still present with the same device, inode, size and modification time recorded when Lantern checked it, and the film's acquisition policy is still the one that check used. A policy change, or a proof recorded before Lantern stored the policy with it, makes Lantern check the same file again locally before the request counts as fulfilled; the file stays watchable and Radarr is only read, never asked to add, change or search. A file that a normal library scan finds first does not fulfil the request. Neither does a file Radarr later replaces at the same path, nor a file catalogued after a definite failure or before any add: Lantern checks that exact file itself and records `available` or `nonconforming`. The proof is rechecked inside the commit together with the reviewed root, combined/parts registrations, sibling versions, native downloads and the submission still being open. An administrator's release during a probe therefore leaves nothing catalogued.

**Policy nonconformance is an outcome of its own.** If Radarr's file is readable but fails the film's resolution or audio policy, the submission becomes `nonconforming` and the job asks for review. The library scanner may still catalogue that file under its ordinary rules, so it stays watchable, but the request is never reported `ready`. It shows `failed` with the reason, and Lantern does not delete the file or touch existing versions or positions. Routed films go through this check even when a scan has already made them available, because the Arr step runs before the ordinary availability check. If Radarr replaces a file under exactly the same name, the library sees one version at that path. Lantern checks the new bytes again before the request counts as fulfilled, but positions saved on that version stay with it. A position saved by a version-unaware client (bare `progress/:id`) keeps following the default file, as for any library file (docs/media-versions.md).

## Request status contract

All additions; with no route and no binding every response is byte-for-byte unchanged.

- `GET /api/requests/:titleId` (and the request lists), for a film bound to Radarr with no native download: `status` uses the existing values (`searching`, `downloading`, `validating`, `failed`). `progress` is the Radarr queue percentage while downloading, and `acquisition` is `{ message, connected: true }`.

  Before: `{ "status": "requested", "progress": null, "acquisition": null, … }`
  After: `{ "status": "downloading", "progress": 75, "acquisition": { "message": "Radarr is downloading this film.", "connected": true }, … }`

- `GET /api/acquisition/:titleId` (administrators) gains an optional `arr: { route: { kind, tier, targetId } | null, submission: { id, state, message, progress, arrId, createdAt, updatedAt, resolvedAt, … } | null }`, present only when a route or binding exists.
- New routes under `/api/manage/arr` as above.
- Native fences: `dispatchRelease`, upgrade review, confirm and work answer `409` _Radarr manages acquisition for this film…_ for routed or bound films.
- New tables: `arr_targets`, `arr_routes`, `arr_route_events`, `arr_submissions`, `arr_submission_events`. The background job signature for an `acquire` job gains one element only while a route or binding exists.

## Shared hooks (applied by the root owner)

- `automatic-acquisition.ts`: hands routed or bound films to `arrAcquisition` before the ordinary availability check (it completes on local availability itself unless a Radarr file still needs proof).
- `acquisition.ts`: fences `dispatchRelease` (entry, before mutation, in the job transaction) and adds `arr` to `acquisitionContext`.
- `acquisition-upgrades.ts`: fences review, confirm and `requireUpgradeWork`.
- `jobs.ts`: appends `arrSignature` when present.
- `domain.ts`: uses `arrRequestStage` unless an active native download exists (inactive `failed` or `imported` native history never hides an open Radarr submission), and a `nonconforming` submission keeps an otherwise available request out of `ready`.
- `http.ts`: mounts `routeArr` and reads `LANTERN_ARR_TARGETS`.
- `store.ts`: declares the option.
- `operations.ts`: marks open `planned`, `submitting` and `failed` submissions unknown on restore.
- `deploy/runtime.env.example`: documents the variable.

## Limits

- Films use one standard Radarr route; series use one standard Sonarr route (below). A 4K route, Seerr setup import and historical reconciliation are later slices.
- A withdrawn or declined request leaves the Radarr entry and its files as they are, and the film stays bound until an administrator releases it.
- Routed profiles must not allow upgrades. A file still replaced under exactly the same name (for example manually in Radarr) is detected and checked again before fulfilment, but the library keeps versions per path. That replacement is therefore treated as the same version, and its saved positions stay with it.

# Sonarr acquisition for approved seasons (Arr S2)

Off by default. With no series route and no series submission, nothing in this section runs, no series tables are created and every film and native output is unchanged. The contract is pinned to Sonarr `v4.0.20.3014` (commit `cab419a`), the deployed build; its add, refresh, scan, monitoring and search sources are byte-identical to the earlier representative `v4.0.16.2944` pin.

## Configuration

A Sonarr target is an `LANTERN_ARR_TARGETS` entry with `"app":"sonarr"`; its key is read only from its `apiKeyFile` on the intended host. Path mappings (`LANTERN_ARR_PATH_MAPS`) work as for Radarr and must name a `series` or `mixed` library. Films are routed only to Radarr targets and series only to Sonarr targets.

## Route review and enable

`POST /api/manage/arr/routes/review` and `.../confirm` accept a series translation:

```json
{
  "targetId": "sonarr",
  "kind": "series",
  "tier": "standard",
  "qualityProfileId": 3,
  "rootFolderPath": "/srv/sonarr/tv",
  "tags": [1],
  "seasonFolder": true,
  "searchMissing": true,
  "audio": { "original": { "customFormatId": 1 } }
}
```

Review refuses a profile that allows upgrades, an unmapped or aliased root folder, an unknown tag, a Sonarr version other than 4.x, and an original-audio custom format that does not require Sonarr’s “Original” language (the same rule as Radarr). Confirm requires the reviewed digest and refuses while Lantern’s own downloader tracks series work. `POST /api/manage/arr/routes/series/standard/disable` turns the route off; bound series stay fenced. `GET /api/manage/arr` gains an additive `series: { routes, submissions }` and lists Sonarr targets with their verified facts.

## What happens to an approved season request

1. **Scope.** Only approved requests naming specific seasons are sent. A whole-series request, season 0, a season Lantern does not list, a season whose loaded episode count differs from its summary, or more than 300 episodes are refused before any write.
2. **Identity.** The series needs a positive TVDB id retained from its provider metadata and no recorded TVDB conflict; reviewed attachments are refused. Each requested native episode needs the provider’s per-episode TVDB id (`tv/{id}/season/{s}/episode/{e}/external_ids`), all distinct. No title, year or name matching is used.
3. **Existing series.** If Sonarr already has the TVDB id it is adopted without an add. A different TMDB identity, quality profile, root folder or series type, or an unmonitored series, is reported as a mismatch and never changed. The same checks apply when the series appears in Sonarr between planning and the add, or when a lost add reply is read back.
4. **New series.** Refused while any file of the title is present in Lantern’s catalogue (`files.present=1`); files catalogued earlier but no longer present do not block it. Otherwise the add sends every season from Sonarr’s lookup with `monitored:false`, `monitorNewItems:"none"`, `seriesType:"standard"`, `addOptions:{monitor:"skip",searchForMissingEpisodes:false,searchForCutoffUnmetEpisodes:false}` and never a language profile. In 4.0.20 `skip` keeps the supplied season flags, new episodes take their season’s flag, and a season added later is monitored only when `monitorNewItems` is `all`, so nothing is monitored or searched by the add.
5. **Mapping.** After Sonarr has read the series (`addOptions` cleared, episodes listed), every recorded TVDB episode id must map to exactly one Sonarr episode at the same season and number, outside season 0, with no extra Sonarr episode in a requested season and no file shared by several episodes. Any difference is a precise conflict with no monitoring or search.
6. **Monitor.** One `PUT /api/v3/episode/monitor` with exactly the unmonitored requested episode ids. Other seasons, specials and episodes are untouched.
7. **Search.** With `searchMissing`, one `EpisodeSearch` command for the requested episodes that have aired, have no file and are not queued. Never a series or season search, never repeated.
8. **Tracking.** Queue progress is reported; each Sonarr episode file is checked locally exactly as Radarr files are (path inside the reviewed root, mapping by suffix, realpath inside the library, size, read authorisation, combined/parts refusals, binding, other versions, FFprobe, resolution and audio policy) and catalogued as that native episode with the scanner’s file id. The request is fulfilled only when every requested episode’s proof is current: the file is still the one Lantern read, it was checked under the series’ current acquisition policy, and Lantern’s episodes for the requested seasons are still exactly the ones routed. A later policy change makes Lantern check the files again before counting the request as fulfilled; episodes added to a requested season after routing stop the series with a conflict instead of completing it.

Each add, monitor and search change is its own durable intent: claimed in one transaction that rechecks approval, route digest, scope, native episodes, policy, root and native work, then sent once. Before each monitor and search change Lantern reads Sonarr’s profiles, custom formats and root folders again and compares them with the reviewed route; any change stops the series without a further write. A lost or ambiguous reply becomes `unknown` and is reconciled only by reads: the series by TVDB id, the episodes’ monitored flags, or a new `EpisodeSearch` command with exactly those ids or changed `lastSearchTime` values. Without that evidence it stays unknown until an administrator releases it (`POST /api/manage/arr/series-submissions/:id/release`). A definite rejection is retried only through an explicit job retry. A changed requested-season set after routing changes nothing in Sonarr and asks for a release.

## Restore

Restoring a backup marks every open series submission in `planned`, `sending`, `failed`, `mapping` or `unknown` as `unknown` and `fenced`. A fenced submission sends Sonarr nothing more; it continues to tracking only when Sonarr already shows every requested episode monitored, and never searches.

## Shared hooks (applied by the root owner)

- `metadata.ts`: `externalIds` keeps `tvdbIdentity(...)`: a positive safe-integer `tvdb` for series, a disagreeing later value recorded as `tvdb_conflict`, films unchanged.
- `operations.ts`: the restore update above.

No other shared file changes: automatic acquisition, jobs, domain, acquisition and upgrades reach the series route through the existing `arrRouteFor`, `arrAcquisition`, `arrSignature`, `arrRequestStage`, `arrTitleStatus` and `assertNativeScope`.

## Unsupported until reviewed

This default-off slice does not replace every series workflow; each case below stays a recorded gap in the replacement ledger and is refused precisely before any Sonarr write.

Whole-series requests, specials, anime, daily and differently ordered or numbered series, extra episodes in Sonarr, combined or multi-episode files, reviewed metadata attachments, 4K, Portugal Portuguese audio, profiles that allow upgrades, series with present Lantern files that Sonarr lacks, requested episodes with a present Lantern file that Sonarr has no file for (Sonarr would add a second version), growth of a requested season after routing, and requests for further seasons of a routed series without a release.

Sonarr’s default episode names (`{Series Title} - S01E01 - {Episode Title} …`) are catalogued by the ordinary library scan as the native series and episode, including titles that start with “E” such as “Episode 1”, “Echoes” or “Endgame”, whether the scan or Lantern’s link runs first ([libraries](libraries.md); this relies on the accepted scanner episode-title change). The scanner’s remaining limits still apply to routed series: a title after the marker that begins with a number (`S01E01 - 24 Hours`), an `E` or dash followed by a number however it is separated, or another season marker in the name keeps the file in review; a year in the series part (`Pioneers (2020) - S01E01 …`) does not match a native title without it; an older title spelled with the trailing dash (“Pioneers -”) that a library scanned earlier already holds keeps receiving such files until an administrator consolidates it; two titles with the same selected spelling refuse the library as ambiguous; and a file already catalogued under another series or episode is never rebound, so Lantern refuses to link it and the request is not fulfilled.

Prerequisite for ordinary scanning of new files of a series linked to provider metadata: the ordinary library scan binds a new episode file of such a series only through a reviewed library numbering source for it (Series → Matching, library source in native mode, or reviewed aliases). Without one, or while it is still in review mode, an ordinary scan refuses the library precisely (“Review library source numbering and native metadata for … before scanning”) and keeps existing file presence. Routing the series to Sonarr neither requires nor checks this source: Lantern links each Sonarr file it has proved without it, and later scans keep those linked files, play and resume unchanged. Only a scan that reaches a Sonarr file before Lantern has linked it needs the reviewed source. Lantern never creates or confirms the source itself.

The live Sonarr has no Language custom format requiring “Original”, so series that need original-language audio are refused until one is reviewed.

# Reusing Seerr’s Radarr and Sonarr setup

Off until an administrator reads Seerr’s setup in Settings → Radarr and Sonarr. It needs the Seerr import (`LANTERN_SEERR_IMPORT_URL`, `…_API_KEY`, `…_INSTANCE`) and at least one target already configured in `LANTERN_ARR_TARGETS` with its own key file. Lantern never creates targets, never accepts an address or key over HTTP, and never takes them from Seerr.

## Reading Seerr

`POST /api/manage/arr/setup/refresh` reads Seerr’s `settings/radarr`, `settings/sonarr` and, when Seerr has them, `overrideRule`, after checking that Seerr answers as the configured instance. Each server’s `apiKey` is dropped while the answer is parsed, before anything is hashed, stored or shown. Its address is kept only as `{scheme, host, port, basePath}`; an address that is malformed or carries credentials is not kept and is reported with a fixed message that does not repeat it. Lantern never contacts an address Seerr lists: Radarr and Sonarr are reached only through the configured target and its key file, and keys are never compared. `GET /api/manage/arr/setup` returns only what Lantern has stored and contacts neither Seerr nor any target.

## Linking a Seerr server to a target

`POST /api/manage/arr/setup/link {app, serverId, targetId, snapshotSha}` records the administrator’s statement that a Seerr server is the same Radarr or Sonarr as a configured target. Lantern reads the target afresh and accepts the link only when it is consistent: the same app at a supported version (Radarr 6.4 to 7.x, Sonarr 4.x); Seerr’s address equals the target’s address, or is one of the `seerrAddresses` configured for that target; Seerr’s default quality profile exists on the target under the same id and name; its default root folder is one the target reports; and every default tag exists. This is consistency confirmed by an administrator, not proof that both name one instance. 4K servers are not linked. Each refused fact is named. The link pins Seerr’s setup, the target’s configuration and its Seerr address aliases; a change to any of them requires linking again. `…/unlink` removes only the link.

Seerr address aliases are operator configuration on the target in `LANTERN_ARR_TARGETS`, never discovered: list the exact addresses Seerr uses for that Radarr or Sonarr, without credentials, query or fragment, for example

```json
[
  {
    "id": "radarr",
    "app": "radarr",
    "url": "http://radarr:7878/",
    "apiKeyFile": "/run/secrets/radarr",
    "seerrAddresses": ["http://192.168.1.10:7878/"]
  }
]
```

At most eight addresses are accepted per target. Lantern never contacts them; they only let a link accept Seerr’s address for that target.

## Checking and confirming a route from Seerr’s defaults

`POST /api/manage/arr/setup/review {app, serverId, choice?}` prefills a route from Seerr’s defaults (quality profile, root folder, tags, search when added, Radarr’s minimum availability, Sonarr’s season folders) or from the administrator’s explicit choice, and runs the complete native route check on it. Every quality profile and root folder of the target is labelled _eligible_ only when the whole proposal passes that check with it, and otherwise _not proven_ with the check’s reason; a profile without upgrades is not eligible by that fact alone. Nothing is selected or enabled: when Seerr’s defaults are refused (for example a quality profile that allows upgrades, or more tags than the 20 a route can carry), nothing is enabled from that check, a route that is already enabled is unchanged, and the reason is shown. Seerr’s settings are never changed or worked around.

A route checked this way is enabled through `POST /api/manage/arr/routes/confirm` with the review’s digest, which additionally pins Seerr’s setup, the link and the target’s configuration. Before writing, Lantern reads Seerr and the target again and refuses when Seerr cannot be read or either changed, or when the Seerr import configuration differs from the one the review was made with. Inside the transaction that enables the route it checks again, without any network call, that the Seerr import is still connected to the same instance and configuration, and that the review, link, stored Seerr setup, target configuration, path mapping and the Lantern library behind the root folder are unchanged, together with the existing native checks. Lantern does not claim one consistent moment across Seerr, the target and its own database. Routes reviewed and confirmed directly keep their existing digests and behaviour and never contact Seerr. An enabled route works the same with Seerr switched off.

## With Seerr not connected

When the Seerr import is not configured, `GET /api/manage/arr/setup` and the Settings section still show the setup Lantern last stored, labelled with the Seerr instance it came from and marked as stored. Reading, linking, unlinking, checking and confirming from it are refused and disabled until the Seerr import is connected to that instance again; Lantern never picks a Seerr instance for these actions from stored state. Enabled routes, their status and turning them off work as usual.

## What is not carried over

Imported Seerr requests stay held; reusing defaults does not allow, release or send them. Per-request server, quality profile, folder and tag choices on imported requests are never used to choose a route, server, profile, folder or tags. For requests moved before Lantern kept them they are unknown; later moves keep them as history and show them on each held request ([Seerr migration](seerr-migration.md)). Seerr’s 4K servers, override rules, anime defaults, non-standard series types and per-person request tags are each listed as not represented. A restore marks pending checks from Seerr’s setup stale; they are never confirmed afterwards without a new check.
