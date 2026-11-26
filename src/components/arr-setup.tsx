import { useState } from 'react'
import { Clapperboard } from 'lucide-react'
import { useApp, useData } from '../lib/client'
import {
  ARR_SETUP_PATH as PATH,
  type ArrApp,
  type ArrSetupLink,
  type ArrSetupOption,
  type ArrSetupReviewView,
  type ArrSetupServer,
  type ArrSetupStatus,
  type ArrStatus,
} from '../lib/arr'
import { useNativeAdmin } from './media-keep'

const appName = (app: ArrApp) => (app === 'radarr' ? 'Radarr' : 'Sonarr')
const routeKind = (app: ArrApp) => (app === 'radarr' ? 'movie' : 'series')
const local = (at: number) =>
  new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })

export function ArrSetupSection() {
  const admin = useNativeAdmin(),
    app = useApp(),
    profile = app.profile
  if (!admin || !profile || profile.ageLimit != null) return null
  return <ArrSetup key={profile.id} />
}

function useAction(onDone: () => void) {
  const app = useApp()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const run = async <T,>(path: string, body: unknown): Promise<T | null> => {
    setBusy(true)
    setError('')
    try {
      const result = await app.request<T>(path, { method: 'POST', body: JSON.stringify(body) })
      onDone()
      return result
    } catch (e) {
      setError((e as Error).message)
      return null
    } finally {
      setBusy(false)
    }
  }
  return { busy, error, run }
}

function ArrSetup() {
  const setup = useData<ArrSetupStatus>('arr-setup', PATH)
  const routes = useData<ArrStatus>('arr-status', 'manage/arr')
  const refetch = () => {
    void setup.refetch()
    void routes.refetch()
  }
  const action = useAction(refetch)
  const data = setup.data
  const connected = data?.configuration.state === 'ready'
  return (
    <section className="settings-section arr-setup">
      <div className="settings-section-title">
        <Clapperboard size={21} />
        <h2>Radarr and Sonarr</h2>
      </div>
      <div className="settings-card">
        {setup.isPending ? (
          <p className="field-hint">Loading…</p>
        ) : setup.error || !data ? (
          <p className="form-error" role="alert">
            {(setup.error as Error | null)?.message ?? 'Lantern could not load this section.'}
          </p>
        ) : (
          <>
            <RouteStatus status={routes.data ?? null} onChange={refetch} />
            {data.configuration.state !== 'ready' && (
              <div className="setting-row">
                <div>
                  <h3>Seerr is not connected</h3>
                  <p>
                    {data.configuration.state === 'invalid'
                      ? data.configuration.problem
                      : 'Connect the Seerr import in the server settings to read, link or check Seerr’s Radarr and Sonarr defaults. Targets and their key files are always configured on the server.'}
                  </p>
                </div>
                <span className="setting-badge neutral">Not connected</span>
              </div>
            )}
            {(connected || data.snapshot) && (
              <>
                <div className="setting-row">
                  <div>
                    <h3>
                      {connected
                        ? 'Seerr’s Radarr and Sonarr setup'
                        : 'Stored setup from Seerr (not connected)'}
                    </h3>
                    <p>
                      {data.snapshot
                        ? `Read from Seerr ${data.source!.instance} ${local(data.snapshot.readAt)}. Lantern kept no keys and never contacts the addresses Seerr lists.`
                        : 'Lantern has not read Seerr’s setup yet. Reading it changes nothing in Seerr, Radarr or Sonarr.'}
                      {connected
                        ? ''
                        : ' This is shown as Lantern stored it. Linking, checking and enabling from it need the Seerr import connected; routes already enabled keep working.'}
                    </p>
                  </div>
                  {connected && (
                    <button
                      type="button"
                      className="button secondary compact"
                      disabled={action.busy}
                      onClick={() => void action.run(`${PATH}/refresh`, {})}
                    >
                      {action.busy
                        ? 'Reading Seerr…'
                        : data.snapshot
                          ? 'Read again'
                          : 'Read Seerr’s setup'}
                    </button>
                  )}
                </div>
                {action.error && (
                  <p className="form-error" role="alert">
                    {action.error}
                  </p>
                )}
                {data.snapshot?.servers.map((server) => (
                  <Server
                    key={`${data.source!.instance}-${server.app}-${server.serverId}`}
                    server={server}
                    status={data}
                    connected={connected}
                    onChange={refetch}
                  />
                ))}
                {data.snapshot && !data.snapshot.servers.length && (
                  <p className="field-hint">Seerr lists no Radarr or Sonarr servers.</p>
                )}
                <div className="setting-row arr-setup-disclosures">
                  <div>
                    <h3>Not carried over</h3>
                    <ul>
                      {data.disclosures.map((d, index) => (
                        <li key={`${d.code}-${index}`}>{d.text}</li>
                      ))}
                    </ul>
                    <p className="field-hint">
                      {data.heldRequests === 1
                        ? '1 imported request stays held.'
                        : `${data.heldRequests} imported requests stay held.`}{' '}
                      Reusing Seerr’s defaults does not allow or send them.
                    </p>
                  </div>
                </div>
              </>
            )}
          </>
        )}
      </div>
    </section>
  )
}

