# Samsung problem reports

Choose **Report a problem** on a film or series detail page. The title must be
visible to the current profile, but it does not need a playable file. The TV
reloads the title for that profile before opening the editor.

Choose Playback, Audio, Subtitles, Video quality, Missing media or Something
else. For a series, choose **The series in general** or one known episode;
episodes without files remain selectable and say **Unavailable**. Episodes in
unloaded seasons are not invented: load the season from title details first,
or report the series generally. Reports have no version or file attachment.

Enter a description of 5–4000 characters after trimming. Typing and changing
choices send nothing. **Send report** becomes available when the description
is valid. While sending, the editor disables its fields and repeat presses
send one request. A server refusal keeps the description, category and episode
selection and returns focus to Send report. **Cancel** or remote Back before
sending leaves without creating anything; drafts are not retained after leaving.
Back during a send may leave a report already submitted for the original
profile, but its late result cannot replace the new page.

A successful save opens the existing personal report conversation, with a saved
notice and the server's title, episode, category and description. Replies and
close/reopen use the [Activity controls](tizen-activity.md). Back from the saved
conversation opens **My reports**. Reports and replies are private to the
reporting profile and server administrators. Creating one does not request or
download media or promise a repair.

The client uses `POST /api/issues` with `titleId`, `category`, the trimmed
`description` and an optional `episodeId`. It captures the starting profile for
every request, and guards both successful and rejected replies against page or
profile changes. The server rechecks the active profile after consuming the
request body, before calling `reportIssue`. A profile switch, disabled profile
or lost title access during a slow upload cannot create a report or administrator
notification. Existing episode ownership and the 40-report daily profile limit
remain authoritative. No new endpoint, permission or database schema is needed.

Code: `clients/tizen/main.ts`, the browser-safe report helpers in
`clients/tizen/activity.ts`, and the report-creation block in `src/server/http.ts`.
Tests in `tests/tizen-reporting.test.ts` use the actual TvApp, production handler
and synthetic SQLite data, with simulated DOM, remote geometry and transport
delays. They cover films, series and exact unavailable episodes, validation,
double presses, refusal/retry with retained choices, navigation/profile races,
episode ownership, daily limits and streamed-body authorization changes.

Independent production-browser QA created five reports and exercised an actual
daily-limit refusal/retry, exact episode binding, conversation controls and
profile isolation. Source media, resume and session counts were preserved. The
focused source review found no new verified defect, and all 12 existing
regressions passed independently. Input was mixed browser/remote; browser timing
races and unknown-rated titles were not exercised in that pass. Its exact test
environment and tabs were removed.

Physical Samsung input, firmware, signing and installation remain untested.
The tests' synthetic file row does not establish playable-media acceptance.
See [verification](verification.md) for the tested snapshots and checks.
