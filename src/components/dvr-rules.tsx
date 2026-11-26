import { useId, useState, type FormEvent } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { Repeat, Pause, Play, Pencil, Trash2, RefreshCw } from 'lucide-react'
import { useApp, useData } from '../lib/client'
import type { TvProgramme } from '../lib/types'
import {
  dvrRuleLimits,
  normalizeProgrammeTitle,
  type DvrRule,
  type DvrRuleCreate,
  type DvrRuleEdit,
  type DvrRules,
} from '../lib/dvr-rules'
import {
  airingPolicyExplanation,
  airingPolicyLabel,
  defaultAiringPolicy,
  dvrRuleAiringPolicies,
  type DvrRuleAiringPolicy,
} from '../lib/guide-evidence'
import { Modal, Loading, ErrorState } from './ui'

const time = (at: number) =>
  new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
const stateLabel: Record<string, string> = {
  pending: 'Scheduling',
  scheduled: 'Scheduled',
  duplicate: 'Already covered',
  superseded: 'Replaced by guide change',
  skipped: 'Not scheduled',
}

function useRefreshRules() {
  const client = useQueryClient()
  return () =>
    Promise.all([
      client.invalidateQueries({ queryKey: ['dvr-rules'] }),
      client.invalidateQueries({ queryKey: ['dvr-rule'] }),
      client.invalidateQueries({ queryKey: ['recordings'] }),
      client.invalidateQueries({ queryKey: ['recordings-home'] }),
    ])
}