function RouteStatus({ status, onChange }: { status: ArrStatus | null; onChange: () => void }) {
  const action = useAction(onChange)
  if (!status) return null
  const movie = status.routes.find((r) => r.kind === 'movie')
  const series = status.series?.routes[0]
  const rows: {
    app: ArrApp
    route: { targetId: string; enabledAt: number; stale: boolean } | undefined
  }[] = [
    { app: 'radarr', route: movie },
    { app: 'sonarr', route: series },
  ]
  return (
    <>
      {rows.map(({ app, route }) => (
        <div className="setting-row" key={app}>
          <div>
            <h3>{app === 'radarr' ? 'Films through Radarr' : 'Series through Sonarr'}</h3>
            <p>
              {route
                ? `Enabled to “${route.targetId}” since ${local(route.enabledAt)}.${route.stale ? ' The target changed since; new requests wait until it is reviewed again.' : ''}`
                : 'Off. Lantern acquires these itself.'}
            </p>
          </div>
          {route ? (
            <button
              type="button"
              className="button secondary compact"
              disabled={action.busy}
              onClick={() =>
                void action.run(`manage/arr/routes/${routeKind(app)}/standard/disable`, {})
              }
            >
              Turn off
            </button>
          ) : (
            <span className="setting-badge neutral">Off</span>
          )}
        </div>
      ))}
      {action.error && (
        <p className="form-error" role="alert">
          {action.error}
        </p>
      )}
    </>
  )
}

function Server({
  server,
  status,
  connected,
  onChange,
}: {
  server: ArrSetupServer
  status: ArrSetupStatus
  connected: boolean
  onChange: () => void
}) {
  const action = useAction(onChange)
  const link: ArrSetupLink | undefined = status.links.find(
    (l) => l.app === server.app && l.serverId === server.serverId,
  )
  const review: ArrSetupReviewView | undefined = status.reviews.find(
    (r) => r.app === server.app && r.serverId === server.serverId,
  )
  const targets = status.targets.filter((t) => t.app === server.app)
  const [targetId, setTargetId] = useState(link?.targetId ?? '')
  const blocked = server.is4k
    ? 'Not represented: Lantern has no native 4K route.'
    : server.addressProblem
  return (
    <div className="setting-row arr-setup-server">
      <div>
        <h3>
          {appName(server.app)} · {server.name}
          {server.isDefault ? ' (default)' : ''}
        </h3>
        <p className="field-hint">
          Seerr’s defaults: quality profile “{server.qualityProfileName}”, folder{' '}
          {server.rootFolderPath}
          {server.tags.length ? `, tags ${server.tags.join(', ')}` : ', no tags'}.
        </p>
        {blocked ? (
          <p className="field-hint">{blocked}</p>
        ) : link ? (
          <>
            <p>
              Linked to “{link.targetId}” on the administrator’s word that it is the same{' '}
              {appName(server.app)}: the address, version, default quality profile, folder and tags
              match.
              {link.current ? '' : ' Seerr’s setup or the target changed since; link it again.'}
            </p>
            <div className="button-row">
              <button
                type="button"
                className="button secondary compact"
                disabled={action.busy || !connected || !link.current}
                onClick={() =>
                  void action.run(`${PATH}/review`, { app: server.app, serverId: server.serverId })
                }
              >
                Check Seerr’s defaults
              </button>
              <button
                type="button"
                className="button secondary compact"
                disabled={action.busy || !connected}
                onClick={() =>
                  void action.run(`${PATH}/unlink`, { app: server.app, serverId: server.serverId })
                }
              >
                Unlink
              </button>
            </div>
            {review && (
              <Review
                key={review.id}
                review={review}
                server={server}
                connected={connected}
                onChange={onChange}
              />
            )}
          </>
        ) : (
          <div className="button-row">
            <label>
              Same {appName(server.app)} as target
              <select
                value={targetId}
                disabled={!connected}
                onChange={(e) => setTargetId(e.target.value)}
              >
                <option value="">Choose a configured target</option>
                {targets.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.id}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              className="button secondary compact"
              disabled={action.busy || !connected || !targetId || !status.snapshot}
              onClick={() =>
                void action.run(`${PATH}/link`, {
                  app: server.app,
                  serverId: server.serverId,
                  targetId,
                  snapshotSha: status.snapshot!.sha,
                })
              }
            >
              Link
            </button>
          </div>
        )}
        {action.error && (
          <p className="form-error" role="alert">
            {action.error}
          </p>
        )}
      </div>
    </div>
  )
}

