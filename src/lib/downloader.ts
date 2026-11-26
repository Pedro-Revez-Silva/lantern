/** Safe downloader identification for clients: no addresses, credentials or tokens. */
export type DownloaderBackend = 'qbittorrent' | 'transmission' | 'deluge'
export type DownloaderStatus = {
  /** Operator selection; null when the configured value is unsupported. */
  backend: DownloaderBackend | null
  label: string
  /** The selected backend has a usable endpoint configuration. */
  ready: boolean
}
export type JobDownloader = {
  backend: DownloaderBackend
  label: string
  /**
   * `current`: the job belongs to the configured backend and endpoint.
   * `changed`: it was dispatched to another backend or endpoint and is frozen.
   * `unconfigured`: the downloader configuration is incomplete.
   */
  binding: 'current' | 'changed' | 'unconfigured'
  /** Recorded before downloader selection existed (always qBittorrent). */
  legacy: boolean
}
