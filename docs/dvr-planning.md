# DVR conflicts and priorities

The web recordings page and Samsung client show a recording schedule with
advance tuner-conflict estimates. Every manual or guide recording has a
priority from 0 to 100 (default 50). Viewers may set priority when scheduling;
the owner, household manager or server administrator may change it while the
recording is still scheduled. Restricted recordings cannot be edited.

Recurring rules have their own priority, used by newly created schedules.
Changing a rule's priority preserves recordings it already scheduled, including
any individually adjusted priorities. Web and Samsung rule dialogs explain this
before saving. See [Samsung recurring-recording controls](tizen-rules.md).

`GET recordings/plan` returns only recordings the current profile may manage.
Other households' captures still consume tuner capacity in the calculation,
without exposing their recording IDs, titles, profiles or source settings.
Content limits mask titles and disable editing. The response contains no paths
or provider addresses.

The estimate uses the saved capture windows, including guide padding, and the
configured shared tuner limit. Recordings of the same channel and source
binding share a tuner. At each start or end boundary, due recordings compete
by descending priority, then earlier start, creation time and ID. Captures
already running keep their tuner, even if a higher-priority recording becomes
due later or the configured tuner limit decreases. A queued recording may start
after another finishes, but the missed beginning cannot be recovered.

The capture worker uses the same priority order among due, retry-eligible
schedules. Priority does not reserve a future tuner or interrupt a recording
or live viewer. Busy tuners retain the existing retry behaviour. A forecast is
optimistic: live viewers, source changes or failures, permissions, retry delays
and scheduler latency can change the outcome. It never promises a successful
recording. More than 2,000 global upcoming captures disables the estimate
visibly, instead of reporting availability from a partial schedule.

When provider tuner groups are configured, the estimate also applies each
group's budget. A plan that cannot be trusted reports `complete: false` with
an optional `reason`: `overflow`, `tuner-groups-invalid` or
`source-unresolved`, for an unloaded or changed source. A missing reason means
overflow. See [Provider tuner groups](tuner-groups.md#dvr-forecasts).

`POST recordings/:id/priority` accepts strict JSON
`{ priority: number, expectedPriority: number }`. It rechecks the active profile
after reading the body, validates ownership and content limits, rejects stale
edits or captures that already started with 409, and writes the priority and
audit event together. A changed priority clears that schedule's retry delay so
the worker can reconsider it promptly. Scheduling accepts an optional `priority`
in the existing endpoint. Old schedules and clients retain priority 50 through
an idempotent SQLite migration. Capture identity, media and viewing history are
preserved.

`tests/dvr-plan.test.ts` covers sharing, delayed/full-window conflicts,
non-preemption, changed source bindings, integrated HTTP validation and access,
stale edits, restart persistence, restricted/foreign metadata, the global bound,
and the real worker's claim order. The native-client test schedules and edits
priority through the production API with simulated AVPlay. Physical-TV and real
provider acceptance remain open.
