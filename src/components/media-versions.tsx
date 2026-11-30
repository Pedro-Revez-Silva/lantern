import { useState, type FormEvent } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Film, History, Play, RotateCcw } from 'lucide-react'
import { useApp, useData } from '../lib/client'
import {
  EDITION_NAMES,
  MEDIA_EDITIONS,
  VERSION_TIMING_NOTICE,
  versionClock,
  versionKeyOf,
  versionResumePoint,
  versionSummary,
  versionSwitchPrompt,
  type MediaEdition,
  type MediaVersion,
  type MediaVersionAdmin,
  type MediaVersionAdminFile,
  type MediaVersionList,
} from '../lib/media-versions'
import { ErrorState, Loading, Modal } from './ui'
import { segmentRangeLabel } from '../lib/combined-episodes'
import { MediaKeepControl, transientProtectionError } from './media-keep'
import { EpisodePartsManager } from './episode-parts'
import { partsLabel } from '../lib/episode-parts'

/**
 * Explicit confirmation before playback changes file. Different editions do
 * not share a timeline, so the only choices are the target's own saved
 * position, its beginning, or staying on the current version.
 */
export function VersionSwitchDialog({
  from,
  to,
  position,
  local,
  onCancel,
  onConfirm,
}: {
  from: MediaVersion
  to: MediaVersion
  position: number
  local?: { position: number; duration: number; completed: boolean }
  onCancel: () => void
  onConfirm: (start: number) => void
}) {
  const resumeAt = versionResumePoint(to, local),
    copy = versionSwitchPrompt(from, to, position, resumeAt)
  return (
    <Modal title={copy.heading} onClose={onCancel}>
      <p>{copy.body}</p>
      <p className="field-hint">{versionSummary(to)}</p>
      {to.note && <p className="field-hint">{to.note}</p>}
      <div className="modal-actions">
        {copy.resume && (
          <button className="button primary" onClick={() => onConfirm(resumeAt)}>
            <Play size={17} />
            {copy.resume}
          </button>
        )}
        <button
          className={`button ${copy.resume ? 'secondary' : 'primary'}`}
          onClick={() => onConfirm(0)}
        >
          <RotateCcw size={17} />
          {copy.restart}
        </button>
        <button className="button secondary" onClick={onCancel}>
          {copy.cancel}
        </button>
      </div>
    </Modal>
  )
}

const origins: Record<MediaVersion['origin'], string> = {
  library: 'Library',
  download: 'Downloaded',
  demo: 'Preview sample',
  other: 'Catalogue',
}
const bytes = (value: number | null) =>
  value == null
    ? null
    : value >= 1e9
      ? `${(value / 1e9).toFixed(1)} GB`
      : `${Math.max(1, Math.round(value / 1e6))} MB`

/**
 * Read-only versions of one movie or episode, for a title page. Shows source
 * facts only (no paths); version choice happens in the player.
 */
export function MediaVersionsPanel({
  titleId,
  episodeId,
}: {
  titleId: string
  episodeId?: string | null
}) {
  const list = useData<MediaVersionList>(
    'media-versions',
    `media-versions/${encodeURIComponent(titleId)}${episodeId ? `?episode=${encodeURIComponent(episodeId)}` : ''}`,
  )
  if (list.isPending || list.error || !list.data || list.data.versions.length < 2) return null
  return (
    <section className="settings-section" aria-label="Available versions">
      <div className="page-heading">
        <h2>Versions</h2>
        <p>{VERSION_TIMING_NOTICE} Choose a version from the player.</p>
      </div>
      {list.data.versions.map((version) => (
        <div className="setting-row" key={versionKeyOf(version)}>
          <div>
            <h3>
              <Film size={15} aria-hidden="true" /> {version.displayName}
            </h3>
            <p>
              {[
                version.resolution,
                version.duration > 0 ? versionClock(version.duration) : null,
                version.container,
                bytes(version.sizeBytes),
                version.containerSizeBytes != null
                  ? `whole combined file ${bytes(version.containerSizeBytes)}`
                  : null,
                version.libraryName ?? origins[version.origin],
              ]
                .filter(Boolean)
                .join(' · ')}
            </p>
            {version.range ? (
              <p>{segmentRangeLabel(version.range.start, version.range.end)}</p>
            ) : null}
            <p>
              {version.sourceKind === 'segment'
                ? 'Captions are clipped to this episode while it plays'
                : version.sourceKind === 'parts'
                  ? `${partsLabel(version.parts?.count ?? 0)} · captions follow each part while it plays`
                  : version.subtitles.length
                    ? `Subtitles: ${version.subtitles.map((s) => s.label).join(' · ')}`
                    : 'No sidecar subtitles'}
              {version.reviewed ? '' : ' · Not reviewed by the household owner'}
            </p>
            {version.note && <p>{version.note}</p>}
          </div>
          <span className={`setting-badge${version.selected ? '' : ' neutral'}`}>
            {version.selected
              ? version.resume.basis !== 'none' &&
                !version.resume.completed &&
                version.resume.position > 0
                ? `Resume at ${versionClock(version.resume.position)}`
                : 'Plays next'
              : version.isDefault
                ? 'Default'
                : 'Available'}
          </span>
        </div>
      ))}
    </section>
  )
}

