# Activity paging

The Activity page can browse further back than the 100 most recent inbox entries, viewing sessions and media reports. It uses bounded keyset pages. Nothing is deleted, no retention policy is added, and paging never marks anything read, creates viewing sessions, changes watched state or invents events.

## Modules

- `src/server/activity-pages.ts`: page queries, cursor encoding and the `routeActivityPages` HTTP adapter.
- `src/lib/activity-pages.ts`: shared envelope types (`InboxPage`, `HistoryPage`, `IssuePage`), `activityPagePath` and `mergeActivityPages`.
- `src/server/activity.ts` and `src/server/history.ts` export the row mappers (`inboxItem`, `issueRow`, `issueDto`, `viewingSession`), so the legacy and paged endpoints return identical items.
- `src/server/http.ts` mounts one isolated `activity/*` adapter block after the authenticated profile adapters.
- `src/components/activity.tsx` holds the UI.

## Endpoints

All endpoints are `GET`, require the normal device session and active-profile check, and accept `limit` (an integer from 1 to 100 written plainly, default 50) and an optional `cursor`.

| Endpoint                 | Response                              |
| ------------------------ | ------------------------------------- |
| `activity/notifications` | `{ unread, items, more, nextCursor }` |
| `activity/history`       | `{ items, more, nextCursor }`         |
| `activity/issues?all=…`  | `{ all, items, more, nextCursor }`    |
| `activity/issues/:id`    | one `MediaIssue`                      |

- Items have the same shape as the legacy `GET notifications`, `history` and `issues` responses. Those legacy endpoints are unchanged, still capped at 100 and still used by older clients and the Shell inbox badge.
- `unread` counts every notification the profile can currently see, not only the loaded page.
- Only the first inbox page (no cursor) materializes native events, as the legacy inbox read does. Older pages read existing rows only. `materializeInbox` is unchanged, including its age-filter-before-cap fix.
- Viewing history only ever shows the current profile's own sessions. There is no administrator view, and the `profile` query parameter cannot select another profile.
- `all=true` on reports keeps the existing check (`requireManager(…, admin)`) and runs it on every page. `all` accepts only `true` or `false`.
- `activity/issues/:id` uses the same authorization as replying to a report: the reporter, or an administrator, subject to age limits. It returns 404 otherwise.
- Imported viewing history stays in Settings and never creates viewing sessions.

## Ordering and cursors

- Lists are ordered by `(created_at | updated_at) DESC, id DESC`. Ownership, age-limit and all-mode filters are applied in SQL before `LIMIT`, and one probe row decides `more`.
- A cursor is base64url JSON holding a version, the last row's timestamp and ID, and a scope digest of the list, profile, age limit and filters. For reports the scope also includes the account and `all`.
- Equal timestamps never repeat or skip rows, because the ID tie-breaker is unique and stable. New rows don't shift older pages the way an offset would: a newer insert only appears on the first page.
- Changes to an issue or viewing session's `updated_at` can move it to the head. Notification read-state changes preserve its `created_at` ordering. The web client re-reads every loaded page from the newest on refresh and de-duplicates by ID, so it shows the current state.
- A malformed, oversized or tampered cursor returns 400. A well-formed cursor from another profile, list, age limit or filter returns 409. Forging a position can only move the start point, because access filters always come from the current profile.
- Within one second, the paged lists order rows by ID. The legacy endpoints still use insertion order (`rowid`) there.

## Client behaviour

- Each list is a `useInfiniteQuery` keyed by list, profile ID, age limit, manager/administrator state and (for reports) the `all` filter. A permission or filter change starts a fresh list immediately. `ActivityContent` is keyed by profile ID, so switching profiles resets filters, focus and drafts. Profile switching already cancels and removes queries, so in-flight results for an earlier profile are discarded.
- Query key roots stay `notifications`, `history` and `issues`, so existing invalidations still refresh these lists, such as the player's `history` invalidation and `app.refresh()`. Marking read invalidates the `notifications` root, so both the paged inbox and the Shell badge refresh.
- **Load older** buttons expose `aria-busy` and a polite status (`Loading older …`, `Showing all N … There is nothing older.`). Errors appear as an alert with a retry label. A 409 on Load older resets that list to the newest page and shows a notice.
- **View report** in the inbox reads the report by ID. It is pinned at the top of Media reports under "Opened from your inbox" and excluded from the paged list, so it is found even when older than every loaded page. An administrator still switches to All profiles. The thread is opened and focused once per explicit choice, and background refreshes never reopen it. Changing the All profiles filter or choosing **Close report** removes the pin.
- Existing reply/status forms, the admin toggle, individual and mark-all read controls (mark-all applies only to visible messages and only when chosen), and independent read state are unchanged.

## Read state and reply authorization

`POST /api/notifications/read` and `POST /api/issues/:id` re-read the active profile with `checkedProfile()` after consuming the body and before applying a mutation. A profile, disabled-account or content/manager-permission change during a slow upload is evaluated using the current authorization. A switched profile cannot apply an abandoned action to another profile.

Both individual notification IDs and mark-all apply current title visibility. Hidden or unknown-age titles remain unread for a limited profile, and another profile's IDs cannot be marked. Mark-all covers every currently accessible notification, including unloaded pages; opening a list or its destination marks nothing automatically. The existing acknowledgement contract is unchanged.

The [Samsung Activity client](tizen-activity.md) uses the same paged API, with personal inbox, read-only viewing history and own report conversations. It resets pages on navigation and follows only server cursors. After an explicit read acknowledgement, it reloads its loaded rows and unread total together, discards earlier in-flight pages and removes rows the profile can no longer see. A failed refresh shows unknown read state and offers a retry.

## Tests

- `tests/activity-pages.test.ts` runs real SQLite through the production `handleRequest`. It covers more than 300 equal-timestamp rows per list, inserts and updates between pages, no duplicates, no unauthorized or hidden rows, unread totals and read state across pages, legacy contracts, tampered and cross-context cursors, malformed limits, age/admin/filter changes, no materialization on older pages, and inaccessible reports.
- `tests/activity-pages-web.test.tsx` uses the real AppProvider, router, Shell badge and `handleRequest`. It covers Load older for every list, the end and busy states, the badge after reading an older item, focusing an older report outside the first page, no reopening on background refresh, filter isolation, and a discarded in-flight page after a profile switch.

## Limitations

- [Private complete viewing-history export](history-export.md) is available separately. Retention and pruning remain outstanding. Web refresh re-reads every loaded page, so the cost grows with how far a viewer has scrolled.
- Existing indexes are `(profile_id, created_at|updated_at)`. All-profiles report paging has no dedicated `updated_at` index, which is fine at household scale.
- Later web and Samsung production-browser paging checks are recorded in [verification](verification.md), with snapshot limits and the independent Samsung read-state findings/fixes tracked separately. Physical TV and live-provider acceptance remain outstanding.
