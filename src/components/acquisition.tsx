import { useState, type FormEvent } from 'react'
import { useApp, useData } from '../lib/client'
import type {
  AcquisitionContext,
  AcquisitionPolicy,
  ReleaseCandidate,
  DownloadJob,
  Title,
} from '../lib/types'
import { COMBINED_DOWNLOAD_PATH, type CompletedDownloadJob } from '../lib/combined-downloads'
import { ErrorState, Loading } from './ui'
import { useNativeAdmin } from './media-keep'
import { SeriesMatchingPanel } from './series-matching'
import { DownloaderSummary, JobDownloaderNotice } from './downloader-status'
import {
  CombinedDownloadSection,
  CombinedDownloadStart,
  useCombinedDownloadLock,
} from './combined-downloads'

const bytes = (n: number) =>
  n >= 1073741824
    ? `${(n / 1073741824).toFixed(1)} GB`
    : n >= 1048576
      ? `${(n / 1048576).toFixed(1)} MB`
      : `${Math.max(1, Math.round(n / 1024))} KB`
export function AcquisitionPanel({ title }: { title: Title }) {
  const features = useApp().data?.capabilities
  const admin = useNativeAdmin()
  if (features?.acquisition !== false) return <NodeAcquisitionPanel title={title} />
  if (features.completedDownloadReview && admin && title.kind === 'series' && !title.sample)
    return <CompletedDownloadPanel title={title} />
  return null
}

function CompletedDownloadPanel({ title }: { title: Title }) {
  const jobs = useData<CompletedDownloadJob[]>(
    'completed-downloads',
    `${COMBINED_DOWNLOAD_PATH}/titles/${encodeURIComponent(title.id)}/jobs`,
  )
  return (
    <>
      {jobs.isPending && <Loading />}
      {jobs.error && <ErrorState error={jobs.error} retry={() => jobs.refetch()} />}
      {!!jobs.data?.length && (
        <section className="acquisition-panel">
          <h2>Completed downloads</h2>
          {jobs.data.map((job) => (
            <article key={job.id} className="download-job">
              <h3>{job.name}</h3>
              {job.files.map((file) => (
                <div key={file.index} className="download-file">
                  <strong>{file.name}</strong>
                  <p>{bytes(file.size)}</p>
                  <CombinedDownloadStart
                    title={title}
                    job={job}
                    file={{ ...file, complete: true, imported: false }}
                  />
                </div>
              ))}
            </article>
          ))}
        </section>
      )}
      <CombinedDownloadSection title={title} />
    </>
  )
}

