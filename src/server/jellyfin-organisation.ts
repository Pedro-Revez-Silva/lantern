import { z } from 'zod'
import type { Profile } from '../lib/types.ts'
import {
  JELLYFIN_ORGANISATION_LIMITS as LIMITS,
  JELLYFIN_ORGANISATION_PATH as PATH,
  PLAN_OUTCOME_TEXT,
  type AppliedOutcome,
  type OrganisationConfiguration,
  type OrganisationGroup,
  type OrganisationMember,
  type OrganisationPerson,
  type OrganisationProfileChoice,
  type OrganisationStatus,
  type OrganisationStepResult,
  type OrganisationSummary,
  type OrganisationView,
  type PersonDecision,
} from '../lib/jellyfin-organisation.ts'
import { Store, digest, fail, id, HttpError, type Row } from './store.ts'
import { metadataAdministrator } from './metadata-sources.ts'
import { jellyfinConfiguration, jellyfinServer, type JellyfinConfig } from './jellyfin-source.ts'
import { sourceUsers } from './jellyfin-migration-source.ts'
import { readAllMembers, membersDigest, sourceGroupsPage } from './jellyfin-organisation-source.ts'
import {
  boundSourceUser,
  decisionOf,
  evaluate,
  liveTarget,
  planDigest,
  reviewedOf,
  type Evaluated,
  type Reviewed,
} from './jellyfin-organisation-plan.ts'
import { applyReviewed, type Applied } from './jellyfin-organisation-apply.ts'
import {
  ensureJellyfinOrganisationSchema,
  jellyfinOrganisationSchemaPresent,
} from './jellyfin-organisation-store.ts'

type Fresh = () => Profile
type Prepared = {
  write: () => unknown
  phase: string
  cursor: Record<string, unknown>
  done?: boolean
}

const STALE =
  'The Jellyfin connection or its server changed. This move cannot continue; start a new one.'
const MOVED = 'Another step ran first. Refresh to see where the move is.'
const ACTIVE = ['inventory', 'review', 'applying']
const LIMIT_TEXT = [
  'Collections and video playlists are copied as Lantern organisation; no media, artwork or viewing state is copied.',
  'Each receiving profile gets its own private copy. Jellyfin sharing is not recreated; a shared playlist moves only to the people you choose.',
  'Only entries matched exactly to Lantern titles and episodes by Move from Jellyfin are added. Nothing is matched by name, year or episode number.',
  'Lantern collections hold films and series. Single episodes and seasons in a Jellyfin collection are listed and not added.',
  'Playing a playlist entry opens it on its own; Lantern does not play a playlist through or continue to the next entry.',
  'Music, photo and book lists, trickplay and plugin data are not moved.',
  'Moving again adds only new entries. Lantern edits, order and removals are kept; removed entries and playlists are never recreated.',
]

const running = new WeakMap<Store, Set<string>>()
function lock(store: Store, runId: string) {
  let held = running.get(store)
  if (!held) running.set(store, (held = new Set()))
  if (held.has(runId)) fail(409, 'A step is already running. Wait for it to finish.')
  held.add(runId)
  return () => held!.delete(runId)
}

const administrator = (store: Store, fresh: Fresh) => metadataAdministrator(store, fresh)

function configurationOf(store: Store): OrganisationConfiguration {
  const configured = jellyfinConfiguration(store)
  return configured.state === 'ready' ? { state: 'ready' } : configured
}

function readyConfig(store: Store, run?: Row): JellyfinConfig {
  const configured = jellyfinConfiguration(store)
  if (configured.state === 'off')
    fail(409, 'Connect Lantern to Jellyfin first (operator settings), then restart Lantern.')
  if (configured.state === 'invalid') fail(409, configured.problem)
  const config = (configured as { config: JellyfinConfig }).config
  if (run && config.revision !== run.config_revision) {
    markStale(store, run.id)
    fail(409, STALE)
  }
  return config
}

function markStale(store: Store, runId: string) {
  store.run(
    "UPDATE jellyfin_organisation_runs SET state='stale',active=NULL,problem=?,updated_at=? WHERE id=? AND active=1",
    STALE,
    Date.now(),
    runId,
  )
}

async function pinServer(store: Store, config: JellyfinConfig, run: Row) {
  const server = await jellyfinServer(store, config)
  if (server.id !== run.server_id) {
    markStale(store, run.id)
    fail(409, STALE)
  }
}

