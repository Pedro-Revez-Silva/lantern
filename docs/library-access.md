# Library access

Lantern can limit a household or a single profile to some of its libraries. Without a limit, nothing changes: every existing household and profile keeps seeing every library, exactly as before.

Code: `src/server/library-access.ts`, `src/lib/library-access.ts`. Tests: `tests/library-access.test.ts`, `tests/library-access-playback.test.ts`, `tests/library-access-compat.test.ts`.

## Model

- A **scope** is a list of Lantern library ids attached to a household (`account`) or to one profile (`profile`), stored in `library_access_scopes` with its origin (`native` for an administrator's change, `jellyfin-migration` for an imported one), the migration source it came from, a revision and the time. Every change is appended to `library_access_events` with the scope before and after.
- A profile's **effective scope** is the intersection of its household scope and its own scope. No row means no limit. An empty list allows no library.
- Clearing a scope keeps its row with no library list: the subject is unlimited, the clearing is remembered as an administrator's (`native`) choice that later Jellyfin imports keep, and the revision keeps counting, so a form opened before the clearing is refused with `409`.
- A household scope applies to all of its profiles, including profiles created later, and a household manager cannot change it: only an unrestricted native server administrator can (`GET|POST /api/manage/library-access`, with the current revision, `409` when it changed).
- Administrator households are never limited: setting a scope on one is refused, and a household that has a scope cannot be made an administrator until the scope is removed.
- The demo household cannot be limited.

## What a limit hides

A file is permitted when its library is in the effective scope. A file without a known library is never permitted to a limited profile.

- **Titles** with at least one file and no permitted file are treated exactly like titles hidden by the age limit: they are left out of the catalogue, pages, facets, search, the feed, lists, collections, history and activity pages, the inbox and its unread count, reports, recent playback metrics, requests, Discover matches and counts, and outbound alerts (queued alerts are cancelled before sending), and every title, episode, version, artwork, cast photo and subtitle route answers `404`. Titles without any file (request-only metadata) stay visible.
- **Titles with files in several libraries** show only their permitted files: playable versions, episodes' playable sources, captions, availability, the library state badge and the library facet are computed from permitted files only.
- **Acquisition**: an existing request counts towards acquisition only while its requester can currently see the title, for native and imported requests alike. Each requester is checked on its own, so a hidden requester's seasons are left out while other requesters' seasons still count. A held imported request cannot be allowed, and approving it keeps it on hold, while the title is hidden from its requester (_This title is outside the libraries this person can use._). Changing a limit writes nothing to requests, decisions, holds, files or downloads and cancels nothing already sent to a download client, Radarr or Sonarr; widening it again restores eligibility, and a held request still needs an explicit allow.
- **Media**: direct streams, subtitle reads, playback sessions (direct, remux and adaptive HLS) and joined multi-file episodes check the file's library when they open and again on every later request and live revalidation, so a narrowed scope cuts existing streams, segments and captions at once. Progress for a hidden file's version cannot be saved.
- The Jellyfin-compatible API uses the same scope for its listings, library folders, series counts, played and unplayed filters, resume, next-up and media sources.

Age limits, PINs, household ceilings, disabled households and profiles keep working as before and combine with library scopes.

## Contracts, before and after

- New: `GET /api/manage/library-access` → `{ libraries: [{id,name,kind}], scopes: [{subject,subjectId,subjectName,accountName,libraries: string[] | null,origin,revision,updatedAt}] }` (`null` = cleared, unlimited); `POST /api/manage/library-access {subject,subjectId,libraries: string[] | null,revision}`. Unrestricted native administrators only.
- Unchanged for unlimited profiles: every native and Jellyfin-compatible response. For limited profiles, hidden titles and files answer like age-hidden ones.
- `libraryState(store, row, profile?)` and the internal feed availability take the profile so badges count permitted files only. Callers without a profile keep the former behaviour.
- New tables only, created on first use. Backups carry them; restores keep them.

## Not covered

- No UI for editing scopes by hand yet; the administrator API and the Jellyfin migration review are the ways to set them.
- Live TV channels and recordings are not libraries and are not affected.
