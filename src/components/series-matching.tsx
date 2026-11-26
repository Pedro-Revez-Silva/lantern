import { useState, type FormEvent } from 'react'
import { useApp, useData } from '../lib/client'
import type { Title, SeriesMatching, SeriesSource } from '../lib/types'
import { Loading, ErrorState } from './ui'
import { CoordinateAliases } from './source-coordinates'

export function SeriesMatchingPanel({ title }: { title: Title }) {
  const [open, setOpen] = useState(false)
  return (
    <details className="series-matching" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>Episode numbering and source aliases</summary>
      {open && <MatchingControls title={title} />}
    </details>
  )
}
function MatchingControls({ title }: { title: Title }) {
  const app = useApp(),
    data = useData<SeriesMatching>('series-matching', `series/${title.id}/matching`)
  const [selected, setSelected] = useState(''),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  if (data.isPending) return <Loading />
  if (data.error) return <ErrorState error={data.error} retry={() => data.refetch()} />
  const source = data.data.sources.find((s) => s.id === (selected || data.data.sources[0]?.id))
  const save = async (action: string, body: Record<string, unknown>) => {
    setBusy(true)
    setError('')
    try {
      const next = await app.request<SeriesMatching>(`series/${title.id}/matching/${action}`, {
        method: 'POST',
        body: JSON.stringify(body),
      })
      if (action === 'sources')
        setSelected(
          next.sources.find(
            (s) =>
              s.kind === body.kind &&
              s.indexerId === (body.kind === 'library' ? 0 : Number(body.indexerId)) &&
              s.group === String(body.group || '').toLowerCase(),
          )?.id ?? '',
        )
      await app.refresh()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div>
      <p>
        Choose how a known source numbers this series. A scene episode can point to a different
        Lantern season without changing its title or viewing history. Existing file mappings are
        preserved.
      </p>
      <label>
        Numbering source
        <select
          value={selected || data.data.sources[0]?.id || 'new'}
          onChange={(e) => setSelected(e.target.value)}
        >
          <option value="new">Add a source</option>
          {data.data.sources.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name} · {s.kind === 'library' ? 'library' : `indexer ${s.indexerId}`}
              {s.group ? ` · ${s.group}` : ''}
            </option>
          ))}
        </select>
      </label>
      <SourceEditor
        key={source?.id || 'new'}
        source={source}
        busy={busy}
        save={(body) => save('sources', body)}
      />
      {source && (
        <>
          <div className="matching-forms">
            <form
              onSubmit={(e) => {
                e.preventDefault()
                const f = new FormData(e.currentTarget)
                save('aliases', {
                  sourceId: source.id,
                  season: Number(f.get('season')),
                  number: Number(f.get('number')),
                  episodeId: String(f.get('episodeId') || '') || null,
                  evidence: String(f.get('evidence')),
                })
              }}
            >
              <h4>Map a source episode</h4>
              <label>
                Source season
                <input name="season" type="number" min={0} max={1000} defaultValue={1} required />
              </label>
              <label>
                Source episode
                <input name="number" type="number" min={0} max={9999} defaultValue={1} required />
              </label>
              <label>
                Lantern episode
                <select name="episodeId" defaultValue="">
                  <option value="">Block this source coordinate</option>
                  {title.episodes.map((ep) => (
                    <option key={ep.id} value={ep.id}>
                      S{ep.season} E{ep.number} · {ep.name}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Mapping evidence
                <textarea
                  name="evidence"
                  rows={2}
                  minLength={5}
                  maxLength={2000}
                  required
                  placeholder="Explain which episode this source contains."
                />
              </label>
              <button className="button secondary compact" disabled={busy}>
                Save episode mapping
              </button>
            </form>
            <form
              onSubmit={(e) => {
                e.preventDefault()
                const f = new FormData(e.currentTarget)
                save('seasons', {
                  sourceId: source.id,
                  season: Number(f.get('season')),
                  episodeCount: Number(f.get('count')),
                  evidence: String(f.get('evidence')),
                })
              }}
            >
              <h4>Season-pack coverage</h4>
              <p>
                Native numbering uses complete season metadata. Alias-based packs also need a
                reviewed source count and a mapping for every episode.
              </p>
              <label>
                Season for pack coverage
                <input name="season" type="number" min={0} max={1000} defaultValue={1} required />
              </label>
              <label>
                Episodes in source season
                <input name="count" type="number" min={1} max={500} required />
              </label>
              <label>
                Coverage evidence
                <textarea name="evidence" rows={2} minLength={5} maxLength={2000} required />
              </label>
              <button className="button secondary compact" disabled={busy}>
                Save season coverage
              </button>
            </form>
          </div>
          {source.aliases.length > 0 && (
            <div className="matching-table">
              <table>
                <caption>Reviewed episode aliases</caption>
                <thead>
                  <tr>
                    <th>Source</th>
                    <th>Lantern</th>
                    <th>Evidence</th>
                  </tr>
                </thead>
                <tbody>
                  {source.aliases.map((a) => {
                    const ep = title.episodes.find((e) => e.id === a.episodeId)
                    return (
                      <tr key={`${a.season}:${a.number}`}>
                        <td>
                          S{a.season} E{a.number}
                        </td>
                        <td>
                          {ep
                            ? `S${ep.season} E${ep.number} · ${ep.name}`
                            : a.episodeId
                              ? 'Native metadata not loaded'
                              : 'Blocked'}
                        </td>
                        <td>{a.evidence}</td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
          {source.seasons.map((s) => (
            <p key={s.season}>
              Source season {s.season}: {s.episodeCount} episodes · {s.evidence}
            </p>
          ))}
          <CoordinateAliases
            key={source.id}
            title={title}
            source={source}
            matching={data.data}
            reload={() => data.refetch()}
          />
        </>
      )}
      {error && <p role="alert">{error}</p>}
      {data.data.audit.length > 0 && (
        <details>
          <summary>Numbering change history</summary>
          <ul>
            {data.data.audit.map((a, i) => {
              let note = 'Recorded source review.'
              try {
                note = JSON.parse(a.details).current?.evidence || note
              } catch {}
              return (
                <li key={`${a.createdAt}:${i}`}>
                  {a.createdAt} · {note}
                </li>
              )
            })}
          </ul>
        </details>
      )}
    </div>
  )
}
function SourceEditor({
  source,
  busy,
  save,
}: {
  source?: SeriesSource
  busy: boolean
  save: (body: Record<string, unknown>) => Promise<void>
}) {
  const [kind, setKind] = useState(source?.kind || 'prowlarr')
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const f = new FormData(e.currentTarget)
    save({
      kind,
      indexerId: kind === 'library' ? 0 : Number(f.get('indexer') ?? source?.indexerId),
      group: String(f.get('group') || ''),
      name: String(f.get('name')),
      mode: String(f.get('mode')),
      evidence: String(f.get('evidence')),
    })
  }
  return (
    <form className="matching-source" onSubmit={submit}>
      <label>
        Source type
        <select
          value={kind}
          disabled={!!source}
          onChange={(e) => setKind(e.target.value as typeof kind)}
        >
          <option value="prowlarr">Prowlarr releases</option>
          <option value="library">Local library filenames</option>
        </select>
      </label>
      {kind === 'prowlarr' && (
        <label>
          Prowlarr indexer ID
          <input
            name="indexer"
            type="number"
            min={1}
            max={2147483647}
            defaultValue={source?.indexerId || undefined}
            disabled={!!source}
            required
          />
        </label>
      )}
      <label>
        Release group (optional)
        <input
          name="group"
          defaultValue={source?.group || ''}
          readOnly={!!source}
          maxLength={40}
          placeholder="Releases ending in -GROUP"
        />
      </label>
      <label>
        Source name
        <input name="name" defaultValue={source?.name || ''} maxLength={80} required />
      </label>
      <label>
        Numbering rule
        <select name="mode" defaultValue={source?.mode || 'review'}>
          <option value="review">Review before matching</option>
          <option value="native">Matches Lantern numbering, with explicit exceptions</option>
          <option value="aliases">Use reviewed aliases only</option>
        </select>
      </label>
      <label>
        Source evidence
        <textarea
          name="evidence"
          defaultValue={source?.evidence || ''}
          rows={2}
          minLength={5}
          maxLength={2000}
          required
          placeholder="Record how this source numbers the series."
        />
      </label>
      <button className="button secondary compact" disabled={busy}>
        {busy ? 'Saving…' : 'Save numbering source'}
      </button>
    </form>
  )
}