function runRow(store: Store, runId: string) {
  if (!/^[a-f0-9]{32}$/.test(runId)) fail(404, 'This move is not available.')
  return (
    store.one('SELECT * FROM jellyfin_organisation_runs WHERE id=?', runId) ??
    fail(404, 'This move is not available.')
  )
}

const cursorOf = (run: Row) => JSON.parse(run.cursor) as Record<string, any>

function profileChoices(store: Store, serverId: string | null): OrganisationProfileChoice[] {
  return store
    .all(
      `SELECT p.id,p.name,a.name account_name FROM profiles p JOIN accounts a ON a.id=p.account_id
       WHERE p.disabled=0 AND a.disabled=0 AND a.id<>'demo-household' ORDER BY a.name,p.name,p.id`,
    )
    .map((row) => {
      const target = liveTarget(store, row.id)
      return {
        id: row.id,
        name: row.name,
        householdName: row.account_name,
        ageLimit: target?.profile.ageLimit ?? null,
        boundSourceUser: serverId ? boundSourceUser(store, serverId, row.id) : null,
      }
    })
}

function progress(store: Store, run: Row): OrganisationView['progress'] {
  const count = (sql: string) => Number(store.one(sql, run.id)!.n)
  if (run.phase === 'people') return { label: 'Reading people', done: 0, total: null }
  if (run.phase === 'groups') {
    const total = count('SELECT COUNT(*) n FROM jellyfin_organisation_people WHERE run_id=?')
    return {
      label: 'Reading collections and playlists',
      done: count(
        "SELECT COUNT(*) n FROM jellyfin_organisation_people WHERE run_id=? AND groups_state<>'pending'",
      ),
      total,
    }
  }
  if (run.phase === 'members')
    return {
      label: 'Reading entries',
      done: count(
        "SELECT COUNT(*) n FROM jellyfin_organisation_access WHERE run_id=? AND state<>'pending'",
      ),
      total: count('SELECT COUNT(*) n FROM jellyfin_organisation_access WHERE run_id=?'),
    }
  return {
    label: 'Moving the reviewed collections and playlists',
    done: count(
      'SELECT COUNT(*) n FROM jellyfin_organisation_access WHERE run_id=? AND reviewed IS NOT NULL AND applied IS NOT NULL',
    ),
    total: count(
      'SELECT COUNT(*) n FROM jellyfin_organisation_access WHERE run_id=? AND reviewed IS NOT NULL',
    ),
  }
}

const ref = (runId: string, value: string) => digest(`${runId}:${value}`).slice(0, 32)

function peopleOf(
  store: Store,
  run: Row,
  evaluation: ReturnType<typeof evaluate>,
): OrganisationPerson[] {
  return evaluation.people.map((person) => {
    const resolved = evaluation.targets.get(person.source_user_id)!
    const target = resolved.target
    return {
      ref: person.ref,
      sourceName: person.name,
      disabledInSource: !!person.disabled,
      decision: decisionOf(person),
      boundProfileId: resolved.bound,
      target: target
        ? {
            profileId: target.profile.id,
            profileName: target.profile.name,
            householdName: target.householdName,
          }
        : null,
      problem:
        resolved.problem ??
        (person.groups_state === 'too-many'
          ? `Has more than ${LIMITS.groupsPerPerson} collections and playlists in Jellyfin; none of theirs were read.`
          : person.groups_state === 'unstable'
            ? 'Their collections and playlists changed while being read; start again to include them.'
            : null),
    }
  })
}

function summaryOf(evaluation: ReturnType<typeof evaluate>, run: Row): OrganisationSummary {
  const plans = evaluation.evaluated
  const applying = run.state === 'applying' || run.state === 'completed'
  const reviewedPlans = applying
    ? plans.filter((p) => p.access.reviewed).map((p) => JSON.parse(p.access.reviewed) as Reviewed)
    : null
  const outcomes = reviewedPlans ? reviewedPlans.map((p) => p.outcome) : plans.map((p) => p.outcome)
  const chosen = applying ? plans.filter((p) => p.access.reviewed) : plans
  return {
    collections: evaluation.groups.filter((g) => g.kind === 'collection').length,
    playlists: evaluation.groups.filter((g) => g.kind === 'playlist').length,
    create: outcomes.filter((o) => o === 'create').length,
    update: outcomes.filter((o) => o === 'update').length,
    unchanged: outcomes.filter((o) => o === 'unchanged').length,
    skipped: outcomes.filter((o) => o === 'skip').length,
    refused: outcomes.filter((o) => !['create', 'update', 'unchanged', 'skip'].includes(o)).length,
    attachMembers: reviewedPlans
      ? reviewedPlans.reduce((n, p) => n + p.attach.length, 0)
      : chosen
          .filter((p) => p.outcome === 'create' || p.outcome === 'update')
          .reduce((n, p) => n + p.counts.attach, 0),
    refusedMembers: chosen.reduce((n, p) => n + p.counts.refused, 0),
  }
}

