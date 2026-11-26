# Native guide mapping and programme access

Lantern owns channel matching, guide snapshots, programme classifications, favourites and access decisions. An IPTV provider supplies M3U, XMLTV and stream resources. No Jellyfin catalogue or playback integration is used.

## Administrator workflow

1. Configure the playlist, optional XMLTV guide and allowed stream origins as described in the README.
2. Classify each channel on its channel screen. This establishes its minimum viewing age and its fallback for programmes with no rating. Unclassified channels remain hidden from restricted profiles.
3. Open **Live TV → Guide settings**. Automatic matching uses the exact playlist `tvg-id`; **Match channel** can choose another guide channel or explicitly select **No guide for this channel**. Search guide names/IDs to narrow the choices. Give a reason for a manual decision.
4. Review unknown **Programme age labels** against the provider’s classification documentation. Assign a numeric age or revert a previous override, with evidence. Empty labels require correcting the provider guide.

The guide editor requires a native server administrator profile. Household managers and public demo logins do not grant this privilege. The editor records actor, channel/rating, decision, reason and time. Mapping is bound to the guide source; classification is bound to the playlist source. The random source revision in an open form prevents it from silently saving against changed configuration. Provider URLs, Basic credentials and stream tokens are not returned by the editor.

Mappings, rating rules, guide metadata, audit events and personal favourites persist in SQLite. Refresh rebuilds the mapped guide atomically; a failed replacement retains the previous complete snapshot. Missing channels are marked absent, not deleted with their favourites. Returning to a known channel preserves its identity. Changing the playlist requires reviewing its existing classifications; changing the guide does not apply another source’s mapping or label rules.

## Access rules

XMLTV distinguishes content `rating` elements (optional provider-defined `system`, a `value`) from `star-rating` review scores. Lantern preserves content labels and does not interpret star scores as parental ages. See the [official XMLTV DTD](https://raw.githubusercontent.com/XMLTV/xmltv/master/xmltv.dtd).

Only explicit numeric values such as `6+`, `12` or `M/12` in the age/age rating/age-rating/IGAC/PT/PT-PT/Portugal systems are automatically interpreted (0–21). Named classifications and provider-defined systems remain unknown until reviewed; Lantern does not silently equate PG, R, TV-Y or arbitrary numeric review scores with an age. All supplied content ratings must resolve. The greatest resolved age and the channel minimum apply. A programme with no rating uses the channel classification.

For a profile with a content age limit:

- The channel must have a current playlist-bound classification at or below the effective household/profile ceiling.
- A configured but unmatched/unavailable guide blocks playback. Explicitly selecting no guide uses the channel classification instead.
- A matched guide needs a current programme with a known end. Missing stops may be inferred from the next programme on the same guide channel; the final open-ended entry remains unknown. A gap or any overlapping restricted/unknown programme blocks playback.
- Restricted guide entries have a generic title and no description, category or raw rating labels. Choosing an earlier/later guide view changes listings, never the current playback permission.
- Stream requests, cached opaque resource links and HEAD requests recheck the current profile, permission and programme. In-flight manifest fetches recheck before publication. Changed source configuration or a changed root stream URL invalidates old child-resource tokens.
- The web player suspends at the next programme boundary while it fetches a fresh decision, destroys the HLS session, pauses and clears buffered media. It retains in-page quality and explicit track choices for a later allowed restart. It also polls channel state every 30 seconds.

Unrestricted adults may view all programme metadata and play available sources. Previously delivered bytes or an already accepted binary response cannot be recalled; these checks are not DRM. Guide times/ratings are provider metadata, not content recognition. A provider whose actual broadcast differs from its guide needs corrected metadata or a more restrictive channel classification.

A network refresh is attempted on use after one hour; failed attempts have a one-minute cooldown. An administrator can force a refresh. A last successful snapshot from the same guide source remains usable after a provider failure; expiry of its known programme slots blocks restricted playback. A different source’s cached snapshot is not trusted. Invalid replacement data and mapped-row overflow roll back the refresh.

## Bounds and verification

Playlist: 5,000 channels/8 MB. XMLTV: 100,000 programmes, 10,000 guide channels, 40 MB decompressed, 5,000 distinct content labels, 32 ratings per programme, 100 characters per rating system/value, 512 characters per guide ID and 250,000 mapped programme rows. Entity declarations are rejected. Management lists/searches are bounded; personal channel lists initially return 60 now/next entries, detailed schedules up to 100 entries in six hours. Existing source-origin and redirect restrictions also apply to nested HLS resources.

[Programme search](programme-search.md) finds upcoming titles across visible channels for the next seven days, reviews one exact airing and records it only after confirmation. It applies these same access rules before matching.

`tests/tv-guide.test.ts` uses isolated native households and a loopback provider to verify mapping/rating persistence, atomic refresh, metadata masking, unknown labels, gaps/overlaps/open ends, cached-resource and HEAD denial at boundaries, stale forms/source tokens and profile/permission changes during asynchronous provider work. The existing IPTV tests continue to cover gzip, Basic authentication, nested keys/maps and host restrictions.

Browser verification uses a generated 640×360 H.264/AAC HLS fixture, mismatched playlist/guide IDs, a custom FAMILY label and native adult/child profiles. The guide editor, 390-pixel layout, decoded child playback and the transition to a restricted 18+ slot were exercised against the production build. This is not evidence of real provider guide accuracy, television codec compatibility or Samsung remote behaviour.

Native [live processing](tv-playback.md) now adds tuner budgeting and shared TS-to-HLS conversion. Every viewer still receives an independent access decision. Provider HLS retains its variants. DVR, recordings, catch-up and timeshift remain separate work.
