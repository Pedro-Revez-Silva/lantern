import { useEffect, useState, type ChangeEvent, type FormEvent } from 'react'
import { History } from 'lucide-react'
import { ApiError, useApp, useData } from '../lib/client'
import type { Title } from '../lib/types'
import {
  HISTORY_IMPORT_MAX_BYTES,
  HISTORY_IMPORT_MAX_ITEMS,
  HISTORY_SNAPSHOT_FORMAT,
  type HistoryImportEntry,
  type HistoryImportOverview,
  type HistoryImportPreview,
  type HistoryImportResult,
  type HistoryImportStatus,
} from '../lib/history-import'
import { requestDate } from '../lib/requests'
import { ErrorState, Loading, Modal, timeLabel } from './ui'

const statusLabels: Record<HistoryImportStatus, string> = {
  ready: 'Ready',
  already: 'Already in Lantern',
  conflict: 'Kept Lantern state',
  review: 'Needs review',
  unmatched: 'Not matched',
  ambiguous: 'Ambiguous',
  invalid: 'Invalid',
  skipped: 'Skipped',
}
const order: HistoryImportStatus[] = [
  'ready',
  'review',
  'conflict',
  'already',
  'unmatched',
  'ambiguous',
  'invalid',
  'skipped',
]
const at = (ms: number) => requestDate(new Date(ms).toISOString(), true)

/** Reads one normalized snapshot, or one or more Jellyfin `/Users/{id}/Items` pages, into one upload. */
async function readExport(files: FileList) {
  let bytes = 0
  for (const file of Array.from(files)) bytes += file.size
  if (bytes > HISTORY_IMPORT_MAX_BYTES)
    throw new Error('These files are larger than 4 MiB. Export fewer items per page.')
  const parsed: unknown[] = []
  for (const file of Array.from(files)) {
    try {
      parsed.push(JSON.parse(await file.text()))
    } catch {
      throw new Error(`${file.name} is not valid JSON.`)
    }
  }
  const objects = parsed.filter(
    (p): p is Record<string, unknown> => !!p && typeof p === 'object' && !Array.isArray(p),
  )
  if (objects.length !== parsed.length) throw new Error('Each file must contain one JSON object.')
  const normalized = objects.filter((p) => p.format === HISTORY_SNAPSHOT_FORMAT)
  if (normalized.length) {
    if (objects.length > 1) throw new Error('Upload a Lantern history snapshot on its own.')
    const source = normalized[0].source as { user?: unknown } | undefined
    return {
      snapshot: normalized[0],
      user: typeof source?.user === 'string' ? source.user : '',
      count: Array.isArray(normalized[0].items) ? normalized[0].items.length : 0,
    }
  }
  if (!objects.every((p) => Array.isArray(p.Items)))
    throw new Error('Choose Jellyfin items exports (with an Items list) or a Lantern snapshot.')
  const Items = objects.flatMap((p) => p.Items as unknown[])
  if (Items.length > HISTORY_IMPORT_MAX_ITEMS)
    throw new Error(`Upload at most ${HISTORY_IMPORT_MAX_ITEMS} items at a time.`)
  const TotalRecordCount = objects.reduce(
    (n, p) =>
      n + (typeof p.TotalRecordCount === 'number' ? p.TotalRecordCount : (p.Items as []).length),
    0,
  )
  return { snapshot: { Items, TotalRecordCount }, user: '', count: Items.length }
}

