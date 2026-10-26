# Background jobs

Native administrators control automatic acquisition, library refresh and IPTV/guide refresh from Manage requests. All are **off by default**. Enabling them records the administrator profile as the durable authority. Browser sign-out does not revoke that server setting; disabling the switch does. A missing or demoted administrator blocks work. A public demo account cannot enable jobs against configured services.

## Acquisition

Approved, active personal interests are combined into a shared native title/season scope. Personal attribution stays intact. Missing approvals or withdrawn interests cannot dispatch a release. The worker rechecks current authority, policy, configuration and lease after network waits. Disabling or changing settings interrupts running requests; an already transmitted external request may have an uncertain outcome and must be reconciled by hash.

Search uses the existing Prowlarr policy adapter. Automated selection requires matching identity/year, configured source/audio/quality rules, no unresolved warnings, a known rendition and reported seed availability. Eligible candidates follow the adapter's quality/seed ordering. Family films still require both PT-PT indexer identity and explicit PT-PT release evidence. No tracker ratio or seeding-time default is invented.

Single-file movies can import automatically only through the same FFprobe quality/audio checks as manual import. The scheduler never invents an administrator's evidence. Generic `por`/`pt` therefore waits for Portugal-variant review. Multi-file film editions and unreviewed series numbering require review. Reviewed sources support episode and season-pack acquisition with explicit native scope, including scene aliases. Failed or missing imported payloads need diagnosis; automatic edition upgrades, rejection-aware replacement, combined/absolute/date mappings and existing-identity correction remain future work. Unknown dispatches are monitored by their existing torrent hash and are not blindly submitted again. Healthy imported payloads do not prevent the next missing season from being acquired; prior payload associations remain recorded. Native metadata can load two missing seasons per pass before source planning. Import batches are bounded to 100 files and recheck current approval, visibility and policy before commit.

Imported media is available to the shared library. Caption search/repair/generation/verification is still a separate pending integration; movie availability does not mean subtitles were verified. No source files/audio tracks are changed, and downloader cancellation, deletion, seeding limits and retention are untouched.

## Durable execution

SQLite stores each unique kind/target job, payload association, signature, state, next check, failure streak and audit events. A transactional claim grants a 120-second lease, renewed every 15 seconds. There is one executing job per worker process. Different SQLite connections cannot claim the same live job, and stale owners cannot write results after recovery. Keep the deployment on one host/SQLite storage; a multi-host queue is not established by these tests.

The worker checks every five seconds and drains due work serially. Request reconciliation walks 200 titles at a time with a rolling cursor rather than dropping titles beyond a fixed page. New approvals, changed policy/scope/catalogue or file availability wake relevant jobs. Normal download status checks recur at 15 seconds, uncertain submissions at 60 seconds, and no-result searches at the configured search interval. Transient failures back off from 30 seconds to one hour. Human-review states wait for relevant changes or Retry now. A successful run resets consecutive-error backoff. Repeated unchanged polling does not append duplicate status events.

The production Node server initializes SQLite and background work before listening, so jobs resume without a browser visit. Development initializes the worker on the first server request. Shutdown aborts work; after a crash, an expired lease recovers the durable intent. The existing hash journal covers the uncertain external-submission boundary.

## Refresh and visibility

Library refresh uses the existing read-only scanner, including its 500-file/depth limits and downloader-root exclusion. A failed/truncated scan cannot silently mark previous files absent. IPTV refresh uses the configured M3U/XMLTV sources, keeps the last successful data after failure and retries; provider credentials remain server-side. These jobs do not add recording, timeshift or stream-sharing support.

Administrators see the latest 100 jobs and ten events per job, due times, review reasons and Retry now. Requesters see only the shared queue status for their own active approved interest, with normal profile age restrictions. Full job pagination, event export/pruning and richer operational metrics remain pending. No background event is treated as viewing or subtitle-verification history.
