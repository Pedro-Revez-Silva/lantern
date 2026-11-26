# Collections and playlists from Jellyfin

An unrestricted native administrator can move each person's Jellyfin collections (BoxSets) and
video playlists into Lantern collections and [playlists](playlists.md). It is a separate, reviewed
and resumable move that builds on [Move from Jellyfin](jellyfin-migration.md): it reuses the same
read-only connection (`LANTERN_JELLYFIN_IMPORT_*`), the people it moved and the exact title and
episode identities it proved. No media, artwork, viewing state or history is copied, nothing is
requested or downloaded, no notification is sent and Jellyfin is never written to.

## Source contract and supported versions

Verified against the official server source at `v10.10.7` (`aefb9b2cffca3ccb7a95d89af0d9fb2040de6ed3`)
and `v10.11.11` (`1fbd8739292cce610231be93daf43368733edf63`); the relevant code is the same in both.
Other versions are not claimed. Every request is a bounded GET (15 s, 4 MiB) with the import API key
in the Authorization header; the server identity is pinned at start, at confirmation and before every
apply step.

| Read                                   | Request                                                                             | Why it is enough                                                                                                                                                                                                        |
| -------------------------------------- | ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| People                                 | `GET /Users`                                                                        | id, name and disabled flag only; policies, administrator rights and passwords are not kept                                                                                                                              |
| One person's collections and playlists | `GET /Items?userId=…&Recursive=true&IncludeItemTypes=BoxSet,Playlist`, 100 per page | `ItemsController.GetItems` with an administrator key accepts `userId` (`RequestHelpers.GetUserId`) and filters by that user's libraries, parental limits and playlist access (`BoxSet.IsVisible`, `Playlist.IsVisible`) |
| A collection's titles for that person  | `GET /Items?ParentId=…&userId=…`, 200 per page, no sort                             | `BoxSet.GetChildren(user)` returns the user's visible linked children in the collection's display order; without `userId` an API key would get no linked children                                                       |
| A playlist's entries for that person   | `GET /Playlists/{id}/Items?userId=…`, 200 per page                                  | `PlaylistsController.GetPlaylistItems` checks open access, owner or share for that user, keeps order and repeats, and filters by the user's visibility; `PlaylistItemId` identifies the entry                           |

Limits of the source contract, stated rather than guessed:

- An API key cannot read a playlist's owner or share list (`GET /Playlists/{id}` and
  `/Playlists/{id}/Users` use the caller's user id, which is empty for API keys). Lantern therefore
  knows only who can open a playlist. A playlist one person can open moves to that person by default;
  one several people can open moves to nobody until the administrator chooses who gets a private copy.
- Since Jellyfin 10.9 a playlist entry's `PlaylistItemId` equals the item id, and Jellyfin itself
  refuses to add a duplicate. Older or file-based playlists can still hold repeats, so each entry is
  keyed by `PlaylistItemId` plus its occurrence number.
- More than 500 groups for one person, more than 1000 entries in one group or 20000 entries in one
  move are refused explicitly. A page longer than requested, an unreadable answer, or a total that
  changes between pages stops or refuses that read; nothing is cut short.

## Mapping

People: a Jellyfin person bound to a Lantern profile by Move from Jellyfin keeps that profile. Anyone
else receives nothing unless the administrator chooses a profile; a profile bound to another
Jellyfin person cannot be chosen, and names or e-mail addresses are never compared. Disabled
profiles and households, and the demo household, cannot receive anything.

Entries attach only through an exact identity recorded by Move from Jellyfin (`external_identities`
for this server: movie, series or episode). Everything else is listed with its reason:

| Entry                                                                                                                 | Collection                                           | Playlist                                                |
| --------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- | ------------------------------------------------------- |
| Film or series with an exact identity                                                                                 | added once                                           | film added; a series cannot occur (Jellyfin expands it) |
| Episode with an exact identity                                                                                        | not added: Lantern collections hold films and series | added as that episode                                   |
| Season                                                                                                                | not added                                            | not added                                               |
| No exact identity (unmatched, multi-episode file, series spread across folders, same name or year as a Lantern title) | not added                                            | not added                                               |
| Music, photo, book, home video, music video, trailer                                                                  | not added                                            | not added                                               |
| Repeated                                                                                                              | kept once                                            | every occurrence kept, in order                         |
| Hidden by the receiving profile's age or library limit                                                                | not added                                            | not added                                               |

Collections and playlists themselves:

| Case                                                                                                                           | Outcome                                                                                          |
| ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| New, with entries to add                                                                                                       | created for the profile, private                                                                 |
| A Lantern collection of the same name exists                                                                                   | created as "Name (Jellyfin)"; never merged. When that name is also taken: refused                |
| Music, photo or book playlist                                                                                                  | refused                                                                                          |
| Profile already has 100 collections or 200 playlists, or the list is larger than Lantern allows (500 titles, 1000 entries)     | refused, nothing cut                                                                             |
| Moved before, still in Lantern                                                                                                 | only new Jellyfin entries are appended; Lantern's name, description, order and removals are kept |
| Moved before, deleted in Lantern                                                                                               | not recreated (provenance is kept as a tombstone)                                                |
| Moved before, archived in Lantern                                                                                              | left as it is                                                                                    |
| An entry moved before, or already in the Lantern collection at review, and removed in Lantern (also while the move is pending) | stays removed                                                                                    |
| Changed in Jellyfin after the review                                                                                           | that one is not applied; nothing is reordered or guessed                                         |
| The receiving profile was disabled, changed, or became bound to another Jellyfin person after the review                       | that one is not applied                                                                          |

