import { createHash } from 'node:crypto'
import type { StoreOptions } from './store.ts'

export type DownloaderKind = 'qbittorrent' | 'transmission' | 'deluge'
/**
 * Downloader selection. Runtime configuration only; the parent adds these keys to
 * `StoreOptions`. `downloader` is an explicit operator choice: unset keeps the
 * existing qBittorrent default, `transmission` selects Transmission and `deluge`
 * selects Deluge. Lantern never falls back from one backend to another.
 */
export type DownloaderOptions = {
  downloader?: string
  /** Full RPC endpoint, e.g. http://host:9091/transmission/rpc. No credentials in the URL. */
  transmissionUrl?: string
  /** Optional HTTP Basic credentials; both or neither. Sent only as a runtime header. */
  transmissionUsername?: string
  transmissionPassword?: string
  /** Deluge Web UI JSON-RPC endpoint, e.g. https://deluge.internal:8112/json. No credentials in the URL. */
  delugeUrl?: string
  /** Deluge Web UI password. Sent only in the runtime login request body. */
  delugePassword?: string
  /** Connection Manager host ID (32 hex) of the daemon the Web UI must already be connected to. */
  delugeHostId?: string
}
export type AcquisitionOptions = StoreOptions & DownloaderOptions
export const DOWNLOADER_LABELS: Record<DownloaderKind, string> = {
  qbittorrent: 'qBittorrent',
  transmission: 'Transmission',
  deluge: 'Deluge',
}
/** The operator-selected downloader, or null for an unsupported selection. */
export function selectedDownloader(options: AcquisitionOptions): DownloaderKind | null {
  const value = options.downloader?.trim().toLowerCase()
  if (!value || value === 'qbittorrent') return 'qbittorrent'
  if (value === 'transmission') return 'transmission'
  if (value === 'deluge') return 'deluge'
  return null
}
export function acquisitionMissing(options: AcquisitionOptions) {
  const kind = selectedDownloader(options)
  const required: [string, unknown][] = [
    ['Prowlarr URL', options.prowlarrUrl],
    ['Prowlarr API key', options.prowlarrKey],
  ]
  if (kind === 'qbittorrent')
    required.push(
      ['qBittorrent URL', options.qbittorrentUrl],
      ['qBittorrent username', options.qbittorrentUsername],
      ['qBittorrent password', options.qbittorrentPassword],
    )
  else if (kind === 'transmission') {
    required.push(['Transmission RPC URL', options.transmissionUrl])
    // RPC authentication is optional in Transmission, but half a credential pair is a mistake.
    if (!!options.transmissionUsername !== !!options.transmissionPassword)
      required.push(
        options.transmissionUsername
          ? ['Transmission password', '']
          : ['Transmission username', ''],
      )
  } else if (kind === 'deluge')
    required.push(
      ['Deluge Web UI URL', options.delugeUrl],
      ['Deluge Web UI password', options.delugePassword],
      ['Deluge daemon host ID', options.delugeHostId],
    )
  else required.push(['a supported downloader (deluge, qbittorrent or transmission)', ''])
  required.push(['download root', options.downloadRoot])
  return required.filter(([, value]) => !value).map(([name]) => name)
}
/** Opaque per-endpoint digest persisted with jobs; the address itself is never stored or returned. */
export const endpointDigest = (kind: DownloaderKind, href: string) =>
  createHash('sha256').update(`lantern-downloader\n${kind}\n${href}`).digest('hex').slice(0, 32)