export function organisationView(store: Store, run: Row): OrganisationView {
  const evaluation = evaluate(store, run)
  const summary = summaryOf(evaluation, run)
  const blockers: string[] = []
  if (run.state === 'review' && !summary.create && !summary.update && !summary.unchanged)
    blockers.push('Nothing is chosen to move. Choose who receives each collection or playlist.')
  const warnings: string[] = []
  if (evaluation.evaluated.some((p) => p.shared && p.group.kind === 'playlist'))
    warnings.push(
      'Some playlists are shared in Jellyfin. Lantern playlists are private: each person you choose gets their own copy, and nobody else sees it.',
    )
  if (evaluation.evaluated.some((p) => p.group.kind === 'collection' && p.shared))
    warnings.push(
      'Jellyfin collections are seen by everyone with access to their libraries. Each receiving profile gets its own private copy with only the titles that profile can see.',
    )
  if (evaluation.evaluated.some((p) => p.counts.hidden))
    warnings.push(
      'Some entries are hidden by a profile’s age or library limit in Lantern and are not added for that profile.',
    )
  return {
    id: run.id,
    state: run.state,
    phase: run.phase,
    step: run.step,
    server: { id: run.server_id, name: run.server_name, version: run.server_version },
    createdAt: run.created_at,
    updatedAt: run.updated_at,
    completedAt: run.completed_at ?? null,
    problem: run.problem ?? null,
    progress: progress(store, run),
    people: peopleOf(store, run, evaluation),
    summary,
    digest: planDigest(store, run, evaluation),
    canConfirm: run.state === 'review' && !blockers.length,
    blockers,
    warnings,
    limits: LIMIT_TEXT,
  }
}

function recent(store: Store) {
  return store
    .all('SELECT * FROM jellyfin_organisation_runs ORDER BY created_at DESC,rowid DESC LIMIT 10')
    .map((r) => ({ id: r.id, state: r.state, serverName: r.server_name, createdAt: r.created_at }))
}

export function organisationStatus(store: Store, fresh: Fresh): OrganisationStatus {
  administrator(store, fresh)
  const present = jellyfinOrganisationSchemaPresent(store)
  if (present) ensureJellyfinOrganisationSchema(store)
  const active = present
    ? store.one('SELECT * FROM jellyfin_organisation_runs WHERE active=1')
    : undefined
  return {
    configuration: configurationOf(store),
    active: active ? organisationView(store, active) : null,
    recent: present ? recent(store) : [],
    profiles: profileChoices(store, active?.server_id ?? null),
  }
}

export async function startOrganisation(store: Store, fresh: Fresh, raw: unknown) {
  z.object({})
    .strict()
    .parse(raw ?? {})
  administrator(store, fresh)
  ensureJellyfinOrganisationSchema(store)
  const config = readyConfig(store)
  if (store.one('SELECT 1 FROM jellyfin_organisation_runs WHERE active=1'))
    fail(409, 'A move of collections and playlists is already in progress.')
  const server = await jellyfinServer(store, config)
  const runId = store.transaction(() => {
    const actor = administrator(store, fresh)
    if (readyConfig(store).revision !== config.revision) fail(409, STALE)
    if (store.one('SELECT 1 FROM jellyfin_organisation_runs WHERE active=1'))
      fail(409, 'A move of collections and playlists is already in progress.')
    const runId = id(),
      now = Date.now()
    store.run(
      `INSERT INTO jellyfin_organisation_runs (id,profile_id,account_id,config_revision,server_id,server_name,server_version,
         state,active,phase,step,cursor,created_at,updated_at) VALUES (?,?,?,?,?,?,?,'inventory',1,'people',0,'{}',?,?)`,
      runId,
      actor.id,
      actor.accountId,
      config.revision,
      server.id,
      server.name,
      server.version,
      now,
      now,
    )
    return runId
  })
  return organisationView(store, runRow(store, runId))
}

