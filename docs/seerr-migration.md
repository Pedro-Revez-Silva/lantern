# Seerr request migration (G13)

Lantern can bring the requests people made in an existing Seerr server across into its own request records: who asked, when, for which seasons, whether it was for 4K, and what Seerr decided. **Nothing is searched for or downloaded because of a move.** Every imported request arrives on hold, and Lantern only looks for it after a separate, current decision by the household.

Settings → **Move from Seerr** is shown to unrestricted native server administrators only (not demo, not age-limited, not ordinary managers), the same audience as **Move from Jellyfin**.

Code: `src/server/seerr-migration.ts` (workflow and routes), `seerr-migration-source.ts` (configuration and read-only Seerr client), `seerr-migration-plan.ts` (people, title and season plan, review digest, apply), `seerr-migration-store.ts` (schema), `request-import-holds.ts` (the import hold and its admission rule); `src/lib/seerr-migration.ts`; `src/components/seerr-migration.tsx`. Tests: `tests/seerr-migration.test.ts`, `tests/seerr-migration-history.test.ts`, `tests/seerr-migration-people.test.ts`, fixture `tests/helpers/seerr-migration.ts`.

## Source connection

Operator configuration only, never an HTTP field:

| Variable                               | Meaning                                                                            |
| -------------------------------------- | ---------------------------------------------------------------------------------- |
| `LANTERN_SEERR_IMPORT_URL`             | Seerr base address, plain `http(s)` without credentials, query or fragment         |
| `LANTERN_SEERR_IMPORT_API_KEY`         | Seerr API key (Settings → General), sent only as `X-Api-Key`                       |
| `LANTERN_SEERR_IMPORT_INSTANCE`        | Seerr instance identity: `plexClientIdentifier` from `GET /api/v1/settings/public` |
| `LANTERN_SEERR_IMPORT_JELLYFIN_SERVER` | Optional Jellyfin server id whose reviewed people links may be proposed            |

None set: the feature is off and every native behaviour is unchanged. Address, key and instance must be set together; anything partial or malformed is shown as a fixed problem that never echoes the values. The configuration revision covers the address, instance and Jellyfin server id, not the key.

Lantern only sends `GET` requests to Seerr, built from validated ids: `/api/v1/settings/public`, `/api/v1/user`, `/api/v1/request`, `/api/v1/request/:id`, `/api/v1/movie/:tmdbId` and `/api/v1/tv/:tmdbId`. Each has a 15 s timeout and a 4 MiB limit applied while reading, follows no redirect, and answers fixed messages that never include Seerr's own error text, the address or the key. It never writes Seerr settings, users or requests and never asks Seerr to scan. `/api/v1/status` is not called because it can make Seerr contact GitHub.

Every read pins the instance identity: if a different Seerr answers, the move becomes **stale** and refuses.

## What is read and kept

Replies are shape-checked and only known fields are kept; everything else is dropped. Seerr numbers may arrive as numbers or numeric strings and are kept as canonical decimal strings.

- **People**: Seerr id, display name, username, type and the Jellyfin user id Seerr reports. A Jellyfin user id proves a link only for Jellyfin-type people. For anyone else it is kept only as evidence that refuses creating a new Lantern person for them. A display name or username that is an e-mail address is replaced by `Seerr person N`. E-mail, permissions, passwords, Plex/Jellyfin tokens, device ids, notification settings and avatars are never stored.
- **Requests**: Seerr request id, status (pending, approved, declined, failed, completed), movie or series, 4K or not, created and updated times, Seerr media id, TMDB/TVDB/IMDb numbers, Seerr's availability label for that quality, the requested seasons with their Seerr status, and who asked and who last changed it. Service URLs, Seerr's current profile names and the media's service ids are dropped.
- **Route details** of each request, read in moves started after this change: Seerr's server id, quality profile id, root folder, language profile id (series only) and tag ids, exactly as Seerr's request record stood when Lantern read it. Each field is kept as `value` (bounded: ids 0 or 1 to 2147483647, a folder of 1 to 1024 characters with no control characters, at most 100 tag ids), `unset` (Seerr's record has no choice), `absent` (Seerr's answer did not include it) or `unreadable` (nothing of it is kept). None of these says Seerr used its defaults or that the request was sent, and tags `[]` is only the record's no-tags value. Names are never kept, because Seerr only knows its current names. Lantern never uses these details to choose a server, profile, folder or tags; they are shown so an administrator can decide.
- **Titles Lantern does not have**: Seerr's TMDB-backed description (name, year, overview, genres, poster/backdrop paths, release certifications, seasons and episode counts), read once per missing title, at most 1,000 per move.

