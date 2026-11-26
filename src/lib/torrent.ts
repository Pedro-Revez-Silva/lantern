export type TorrentIdentitySummary = {
  version: 'v1' | 'v2' | 'hybrid' | 'v1-or-hybrid' | 'v2-or-hybrid'
  v1: string | null
  v2: string | null
  downloaderId: string | null
  confirmed: boolean
}