async function readPeople(store: Store, config: JellyfinConfig, run: Row): Promise<Prepared> {
  const users = await sourceUsers(store, config)
  return {
    phase: 'groups',
    cursor: { start: 0, total: null },
    write: () => {
      for (const user of users) {
        const bound = store.one(
          "SELECT 1 FROM external_identities WHERE source='jellyfin' AND server_id=? AND kind='user' AND external_id=?",
          run.server_id,
          user.id,
        )
        store.run(
          `INSERT INTO jellyfin_organisation_people (run_id,ref,source_user_id,name,disabled,decision) VALUES (?,?,?,?,?,?)`,
          run.id,
          ref(run.id, user.id),
          user.id,
          user.name,
          user.disabled ? 1 : 0,
          JSON.stringify(bound ? { kind: 'binding' } : { kind: 'skip' }),
        )
      }
      return { people: users.length }
    },
  }
}

async function readGroups(store: Store, config: JellyfinConfig, run: Row): Promise<Prepared> {
  const person = store.one(
    "SELECT * FROM jellyfin_organisation_people WHERE run_id=? AND groups_state='pending' ORDER BY source_user_id LIMIT 1",
    run.id,
  )
  if (!person) return { phase: 'members', cursor: {}, write: () => ({ groups: 'read' }) }
  const cursor = cursorOf(run)
  const start = Number(cursor.start ?? 0)
  const reply = await sourceGroupsPage(store, config, person.source_user_id, start)
  const settle = (state: string, writes: () => void = () => {}) => ({
    phase: 'groups',
    cursor: { start: 0, total: null },
    write: () => {
      writes()
      store.run(
        'UPDATE jellyfin_organisation_people SET groups_state=? WHERE run_id=? AND ref=?',
        state,
        run.id,
        person.ref,
      )
      return { person: person.ref, state }
    },
  })
  const discard = () =>
    store.run(
      'DELETE FROM jellyfin_organisation_access WHERE run_id=? AND source_user_id=?',
      run.id,
      person.source_user_id,
    )
  if (reply.total > LIMITS.groupsPerPerson) return settle('too-many', discard)
  if (cursor.total != null && cursor.total !== reply.total) return settle('unstable', discard)
  const write = () => {
    for (const group of reply.groups) {
      store.run(
        'INSERT OR IGNORE INTO jellyfin_organisation_groups (run_id,ref,source_id,kind,name,media_type) VALUES (?,?,?,?,?,?)',
        run.id,
        ref(run.id, group.id),
        group.id,
        group.kind,
        group.name,
        group.mediaType,
      )
      store.run(
        "INSERT OR IGNORE INTO jellyfin_organisation_access (run_id,source_id,source_user_id,state) VALUES (?,?,?,'pending')",
        run.id,
        group.id,
        person.source_user_id,
      )
    }
  }
  const next = start + reply.groups.length
  if (next >= reply.total || reply.groups.length === 0) {
    if (next !== reply.total) return settle('unstable', discard)
    return settle('read', write)
  }
  return {
    phase: 'groups',
    cursor: { start: next, total: reply.total },
    write: () => {
      write()
      return { person: person.ref, read: next }
    },
  }
}

async function readMembers(store: Store, config: JellyfinConfig, run: Row): Promise<Prepared> {
  const access = store.one(
    "SELECT a.*,g.kind FROM jellyfin_organisation_access a JOIN jellyfin_organisation_groups g ON g.run_id=a.run_id AND g.source_id=a.source_id WHERE a.run_id=? AND a.state='pending' ORDER BY a.source_id,a.source_user_id LIMIT 1",
    run.id,
  )
  if (!access)
    return {
      phase: 'members',
      cursor: {},
      write: () => {
        store.run("UPDATE jellyfin_organisation_runs SET state='review' WHERE id=?", run.id)
        return { review: true }
      },
    }
  const read = await readAllMembers(
    store,
    config,
    { id: access.source_id, kind: access.kind },
    access.source_user_id,
  )
  return {
    phase: 'members',
    cursor: {},
    write: () => {
      const stored = store.all(
        "SELECT members FROM jellyfin_organisation_access WHERE run_id=? AND state='read'",
        run.id,
      )
      const already = stored.reduce((n, r) => n + (JSON.parse(r.members) as unknown[]).length, 0)
      const state =
        read.state === 'read' && already + read.members.length > LIMITS.membersPerRun
          ? 'too-large'
          : read.state
      const members = state === 'read' && read.state === 'read' ? read.members : []
      store.run(
        'UPDATE jellyfin_organisation_access SET state=?,members=?,members_digest=? WHERE run_id=? AND source_id=? AND source_user_id=?',
        state,
        JSON.stringify(members),
        state === 'read' ? membersDigest(members) : null,
        run.id,
        access.source_id,
        access.source_user_id,
      )
      return { group: ref(run.id, access.source_id), state }
    },
  }
}

