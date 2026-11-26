import { useEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query'
import { useApp } from '../lib/client'
import { VAAPI_FAILURES, type VaapiStatus, type VodEncoderStatus } from '../lib/vod-encoder'

const PATH = 'manage/encoder'
const clock = (at: number) => new Date(at).toLocaleTimeString()
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

/**
 * Administrator view of the movie/episode Auto encoder. States only what this
 * server process has established: a configured device is "available" only
 * after a real test encode succeeded, and nothing here describes what a TV or
 * browser can decode.
 */
export function EncoderStatusPanel() {
  const app = useApp()
  const status = useQuery<VodEncoderStatus>({
    queryKey: ['vod-encoder', app.profile?.id, PATH],
    queryFn: () => app.request<VodEncoderStatus>(PATH),
    enabled: !!app.profile && !app.needsPicker,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    // Follow a running check closely; otherwise refresh slowly. Errors stop polling.
    refetchInterval: (query) =>
      query.state.status === 'error'
        ? false
        : query.state.data?.vaapi?.state === 'checking'
          ? 2000
          : 30000,
  })
  return (
    <section className="settings-section" aria-labelledby="vod-encoder-heading">
      <div className="settings-section-title">
        <h2 id="vod-encoder-heading">Video encoding</h2>
      </div>
      <div className="settings-card">
        <EncoderBody status={status} />
      </div>
    </section>
  )
}

function EncoderBody({ status }: { status: UseQueryResult<VodEncoderStatus, Error> }) {
  if (status.isPending)
    return (
      <div className="setting-row">
        <p role="status">Reading the video encoder setting…</p>
      </div>
    )
  if (status.error)
    return (
      <div className="setting-row">
        <div role="alert">
          <h3>Encoder status unavailable</h3>
          <p>{status.error.message}</p>
        </div>
        <button
          className="button secondary compact"
          disabled={status.isFetching}
          onClick={() => status.refetch()}
        >
          Retry encoder status
        </button>
      </div>
    )
  const data = status.data
  return (
    <>
      {data.configured === 'invalid' ? (
        <div className="setting-row">
          <div role="alert">
            <h3>Encoder setting needs attention</h3>
            <p>{data.error}</p>
            <p>
              Auto playback is refused until it is corrected, rather than guessing a backend.
              Original and Remux are unaffected.
            </p>
          </div>
        </div>
      ) : data.configured === 'software' ? (
        <div className="setting-row">
          <div>
            <h3>Software encoding (default)</h3>
            <p>
              Auto converts movies and episodes on the server processor. Hardware encoding is off;
              an operator can opt in with LANTERN_VOD_ENCODER=vaapi.
            </p>
          </div>
        </div>
      ) : (
        <HardwareRow vaapi={data.vaapi!} />
      )}
      <div className="setting-row">
        <div>
          <h3>Always software</h3>
          <ul>
            {data.softwareOnly.map((item) => (
              <li key={item.id}>
                {item.label}: {item.reason}
              </li>
            ))}
          </ul>
          <p>Original and Remux copy the video picture without re-encoding.</p>
        </div>
      </div>
      <div className="setting-row">
        <div>
          <p>
            The encoder setting applies to whole-file SDR Auto playback. It does not check which
            formats a TV or browser can decode.
          </p>
        </div>
      </div>
    </>
  )
}

function stateText(vaapi: VaapiStatus) {
  const at = vaapi.checkedAt ? ` Checked at ${clock(vaapi.checkedAt)}.` : ''
  switch (vaapi.state) {
    case 'unchecked':
      return 'Not checked yet in this server process. Auto playback checks it before first use.'
    case 'checking':
      return 'Checking the render device with a short test encode…'
    case 'available':
      return `Available: a test encode on ${vaapi.device} succeeded.${at}`
    default:
      return `Unavailable: ${vaapi.failure ? VAAPI_FAILURES[vaapi.failure] : 'the last check did not succeed.'} Whole-file SDR Auto playback is refused instead of switching to software.${at}`
  }
}

function HardwareRow({ vaapi }: { vaapi: VaapiStatus }) {
  const app = useApp()
  const queries = useQueryClient()
  const [pending, setPending] = useState(false)
  const [outcome, setOutcome] = useState<{ kind: 'status' | 'alert'; text: string } | null>(null)
  // A reply that arrives after a profile switch or unmount is discarded.
  const live = useRef({ mounted: true, profile: app.profile?.id })
  live.current.profile = app.profile?.id
  useEffect(() => {
    live.current.mounted = true
    return () => {
      live.current.mounted = false
    }
  }, [])
  const check = async () => {
    const profile = app.profile?.id
    setPending(true)
    setOutcome(null)
    try {
      const next = await app.request<VodEncoderStatus>(`${PATH}/check`, {
        method: 'POST',
        body: '{}',
      })
      if (!live.current.mounted || live.current.profile !== profile) return
      queries.setQueryData(['vod-encoder', profile, PATH], next)
      const state = next.vaapi?.state
      setOutcome(
        state === 'available'
          ? { kind: 'status', text: 'Check finished: the hardware encoder is available.' }
          : { kind: 'alert', text: 'Check finished: the hardware encoder is unavailable.' },
      )
    } catch (error) {
      if (!live.current.mounted || live.current.profile !== profile) return
      setOutcome({
        kind: 'alert',
        text: error instanceof Error ? error.message : 'The check could not be completed.',
      })
    } finally {
      if (live.current.mounted && live.current.profile === profile) setPending(false)
    }
  }
  const busy = pending || vaapi.state === 'checking'
  return (
    <div className="setting-row">
      <div>
        <h3>Hardware encoding (VAAPI)</h3>
        <p role={vaapi.state === 'unavailable' ? 'alert' : undefined}>{stateText(vaapi)}</p>
        <p>
          {plural(vaapi.renders, 'hardware segment encode')} completed and {vaapi.failures} failed
          in this server process
          {vaapi.lastFailureAt ? `; the last failure was at ${clock(vaapi.lastFailureAt)}` : ''}.
        </p>
        {outcome && <p role={outcome.kind}>{outcome.text}</p>}
      </div>
      <button className="button secondary compact" disabled={busy} onClick={() => void check()}>
        {busy ? 'Checking…' : 'Check hardware encoder'}
      </button>
    </div>
  )
}
