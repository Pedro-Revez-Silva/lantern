import type { ServerCapabilities } from './server-capabilities'

export type ServerOverview = {
  checkedAt: number
  database: { healthy: boolean; bytes: number; freePages: number }
  jobs: { state: string; count: number }[]
  backgroundWarnings?: string[]
  recordings: { state: string; count: number }[]
  overdueJobs: number
  expiredRecordingLeases: number
  lastJobUpdate: number | null
  lastLibraryScan: string | null
  archive: { configured: boolean; available: boolean; freeBytes: number | null }
  sources: { library: boolean; metadata: boolean; acquisition: boolean; television: boolean }
  capabilities?: ServerCapabilities
}