function nextApply(store: Store, run: Row) {
  return store.one(
    `SELECT a.*,g.kind,g.name group_name,g.ref group_ref FROM jellyfin_organisation_access a
     JOIN jellyfin_organisation_groups g ON g.run_id=a.run_id AND g.source_id=a.source_id
     WHERE a.run_id=? AND a.reviewed IS NOT NULL AND a.applied IS NULL
     ORDER BY g.kind,g.name,g.source_id,a.source_user_id LIMIT 1`,
    run.id,
  )
}

async function applyStep(store: Store, config: JellyfinConfig, run: Row): Promise<Prepared> {
  const access = nextApply(store, run)
  if (!access)
    return {
      phase: 'done',
      cursor: {},
      done: true,
      write: () => ({ completed: true }),
    }
  const reviewed = JSON.parse(access.reviewed) as Reviewed
  const settle = (applied: Applied) => ({
    phase: 'apply',
    cursor: { last: `${access.source_id}:${access.source_user_id}` },
    write: () => {
      const result = applied
      store.run(
        'UPDATE jellyfin_organisation_access SET applied=?,applied_reason=?,applied_count=?,native_id=? WHERE run_id=? AND source_id=? AND source_user_id=? AND applied IS NULL',
        result.applied,
        result.reason,
        result.added ?? 0,
        result.nativeId,
        run.id,
        access.source_id,
        access.source_user_id,
      )
      return { group: access.group_ref, applied: result.applied }
    },
  })
  const passive: Record<string, AppliedOutcome> = { skip: 'skipped', unchanged: 'unchanged' }
  if (reviewed.outcome !== 'create' && reviewed.outcome !== 'update') {
    if (reviewed.outcome === 'unchanged' && reviewed.represent.length)
      return {
        ...settle({ applied: 'unchanged', reason: null, nativeId: null }),
        write: () =>
          settle(applyReviewed(store, run, access, access, reviewed, Date.now())).write(),
      }
    return settle({
      applied: passive[reviewed.outcome] ?? 'refused',
      reason: passive[reviewed.outcome] ? null : PLAN_OUTCOME_TEXT[reviewed.outcome],
      nativeId: reviewed.linkNativeId,
    })
  }
  await pinServer(store, config, run)
  const read = await readAllMembers(
    store,
    config,
    { id: access.source_id, kind: access.kind },
    access.source_user_id,
  )
  if (read.state !== 'read' || membersDigest(read.members) !== access.members_digest)
    return settle({ applied: 'changed-in-jellyfin', reason: null, nativeId: null })
  return {
    phase: 'apply',
    cursor: { last: `${access.source_id}:${access.source_user_id}` },
    write: () => settle(applyReviewed(store, run, access, access, reviewed, Date.now())).write(),
  }
}

const stepSchema = z.object({ step: z.number().int().min(1).max(1_000_000) }).strict()