function NodeAcquisitionPanel({ title }: { title: Title }) {
  const app = useApp(),
    context = useData<AcquisitionContext>('acquisition', `acquisition/${title.id}`, {
      refetchInterval: 15000,
    })
  const [query, setQuery] = useState(
      `${title.metadata?.originalName || title.name} ${title.year || ''}`.trim(),
    ),
    [results, setResults] = useState<ReleaseCandidate[] | null>(null),
    [resultsPolicy, setResultsPolicy] = useState(''),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  if (context.isPending) return <Loading />
  if (context.error) return <ErrorState error={context.error} />
  const data = context.data
  const search = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError('')
    setResults(null)
    try {
      const r = await app.request<{ policy: AcquisitionPolicy; results: ReleaseCandidate[] }>(
        `acquisition/${title.id}/search`,
        { method: 'POST', body: JSON.stringify({ query }) },
      )
      setResults(r.results)
      setResultsPolicy(r.policy.signature)
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className="acquisition-panel">
      <div className="section-heading">
        <div>
          <h2>Acquisition</h2>
          <p>Review a release, track its download and import validated media into Lantern.</p>
        </div>
      </div>
      {!data.configured && (
        <p className="discovery-setup">
          Not connected. Server configuration still needs: {data.missing.join(', ')}.
        </p>
      )}
      <DownloaderSummary status={data.downloader} />
      <ul className="policy-reasons">
        {data.policy.reasons.map((reason) => (
          <li key={reason}>{reason}</li>
        ))}
      </ul>
      {data.configured || app.profile?.accountId !== 'demo-household' ? (
        <PolicyEditor key={data.policy.signature} title={title} policy={data.policy} />
      ) : (
        <p>
          Use a native administrator household to configure acquisition. The public preview remains
          disconnected.
        </p>
      )}
      {!data.approvedInterest && <p>An active approved request is required before dispatch.</p>}
      {title.kind === 'series' && app.profile?.accountId !== 'demo-household' && (
        <SeriesMatchingPanel title={title} />
      )}
      <form className="release-search" onSubmit={search}>
        <label>
          Release search
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            maxLength={200}
            required
          />
        </label>
        <button
          className="button secondary compact"
          disabled={busy || !data.configured || data.policy.audio === 'blocked'}
        >
          {busy ? 'Searching…' : 'Search releases'}
        </button>
      </form>
      {error && <p role="alert">{error}</p>}
      {resultsPolicy === data.policy.signature && results?.length === 0 && (
        <p>No releases were returned for this search.</p>
      )}
      <div className="release-results">
        {(resultsPolicy === data.policy.signature ? results : null)?.map((candidate) => (
          <Candidate key={candidate.id} title={title} candidate={candidate} context={data} />
        ))}
      </div>
      {data.jobs.length > 0 && (
        <div className="download-jobs">
          <h3>Tracked downloads</h3>
          {data.jobs.map((job) => (
            <Job key={job.id} job={job} title={title} policy={data.policy} />
          ))}
        </div>
      )}
      {/* Outside the polled job list: an open review or confirmation survives refreshes. */}
      <CombinedDownloadSection title={title} />
    </section>
  )
}
function PolicyEditor({ title, policy }: { title: Title; policy: AcquisitionPolicy }) {
  const app = useApp(),
    [mode, setMode] = useState(policy.mode),
    [language, setLanguage] = useState(policy.originalLanguage),
    [minimum, setMinimum] = useState(policy.minHeight),
    [maximum, setMaximum] = useState(policy.maxHeight ?? 0),
    [note, setNote] = useState(policy.note),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  return (
    <details className="acquisition-policy">
      <summary>Audio and quality policy</summary>
      <form
        className="policy-fields"
        onSubmit={async (e) => {
          e.preventDefault()
          setBusy(true)
          setError('')
          try {
            await app.request(`acquisition/${title.id}/policy`, {
              method: 'POST',
              body: JSON.stringify({
                audioMode: mode,
                originalLanguage: language.toLowerCase(),
                minHeight: minimum,
                maxHeight: maximum || null,
                note,
              }),
            })
            await app.refresh()
          } catch (err) {
            setError((err as Error).message)
          } finally {
            setBusy(false)
          }
        }}
      >
        <label>
          Audio route
          <select value={mode} onChange={(e) => setMode(e.target.value as typeof mode)}>
            <option value="auto">Classification and established family policy</option>
            <option value="pt-PT">Explicit Portugal Portuguese exception</option>
          </select>
        </label>
        <label>
          Original audio language (ISO code)
          <input
            value={language}
            maxLength={2}
            pattern="[a-zA-Z]{2}|"
            placeholder="en"
            onChange={(e) => setLanguage(e.target.value)}
          />
        </label>
        <label>
          Minimum resolution
          <select value={minimum} onChange={(e) => setMinimum(Number(e.target.value))}>
            {[0, 480, 576, 720, 1080, 2160].map((n) => (
              <option value={n} key={n}>
                {n ? `${n}p` : 'No minimum'}
              </option>
            ))}
          </select>
        </label>
        <label>
          Maximum resolution
          <select value={maximum} onChange={(e) => setMaximum(Number(e.target.value))}>
            {[0, 480, 576, 720, 1080, 2160].map((n) => (
              <option value={n} key={n}>
                {n ? `${n}p` : 'No cap'}
              </option>
            ))}
          </select>
        </label>
        <label>
          Policy note
          <input value={note} maxLength={1000} onChange={(e) => setNote(e.target.value)} />
        </label>
        {error && <p role="alert">{error}</p>}
        <button className="button secondary compact" disabled={busy}>
          {busy ? 'Saving…' : 'Save acquisition policy'}
        </button>
      </form>
    </details>
  )
}
function Candidate({
  title,
  candidate,
  context,
}: {
  title: Title
  candidate: ReleaseCandidate
  context: AcquisitionContext
}) {
  const app = useApp(),
    [evidence, setEvidence] = useState(''),
    [seasons, setSeasons] = useState(context.requestedSeasons?.join(', ') ?? ''),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  const dispatch = async () => {
    setBusy(true)
    setError('')
    try {
      await app.request(`acquisition/${title.id}/dispatch`, {
        method: 'POST',
        body: JSON.stringify({
          candidateId: candidate.id,
          evidence,
          seasons:
            title.kind === 'series' && seasons.trim()
              ? seasons.split(',').map((s) => Number(s.trim()))
              : null,
        }),
      })
      await app.refresh()
      app.notify('Release submitted. Follow its reported download state below.')
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <article className={`release-candidate ${candidate.rejected.length ? 'rejected' : ''}`}>
      <h3>{candidate.name}</h3>
      <p>
        {candidate.indexer} · {bytes(candidate.size)} ·{' '}
        {candidate.seeders == null ? 'Unknown seed count' : `${candidate.seeders} seeders`}
      </p>
      {candidate.indexerId != null && <small>Prowlarr indexer {candidate.indexerId}</small>}
      {candidate.evidence.map((e) => (
        <p className="release-evidence" key={e}>
          {e}
        </p>
      ))}
      {candidate.rejected.length ? (
        <ul>
          {candidate.rejected.map((reason) => (
            <li key={reason}>{reason}</li>
          ))}
        </ul>
      ) : (
        <>
          {candidate.warnings.map((w) => (
            <p key={w}>{w}</p>
          ))}
          {title.kind === 'series' && (
            <label>
              Native season scope (comma separated; blank means all requested)
              <input
                value={seasons}
                onChange={(e) => setSeasons(e.target.value)}
                placeholder="1, 2"
              />
            </label>
          )}
          <label>
            Release/audio/season evidence{candidate.warnings.length ? ' (required)' : ''}
            <textarea
              rows={2}
              maxLength={2000}
              value={evidence}
              onChange={(e) => setEvidence(e.target.value)}
              placeholder="Record the release-page language evidence and any scene/broadcast mapping."
            />
          </label>
          <button
            className="button primary compact"
            disabled={
              busy ||
              !context.approvedInterest ||
              (candidate.warnings.length > 0 && evidence.trim().length < 5)
            }
            onClick={dispatch}
          >
            {busy ? 'Submitting…' : 'Send to downloader'}
          </button>
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </article>
  )
}
function Job({
  job,
  title,
  policy,
}: {
  job: DownloadJob
  title: Title
  policy: AcquisitionPolicy
}) {
  const app = useApp(),
    [review, setReview] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [evidence, setEvidence] = useState('')
  const action = async (path: string, body: object = {}) => {
    setBusy(true)
    setError('')
    try {
      await app.request(`downloads/${job.id}/${path}`, {
        method: 'POST',
        body: JSON.stringify(body),
      })
      await app.refresh()
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <article className="download-job">
      <h3>{job.name}</h3>
      <p>
        {job.state} · {job.progress}% · {job.indexer}
      </p>
      <p>{job.message}</p>
      {job.torrent && (
        <p className="field-hint">
          BitTorrent {job.torrent.version} ·{' '}
          {job.torrent.confirmed
            ? 'Full torrent identity verified'
            : 'Waiting for full torrent identity verification'}
        </p>
      )}
      <JobDownloaderNotice downloader={job.downloader} />
      <button
        className="button secondary compact"
        disabled={busy}
        onClick={() => action('refresh')}
      >
        Refresh download status
      </button>
      {['validating', 'imported'].includes(job.state) && (
        <button className="button secondary compact" onClick={() => setReview(!review)}>
          {review ? 'Hide files' : 'Review downloaded files'}
        </button>
      )}
      {job.policy.signature !== policy.signature && job.state !== 'imported' && (
        <div className="policy-review">
          <p>
            The current policy differs from the one used to select this release. Review it before
            import.
          </p>
          <label>
            Current policy evidence
            <input
              value={evidence}
              onChange={(e) => setEvidence(e.target.value)}
              maxLength={2000}
            />
          </label>
          <button
            className="button secondary compact"
            disabled={busy || evidence.trim().length < 5}
            onClick={() => action('policy', { evidence })}
          >
            Review against current policy
          </button>
        </div>
      )}
      {error && <p role="alert">{error}</p>}
      {review && <DownloadReview job={job} title={title} />}
    </article>
  )
}
function DownloadReview({ job, title }: { job: DownloadJob; title: Title }) {
  const data = useData<DownloadJob>('download-review', `downloads/${job.id}`)
  if (data.isPending) return <Loading />
  if (data.error) return <ErrorState error={data.error} retry={() => data.refetch()} />
  return (
    <div className="download-files">
      {data.data.files?.map((file) => (
        <ImportFile key={file.index} job={job} title={title} file={file} />
      ))}
    </div>
  )
}
function ImportFile({
  job,
  title,
  file,
}: {
  job: DownloadJob
  title: Title
  file: NonNullable<DownloadJob['files']>[number]
}) {
  const app = useApp(),
    [episode, setEpisode] = useState(file.suggestedEpisodeId ?? ''),
    [evidence, setEvidence] = useState(''),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    // A reviewed multi-episode confirmation of this exact file is in flight or unresolved.
    locked = useCombinedDownloadLock(job.id, file.index)
  return (
    <div className="download-file">
      <strong>{file.name}</strong>
      {file.matchingMessage && <p>{file.matchingMessage}</p>}
      <p>
        {bytes(file.size)} ·{' '}
        {file.imported ? 'Imported' : file.complete ? 'Downloaded' : 'Incomplete'}
      </p>
      {!file.imported && (
        <>
          {title.kind === 'series' && (
            <label>
              Map to native episode
              <select value={episode} onChange={(e) => setEpisode(e.target.value)}>
                <option value="">Choose the exact episode</option>
                {title.episodes.map((ep) => (
                  <option key={ep.id} value={ep.id}>
                    S{ep.season} E{ep.number} · {ep.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label>
            Audio verification evidence (if language tags are ambiguous)
            <textarea
              value={evidence}
              onChange={(e) => setEvidence(e.target.value)}
              rows={2}
              maxLength={2000}
              placeholder="For Portuguese audio, verify the Portugal variant; generic Portuguese tags are insufficient."
            />
          </label>
          <button
            className="button primary compact"
            disabled={busy || locked || !file.complete || (title.kind === 'series' && !episode)}
            onClick={async () => {
              setBusy(true)
              setError('')
              try {
                await app.request(`downloads/${job.id}/import`, {
                  method: 'POST',
                  body: JSON.stringify({
                    files: [
                      {
                        index: file.index,
                        ...(episode ? { episodeId: episode } : {}),
                        audioEvidence: evidence,
                      },
                    ],
                  }),
                })
                await app.refresh()
                app.notify('Media imported. Subtitle verification remains pending.')
              } catch (err) {
                setError((err as Error).message)
              } finally {
                setBusy(false)
              }
            }}
          >
            {busy ? 'Inspecting…' : 'Inspect and import file'}
          </button>
          <CombinedDownloadStart title={title} job={job} file={file} />
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </div>
  )
}