## Workflow

A move is a durable, numbered sequence of short steps driven by the page; nothing runs at startup, on a read or in the background. Each step does its Seerr reads first and then one `BEGIN IMMEDIATE` transaction that rechecks the administrator, the move's state and step, and the configuration revision.

1. **Start** (`POST /api/manage/seerr-migration/migrations {}`) pins the Seerr instance. One move can be active at a time.
2. **Read** steps page Seerr people (`take=50`, by creation), then requests (`take=50`, `filter=all`, `sort=added`, ascending id), then describe missing titles (10 per step). A page whose total changed restarts that list, at most three times; a list that keeps changing makes the move stale. At most 2,000 people and 10,000 requests are read per move; the review lists any limit reached.
3. **Review** (`GET …/migrations/:id`, `GET …/migrations/:id/requests?filter=import|refused|all&offset=`): choose the Lantern profile for each Seerr person (`POST …/users/:sourceUserId {decision}`). Every request shows its planned outcome and reason.
4. **Confirm** (`POST …/confirm {digest, acknowledge: true}`) pins the instance again and requires the review digest computed now to equal the reviewed one. The digest covers the configuration, instance, every person's decision and Seerr fingerprint, each chosen profile's household, age limit and request permission, and every request's fingerprint, planned outcome, profile, title, seasons and grouping. Confirming again with the same digest answers `duplicate: true`.
5. **Apply** steps: link the chosen people (one step), then requests in whole person-and-title groups of about 25 requests per step. Each step re-reads exactly those requests from Seerr by id: a request removed since the review is **removed from Seerr after the review**, a changed one is **changed in Seerr after the review**, and neither is added. The plan is then recomputed against current Lantern state, so a profile that was turned off, lost request permission or got a lower age ceiling after confirmation refuses its requests instead of importing them.
6. **Report** (`GET …/migrations/:id/report`).

`POST …/steps {step}` takes the next step number. The current number again returns the stored message with `duplicate: true`, so a lost reply is resent safely; any other number is `409`. A failed step (for example Seerr unreachable) writes nothing and keeps the cursor; running it again continues. **Cancel** (`POST …/cancel {}`) stops a move and marks unapplied requests **not added because the move stopped**.

## A title Seerr cannot describe

Seerr describes each title Lantern does not have through `GET /api/v1/movie/:tmdbId` or `/api/v1/tv/:tmdbId`. Seerr answers HTTP 500 for every failure of its own TMDB lookup: a passing TMDB outage or rate limit, but also a film TMDB has since removed or merged. Lantern cannot tell these apart from one answer, so a single failure only stops the step: the step writes nothing, answers the unchanged `502` _Seerr could not answer this read. Try again shortly._, and running the same step number again retries it.

Every failed source read is classified (`SeerrSourceError.kind`, never part of the HTTP body): `server-error` (an HTTP 500–599 answer from Seerr), `busy` (429), `refused` (401/403), `rejected` (any other 4xx), `unreachable` (network error, timeout, redirect or abort), `unexpected` (a body that is too large or not usable) and `intermediary` (any answer carrying an `X-Pilot-Guard` header, whatever its status: a marked successful answer is refused like any other, and a marked 404 is never taken as Seerr not knowing the title). Only `server-error` can lead to the choice below; every other kind, and a different Seerr instance or a changed configuration, keeps today's behaviour.

For a title-description read that fails, Lantern records the failure for that exact title in `seerr_migration_read_failures` (kind, HTTP status, consecutive server errors, attempts, first and last time, the step that failed, a revision that changes on every new outcome). The record is written in its own short transaction after the failed read, only while the same administrator session is still a native administrator, the move is still active, reading titles and at the same step, and the configuration and pinned Seerr instance still match; then the original error is raised unchanged. A successful read of the title in a later attempt marks the record recovered; a different kind of failure resets the consecutive server-error count. The move view shows the newest failure of the pending step as `readFailure`.