Jellyfin collections are visible to everyone with access to their libraries; each receiving profile
gets its own copy containing only the entries that person could see in Jellyfin and that the profile
can see in Lantern. Lantern collections and playlists are private, so sharing is never broader than in
Jellyfin and is often narrower, as the review states.

## Workflow

1. Start: checks the configuration and pins the Jellyfin server.
2. Reading (one bounded request per step): people, then each person's groups, then each group's
   entries for each person who can open it.
3. Review: who receives what (profile per person), per group and person the decision, the outcome,
   the Lantern name and every entry with its reason. Plans are recomputed from live Lantern state.
4. Confirm with the review digest and an explicit acknowledgement. The digest covers the people,
   their profiles' current age and library limits, every decision, the source entries and every
   computed outcome, so a change in any of them refuses the confirmation.
5. Apply, one collection or playlist per step: the person's entries are read again and compared with
   the reviewed snapshot, then the reviewed entries that are still exactly matched and visible are
   written in one transaction with their provenance.

Steps are numbered: repeating the last step returns its recorded result, a step out of order or a
concurrent step answers `409`, and an interrupted step is retried exactly. One move can be active at a
time. Cancel stops it; a configuration or server change marks it stale. Restoring a backup marks an
unfinished move stale; provenance and tombstones survive the restore, so a later move never duplicates
or resurrects anything.

## API (`/api/manage/jellyfin-organisation`, unrestricted native administrators)

| Method and path                                  | Body                                                                      | Result                                      |
| ------------------------------------------------ | ------------------------------------------------------------------------- | ------------------------------------------- |
| `GET ''`                                         |                                                                           | `{configuration, active, recent, profiles}` |
| `POST runs`                                      | `{}`                                                                      | `201 OrganisationView`                      |
| `GET runs/:id`                                   |                                                                           | `OrganisationView`                          |
| `POST runs/:id/steps`                            | `{step}`                                                                  | `{step, duplicate, run}`                    |
| `GET runs/:id/groups?kind&offset`                |                                                                           | `{total, offset, groups}` (50 per page)     |
| `GET runs/:id/groups/:ref/members?person&offset` |                                                                           | `{total, offset, members}`                  |
| `POST runs/:id/people/:ref`                      | `{decision: {kind: 'binding' \| 'skip'} \| {kind: 'profile', profileId}}` | `OrganisationView`                          |
| `POST runs/:id/groups/:ref/plans/:personRef`     | `{decision: 'import' \| 'skip'}`                                          | `OrganisationView`                          |
| `POST runs/:id/confirm`                          | `{digest, acknowledge: true}`                                             | `{duplicate, run}`                          |
| `POST runs/:id/cancel`                           | `{}`                                                                      | `OrganisationView`                          |

Types are in `src/lib/jellyfin-organisation.ts`.

## Storage

New tables only, created on first use: `jellyfin_organisation_runs`, `_people`, `_groups`, `_access`
(per group and person: reviewed source snapshot, decision, reviewed plan and applied outcome),
`_links` (source group and profile to Lantern collection or playlist) and `_entries` (source entry
to Lantern entry). The native `collections`, `collection_titles`, `playlists` and `playlist_entries`
hold the result. No environment variable, column or existing API changes.

## Limitations

- **Sharing is not recreated.** Lantern collections and playlists belong to one profile and nobody else
  sees them. A Jellyfin collection becomes a separate private copy for each receiving profile. A
  shared or open-access playlist moves only to the people the administrator ticks, each as an
  independent copy. Edits to one copy never reach another, and Jellyfin's edit permissions are not
  carried over.
- **Ownership is ambiguous with an API key.** The import key cannot read a playlist's owner, share list
  or open-access flag. Lantern sees only which Jellyfin people can open each playlist. Visible to one
  person, it defaults to that person; visible to several, it defaults to nobody. The review never
  claims to know the Jellyfin owner.
- **Other API-key limits.**
  - Collections and playlists are read separately for each person (`userId`), so members a person
    cannot see in Jellyfin never reach Lantern for that person.
  - Every Jellyfin person's groups are read, mapped or not, so the administrator can choose a profile
    during review. A person with more than 500 groups is listed with a problem, and none of their
    groups are read.
  - Disabled Jellyfin people can still be mapped by the administrator.
  - Nothing is written to Jellyfin; the key is never stored in the move's records.
- **One entry at a time.** Playing a playlist entry opens that film or episode in the ordinary player.
  There is no Play all, shuffle, queue or continue-to-next-entry. The player's own next-episode offer
  for a series is unchanged and ignores the playlist.
- **Exact matches only.** An entry is added only through an identity recorded by Move from Jellyfin
  for the same server. Anything Move from Jellyfin did not match exactly stays listed as not moved,
  including multi-episode files, series split across folders and unmatched paths. A later reviewed
  attachment would have to happen there first.
- **Snapshot.** Changes made in Jellyfin after a move are picked up only by another reviewed move,
  and only as new entries; removals and reordering in Jellyfin are not mirrored.

## Not moved

Music, photo and book lists, collection artwork and descriptions, trickplay, plugin data and
Jellyfin's sharing permissions. No live Jellyfin server was used: the contract above comes from the
official source and a loopback fixture that follows it.