export async function runOrganisationStep(
  store: Store,
  fresh: Fresh,
  runId: string,
  raw: unknown,
): Promise<OrganisationStepResult> {
  administrator(store, fresh)
  ensureJellyfinOrganisationSchema(store)
  const { step } = stepSchema.parse(raw)
  const run = runRow(store, runId)
  if (step === run.step && run.last_result)
    return { step, duplicate: true, run: organisationView(store, run) }
  if (step !== run.step + 1) fail(409, MOVED)
  if (run.state === 'review') fail(409, 'Review and confirm the move before applying it.')
  if (run.state !== 'inventory' && run.state !== 'applying')
    fail(409, 'This move is no longer running.')
  const release = lock(store, run.id)
  try {
    const config = readyConfig(store, run)
    let prepared: Prepared
    try {
      prepared =
        run.phase === 'people'
          ? await readPeople(store, config, run)
          : run.phase === 'groups'
            ? await readGroups(store, config, run)
            : run.phase === 'members'
              ? await readMembers(store, config, run)
              : run.phase === 'apply'
                ? await applyStep(store, config, run)
                : fail(409, 'This move is no longer running.')
    } catch (error) {
      if (error instanceof HttpError && error.status !== 409)
        store.run(
          'UPDATE jellyfin_organisation_runs SET problem=?,updated_at=? WHERE id=? AND active=1',
          error.message,
          Date.now(),
          run.id,
        )
      throw error
    }
    store.transaction(() => {
      administrator(store, fresh)
      const live = runRow(store, run.id)
      if (
        live.state !== run.state ||
        live.phase !== run.phase ||
        live.step !== run.step ||
        live.cursor !== run.cursor
      )
        fail(
          409,
          live.state === 'cancelled' ? 'This move was cancelled. Nothing more was changed.' : MOVED,
        )
      if (readyConfig(store).revision !== run.config_revision) fail(409, STALE)
      const result = prepared.write()
      const at = Date.now()
      const done = prepared.done === true
      store.run(
        `UPDATE jellyfin_organisation_runs SET phase=?,cursor=?,step=step+1,last_result=?,problem=NULL,updated_at=?,
           state=CASE WHEN ? THEN 'completed' ELSE state END,
           active=CASE WHEN ? THEN NULL ELSE active END,
           completed_at=CASE WHEN ? THEN ? ELSE completed_at END
         WHERE id=?`,
        prepared.phase,
        JSON.stringify(prepared.cursor),
        JSON.stringify({ phase: run.phase, result }),
        at,
        done ? 1 : 0,
        done ? 1 : 0,
        done ? 1 : 0,
        at,
        run.id,
      )
    })
  } finally {
    release()
  }
  return { step, duplicate: false, run: organisationView(store, runRow(store, run.id)) }
}

function inReview(store: Store, runId: string) {
  const run = runRow(store, runId)
  if (run.state !== 'review') fail(409, 'This move is not waiting for review.')
  return run
}

const personSchema = z
  .object({
    decision: z.union([
      z.object({ kind: z.literal('binding') }).strict(),
      z.object({ kind: z.literal('skip') }).strict(),
      z
        .object({ kind: z.literal('profile'), profileId: z.string().regex(/^[a-f0-9]{32}$/) })
        .strict(),
    ]),
  })
  .strict()

export function decidePerson(
  store: Store,
  fresh: Fresh,
  runId: string,
  personRef: string,
  raw: unknown,
) {
  administrator(store, fresh)
  ensureJellyfinOrganisationSchema(store)
  const decision: PersonDecision = personSchema.parse(raw).decision
  store.transaction(() => {
    administrator(store, fresh)
    const run = inReview(store, runId)
    const person =
      store.one(
        'SELECT * FROM jellyfin_organisation_people WHERE run_id=? AND ref=?',
        run.id,
        personRef,
      ) ?? fail(404, 'This person is not part of the move.')
    if (decision.kind === 'binding') {
      const bound = store.one(
        "SELECT 1 FROM external_identities WHERE source='jellyfin' AND server_id=? AND kind='user' AND external_id=?",
        run.server_id,
        person.source_user_id,
      )
      if (!bound) fail(409, 'This person was not moved to a Lantern profile. Choose a profile.')
    }
    if (decision.kind === 'profile') {
      if (!liveTarget(store, decision.profileId))
        fail(409, 'This profile is disabled or no longer available.')
      const other = boundSourceUser(store, run.server_id, decision.profileId)
      if (other && other !== person.source_user_id)
        fail(409, 'This profile belongs to another Jellyfin person.')
    }
    store.run(
      'UPDATE jellyfin_organisation_people SET decision=? WHERE run_id=? AND ref=?',
      JSON.stringify(decision),
      run.id,
      personRef,
    )
    store.run('UPDATE jellyfin_organisation_runs SET updated_at=? WHERE id=?', Date.now(), run.id)
  })
  return organisationView(store, runRow(store, runId))
}

const planSchema = z.object({ decision: z.enum(['import', 'skip']) }).strict()