When the **same title has failed with a Seerr server error at least twice in a row** (that is, after trying again), an unrestricted native administrator can **Continue without this title** (`POST …/migrations/:id/titles/:kind/:tmdbId/unavailable {acknowledge: true, revision}`):

- `revision` must be the one the administrator reviewed; a later attempt, recovery, another failure or a different step makes it stale (`409`).
- Lantern verifies the Seerr instance again (`GET settings/public`) outside any transaction, refuses while a step of the move is running, then in one transaction rechecks the administrator, the move (active, reading titles, same step), the configuration and the record, and marks the title unavailable with the decision, the administrator's profile and the time. The same request again answers `duplicate: true`.
- Nothing is invented for the title: no native title, metadata or match. Every Seerr request for it is planned as **Seerr kept failing to describe this title; left out by an administrator and not added** (`title-source-error`), shown with the reason in the review, counted in the review digest (which also covers the decision) and in the report, with the title and its request count (`excludedTitles`). The other titles are read and the move continues to the usual review, confirmation and apply on hold, with every existing check.
- Nothing is left out automatically, and the decision applies to this move only. A later move reads the title again and brings its requests across if Seerr can describe it then.

The apply phase reads requests by number (a Seerr database read) and keeps the retry-only behaviour.

## People

Each Seerr person is independent. Nothing is matched by name, username or e-mail: a Seerr person called `sofia` is not the Lantern profile called Sofia. A person is proposed only when an identity already proves it:

- an earlier move from the same Seerr instance linked them (`external_identities`, `source='seerr'`, server = instance, `kind='user'`); or
- they are a Jellyfin-type Seerr user whose Jellyfin user id is linked to a Lantern profile by a reviewed Jellyfin move on the configured Jellyfin server (`source='jellyfin'`, `kind='user'`).

Everyone else starts as **Don't bring across**. A chosen profile must be enabled, in an enabled household and outside the demo household; it can take only one Seerr person, and a person linked by an earlier move cannot be moved to a different profile. Seerr administrator rights mean nothing in Lantern. Confirmed choices are recorded as `seerr` user links, which are separate from Jellyfin links even when the ids look alike.

### Proven identity cannot be contradicted

A choice, a proposal and every apply step refuse a profile that an exact source id contradicts, using only the reviewed `external_identities` links (never names or e-mail):

- an earlier move linked this Seerr person to another profile, or the profile is linked to another Seerr person;
- this Jellyfin-type Seerr person's Jellyfin user id is linked to a different profile on the configured Jellyfin server (`LANTERN_SEERR_IMPORT_JELLYFIN_SERVER`);
- the chosen profile is linked to a different Jellyfin user on that server.

When nothing can prove a Jellyfin-type person (no Jellyfin server configured, or the Jellyfin move linked nobody to that Jellyfin user), the administrator can still choose a profile explicitly; the review shows a notice (`notice: 'jellyfin-proof-unavailable' | 'jellyfin-not-linked'`) and nothing is matched automatically.

The Jellyfin facts for every chosen person (the Jellyfin link of their Jellyfin id and the Jellyfin links of the chosen profile) and their earlier Seerr link are part of the review digest. Confirmation records each chosen person's profile, current request permission and Jellyfin facts (`seerr_migration_reviewed_people`) and each request's reviewed plan carries them too. Applying rechecks them in the step transaction: a person whose identity is now contradicted is not linked and their requests are refused as **identity-conflict**; a person whose Jellyfin facts changed without a contradiction is not linked and their requests are refused as **identity-changed**. Nothing is written for them; a new move reviews them again.

