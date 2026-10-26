import type { StoreOptions } from './store.ts'
export function acquisitionMissing(options: StoreOptions) {
  const required: [string, unknown][] = [
    ['Prowlarr URL', options.prowlarrUrl],
    ['Prowlarr API key', options.prowlarrKey],
    ['qBittorrent URL', options.qbittorrentUrl],
    ['qBittorrent username', options.qbittorrentUsername],
    ['qBittorrent password', options.qbittorrentPassword],
    ['download root', options.downloadRoot],
  ]
  return required.filter(([, value]) => !value).map(([name]) => name)
}