function Options({ options }: { options: ArrSetupOption[] }) {
  return (
    <ul className="arr-setup-options">
      {options.map((o) => (
        <li key={`${o.kind}-${o.value}`}>
          <strong>
            {o.kind === 'qualityProfile' ? 'Quality profile' : 'Folder'} “{o.label}”
          </strong>
          : {o.eligible ? 'eligible with the rest of this proposal' : `not proven. ${o.reason}`}
        </li>
      ))}
    </ul>
  )
}

function Review({
  review,
  server,
  connected,
  onChange,
}: {
  review: ArrSetupReviewView
  server: ArrSetupServer
  connected: boolean
  onChange: () => void
}) {
  const action = useAction(onChange)
  const [accepted, setAccepted] = useState(false)
  const [profileId, setProfileId] = useState(String(review.translation.qualityProfileId))
  const [root, setRoot] = useState(review.translation.rootFolderPath)
  const profiles = review.options.filter((o) => o.kind === 'qualityProfile')
  const roots = review.options.filter((o) => o.kind === 'rootFolder')
  return (
    <div className="arr-setup-review">
      {review.state === 'pending' ? (
        <>
          <p>
            This route can be enabled exactly as described, with quality profile “
            {review.options.find(
              (o) =>
                o.kind === 'qualityProfile' &&
                o.value === String(review.translation.qualityProfileId),
            )?.label ?? review.translation.qualityProfileId}
            ” and folder {review.translation.rootFolderPath}:
          </p>
          <ul>
            {review.semantics.map((s, index) => (
              <li key={index}>{s}</li>
            ))}
          </ul>
          <label className="toggle-row">
            <input
              type="checkbox"
              checked={accepted}
              disabled={!connected}
              onChange={(e) => setAccepted(e.target.checked)}
            />{' '}
            I reviewed this {appName(server.app)} route
          </label>
          <button
            type="button"
            className="button primary compact"
            disabled={action.busy || !connected || !accepted}
            onClick={() =>
              void action.run('manage/arr/routes/confirm', {
                translation: review.translation,
                digest: review.digest,
                acknowledge: true,
              })
            }
          >
            Enable this route
          </button>
        </>
      ) : (
        <p role="status">
          {review.state === 'refused'
            ? `Seerr’s defaults cannot be reused as they are: ${review.refusal} Nothing was enabled from this check, and the route status above is unchanged.`
            : review.state === 'confirmed'
              ? 'This route was enabled from this review.'
              : 'This review is out of date. Check again.'}
        </p>
      )}
      <Options options={review.options} />
      <div className="button-row">
        <label>
          Quality profile
          <select
            value={profileId}
            disabled={!connected}
            onChange={(e) => setProfileId(e.target.value)}
          >
            {profiles.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
                {o.eligible ? '' : ' (not proven)'}
              </option>
            ))}
          </select>
        </label>
        <label>
          Folder
          <select value={root} disabled={!connected} onChange={(e) => setRoot(e.target.value)}>
            {roots.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
                {o.eligible ? '' : ' (not proven)'}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          className="button secondary compact"
          disabled={action.busy || !connected}
          onClick={() =>
            void action.run(`${PATH}/review`, {
              app: server.app,
              serverId: server.serverId,
              choice: {
                qualityProfileId: Number(profileId),
                rootFolderPath: root,
                tags: review.translation.tags,
                audio: review.translation.audio,
              },
            })
          }
        >
          Check this choice
        </button>
      </div>
      {action.error && (
        <p className="form-error" role="alert">
          {action.error}
        </p>
      )}
    </div>
  )
}