The people step also links nobody whose chosen profile or household was turned off or moved to the demo household after confirmation, and nobody whose earlier Seerr link (the proof recorded at confirmation) was removed. This applies whether or not the person has requests. A request is imported only while its requester's Seerr link to the chosen profile exists; otherwise it is refused as **identity-changed**. Native reviewer attribution (`request_decisions.reviewed_by`, `seerr_request_imports.modified_by_profile`) is kept only when the reviewer's own identity is not contradicted and, while applying, the reviewer is linked to that profile. Otherwise it is left empty, and the Seerr id of the person who changed the request stays in `modified_by`.

### People whose profile can't make requests

Request permission is not part of who someone is. A proven person whose profile can't make requests (for example a household created by the Jellyfin move, which starts without request permission) stays mapped to that profile instead of being turned into **Don't bring across**, and the review shows `access: 'history-only'` for them (`'requests'` when the profile can request).

Their Seerr requests are not brought across unless the administrator explicitly chooses to keep them as history:

- Omitted (the default, unchanged policy): each of their requests is planned as **profile-cannot-request** with its reason; nothing is written.
- `historyWithoutRequestPermission: true` on the decision: their requests are imported exactly like everyone else's, on hold, with the original requester, times, Seerr status, decision, reviewer, seasons, quality and provenance. Each such request shows `historyOnly: true` in the review and the counts show `historyOnly`. The report shows how many were kept this way.

Keeping history grants nothing: no account or profile permission, administrator right, auto-approval, allowance, PIN, age limit, library scope or other native state changes. The person still can't request anything new (`POST /api/requests/:titleId` answers `403`), **Allow Lantern to look for it** refuses while their profile can't request, and approving one in Requests records the decision but keeps the hold. The hold stays after a restart and after their household is later allowed to request, until a current approval or allow releases it with every usual check.

The basis (request permission or history only) and the choice are part of the review digest, so a permission change between review and confirmation makes the review stale. Applying refuses instead of falling back: a profile that lost request permission after the review refuses as before (**profile-unavailable**), and a history-only profile that gained it refuses as **permission-changed**.

The existing guards apply to everyone: a disabled profile or household and the demo household can't be chosen, the age ceiling of the profile and household refuses titles it can't see, and a title outside the libraries the profile can see is refused as **outside-profile-libraries**.

### New Lantern people for local Seerr accounts

A Seerr person with a **local** Seerr account and no Seerr link from an earlier move can also be given a new Lantern household or a new profile in an existing household. Nothing is matched by name, username or e-mail. Their Seerr username only prefills a new username, which the administrator reviews; a username already used in Lantern is refused, never linked.

- `{"kind": "new-household", "username": "sam", "name": "Sam", "ageLimit": null, "historyWithoutRequestPermission": true}` creates, on confirmation:
  - one household: `is_admin=0`, `can_request=0`, `can_record=0`, the chosen age limit (or none), `external_id='seerr-migration:<instance>:<seerr id>'` and the password placeholder `seerr-migration-pending:<random>`;
  - an owner profile that manages its own household, without request or recording permission;
  - a `seerr_migration_activations` row tying the household, its owner profile, the Seerr instance and the Seerr id to the placeholder.
- `{"kind": "new-profile", "accountId": "…", "name": "Sam", "ageLimit": null}` adds a profile to an existing enabled, non-demo household: `can_request=0`, `can_record=0`, not a manager, no PIN. Its own age limit must not exceed the household's; `null` means the household's. The household's age limit, library restriction and permissions apply to it as to any profile. Nothing else in that household changes. A household can have at most 12 enabled profiles, counting other people planned for it in the same review.
- Jellyfin-type Seerr people are refused with a precise reason: they come across with **Move from Jellyfin**, so their Jellyfin limits come with them. Plex, Emby and unknown Seerr people are refused too, as is anyone an earlier move already linked. Skip and link to an existing profile stay available. No Seerr permission, administrator right, auto-approval, 4K right or quota is ever copied.
- The review shows the exact result for each person (`target`: household, profile, username, age limit, access) and whether creation is possible (`canCreate`, `createBlocked`). People with no requests can be shown with **Also show Seerr people with no requests**. Each choice, and for a new profile the household's age limit, permissions, enabled-profile count and library restriction, is part of the review digest.
- New targets can't request, so their requests come across only with `historyWithoutRequestPermission: true`, as history on hold. That is the same held history as for any person without request permission.
- The people step creates the account or profile, its Seerr link, the activation row and a `seerr_migration_created` record in one transaction. It rechecks that the person can still be created and that the target facts still equal the reviewed ones (`seerr_migration_reviewed_targets`). Otherwise nothing is created and the person's requests are refused as **new-target-unavailable**. A person is created at most once per move. A later move finds them through their Seerr link and creates nothing.