function EntryRow({
  entry,
  mapping,
  override,
  episodes,
  onMap,
  onOverride,
  onLoadEpisodes,
}: {
  entry: HistoryImportEntry
  mapping: string | null | undefined
  override: boolean
  episodes: Title['episodes'] | undefined
  onMap: (episodeId: string | null) => void
  onOverride: (value: boolean) => void
  onLoadEpisodes: () => void
}) {
  const source = entry.sourceSeriesName
    ? `${entry.sourceSeriesName} · S${entry.sourceSeason ?? '?'} E${entry.sourceEpisode ?? '?'} · ${entry.sourceName}`
    : entry.sourceName || 'Untitled entry'
  const state =
    entry.kind === 'favorite'
      ? 'Favourite'
      : entry.source.completed
        ? `Watched${entry.source.playCount > 1 ? ` · ${entry.source.playCount} plays` : ''}`
        : `Resume at ${timeLabel(entry.source.positionSeconds)}`
  const mappable =
    entry.kind === 'progress' && entry.sourceType === 'episode' && entry.seriesTitleId
  return (
    <tr>
      <td>
        <strong>{source}</strong>
        <br />
        <small className="muted">
          {state}
          {entry.source.lastPlayedAt
            ? ` · last played ${requestDate(entry.source.lastPlayedAt, true)}`
            : ''}
        </small>
      </td>
      <td>
        {entry.target ? (
          <>
            {entry.target.titleName}
            {entry.target.episodeId &&
              ` · S${entry.target.season} E${entry.target.episode} · ${entry.target.episodeName}`}
            {entry.native && (
              <>
                <br />
                <small className="muted">
                  Lantern now:{' '}
                  {entry.native.completed
                    ? 'watched'
                    : `at ${timeLabel(entry.native.positionSeconds)}`}{' '}
                  · {requestDate(entry.native.updatedAt, true)}
                </small>
              </>
            )}
          </>
        ) : (
          <span className="muted">—</span>
        )}
      </td>
      <td>
        <strong>{statusLabels[entry.status]}</strong>
        {entry.mapped && ' · reviewed mapping'}
        <br />
        <small className="muted">{entry.reason}</small>
        {mappable && (entry.status === 'review' || entry.mapped || mapping !== undefined) && (
          <div>
            {episodes ? (
              <select
                aria-label={`Lantern episode for ${source}`}
                value={mapping ?? (mapping === null ? '' : (entry.target?.episodeId ?? ''))}
                onChange={(e) => onMap(e.target.value || null)}
              >
                <option value="">Leave out</option>
                {episodes.map((ep) => (
                  <option key={ep.id} value={ep.id}>
                    S{ep.season} E{ep.number} · {ep.name}
                  </option>
                ))}
              </select>
            ) : (
              <button type="button" className="text-button" onClick={onLoadEpisodes}>
                Choose episode…
              </button>
            )}
          </div>
        )}
        {(entry.overridable || entry.overridden) && (
          <label className="checkbox-label">
            <input
              type="checkbox"
              checked={override}
              onChange={(e) => onOverride(e.target.checked)}
            />
            Replace with the newer source state
          </label>
        )}
      </td>
    </tr>
  )
}