/** Guide action: record every future programme with this exact title on this channel. */
export function RecordAllAirings({
  channelId,
  channelName,
  programme,
}: {
  channelId: string
  channelName: string
  programme: TvProgramme
}) {
  const app = useApp(),
    [open, setOpen] = useState(false)
  if (!app.profile?.canRecord || app.profile.accountId === 'demo-household' || programme.restricted)
    return null
  return (
    <>
      <button
        className="text-button"
        aria-label={`Record every ${programme.title} on ${channelName}`}
        disabled={!app.data?.recordingsConfigured}
        onClick={() => setOpen(true)}
      >
        <Repeat size={15} />
        Record all airings
      </button>
      {open && (
        <CreateRule
          channelId={channelId}
          channelName={channelName}
          programme={programme}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  )
}

function PaddingFields({
  before,
  after,
  setBefore,
  setAfter,
}: {
  before: number
  after: number
  setBefore: (n: number) => void
  setAfter: (n: number) => void
}) {
  return (
    <div className="inline-fields">
      <label>
        Minutes before
        <input
          type="number"
          min={0}
          max={dvrRuleLimits.paddingBeforeSeconds / 60}
          required
          value={before}
          onChange={(e) => setBefore(Number(e.target.value))}
        />
      </label>
      <label>
        Minutes after
        <input
          type="number"
          min={0}
          max={dvrRuleLimits.paddingAfterSeconds / 60}
          required
          value={after}
          onChange={(e) => setAfter(Number(e.target.value))}
        />
      </label>
    </div>
  )
}

function PriorityField({
  priority,
  setPriority,
}: {
  priority: number
  setPriority: (n: number) => void
}) {
  return (
    <label>
      Rule priority (0–100)
      <input
        type="number"
        min={dvrRuleLimits.priorityMin}
        max={dvrRuleLimits.priorityMax}
        step={1}
        required
        value={priority}
        onChange={(e) => setPriority(Number(e.target.value))}
      />
    </label>
  )
}

/** All matching airings first (the default); new-only is an explicit, explained opt-in. */
function AiringPolicyField({
  policy,
  setPolicy,
}: {
  policy: DvrRuleAiringPolicy
  setPolicy: (policy: DvrRuleAiringPolicy) => void
}) {
  const name = useId(),
    hint = useId()
  return (
    <fieldset aria-describedby={hint}>
      <legend>Airings to record</legend>
      {dvrRuleAiringPolicies.map((value) => (
        <label key={value} className="checkbox-label">
          <input
            type="radio"
            name={name}
            value={value}
            checked={policy === value}
            onChange={() => setPolicy(value)}
          />
          {airingPolicyLabel[value]}
        </label>
      ))}
      <p className="field-hint" id={hint}>
        {airingPolicyExplanation[policy]}
      </p>
    </fieldset>
  )
}

function CreateRule({
  channelId,
  channelName,
  programme,
  onClose,
}: {
  channelId: string
  channelName: string
  programme: TvProgramme
  onClose: () => void
}) {
  const app = useApp(),
    refresh = useRefreshRules(),
    unlimited = app.profile?.ageLimit == null,
    [title, setTitle] = useState(programme.title),
    [before, setBefore] = useState(0),
    [after, setAfter] = useState(0),
    [priority, setPriority] = useState<number>(dvrRuleLimits.defaultPriority),
    [policy, setPolicy] = useState<DvrRuleAiringPolicy>(defaultAiringPolicy),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [saved, setSaved] = useState<DvrRule | null>(null)
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError('')
    try {
      // Unchanged titles use the guide entry; only unlimited profiles may type one.
      const same = normalizeProgrammeTitle(title) === normalizeProgrammeTitle(programme.title)
      const body: DvrRuleCreate = {
        channelId,
        ...(same || !unlimited ? { programmeId: programme.id } : { title: title.trim() }),
        paddingBeforeSeconds: before * 60,
        paddingAfterSeconds: after * 60,
        priority,
        airingPolicy: policy,
      }
      setSaved(
        await app.request<DvrRule>('dvr-rules', { method: 'POST', body: JSON.stringify(body) }),
      )
      await refresh()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal
      title={saved ? 'Recording rule saved' : `Record every airing on ${channelName}`}
      onClose={() => {
        if (!busy) onClose()
      }}
    >
      {saved ? (
        <>
          <p className="modal-description">
            {saved.title} · {airingPolicyLabel[saved.airingPolicy]} · {saved.scheduledCount}{' '}
            scheduled now. {saved.message}
          </p>
          <Link to="/recordings" className="button primary" onClick={onClose}>
            Your recordings
          </Link>
        </>
      ) : (
        <form className="access-form" onSubmit={submit}>
          <label>
            Programme title
            <input
              value={title}
              maxLength={dvrRuleLimits.titleLength}
              required
              readOnly={!unlimited}
              onChange={(e) => setTitle(e.target.value)}
            />
          </label>
          <PaddingFields before={before} after={after} setBefore={setBefore} setAfter={setAfter} />
          <PriorityField priority={priority} setPriority={setPriority} />
          <AiringPolicyField policy={policy} setPolicy={setPolicy} />
          <p className="field-hint">
            Lantern schedules future programmes on {channelName} whose guide title matches exactly,
            ignoring only letter case and spacing.{' '}
            {policy === 'all-airings'
              ? 'Guide labels are not verified series or episode identifiers, so repeats are recorded and renamed episodes are not.'
              : 'Renamed episodes and other channels are not matched.'}{' '}
            Programmes that have started, have no known end, or are outside {app.profile?.name}’s
            content limits are not scheduled. Each recording uses a tuner and counts towards the
            ten-recording limit. Recordings the rule schedules get its priority; higher priorities
            go first among due recordings, but never interrupt a capture already running.
          </p>
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
          <button className="button primary full" disabled={busy}>
            {busy ? 'Saving…' : 'Save rule'}
          </button>
        </form>
      )}
    </Modal>
  )
}

/** Recording rules section for the recordings page. */
export function DvrRulesSection() {
  const app = useApp(),
    [own, setOwn] = useState(false),
    data = useData<DvrRules>('dvr-rules', own ? 'dvr-rules?own=true' : 'dvr-rules', {
      refetchInterval: 60000,
    })
  if (!app.profile || app.profile.accountId === 'demo-household') return null
  if (data.isLoading) return <Loading message="Loading recording rules…" />
  if (data.error) return <ErrorState error={data.error} retry={() => data.refetch()} />
  const rules = data.data!
  if (!rules.items.length && !own) return null
  return (
    <section className="recordings-rules" aria-labelledby="recording-rules-heading">
      <div className="section-heading">
        <h2 id="recording-rules-heading">Recording rules</h2>
        {app.profile.isManager && (
          <label className="checkbox-label">
            <input type="checkbox" checked={own} onChange={(e) => setOwn(e.target.checked)} />
            Only mine
          </label>
        )}
      </div>
      {!rules.configured && (
        <p className="field-hint">Recording storage is not configured, so rules are paused.</p>
      )}
      <div className="recordings-grid">
        {rules.items.map((rule) => (
          <RuleCard key={rule.id} rule={rule} />
        ))}
      </div>
      {rules.more && <p className="field-hint">Showing the first 100 rules.</p>}
    </section>
  )
}

function RuleCard({ rule }: { rule: DvrRule }) {
  const app = useApp(),
    refresh = useRefreshRules(),
    [dialog, setDialog] = useState<'edit' | 'disable' | 'delete' | null>(null),
    [busy, setBusy] = useState(false)
  const act = async (path: string, body: unknown, done: string) => {
    setBusy(true)
    try {
      await app.request(path, { method: 'POST', body: JSON.stringify(body) })
      await refresh()
      app.notify(done)
    } catch (e) {
      app.notify((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <article className="recording-card">
      <Repeat size={24} />
      <div>
        <span className="eyebrow">
          {rule.status} · {rule.channelName}
        </span>
        <h2>{rule.title}</h2>
        <p>
          {rule.scheduledCount} upcoming · padding {rule.paddingBeforeSeconds / 60}/
          {rule.paddingAfterSeconds / 60} min · priority {rule.priority} ·{' '}
          {airingPolicyLabel[rule.airingPolicy]}
        </p>
        <p className="field-hint">
          {rule.ownerName}
          {rule.own ? ' · Your rule' : ''}
          {rule.evaluatedAt ? ` · Checked ${time(rule.evaluatedAt)}` : ''}
        </p>
        {rule.message && <p className="field-hint">{rule.message}</p>}
        {rule.matches.length > 0 && (
          <ul className="field-hint">
            {rule.matches.map((m) => (
              <li key={m.id}>
                {time(m.startsAt)} · {m.title} · {stateLabel[m.state] ?? m.state}
                {m.recordingState ? ` (${m.recordingState})` : ''}
                {m.state === 'skipped' && m.message ? ` — ${m.message}` : ''}
              </li>
            ))}
          </ul>
        )}
        {rule.canManage && (
          <div className="inline-fields">
            {rule.enabled ? (
              <>
                <button
                  className="text-button"
                  disabled={busy}
                  onClick={() => act(`dvr-rules/${rule.id}/evaluate`, {}, 'Guide checked.')}
                >
                  <RefreshCw size={15} /> Check guide
                </button>
                <button
                  className="text-button"
                  disabled={busy}
                  onClick={() => setDialog('disable')}
                >
                  <Pause size={15} /> Disable
                </button>
              </>
            ) : (
              <button
                className="text-button"
                disabled={busy}
                onClick={() =>
                  act(
                    `dvr-rules/${rule.id}`,
                    { enabled: true, expectedRevision: rule.revision } satisfies DvrRuleEdit,
                    'Rule enabled.',
                  )
                }
              >
                <Play size={15} /> Enable
              </button>
            )}
            {(rule.canEdit || rule.canPrioritize) && (
              <button className="text-button" disabled={busy} onClick={() => setDialog('edit')}>
                <Pencil size={15} /> Edit
              </button>
            )}
            <button className="text-button" disabled={busy} onClick={() => setDialog('delete')}>
              <Trash2 size={15} /> Delete
            </button>
          </div>
        )}
      </div>
      {dialog === 'edit' && <EditRule rule={rule} onClose={() => setDialog(null)} />}
      {(dialog === 'disable' || dialog === 'delete') && (
        <StopRule rule={rule} mode={dialog} onClose={() => setDialog(null)} />
      )}
    </article>
  )
}

function EditRule({ rule, onClose }: { rule: DvrRule; onClose: () => void }) {
  const app = useApp(),
    refresh = useRefreshRules(),
    [title, setTitle] = useState(rule.title),
    [before, setBefore] = useState(rule.paddingBeforeSeconds / 60),
    [after, setAfter] = useState(rule.paddingAfterSeconds / 60),
    [priority, setPriority] = useState(rule.priority),
    [policy, setPolicy] = useState<DvrRuleAiringPolicy>(rule.airingPolicy),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError('')
    try {
      // Send only fields this viewer may change; the server rechecks permissions.
      // An unchanged policy is omitted, exactly like older clients.
      const body: DvrRuleEdit = {
        ...(rule.canEdit
          ? {
              ...(title.trim() !== rule.title ? { title: title.trim() } : {}),
              paddingBeforeSeconds: before * 60,
              paddingAfterSeconds: after * 60,
              ...(policy !== rule.airingPolicy ? { airingPolicy: policy } : {}),
            }
          : {}),
        ...(rule.canPrioritize && priority !== rule.priority ? { priority } : {}),
        expectedRevision: rule.revision,
      }
      if (!rule.canEdit && body.priority === undefined) {
        onClose()
        return
      }
      await app.request<DvrRule>(`dvr-rules/${rule.id}`, {
        method: 'POST',
        body: JSON.stringify(body),
      })
      await refresh()
      onClose()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal title="Edit recording rule" onClose={() => !busy && onClose()}>
      <form className="access-form" onSubmit={submit}>
        {rule.canEdit && (
          <>
            <label>
              Exact programme title
              <input
                value={title}
                maxLength={dvrRuleLimits.titleLength}
                required
                onChange={(e) => setTitle(e.target.value)}
              />
            </label>
            <PaddingFields
              before={before}
              after={after}
              setBefore={setBefore}
              setAfter={setAfter}
            />
            <AiringPolicyField policy={policy} setPolicy={setPolicy} />
          </>
        )}
        {rule.canPrioritize && <PriorityField priority={priority} setPriority={setPriority} />}
        <p className="field-hint">
          Changes apply only to programmes the rule schedules from now on. Existing schedules keep
          their window and priority; change an individual recording’s priority from the schedule, or
          disable the rule and stop unstarted recordings to replace them. Existing schedules also
          keep the airing policy they were created with.
        </p>
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <button className="button primary full" disabled={busy}>
          {busy ? 'Saving…' : 'Save changes'}
        </button>
      </form>
    </Modal>
  )
}

function StopRule({
  rule,
  mode,
  onClose,
}: {
  rule: DvrRule
  mode: 'disable' | 'delete'
  onClose: () => void
}) {
  const app = useApp(),
    refresh = useRefreshRules(),
    [cancelScheduled, setCancelScheduled] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError('')
    try {
      await app.request(
        mode === 'delete' ? `dvr-rules/${rule.id}/delete` : `dvr-rules/${rule.id}`,
        {
          method: 'POST',
          body: JSON.stringify(
            mode === 'delete'
              ? { cancelScheduled, expectedRevision: rule.revision }
              : ({
                  enabled: false,
                  cancelScheduled,
                  expectedRevision: rule.revision,
                } satisfies DvrRuleEdit),
          ),
        },
      )
      await refresh()
      app.notify(mode === 'delete' ? 'Rule deleted.' : 'Rule disabled.')
      onClose()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal
      title={mode === 'delete' ? 'Delete recording rule' : 'Disable recording rule'}
      onClose={() => !busy && onClose()}
    >
      <form className="access-form" onSubmit={submit}>
        <p className="modal-description">
          {mode === 'delete'
            ? 'The rule and its match history are removed. Recordings, captured media and viewing history are kept.'
            : 'No new programmes will be scheduled. Recordings, captured media and history are kept.'}
        </p>
        <label className="checkbox-label">
          <input
            type="checkbox"
            checked={cancelScheduled}
            onChange={(e) => setCancelScheduled(e.target.checked)}
          />
          Also stop this rule’s upcoming recordings that have not started
        </label>
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <button className="button primary full" disabled={busy}>
          {busy ? 'Saving…' : mode === 'delete' ? 'Delete rule' : 'Disable rule'}
        </button>
      </form>
    </Modal>
  )
}