### First sign-in for a household created from Seerr

The placeholder is not a password: signing in with it, or with anything else, fails. An unrestricted native administrator gives the household a one-time setup link from **Move from Seerr → Waiting for their first sign-in**, which works with Seerr and Jellyfin both disconnected. This is the same account-setup link as for households created by the Jellyfin move: 24 hours, single use, replaced by a new link, cancellable. The person chooses their own Lantern password; nothing is checked against Seerr or Jellyfin.

A link is only issued and accepted while all of these hold:

- the household is enabled and not the demo household;
- it still has exactly its placeholder password;
- it has a Seerr activation for its enabled owner profile;
- the Seerr link `(seerr, instance, seerr id)` still points to that owner profile.

The link records the source as `seerr:<instance>`. That cannot be confused with a Jellyfin server id, which is 32 hex digits. A Jellyfin activation, a revoked one, or any other account whose password merely isn't a real password never qualifies through this path. Resetting the password, disabling the household, rebinding the Seerr id, a newer link or expiry each make an issued link unusable. After setup the household signs in with its own password, and its permissions are still what the administrator set.

## Titles and seasons

A Seerr request names a TMDB title. It is attached only by exact identity, using the same rules as Lantern's own discovery (`title_metadata`, `external_ids.tmdb` and reviewed TMDB identities, movie and series numbers kept apart). Several Lantern titles with the same identity is a **conflict** and nothing is added. Titles consolidated into one (a survivor and the titles it absorbed) count as that one surviving title. Names, years and file names are never used.

A title Lantern does not have is added **with its details only**, from Seerr's description: name, year, overview, genres, artwork addresses, the classification for `LANTERN_METADATA_COUNTRY` (no classification stays unclassified, which age-limited profiles do not see) and, for a series, its seasons and episode counts. It gets a TMDB link like any discovered title. No file, episode or download is created, and Lantern does not rescrape anything else. Adult titles are refused.

Identity and integrity of a title Lantern creates:

- Its IMDb id, and for a series its TVDB id, are kept in `external_ids` (`imdb`, `tvdb`).
  - The IMDb id is recognised in any letter case (`tt` followed by digits) and stored in lower case (`seerr_migration_titles.imdb_id`); anything else is not an IMDb id.
  - The TVDB id comes only from Seerr's description of the series: a whole number, never converted from text (`tvdb_id`).
  - If a readable request in the move names a different valid TVDB id for that series, the series' identity is **disputed** (`tvdb_state`). Every request for it, whoever asked, is refused as **This title's IMDb or TVDB id clashes with another title or with Seerr's own request**, with both ids named. Nothing is created for it.
- The name is the film's title or the series' name; a blank one refuses the title (**Seerr could not describe this title** · "Seerr gave this title no name.").
- A series description that lists a season number twice is refused the same way, naming the season.
- **Another title already has this title’s IMDb or TVDB id** (`title-identity-conflict`): a new title is refused when either of these holds, with the clashing id named. Nothing is created and no Lantern title is changed.
  - A Lantern title of the same kind already has its IMDb id or series TVDB id, in `external_ids` or from a Jellyfin move.
  - Another title in the same move has it, whoever asked for it.
- Applying checks all of this again for each group of requests. A title that gained the id after the review refuses only its own requests; the rest of the step is applied.
- Moves described before this behaviour keep their review digest and create titles exactly as reviewed. Lantern adds no TVDB id and does not guess a different IMDb id. Applying can only refuse more, never add.

Only seasons Lantern knows for the series are imported; the review lists any requested season it does not know, and a request with none is refused. A title the chosen profile cannot see under its age limit is refused.

## How requests are written

Lantern keeps one request per person and title. All Seerr requests of one person for one title are combined into that one request, and each Seerr request number is kept in `seerr_request_imports`:

