# Jellyfin likes and dislikes

A Jellyfin move can optionally bring each person's explicit title likes and dislikes into their Lantern profile, where they shape recommendations exactly like likes and dislikes made in Lantern. It is off unless the administrator ticks **Likes and dislikes where Lantern has none** in the review.

## What counts as a like

Jellyfin keeps one per-user rating per item and reports it as `UserData.Likes` (`bool?`): `true` for a like, `false` for a dislike, and nothing at all when the person never rated the item. Only an explicit `true` or `false` is used. A missing, null or malformed value means "unknown" and never becomes a dislike. Play counts and last-played times are not ratings and are not used.

- Films and series: brought across per title, to the profile linked to that Jellyfin user, for items that matched a Lantern file exactly.
- Episodes: Lantern keeps likes per title, so episode likes are listed as not brought across. They never become a like of the series.
- Items matched to several Lantern items, unmatched items and items outside the chosen libraries: not brought across.

Likes are read during the move's normal inventory, together with watched and favourite state. Moves started before this feature existed did not read them; for those the option is not offered (and refused with `409`), and they run exactly as before.

## Lantern's own choices win

For each title and profile:

| In Lantern                                             | From Jellyfin                                | Result                                   |
| ------------------------------------------------------ | -------------------------------------------- | ---------------------------------------- |
| nothing                                                | like or dislike                              | added, and recorded as added by the move |
| a favourite                                            | dislike                                      | kept; the dislike is not added           |
| anything the person set (like, dislike, hide)          | anything                                     | kept                                     |
| the value a move added, unchanged                      | a different value                            | updated                                  |
| the value a move added, unchanged                      | no longer rated                              | removed                                  |
| nothing, after the person cleared a value a move added | like or dislike                              | kept cleared                             |
| —                                                      | favourite **and** dislike for the same title | left alone and listed as a contradiction |

Liking, disliking, hiding or clearing a title in Lantern, even choosing the same value again, ends every move's claim on that title for good: later moves never change or remove it, and never add it back after it was cleared.

When likes are chosen, a title that Jellyfin marks as both a favourite and disliked is not made a favourite either; without likes, favourites are brought across exactly as before.

Favourites, watched and resume state, playlists, requests and approvals are otherwise never changed by this step. It creates no requests, holds, downloads, jobs or notifications.

The same checks as watched and favourite import are made again when each like is applied: the profile and its household are enabled, the title still exists, the profile's age limit allows it, and the profile may see the title's library. Anything that fails is listed as not brought across with the reason.

## Review and apply

- The review shows how many likes and dislikes would be added, how many earlier imports would be removed, how many stay as they are in Lantern, how many contradict a favourite, and how many are not brought across. These counts are part of the reviewed digest, so a change in Lantern after the review asks for a new review.
- Counts for people who get a new profile are upper bounds: library and age limits are checked when each like is applied.
- After confirmation, a `taste` phase runs after watched and favourite state, in the same bounded steps. The migration summary then shows how many were added or updated, removed, already present, kept, contradictory, not brought across and still waiting.

## Records

- `jellyfin_migration_user_feedback`: the explicit likes read for one move, plus withdrawn candidates (`likes` NULL) for items an earlier move imported. Each row records its outcome and reason. A restore deletes these rows together with the other staged per-person state.
- `jellyfin_migration_feedback`: one row per profile and title for a like or dislike a move added, with its state: `owned` (a later move may update or remove it while Lantern still holds this value), `released` (the person set or cleared the title in Lantern; never touched or re-added) or `withdrawn` (a move removed it because Jellyfin cleared it; a later explicit Jellyfin value may add it again).
- Lantern's own likes are the existing `recommendation_feedback` rows; the feed reads only those, so recommendations work with Jellyfin switched off.
