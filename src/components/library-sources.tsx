import { AlertTriangle, CheckCircle2, HardDrive, RefreshCw } from 'lucide-react'
import type { LibraryKind, LibrarySource, LibrarySourcesStatus } from '../lib/library-sources'

const kinds: Record<LibraryKind, string> = {
  movies: 'Films',
  series: 'Series',
  mixed: 'Films and series',
}
const states: Record<LibrarySource['state'], string> = {
  'never-scanned': 'Not scanned yet',
  ready: 'Scanned',
  offline: 'Offline at last scan',
  failed: 'Last scan needs review',
  interrupted: 'Last scan was interrupted',
  invalid: 'Configuration needs attention',
  unconfigured: 'No longer configured',
}

/**
 * Read-only list of operator-configured libraries. Folders are configured on the
 * server; this view never shows or accepts filesystem paths.
 */
export function LibrarySources({
  status,
  admin,
  busy,
  onScan,
}: {
  status: LibrarySourcesStatus
  admin: boolean
  busy: boolean
  onScan: (libraryId: string) => void
}) {
  if (!status.libraries.length && !status.configurationError) return null
  return (
    <>
      {status.configurationError && (
        <div className="setting-row">
          <div>
            <h3>Library configuration needs attention</h3>
            <p>{status.configurationError}</p>
          </div>
          <span className="setting-badge neutral">
            <AlertTriangle size={14} />
            Not scanned
          </span>
        </div>
      )}
      {status.libraries.map((library) => (
        <div className="setting-row" key={library.id}>
          <div>
            <h3>
              <HardDrive size={15} aria-hidden="true" /> {library.name}
            </h3>
            <p>
              {kinds[library.kind]} · {library.files} files · {library.titles} titles ·{' '}
              {states[library.state]}
              {library.lastScan ? ` ${new Date(library.lastScan).toLocaleString()}` : ''}
            </p>
            <p>
              {library.probed} read by the media prober
              {library.unprobed ? ` · ${library.unprobed} unreadable by the prober` : ''}
              {library.skipped ? ` · ${library.skipped} skipped` : ''}
            </p>
            {library.message && <p>{library.message}</p>}
          </div>
          {admin && library.state !== 'unconfigured' ? (
            <button
              className="button secondary compact"
              disabled={busy || !library.available}
              onClick={() => onScan(library.id)}
            >
              <RefreshCw size={15} className={busy ? 'spin' : ''} />
              {library.available ? 'Scan' : 'Unavailable'}
            </button>
          ) : (
            <span className={`setting-badge${library.available ? '' : ' neutral'}`}>
              {library.available ? <CheckCircle2 size={14} /> : <AlertTriangle size={14} />}
              {library.available ? 'Available' : 'Unavailable'}
            </span>
          )}
        </div>
      ))}
      {status.unassignedFiles > 0 && (
        <p className="settings-note">
          {status.unassignedFiles} files were catalogued before library membership existed. They are
          assigned on the next scan.
        </p>
      )}
    </>
  )
}