- **requested** time: the earliest Seerr creation time (`interests.requested_at`); a request event with that time and kind `requested`, so the request timeline is honest. No approval or decline events are written, so nothing is announced.
- **decision**: pending if any active Seerr request is pending; approved if they were approved, failed or completed; declined only when every one was declined. The decision time is the latest Seerr update time; the reviewer is the Lantern profile of the Seerr person who last changed it when that person was brought across, otherwise none. Unknown times or reviewers are never invented.
- **seasons**: the union of the known seasons of the active requests.

Confirmation stores each request's reviewed plan (`seerr_migration_requests.reviewed_plan`: title identity, profile, seasons and reviewer). Applying recomputes the plan against current Lantern state but may only refuse or narrow it: a season that became known after the review is not added, a reviewer is only kept if it is the reviewed one, and a request whose title now resolves to a different Lantern title (for example a title added by hand with the same TMDB number, rather than the one this move creates) is refused as **Lantern's titles changed after the review**. Newly importable work needs a new move and review.

- **quality**: standard, 4K or both, kept on the hold. A 4K request never becomes an ordinary request silently, and Lantern never calls a lower-resolution file 4K.
- **Seerr status and availability** stay in `seerr_request_imports` and are shown in the report next to Lantern's own availability, which always comes from Lantern's files.

If the person already has a Lantern request for that title (active, declined or withdrawn), it is kept exactly as it is: the Seerr request is recorded as **Lantern already has this person's request** and nothing changes. Requests from other people for the same title, and their downloads, are never touched. A Seerr request brought across by an earlier move is skipped on every later move.

## The import hold

`request_import_holds` records, for each imported request, the request exactly as the move wrote it: requested time, decision state, seasons, reviewer and decision time, plus quality and Seerr statuses.

Lantern's acquisition admission (`approvedScope` in `acquisition.ts`, used by request pages, the background worker and the dispatch rechecks) ignores a request while its hold is active. A hold is active while it has not been released, the request is not withdrawn and its requested time is still the one the move wrote. So:

- The move itself, background wakes, restarts and restores never search, download or notify for an imported request.
- **Allow Lantern to look for it** (Settings → Move from Seerr → Requests on hold, `POST …/holds/:interestId/allow {acknowledgeQuality?}`) is the explicit current decision. It requires a native administrator and rechecks now, in one transaction: the request is approved and not withdrawn; the person's profile and household are enabled and can request; the title is visible under their age limit; the title is not hidden from them by their current library limits (_This title is outside the libraries this person can use._); and the household's daily request allowance has room. A 4K-only request also requires `acknowledgeQuality: true` unless the title's quality policy already requires 2160p, because Lantern looks using the title's own quality settings. When any of the hold's Seerr requests has readable or unreadable route details, it also requires `acknowledgeRoute: true` together with `routeDigest`, the digest the held list showed. The digest covers the hold and, for each of its Seerr requests, its identity, Seerr's last change time, fingerprint and route details; Lantern recomputes it inside the same transaction, so a change since the list was loaded is refused (_Seerr’s route details for this request changed. Review them again._) and the hold stays. This check comes after the 4K one; the allowance check is unchanged. Approving in Requests passes no acknowledgement, so such a hold stays held there and only the decision is recorded.
- **Approving an imported request in Requests** (`POST /api/manage/review/:interestId`, the ordinary approval) is also a current decision and releases the hold with the same checks in the same transaction. If the household has no allowance left today the approval itself is refused (`429`) and nothing changes. A 4K-only request stays held after approval and is allowed in Settings, where the quality choice is made. Declining keeps the hold. Ordinary Lantern requests without a hold are approved exactly as before, with no allowance check.
- **Allowance accounting**: a release is recorded at its own time (`request_import_holds.allowed_at`) and counts as a request made then for the household in every allowance reader (`requestTitle`, `requestAllowance`, `requestContext`, both release paths), through one shared reader (`recentRequestTitles`). The request's original Seerr time is never changed (`interests.requested_at`, its first `requested` event and `seerr_request_imports` keep it), and ordinary approvals are never charged again.
- The person requesting it again with a different scope is an ordinary new request (with the ordinary allowance check) and ends the hold. Withdrawing works as for any request and ends the hold.

