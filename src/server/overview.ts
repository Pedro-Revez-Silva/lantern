import { statfs } from 'node:fs/promises'
import type { Profile } from '../lib/types.ts'
import type { ServerOverview } from '../lib/operations.ts'
import { nodeServerCapabilities } from '../lib/server-capabilities.ts'
import { Store } from './store.ts'
import { requireManager } from './domain.ts'
import { acquisitionMissing } from './acquisition-config.ts'
import { librariesConfigured } from './library-sources.ts'

export async function serverOverview(store: Store, profile: Profile): Promise<ServerOverview> {
  requireManager(store, profile, true)
  const now = Date.now()
  let archive: ServerOverview['archive'] = {
    configured: !!store.options.recordingsRoot,
    available: false,
    freeBytes: null,
  }
  if (store.options.recordingsRoot) {
    try {
      const space = await statfs(store.options.recordingsRoot)
      archive = { configured: true, available: true, freeBytes: space.bavail * space.bsize }
    } catch {
      /* Report an unavailable root without creating or modifying the archive. */
    }
  }
  requireManager(store, profile, true)
  return {
    checkedAt: now,
    database: {
      healthy: store.one('PRAGMA quick_check(1)')?.quick_check === 'ok',
      bytes:
        (store.one('PRAGMA page_count')?.page_count ?? 0) *
        (store.one('PRAGMA page_size')?.page_size ?? 0),
      freePages: store.one('PRAGMA freelist_count')?.freelist_count ?? 0,
    },
    jobs: store.all(
      'SELECT state,COUNT(*) count FROM background_jobs GROUP BY state ORDER BY state',
    ) as ServerOverview['jobs'],
    recordings: store.all(
      'SELECT state,COUNT(*) count FROM dvr_recordings GROUP BY state ORDER BY state',
    ) as ServerOverview['recordings'],
    overdueJobs: store.one(
      "SELECT COUNT(*) n FROM background_jobs WHERE (state IN ('queued','waiting','retry') AND next_at<?) OR (state='running' AND lease_until<?)",
      now - 300000,
      now,
    )!.n,
    expiredRecordingLeases: store.one(
      "SELECT COUNT(*) n FROM dvr_recordings WHERE state='recording' AND lease_until<?",
      now,
    )!.n,
    lastJobUpdate: store.one('SELECT MAX(updated_at) at FROM background_jobs')?.at ?? null,
    lastLibraryScan: store.one("SELECT value FROM settings WHERE key='last_scan'")?.value ?? null,
    archive,
    sources: {
      library: librariesConfigured(store),
      metadata: !!store.options.metadataToken,
      acquisition: acquisitionMissing(store.options).length === 0,
      television: !!store.options.iptvPlaylist,
    },
    capabilities: nodeServerCapabilities,
  }
}