export function decidePlan(
  store: Store,
  fresh: Fresh,
  runId: string,
  groupRef: string,
  personRef: string,
  raw: unknown,
) {
  administrator(store, fresh)
  ensureJellyfinOrganisationSchema(store)
  const { decision } = planSchema.parse(raw)
  store.transaction(() => {
    administrator(store, fresh)
    const run = inReview(store, runId)
    const changed = store.run(
      `UPDATE jellyfin_organisation_access SET decision=? WHERE run_id=?
         AND source_id=(SELECT source_id FROM jellyfin_organisation_groups WHERE run_id=? AND ref=?)
         AND source_user_id=(SELECT source_user_id FROM jellyfin_organisation_people WHERE run_id=? AND ref=?)`,
      decision,
      run.id,
      run.id,
      groupRef,
      run.id,
      personRef,
    )
    if (!changed.changes)
      fail(404, 'This person cannot see this collection or playlist in Jellyfin.')
    store.run('UPDATE jellyfin_organisation_runs SET updated_at=? WHERE id=?', Date.now(), run.id)
  })
  return organisationView(store, runRow(store, runId))
}

const confirmSchema = z
  .object({ digest: z.string().regex(/^[a-f0-9]{64}$/), acknowledge: z.literal(true) })
  .strict()

export async function confirmOrganisation(store: Store, fresh: Fresh, runId: string, raw: unknown) {
  administrator(store, fresh)
  ensureJellyfinOrganisationSchema(store)
  const input = confirmSchema.parse(raw)
  const run = runRow(store, runId)
  if (run.confirmed_digest === input.digest)
    return { duplicate: true, run: organisationView(store, run) }
  if (run.state !== 'review') fail(409, 'This move is not waiting for review.')
  const config = readyConfig(store, run)
  await pinServer(store, config, run)
  store.transaction(() => {
    administrator(store, fresh)
    const live = inReview(store, runId)
    if (readyConfig(store).revision !== live.config_revision) fail(409, STALE)
    const view = organisationView(store, live)
    if (view.digest !== input.digest)
      fail(
        409,
        'Something changed since you reviewed this move. Review it again; nothing was changed.',
      )
    if (!view.canConfirm) fail(409, view.blockers[0] ?? 'This move cannot be confirmed yet.')
    for (const plan of evaluate(store, live).evaluated)
      store.run(
        'UPDATE jellyfin_organisation_access SET decision=?,reviewed=? WHERE run_id=? AND source_id=? AND source_user_id=?',
        plan.decision,
        JSON.stringify(reviewedOf(plan)),
        live.id,
        plan.access.source_id,
        plan.access.source_user_id,
      )
    store.run(
      "UPDATE jellyfin_organisation_runs SET state='applying',phase='apply',cursor='{}',confirmed_digest=?,confirmed_at=?,updated_at=? WHERE id=?",
      input.digest,
      Date.now(),
      Date.now(),
      live.id,
    )
  })
  return { duplicate: false, run: organisationView(store, runRow(store, runId)) }
}

export function cancelOrganisation(store: Store, fresh: Fresh, runId: string) {
  administrator(store, fresh)
  ensureJellyfinOrganisationSchema(store)
  store.transaction(() => {
    administrator(store, fresh)
    const run = runRow(store, runId)
    if (!ACTIVE.includes(run.state)) fail(409, 'This move is no longer running.')
    store.run(
      "UPDATE jellyfin_organisation_runs SET state='cancelled',active=NULL,updated_at=? WHERE id=?",
      Date.now(),
      run.id,
    )
  })
  return organisationView(store, runRow(store, runId))
}

const planView = (plan: Evaluated) => {
  const reviewed = plan.access.reviewed ? (JSON.parse(plan.access.reviewed) as Reviewed) : null
  return {
    personRef: plan.person.ref,
    personName: plan.person.name,
    decision: plan.decision,
    outcome: reviewed?.outcome ?? plan.outcome,
    nativeName: reviewed?.nativeName ?? plan.nativeName,
    members: plan.counts,
    shared: plan.shared,
    applied: (plan.access.applied ?? null) as AppliedOutcome | null,
    appliedReason: plan.access.applied_reason ?? null,
    added: plan.access.applied == null ? null : Number(plan.access.applied_count ?? 0),
    nativeId: plan.access.native_id ?? null,
  }
}

const groupsQuery = z.object({
  kind: z.enum(['collection', 'playlist']).optional(),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
})

