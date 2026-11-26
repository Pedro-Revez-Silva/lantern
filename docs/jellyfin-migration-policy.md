# Jellyfin limits in a move

A Jellyfin move reads six limits from each person's Jellyfin policy, in the same read that takes their libraries and rating limit: `EnableMediaPlayback`, `EnableLiveTvAccess`, `EnableLiveTvManagement`, `EnableRemoteAccess`, `EnableContentDownloading` and `IsHidden`. Each is stored as on, off, or unknown when Jellyfin's answer does not say. Lantern never assumes that a limit it could not read was off.

## What happens to each limit

| Jellyfin limit | New profile or household | Existing profile |
| --- | --- | --- |
| May not play media (or unknown) | Created turned off. Lantern has no "browse without playing", so an administrator turns them on in Access only if they may play. A new profile never changes its household or other profiles. | Never turned off. The administrator must accept that the limit is not kept: the profile can still play. |
| No live TV (or unknown) | Not kept: Lantern has no live TV permission, so the person can watch live TV and recordings their age limit allows. Needs acceptance. | Same. |
| May not manage recordings (or unknown) | Kept: new people cannot record. | When the chosen profile can record, not kept and needs acceptance; otherwise kept. |
| Home network only (or unknown) | Not kept: Lantern does not limit where people sign in from. Needs acceptance. | Same. |
| No downloads | Kept: Lantern has no downloads. | Same. |
| Listed or hidden on the sign-in screen | Kept: Lantern lists nobody publicly. | Same. |
| Disabled in Jellyfin | Created disabled. | Never turned off; needs acceptance that it stays on. |
| Tags or viewing hours | Not kept. Needs acceptance. | Same. |

Accepting a warning is a decision that a limit is not kept, or could not be read. It is never described as keeping it. Existing households and profiles are never turned off or stripped of a setting by a move.

## Accepted warnings on later moves

When a later move brings the same Jellyfin person to the same profile, Lantern skips asking again only if an earlier move recorded that the administrator accepted those warnings, and every fact behind them is still the same. Those facts are Jellyfin's rating, disabled state, libraries and limits, and the profile's age limit, recording and enabled state. A link to Jellyfin made any other way, such as by a legacy first sign-in, a setup link or a move from before this check, never counts as acceptance. Letting someone see every library always asks again.

## Moves read before these limits

A move whose people were read before these limits were stored cannot bring anyone across. Each chosen person shows "Lantern did not read this person's Jellyfin playback, live TV, recording and remote limits. Cancel this move and start a new one so Lantern reads Jellyfin again." Leaving everyone out still works. Moves already confirmed or finished keep the rules they were confirmed under. Their report lists their people as "limits not read", and never as kept.

## Changes during a move

A limit that changes in Jellyfin after the review refuses confirmation. One that changes after confirmation refuses that person before anything is created for them. A change to the chosen profile, such as turning recording on, changes the review, and confirming the old review is refused.

## Report

The report lists, for each person brought across, the limits Lantern did not keep and those it could not read. While anyone is listed, retiring Jellyfin is not finished. The list comes from stored review data and works with Jellyfin switched off.
