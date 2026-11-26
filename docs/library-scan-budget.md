# Library scan budget

Each library scan discovers the eligible video files in one configured library
before it probes or changes anything. Eligible means a regular, non-hidden file
with a supported video extension (`.mp4`, `.m4v`, `.webm`, `.mkv`, `.mov`) at
recursion depth 12 or less. Symbolic links and excluded recovery folders are
skipped and not counted. The scan budget caps how many eligible files one scan
may discover in one library.

## Configuration

`LANTERN_SCAN_MAX_FILES` is a trusted operator setting, read once at startup.

| Value                   | Effect                                         |
| ----------------------- | ---------------------------------------------- |
| unset or blank          | 500 files per library (the historical default) |
| whole number 1 to 50000 | that many files per library                    |
| anything else           | every scan is refused until the value is fixed |

"Anything else" includes `0`, negative numbers, fractions (`1.5`), exponents
(`1e4`), hex, leading `+` or zeros, `NaN`, `Infinity` and values above 50000.
An invalid value is never silently replaced by the default, and there is no
unlimited mode. Restart Lantern after changing it.

The budget is never an HTTP or request field. `POST /api/library/scan` accepts
only `{ library? }`. Direct `Store` construction can pass
`libraryScanMaxFiles` (a number or the raw environment string), and the same
resolver validates it (`src/server/library-scan-budget.ts`).

## Behaviour

- **Over the budget.** Discovery stops at the first file over the budget, and
  the library is refused with status 400 and state `failed`. The message names
  the library and the budget, never a folder. Presence, file and title
  identities, probes, reviewed bindings and viewing history are unchanged. No
  file in that library is marked missing or added. In a whole scan, other
  libraries still scan and commit independently.
- **Exactly at the budget.** The scan proceeds normally.
- **Invalid setting.** Every scan, of one library or of all, is refused with
  status 409 before any walk, media claim or write. Scan status is not updated.
- **Shutdown or lost job ownership.** These are checked before every directory
  read, so a large walk stops promptly. The library is recorded as
  `interrupted`, and nothing else changes.

The rest of the scan is unchanged. That covers per-library atomic commits,
offline and empty-mount protection, physical-source checks, combined and
episode-part sources, and reviewed bindings and aliases.

## Choosing a value

Count the eligible files in the largest library and allow headroom for growth.
For example, a series library with about 11,700 files could use
`LANTERN_SCAN_MAX_FILES=20000`. The budget applies to every library.

## Limits

- A larger budget makes scans longer. Every scan still walks and `stat`s every
  file. A first scan runs ffprobe once per new file; rescans reuse unchanged
  probes. Per-file classification also compares against the title catalogue.
  Large scans have not been benchmarked, so no performance claims are made.
  Allow for long scans in client and job timeouts.
- The budget counts discovered candidates, before kind-based skipping (for
  example films in a series library) or lifecycle-retained files are set aside.
- There is no paging or partial import. A library over its budget imports
  nothing until the budget is raised.
