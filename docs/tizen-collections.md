# Samsung private collections

Choose **Collections** in the TV menu. The page lists the current profile's
active collections, newest change first, as `Name · N titles`, with the
description beneath. Counts and title lists include only titles the profile may
see: limited profiles never count or show titles outside their age limit or
without a classification, and the server keeps those hidden rows unchanged.
**Show archived collections** switches to the archived list, and **Show active
collections** returns. Loading, empty and failure states say so; a failed load
shows the server's message with **Retry** and **Back**.

Collections are private to the profile that made them. Other profiles,
including household administrators and managers, cannot list, open or change
them. Each profile may keep up to 100 collections in total (active and archived
together), with up to 500 titles in each.

## Create and edit

**Create collection** (on the active list or a title's collections page) opens
an editor with **Collection name** and **Description** fields. Names are 1–100
characters and descriptions 0–1000 characters after trimming; the editor shows
the trimmed lengths and blocks only what the server would refuse. Typing sends
nothing. **Cancel** or remote Back before saving writes nothing; drafts are not
kept after leaving. While saving, fields and Cancel are disabled and a repeat
press sends nothing more. A refusal (for example a duplicate active name,
compared without case, or the 100-collection limit) keeps the typed name and
description; a name problem returns focus to the name field, other refusals to
the save button.

**Edit details** on a collection opens the same editor. An unchanged edit is
not sent. Saving first reloads the collection: if its name, description or
archive state changed since the editor opened, nothing is saved, the latest
copy is described and the typed text is kept for a second explicit save. The
save sends the reloaded archive state, so editing never restores an archived
collection or archives an active one. Archived collections can be renamed.

## Archive and restore

A collection's page shows its description, status and visible titles; choosing
a title opens the existing title details (whose Back returns to the library, as
before). **Archive collection** opens a confirmation explaining that the
collection, its description and all of its titles are kept, that it can still
be opened and restored at any time, and that nothing — titles, files, requests,
watch progress or viewing history — is deleted. **Keep collection** has the
first focus and becomes disabled once archiving starts. There is no delete action.

Confirming reloads the collection. If it changed since the confirmation was
shown, nothing is archived and the latest copy is shown for review; if it is
already archived, that is reported. Otherwise the reloaded name and description
are sent with `archived: true`. **Restore collection** on an archived
collection works the same way with `archived: false`. A restore refused because
another active collection uses the same name explains that the collection can
be renamed first. Archived collections stay browsable, but their titles cannot
be changed until restored.

The server has no revision check. Reloading narrows, but cannot close, the
window in which a change made elsewhere between that reload and the save is
overwritten by the reloaded name and description.

## Manage collections from title details

**Manage collections** on an accessible film or series detail page lists the
profile's active collections with the server's exact inclusion for that title:
`Name · Included · N titles` or `Name · Not included · N titles`, with
`aria-pressed`. Choosing a row sends one add or remove, shows `Adding…` or
`Removing…` while the other rows are disabled, then shows the server's answer
and keeps focus on the row. A server refusal keeps the previous state and offers
retry by choosing it again, plus **Reload collections**. A transport failure or
server error may arrive after the change was saved: the row then says **Last
known**, its pressed state is unknown, and the page says the change could not be
confirmed. Choosing it again retries the same intended add or remove; these
membership operations are idempotent. Reloading fetches the current state. A
collection archived elsewhere is refused by the server and is never restored
from here. Archived collections and other profiles' collections are not listed.
Nothing is added automatically; with no active collection the page offers
**Create collection**, which returns to the title's collections page without
adding the title. The title's list, favourite, progress and request state are
not changed.

## API and isolation

The client uses only the existing routes: `GET /api/collections?archived=…`,
`GET /api/collections?title=<id>`, `GET /api/collections/<id>`,
`POST /api/collections` with `name` and `description`, `POST
/api/collections/<id>` with `name`, `description` and `archived`, and `POST
/api/collections/<id>/titles/<titleId>` with `included`. Every request carries
the profile captured when its page opened, and every success or failure is
applied only while that page and profile are still shown. A write that reaches
the server after a profile switch is refused by the server's active-profile
check, so it cannot change another profile's collections. Back during a save
may still leave the write applied for the original profile, but its late result
cannot replace the new page. No new endpoint, permission or schema is used.

Code: `clients/tizen/main.ts` (menu entry, title-details entry and the
collection pages) and the browser-safe helpers in `clients/tizen/collections.ts`.
Tests in `tests/tizen-collections.test.ts` drive the actual TvApp over
happy-dom, the production HTTP handler and synthetic SQLite. They cover
create/edit, trimming and client limits, duplicate and 100-collection
refusals with retained text, stale edit/archive/restore reviews, archive
keeping membership, duplicate-name restore refusal, exact add/remove with
busy double presses, network-failure retry, lost responses after actual adds and
removals without false unchanged claims, archived refusal without restore,
the no-collection create path, own-profile isolation including the
administrator, age filtering, and delayed loads, successes and rejections across
Back and profile switches. They check that titles, files, saved list,
favourites, progress, viewing history, requests and other profiles' collections
are unchanged.

Independent final-bundle browser checks passed create/edit, duplicate refusal,
exact film/series membership, archive/restore, changed-metadata review, private
profile scope and child age-filtered counts/details. Source media, viewing state
and other profiles’ collections were preserved. Focused source review found no
new verified bug, and all 10 collection regressions passed independently. Input
was mixed browser/remote; browser transport races and maximum-size lists were
not forced. The test environment and tabs were removed.

Physical Samsung input, firmware, signing and installation remain untested.