function ImportDialog({ previewId, close }: { previewId: string | null; close: () => void }) {
  const app = useApp()
  const [preview, setPreview] = useState<HistoryImportPreview | null>(null)
  const [result, setResult] = useState<HistoryImportResult | null>(null)
  const [upload, setUpload] = useState<{ snapshot: unknown; count: number } | null>(null)
  const [sourceUser, setSourceUser] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [stale, setStale] = useState(false)
  const [filter, setFilter] = useState<HistoryImportStatus | 'all'>('all')
  const [limit, setLimit] = useState(200)
  const [mappings, setMappings] = useState<Record<string, string | null>>({})
  const [overrides, setOverrides] = useState<Record<string, boolean>>({})
  const [confirm, setConfirm] = useState(false)
  const [episodes, setEpisodes] = useState<Record<string, Title['episodes']>>({})
  const dirty = Object.keys(mappings).length > 0 || Object.keys(overrides).length > 0

  const run = async (work: () => Promise<void>) => {
    setBusy(true)
    setError('')
    try {
      await work()
    } catch (e) {
      const status = e instanceof ApiError ? e.status : 0
      setError((e as Error).message)
      if (status === 409) setStale(true)
      if (status === 410) {
        setPreview(null)
        setUpload(null)
      }
    } finally {
      setBusy(false)
    }
  }
  const accept = (next: HistoryImportPreview) => {
    setPreview(next)
    setMappings({})
    setOverrides({})
    setStale(false)
  }
  useEffect(() => {
    if (previewId)
      void run(async () => accept(await app.request(`history-import/previews/${previewId}`)))
    // Load an existing preview once when the dialog opens.
  }, [previewId])
  const choose = async (event: ChangeEvent<HTMLInputElement>) => {
    setError('')
    setUpload(null)
    if (!event.target.files?.length) return
    try {
      const next = await readExport(event.target.files)
      setUpload({ snapshot: next.snapshot, count: next.count })
      if (next.user) setSourceUser(next.user)
    } catch (e) {
      setError((e as Error).message)
    }
  }
  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (!upload) return
    void run(async () =>
      accept(
        await app.request('history-import/previews', {
          method: 'POST',
          body: JSON.stringify({ sourceUser, snapshot: upload.snapshot }),
        }),
      ),
    )
  }
  const reload = () =>
    preview &&
    void run(async () => accept(await app.request(`history-import/previews/${preview.id}`)))
  const save = () =>
    preview &&
    void run(async () => {
      const current = new Map(preview.entries.map((e) => [e.ref, e]))
      const nextMappings = Object.entries(mappings).map(([ref, episodeId]) => ({ ref, episodeId }))
      const kept = preview.entries
        .filter((e) => e.overridden && overrides[e.ref] !== false)
        .map((e) => e.ref)
      const added = Object.entries(overrides)
        .filter(([ref, on]) => on && current.get(ref)?.overridable)
        .map(([ref]) => ref)
      accept(
        await app.request(`history-import/previews/${preview.id}/decisions`, {
          method: 'POST',
          body: JSON.stringify({
            digest: preview.digest,
            // Keep earlier choices from this preview; changed rows replace them.
            mappings: [
              ...preview.entries
                .filter((e) => e.mapped && !(e.ref in mappings) && e.target?.episodeId)
                .map((e) => ({ ref: e.ref, episodeId: e.target!.episodeId })),
              ...nextMappings,
            ],
            overrides: [...new Set([...kept, ...added])],
          }),
        }),
      )
    })
  const commit = () =>
    preview &&
    void run(async () => {
      setResult(
        await app.request(`history-import/previews/${preview.id}/commit`, {
          method: 'POST',
          body: JSON.stringify({ digest: preview.digest, confirmBinding: confirm }),
        }),
      )
      await app.refresh()
    })
  const discard = () =>
    preview &&
    void run(async () => {
      await app.request(`history-import/previews/${preview.id}/discard`, {
        method: 'POST',
        body: '{}',
      })
      await app.refresh()
      close()
    })
  const loadEpisodes = (titleId: string) =>
    void run(async () => {
      const title = await app.request<Title>(`titles/${titleId}`)
      setEpisodes((all) => ({ ...all, [titleId]: title.episodes }))
    })

  if (result)
    return (
      <Modal title="Viewing history imported" onClose={close}>
        <div className="access-form">
          <p>
            {result.duplicate ? 'This import was already applied. ' : ''}
            {result.applied.progress} progress entries and {result.applied.favorites} favourites
            were imported. {result.kept} entries kept your existing Lantern state.
          </p>
          <p className="field-hint">
            Imported state does not create viewing sessions, and its original last-played time is
            kept separately from the import time.
          </p>
          <button className="button primary" onClick={close}>
            Done
          </button>
        </div>
      </Modal>
    )
  const visibleEntries = (preview?.entries ?? []).filter(
    (e) => filter === 'all' || e.status === filter,
  )
  return (
    <Modal
      title={preview ? 'Review imported viewing history' : 'Import viewing history'}
      wide
      onClose={() => {
        if (!busy) close()
      }}
    >
      {!preview ? (
        previewId && busy ? (
          <Loading message="Loading the preview…" />
        ) : (
          <form className="access-form" onSubmit={submit}>
            <p>
              Upload your own Jellyfin items export (with provider IDs and user data) or a Lantern
              history snapshot. Lantern previews every match before anything changes, and only
              imports into <strong>{app.profile?.name}</strong>.
            </p>
            <p className="field-hint">
              Never upload sign-in responses, API keys or passwords. Up to{' '}
              {HISTORY_IMPORT_MAX_ITEMS} items or 4 MiB per upload; select several pages together
              when series and episodes are exported separately.
            </p>
            <label>
              Export files
              <input type="file" accept="application/json,.json" multiple onChange={choose} />
            </label>
            {upload && <p className="field-hint">{upload.count} source items selected.</p>}
            <label>
              Source user name
              <input
                required
                maxLength={100}
                value={sourceUser}
                onChange={(e) => setSourceUser(e.target.value)}
              />
            </label>
            <p className="field-hint">
              The Jellyfin user these files belong to. Your profile is linked to one source user per
              server.
            </p>
            {error && (
              <p role="alert" className="form-error">
                {error}
              </p>
            )}
            <button className="button primary" disabled={busy || !upload || !sourceUser.trim()}>
              {busy ? 'Checking…' : 'Preview import'}
            </button>
          </form>
        )
      ) : (
        <div className="access-form">
          <p>
            From <strong>{preview.source.label}</strong> · {preview.source.items} source items
            {preview.source.exportedAt
              ? ` · exported ${requestDate(preview.source.exportedAt, true)}`
              : ''}{' '}
            · preview expires {at(preview.expiresAt)}
          </p>
          {preview.source.partial && (
            <p className="field-hint">
              This upload is one page of a larger export. Items on other pages are not changed;
              upload them separately.
            </p>
          )}
          {preview.binding === 'blocked' && (
            <p role="alert" className="form-error">
              This profile already imports from a different user on this source server. Forget that
              link first to import from this user.
            </p>
          )}
          <div className="filter-controls" role="group" aria-label="Filter entries">
            <button
              type="button"
              className={`filter-pill ${filter === 'all' ? 'selected' : ''}`}
              onClick={() => setFilter('all')}
            >
              All · {preview.entries.length}
            </button>
            {order
              .filter((s) => preview.summary[s] > 0)
              .map((s) => (
                <button
                  type="button"
                  key={s}
                  className={`filter-pill ${filter === s ? 'selected' : ''}`}
                  onClick={() => setFilter(s)}
                >
                  {statusLabels[s]} · {preview.summary[s]}
                </button>
              ))}
          </div>
          {preview.summary.ignored > 0 && (
            <p className="field-hint">
              {preview.summary.ignored} source items had no importable state and were ignored.
              Missing history is never treated as unwatched.
            </p>
          )}
          {visibleEntries.length > 0 && (
            <div className="matching-table">
              <table>
                <caption>Import preview</caption>
                <thead>
                  <tr>
                    <th>Source</th>
                    <th>Lantern</th>
                    <th>Result</th>
                  </tr>
                </thead>
                <tbody>
                  {visibleEntries.slice(0, limit).map((entry) => (
                    <EntryRow
                      key={entry.ref}
                      entry={entry}
                      mapping={mappings[entry.ref]}
                      override={overrides[entry.ref] ?? entry.overridden}
                      episodes={entry.seriesTitleId ? episodes[entry.seriesTitleId] : undefined}
                      onMap={(episodeId) => setMappings((m) => ({ ...m, [entry.ref]: episodeId }))}
                      onOverride={(value) => setOverrides((o) => ({ ...o, [entry.ref]: value }))}
                      onLoadEpisodes={() =>
                        entry.seriesTitleId && loadEpisodes(entry.seriesTitleId)
                      }
                    />
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {visibleEntries.length > limit && (
            <button type="button" className="text-button" onClick={() => setLimit((n) => n + 200)}>
              Show more ({visibleEntries.length - limit} remaining)
            </button>
          )}
          {preview.binding === 'new' && (
            <label className="checkbox-label">
              <input
                type="checkbox"
                checked={confirm}
                onChange={(e) => setConfirm(e.target.checked)}
              />
              This is my own history from “{preview.source.label}”. Link it to {app.profile?.name}.
            </label>
          )}
          {error && (
            <p role="alert" className="form-error">
              {error}
            </p>
          )}
          <div className="modal-actions">
            {stale ? (
              <button type="button" className="button primary" disabled={busy} onClick={reload}>
                Refresh preview
              </button>
            ) : dirty ? (
              <button type="button" className="button primary" disabled={busy} onClick={save}>
                {busy ? 'Saving…' : 'Apply review choices'}
              </button>
            ) : (
              <button
                type="button"
                className="button primary"
                disabled={
                  busy ||
                  preview.summary.ready === 0 ||
                  preview.binding === 'blocked' ||
                  (preview.binding === 'new' && !confirm)
                }
                onClick={commit}
              >
                {busy ? 'Importing…' : `Import ${preview.summary.ready} changes`}
              </button>
            )}
            <button type="button" className="button secondary" disabled={busy} onClick={discard}>
              Discard preview
            </button>
          </div>
        </div>
      )}
    </Modal>
  )
}

/** Settings section: own source links, recent imports, imported records and the import dialog. */
export function HistoryImportSection() {
  const app = useApp()
  const overview = useData<HistoryImportOverview>('history-import')
  const [open, setOpen] = useState<{ previewId: string | null } | null>(null)
  const [busy, setBusy] = useState(false)
  const unlink = async (ref: string) => {
    if (!window.confirm('Forget this source link? Imported progress stays in Lantern.')) return
    setBusy(true)
    try {
      await app.request(`history-import/sources/${ref}/unlink`, { method: 'POST', body: '{}' })
      await overview.refetch()
    } catch (e) {
      app.notify((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  const latest = overview.data?.imports[0]
  return (
    <section className="settings-section">
      <div className="settings-section-title">
        <History size={21} />
        <h2>Imported viewing history</h2>
      </div>
      <div className="settings-card">
        <div className="setting-row">
          <div>
            <h3>Import from Jellyfin</h3>
            <p>
              Bring progress, watched state and favourites from your own Jellyfin export into{' '}
              {app.profile?.name}. Lantern state you already have is kept, and nothing changes until
              you confirm the preview.
            </p>
            {latest && (
              <p>
                Last import {at(latest.importedAt)}: {latest.progress} progress entries,{' '}
                {latest.favorites} favourites.
              </p>
            )}
          </div>
          <div className="inbox-actions">
            {overview.data?.pending && (
              <button
                className="button secondary compact"
                onClick={() => setOpen({ previewId: overview.data!.pending!.id })}
              >
                Continue review
              </button>
            )}
            {app.profile?.accountId !== 'demo-household' && (
              <button
                className="button secondary compact"
                onClick={() => setOpen({ previewId: null })}
              >
                Import from Jellyfin…
              </button>
            )}
          </div>
        </div>
        {overview.isPending ? (
          <Loading />
        ) : overview.error ? (
          <ErrorState error={overview.error} />
        ) : (
          <>
            {overview.data.bindings.map((b) => (
              <div className="setting-row" key={b.ref}>
                <div>
                  <h3>Linked source user</h3>
                  <p>
                    “{b.label}” since {at(b.linkedAt)}. Forgetting the link keeps imported state.
                  </p>
                </div>
                <button
                  className="button secondary compact"
                  disabled={busy}
                  onClick={() => unlink(b.ref)}
                >
                  Forget link
                </button>
              </div>
            ))}
            <div className="setting-row">
              <div>
                <h3>Imported entries</h3>
                {!overview.data.records.length ? (
                  <p>Nothing has been imported into this profile.</p>
                ) : (
                  overview.data.records.map((r, i) => (
                    <p key={`${r.kind}-${r.titleId}-${r.episode ?? ''}-${i}`}>
                      <strong>{r.titleName}</strong>
                      {r.episodeName
                        ? ` · S${r.season} E${r.episode} · ${r.episodeName}`
                        : ''} ·{' '}
                      {r.kind === 'favorite'
                        ? 'Imported favourite'
                        : r.completed
                          ? 'Imported as watched'
                          : `Imported position: ${timeLabel(r.positionSeconds ?? 0)}`}
                      {r.sourceLastPlayedAt
                        ? ` · last played ${requestDate(r.sourceLastPlayedAt, true)}`
                        : ''}{' '}
                      · imported {at(r.importedAt)}
                    </p>
                  ))
                )}
              </div>
            </div>
          </>
        )}
      </div>
      {open && (
        <ImportDialog
          previewId={open.previewId}
          close={() => {
            setOpen(null)
            void overview.refetch()
          }}
        />
      )}
    </section>
  )
}