export function organisationGroups(
  store: Store,
  fresh: Fresh,
  runId: string,
  query: URLSearchParams,
) {
  administrator(store, fresh)
  ensureJellyfinOrganisationSchema(store)
  const run = runRow(store, runId)
  const q = groupsQuery.parse(Object.fromEntries(query))
  const evaluation = evaluate(store, run)
  const groups = evaluation.groups.filter((g) => !q.kind || g.kind === q.kind)
  const page: OrganisationGroup[] = groups
    .slice(q.offset, q.offset + LIMITS.listPage)
    .map((group) => {
      const plans = evaluation.evaluated.filter((p) => p.group.source_id === group.source_id)
      return {
        ref: group.ref,
        kind: group.kind,
        name: group.name,
        mediaType: group.media_type,
        audience: plans.length,
        plans: plans.map(planView),
      }
    })
  return { total: groups.length, offset: q.offset, groups: page }
}

const membersQuery = z.object({
  person: z.string().regex(/^[a-f0-9]{32}$/),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
})

export function organisationMembers(
  store: Store,
  fresh: Fresh,
  runId: string,
  groupRef: string,
  query: URLSearchParams,
) {
  administrator(store, fresh)
  ensureJellyfinOrganisationSchema(store)
  const run = runRow(store, runId)
  const q = membersQuery.parse(Object.fromEntries(query))
  const plan =
    evaluate(store, run).evaluated.find(
      (p) => p.group.ref === groupRef && p.person.ref === q.person,
    ) ?? fail(404, 'This person cannot see this collection or playlist in Jellyfin.')
  const members: OrganisationMember[] = plan.members
    .slice(q.offset, q.offset + LIMITS.listPage)
    .map((member, i) => ({
      position: q.offset + i + 1,
      entryKey: member.key,
      sourceId: member.id,
      kind: member.type,
      name: member.name,
      detail:
        member.type === 'Episode'
          ? `${member.seriesName}${member.season != null ? ` · S${member.season}` : ''}${member.episode != null ? ` E${member.episode}` : ''}`
          : null,
      outcome: member.outcome,
    }))
  return { total: plan.members.length, offset: q.offset, members }
}

const HEX = '([a-f0-9]{32})'
const RUN_ACTION = `(?:/(steps|confirm|cancel|groups)|/people/${HEX}|/groups/${HEX}/(?:(members)|plans/${HEX}))`
const ROUTE = new RegExp(`^${PATH}(?:/runs(?:/${HEX}${RUN_ACTION}?)?)?$`)

export async function routeJellyfinOrganisation(context: {
  store: Store
  fresh: Fresh
  method: string
  path: string
  query: URLSearchParams
  parse: <T>(schema: z.ZodType<T>) => Promise<T>
}): Promise<{ status: number; body: unknown } | null> {
  const { store, fresh, method, path, query, parse } = context
  const match = ROUTE.exec(path)
  if (!match) return null
  const [, runId, action, personRef, groupRef, members, planPerson] = match
  const ok = (body: unknown, status = 200) => ({ status, body })
  try {
    if (!runId) {
      if (path === PATH) {
        if (method !== 'GET') return fail(405, 'Use GET.')
        return ok(organisationStatus(store, fresh))
      }
      if (method !== 'POST') return fail(405, 'Use POST.')
      return ok(await startOrganisation(store, fresh, await parse(z.unknown())), 201)
    }
    const reading = !action && !personRef && !groupRef
    if (reading || action === 'groups' || members) {
      if (method !== 'GET') return fail(405, 'Use GET.')
      if (members) return ok(organisationMembers(store, fresh, runId, groupRef!, query))
      if (action === 'groups') return ok(organisationGroups(store, fresh, runId, query))
      administrator(store, fresh)
      ensureJellyfinOrganisationSchema(store)
      return ok(organisationView(store, runRow(store, runId)))
    }
    if (method !== 'POST') return fail(405, 'Use POST.')
    const input = await parse(z.unknown())
    if (action === 'steps') return ok(await runOrganisationStep(store, fresh, runId, input))
    if (action === 'confirm') return ok(await confirmOrganisation(store, fresh, runId, input))
    if (action === 'cancel') return ok(cancelOrganisation(store, fresh, runId))
    if (personRef) return ok(decidePerson(store, fresh, runId, personRef, input))
    return ok(decidePlan(store, fresh, runId, groupRef!, planPerson!, input))
  } catch (error) {
    if (error instanceof z.ZodError) return fail(400, 'Check the fields and try again.')
    throw error
  }
}