Nothing releases a hold automatically: loading a page, reading Seerr again or a request list refresh never does. Imported requests show **Moved from Seerr** in Requests and in request management, in product language, while held.

## Report

Coverage of requests, titles and people brought across and how many are new titles; how many are still on hold; Lantern availability (available, partly, not yet), 4K asked for against 4K actually available, and requests Seerr called available that Lantern has no complete file for; and every request not added, grouped by reason. Known limits are listed with it. Moves that read route details also count requests by route state (recorded, unreadable, incomplete, no choice, not recorded) in the review and the report.

## Backup and restore

Imported requests, holds, links and provenance live in the database and travel with the SQLite backup. A restore (`restoreBackup` in `operations.ts`) marks any unfinished move **stale** (`Lantern was restored from a backup. Start a new move from Seerr.`); completed moves, imported requests and their holds are kept, so a restored server still does not look for held requests.

## Contracts

All additions; nothing existing changes meaning.

- New routes under `/api/manage/seerr-migration` (native administrator only, `Cache-Control: private, no-store`).
- `RequestItem.importHold?: { source: 'seerr'; state: 'held' | 'allowed'; quality: 'standard' | '4k' | 'both'; sourceStatuses: string[]; allowedAt: number | null }`, present only for imported requests whose hold has not been superseded.

  Before: `GET /api/requests/:titleId` → `{ id, title, requestedAt, status, review, … }`. After, for an imported held request: the same body plus `"importHold": { "source": "seerr", "state": "held", "quality": "standard", "sourceStatuses": ["approved"], "allowedAt": null }`. Requests without a hold are byte-for-byte unchanged.

- `approvedScope` additionally ignores requests with an active import hold. With no holds (feature unused) the result is identical.
- The available-scope inbox notification is not created for a request while it is held.
- `POST …/migrations/:id/titles/:kind/:tmdbId/unavailable {acknowledge: true, revision}` (new), the optional `readFailure` and `excludedTitles` in the move view, `excludedTitles` in the report, the new outcome `title-source-error`, and the new table `seerr_migration_read_failures`. Failed steps keep answering exactly as before (`502` and the same message); the classification is not part of the HTTP body. The review digest is unchanged for moves without a left-out title.
- `POST /api/manage/review/:interestId` with `approved` for an imported held request releases the hold and can answer `429` when the household has no allowance left today. Every other request is reviewed exactly as before.
- `GET /api/requests/allowance` and the request context count an import release as a request made at release time. With no releases the result is identical.
- New tables `seerr_migrations`, `seerr_migration_steps`, `seerr_migration_users`, `seerr_migration_requests`, `seerr_migration_titles`, `seerr_request_imports`, `seerr_imported_titles`, `request_import_holds`; new `external_identities` rows with `source='seerr'`.
- New operator variables listed above.
- Seerr route details (additive):
  - Columns `route` and `route_digest` on `seerr_migration_requests`, and `route`, `route_state`, `route_version` and `route_digest` on `seerr_request_imports`, all nullable. Rows written before this change keep `NULL` and are not rewritten.
  - The review digest gains a `request-routes` part only when a request of the move has route details, so moves read before this change keep their exact digest. Applying a move whose requests have route details also compares each re-read request's route details, so a route change in Seerr after review is `changed-in-seerr` even when Seerr's update time is the same. Request bodies, `SourceRequest` and fingerprints are unchanged.
  - The move view and the report gain `routeSummary: { recorded, malformed, incomplete, noChoice, notRecorded }` only for moves with route details.
  - Held list items gain `seerrRoutes: { origins: [{ instanceId, sourceRequestId, asOf, state, version, fields }], acknowledgement: { required, digest } }`.

  Before: `POST …/holds/:interestId/allow` accepted `{ acknowledgeQuality? }`. After: `{ acknowledgeQuality?, acknowledgeRoute?, routeDigest? }`, still strict; an existing body is accepted and behaves as before for every hold without route details. `RequestItem.importHold` is unchanged.