function LabelForm({
  titleId,
  file,
  onSaved,
}: {
  titleId: string
  file: MediaVersionAdminFile
  onSaved: (data: MediaVersionAdmin) => void
}) {
  const app = useApp(),
    [label, setLabel] = useState(file.label ?? ''),
    [edition, setEdition] = useState<MediaEdition | ''>(file.edition ?? ''),
    [note, setNote] = useState(file.note ?? ''),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  const send = async (clear: boolean) => {
    setBusy(true)
    setError('')
    try {
      const data = await app.request<MediaVersionAdmin>(
        `media-versions/${encodeURIComponent(titleId)}/labels/${encodeURIComponent(file.fileId)}`,
        {
          method: 'POST',
          body: JSON.stringify(
            clear
              ? { label: null, edition: null, note: null, expectedRevision: file.revision }
              : {
                  label: label.trim() || null,
                  edition: edition || null,
                  note: note.trim() || null,
                  expectedRevision: file.revision,
                },
          ),
        },
      )
      onSaved(data)
      app.notify(clear ? 'Version label cleared.' : 'Version label saved.')
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  const submit = (event: FormEvent) => {
    event.preventDefault()
    void send(false)
  }
  return (
    <form className="access-form" onSubmit={submit}>
      <label>
        Name shown to viewers
        <input
          maxLength={60}
          value={label}
          placeholder={`Version ${file.ordinal ?? ''}`.trim()}
          onChange={(e) => setLabel(e.target.value)}
        />
      </label>
      <label>
        Edition
        <select value={edition} onChange={(e) => setEdition(e.target.value as MediaEdition | '')}>
          <option value="">Not specified</option>
          {MEDIA_EDITIONS.map((value) => (
            <option key={value} value={value}>
              {EDITION_NAMES[value]}
            </option>
          ))}
        </select>
      </label>
      <label>
        Note for viewers
        <input maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} />
      </label>
      <p className="field-hint">
        Review the file before naming it. Lantern does not guess editions from filenames.
      </p>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <div className="title-actions">
        <button className="button primary" disabled={busy || (!label.trim() && !edition)}>
          {busy ? 'Saving…' : 'Save label'}
        </button>
        {file.revision > 0 && (file.label || file.edition) && (
          <button
            type="button"
            className="button secondary"
            disabled={busy}
            onClick={() => void send(true)}
          >
            Clear label
          </button>
        )}
      </div>
    </form>
  )
}

/**
 * Server-administrator editor for per-file version labels of one title. Lists
 * unavailable files too (read-only) so label history stays visible.
 */
export function MediaVersionLabels({
  titleId,
  sample = false,
}: {
  titleId: string
  sample?: boolean
}) {
  const canProtect = useApp().data?.capabilities?.mediaProtection !== false && !sample
  const client = useQueryClient(),
    admin = useData<MediaVersionAdmin>(
      'media-versions-admin',
      `media-versions/${encodeURIComponent(titleId)}/manage`,
    ),
    [editing, setEditing] = useState<string | null>(null),
    [protecting, setProtecting] = useState<string | null>(null),
    [protectionHeld, setProtectionHeld] = useState(false),
    [joining, setJoining] = useState<string | null>(null)
  if (admin.isPending) return <Loading message="Loading versions…" />
  if (admin.error && (!admin.data || !transientProtectionError(admin.error)))
    return <ErrorState error={admin.error} />
  if (!admin.data) return <Loading message="Loading versions…" />
  const data = admin.data
  const saved = () => {
    client.invalidateQueries({ queryKey: ['media-versions-admin'] })
    client.invalidateQueries({ queryKey: ['media-versions'] })
    setEditing(null)
  }
  return (
    <section className="settings-section" aria-label="Version labels">
      {admin.error ? (
        <p role="alert">Versions could not be refreshed. {admin.error.message}</p>
      ) : null}
      <div className="page-heading">
        <h2>Version labels · {data.titleName}</h2>
        <p>
          Name alternate files after reviewing them. Viewers see only the name, edition and source
          facts, never file locations.
        </p>
      </div>
      {data.items.map((item) => (
        <div key={item.episodeId ?? 'movie'}>
          {data.kind === 'series' && (
            <h3>
              S{item.season} · E{item.number} — {item.name}
            </h3>
          )}
          {data.kind === 'series' && item.episodeId && !sample && item.files.length >= 2 ? (
            <>
              <button
                type="button"
                className="button secondary compact"
                aria-expanded={joining === item.episodeId}
                onClick={() => setJoining(joining === item.episodeId ? null : item.episodeId)}
              >
                {joining === item.episodeId
                  ? 'Close joined episode'
                  : 'Join files into one episode'}
              </button>
              {joining === item.episodeId ? (
                <EpisodePartsManager titleId={titleId} episodeId={item.episodeId} />
              ) : null}
            </>
          ) : null}
          {item.files.map((file) => (
            <div className="setting-row" key={file.fileId}>
              <div>
                <h3>
                  <Film size={15} aria-hidden="true" />{' '}
                  {file.label ||
                    (file.edition ? EDITION_NAMES[file.edition] : null) ||
                    (file.ordinal
                      ? `Version ${file.ordinal}`
                      : file.parts
                        ? `Part ${file.parts.ordinal}`
                        : 'Unavailable file')}
                  {file.isDefault ? ' · default' : ''}
                </h3>
                {file.parts ? (
                  <p>
                    Part {file.parts.ordinal} of {file.parts.count} · {partsLabel(file.parts.count)}
                    . It plays only with the other parts.
                  </p>
                ) : null}
                <p>
                  {[
                    file.resolution,
                    file.duration > 0 ? versionClock(file.duration) : null,
                    file.container,
                    bytes(file.sizeBytes),
                    file.libraryName ?? origins[file.origin],
                    file.available ? `${file.subtitles} sidecar subtitles` : 'Not available',
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </p>
                <p>
                  {file.revision && file.labelledAt
                    ? `Reviewed by ${file.labelledBy ?? 'a former profile'} · ${new Date(file.labelledAt).toLocaleString()}`
                    : 'Not reviewed'}
                </p>
                {file.history.length > 0 && (
                  <details>
                    <summary>
                      <History size={14} aria-hidden="true" /> Label history
                    </summary>
                    <ul>
                      {file.history.map((event, index) => (
                        <li key={index}>
                          {new Date(event.at).toLocaleString()} ·{' '}
                          {event.actorName ?? 'Former profile'} ·{' '}
                          {event.action === 'clear' ? 'cleared' : 'set'}{' '}
                          {event.before.label ?? event.before.edition ?? 'unlabelled'} →{' '}
                          {event.after.label ?? event.after.edition ?? 'unlabelled'}
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
                {editing === file.fileId && (
                  <LabelForm titleId={titleId} file={file} onSaved={saved} />
                )}
                {canProtect && protecting === file.fileId && (
                  <MediaKeepControl
                    scope={{ kind: 'file', id: file.fileId }}
                    label={`Permanent protection · ${file.label || (file.ordinal ? `Version ${file.ordinal}` : 'unavailable file')}`}
                    onHold={setProtectionHeld}
                  />
                )}
              </div>
              {file.available && (
                <button
                  className="button secondary compact"
                  onClick={() => setEditing(editing === file.fileId ? null : file.fileId)}
                >
                  {editing === file.fileId ? 'Close' : 'Review label'}
                </button>
              )}
              {canProtect && (
                <button
                  type="button"
                  className="button secondary compact"
                  aria-expanded={protecting === file.fileId}
                  // A pending keep, review or unconfirmed outcome stays on screen.
                  disabled={protectionHeld}
                  onClick={() => setProtecting(protecting === file.fileId ? null : file.fileId)}
                >
                  Permanent protection
                </button>
              )}
            </div>
          ))}
        </div>
      ))}
    </section>
  )
}
