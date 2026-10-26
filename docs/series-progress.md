# Personal series playback

Lantern selects episodes from the active profile’s current native progress. Home, title actions and default playback use the same server selection. Explicit episode links remain available for choosing a different episode.

The latest update wins, including a replay or a manual unwatched reset. With no viewing activity, a season-scoped request starts within its requested seasons. Existing activity outside that scope still owns ordinary resume; request Watch links stay inside the requested seasons. Ready requests are a personal ranking signal, not a library access restriction.

After a completed episode, next-up follows native chronological order toward the next unwatched episode. Missing files, missing numbered episodes and unloaded season metadata stop that path. The player uses the same chronological boundaries for automatic episode transitions. It cannot jump from episode one to episode three or across an unloaded season. Explicit **Watch available** actions may choose an available requested episode while other episodes are missing.

The title API returns `playEpisodeId`, `playSeason` and `playbackAction`. A blocked selection retains the relevant season so the episode browser opens there. The episode browser remembers a manually selected season through refreshes, separately for each title/profile. The player's episode identity stays fixed during progress refreshes, and completed episodes start from zero when replayed.

`requestCompleted` measures the profile’s requested seasons, separately from whole-series `completed` and shared `requestAvailability`. The ready shelf excludes watched requested scope and avoids duplicating continue-watching/next-up cards. It does not withdraw requests, change acquisition state or discard history. A reset, replay, wider request or newly known unwatched episode can reopen the personal watching state. Unloaded metadata cannot establish completion. File absence does not erase completion or positions.

New progress writes use a transactionally increasing SQLite `activity_order`, so multiple heartbeats within one second remain ordered. Existing databases gain that column without rewriting history or positions. Legacy rows fall back to their recorded timestamps and row order; their former timestamp ties do not establish exact historical order. Whole-series unwatched resets select the beginning, while repeating an unchanged manual operation leaves activity/history untouched. No unknown viewing history is inferred from an empty progress table.

Home prioritizes continue watching, next-up and ready personal requests. Continue-watching and next-up items sort by recent native activity. A position close to the beginning or end remains resumable until completion is actually recorded.

These contracts currently cover native numbered seasons/episodes. Existing Jellyfin history migration, broader episode identity correction, editions, recommendation feedback and real device validation remain in the parity tracker. No retention or deletion policy follows from these watching states.