- People without request permission (additive, defaults unchanged):

  Before: `POST …/users/:sourceUserId {"decision": {"kind": "profile", "profileId": "p1"}}` refused `409` _This profile can’t make requests in Lantern._ for a profile without request permission, and a proven proposal for such a profile was stored as `{"kind": "skip"}`.

  After: the same body is accepted and stored unchanged; the person's requests are planned `profile-cannot-request`. `{"decision": {"kind": "profile", "profileId": "p1", "historyWithoutRequestPermission": true}}` keeps them as history on hold; `false` or omitted is the default. The move view's people gain `access: 'requests' | 'history-only' | null` and `notice: 'jellyfin-proof-unavailable' | 'jellyfin-not-linked' | null`; requests gain `historyOnly: boolean`; counts gain `historyOnly`; the report gains `historyOnly`.

- Creation integrity (additive):
  - Columns `tvdb_id`, `tvdb_state` and `imdb_id` on `seerr_migration_titles`.
  - The outcome `title-identity-conflict`, and details on `title-unavailable`.
  - The review digest gains a `title-identities` part only when a described title carries any of that evidence.
  - Request bodies, routes, `sourceTitle` and fingerprints are unchanged.
- New Lantern people for local Seerr accounts (additive): decision kinds `new-household` and `new-profile` as above. The move view's people gain `canCreate`, `createBlocked` and `target`, the view gains `households`, the status gains `waitingHouseholds` (`accountId, accountName, username, sourceName, createdAt, waiting, setupInvitationExpiresAt`), and there is a new outcome `new-target-unavailable`. New tables: `seerr_migration_reviewed_targets`, `seerr_migration_created` and `seerr_migration_activations`. The account-setup eligibility gains a Seerr branch through one hook in `account-setup.ts` (`waitingHousehold` falls back to `seerrWaitingHousehold`); the Jellyfin branch is unchanged. Without any new-target decision, review digests and behaviour are unchanged.
- New outcomes `profile-cannot-request`, `permission-changed`, `identity-conflict`, `identity-changed` and `outside-profile-libraries`; new table `seerr_migration_reviewed_people`. The review digest additionally covers each person's identity facts and each request's basis, so a review computed before this change must be refreshed once.

## Shared hooks (applied by the root owner)

`acquisition.ts` adds `importHoldExclusion(store)` to `approvedScope`; `domain.ts` adds `importHold` to request items, uses `recentRequestTitles` in its three allowance readers and releases an import hold on approval in `reviewRequest`; `types.ts` declares it; `activity.ts` skips the available notification while held; `http.ts` mounts `routeSeerrMigration` at `manage/seerr-migration` and reads the environment; `store.ts` declares the option; `operations.ts` marks unfinished moves stale on restore; `pages.tsx` mounts the Settings section; `requests.tsx` and `request-management.tsx` show **Moved from Seerr**; `deploy/runtime.env.example` documents the variables.

## Limits

- Seerr's request list never includes requests for titles it has blocklisted, so those are not read.
- Seerr keeps no approval time; the decision time is Seerr's last update time of the request.
- Lantern keeps one request per person and title, so several Seerr requests for one title become one Lantern request; each Seerr number and status is kept in the provenance.
- Seerr quotas, Radarr/Sonarr server settings, issues, watchlists and notification settings are not brought across. Per-request route details are kept as history only (above): who chose them (a person or an override rule), the defaults Seerr would have used, earlier values before an edit in Seerr, the per-person request tag and anime defaults are not represented. Requests brought across before this change show their route as not recorded.
- Acceptance against a real Seerr server and real people is a separate root-coordinated pilot. The tests use a loopback Seerr built from the shapes in Seerr 3.5.1's `server/routes/request.ts`, `entity/MediaRequest.ts`, `entity/User.ts` and `constants/media.ts`.

## Verification

```
node --experimental-strip-types --test tests/seerr-migration.test.ts tests/seerr-migration-history.test.ts tests/seerr-migration-people.test.ts
```

The tests use on-disk SQLite, the production `handleRequest`, the real background worker and notification delivery against counted loopback Prowlarr, qBittorrent and webhook endpoints, and a loopback Seerr that logs every request.
