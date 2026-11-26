import type { DownloaderStatus, JobDownloader } from '../lib/downloader'

/** Configured downloader for the acquisition panel. Shows a label only, never an address. */
export function DownloaderSummary({ status }: { status?: DownloaderStatus }) {
  if (!status) return null
  if (!status.backend)
    return (
      <p className="discovery-setup" role="status">
        The configured downloader is not supported. Select deluge, qbittorrent or transmission on
        the server.
      </p>
    )
  return (
    <p className="field-hint">
      Downloader: {status.label}
      {status.ready ? '' : ' · its server configuration needs attention'}
    </p>
  )
}

/** Which downloader tracks a job, and an actionable notice when it is frozen. */
export function JobDownloaderNotice({ downloader }: { downloader?: JobDownloader }) {
  if (!downloader) return null
  if (downloader.binding === 'changed')
    return (
      <p className="field-hint" role="status">
        Tracked by {downloader.label} under a different downloader configuration. Lantern will not
        refresh, import or resubmit it until that configuration is restored.
      </p>
    )
  if (downloader.binding === 'unconfigured')
    return (
      <p className="field-hint" role="status">
        Tracked by {downloader.label}. Complete the downloader configuration to refresh it.
      </p>
    )
  return (
    <p className="field-hint">
      Tracked by {downloader.label}
      {downloader.legacy ? ' (recorded before downloader selection)' : ''}
    </p>
  )
}
