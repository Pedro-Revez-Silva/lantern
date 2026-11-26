import type { Inbox, MediaIssue, Profile } from '../lib/types.ts'
import { Store, id, digest, fail, type Row } from './store.ts'
import { requests, requireManager, titleRow, visible } from './domain.ts'
import { titleScopeSql } from './library-access.ts'

const administrator = (store: Store, profile: Profile) =>
  profile.isManager &&
  !!store.one('SELECT is_admin FROM accounts WHERE id=?', profile.accountId)?.is_admin
function notify(
  store: Store,
  profileId: string,
  titleId: string,
  key: string,
  kind: string,
  message: string,
  issueId: string | null = null,
) {
  store.run(
    'INSERT OR IGNORE INTO notifications (id,profile_id,title_id,event_key,kind,message,issue_id) VALUES (?,?,?,?,?,?,?)',
    id(),
    profileId,
    titleId,
    key,
    kind,
    message,
    issueId,
  )
}
/**
 * Materializes this profile's native approval/decline and available-scope events
 * into notifications once. It never marks anything read and is safe to call from
 * background work (notification delivery) as well as inbox reads.
 */
export function materializeInbox(store: Store, profile: Profile) {
  store.transaction(() => {
    for (const event of store.all(
      `SELECT e.*,t.age_rating FROM request_events e JOIN titles t ON t.id=e.title_id
      WHERE e.profile_id=? AND e.kind IN ('approved','declined')
      AND (? IS NULL OR (t.age_rating IS NOT NULL AND t.age_rating<=?)) AND NOT EXISTS
      (SELECT 1 FROM notifications n WHERE n.profile_id=e.profile_id AND n.event_key=e.id) ORDER BY e.occurred_at,e.rowid LIMIT 200`,
      profile.id,
      profile.ageLimit,
      profile.ageLimit,
    )) {
      if (visible(profile, event))
        notify(
          store,
          profile.id,
          event.title_id,
          event.id,
          'request',
          event.kind === 'approved'
            ? 'Your request was approved.'
            : 'Your request was declined. Open the request to see the administrator’s note.',
        )
    }
    for (const request of requests(store, profile)) {
      if (request.availability !== 'ready' || request.importHold?.state === 'held') continue
      const cycle =
        store.one(
          "SELECT id FROM request_events WHERE profile_id=? AND title_id=? AND kind IN ('requested','scope-updated') ORDER BY occurred_at DESC,rowid DESC LIMIT 1",
          profile.id,
          request.title.id,
        )?.id || request.id
      const payload =
        request.title.kind === 'movie'
          ? request.title.fileId
          : request.title.episodes
              .filter((e) => request.seasons == null || request.seasons.includes(e.season))
              .map((e) => e.fileId ?? e.playable?.versionKey ?? null)
              .sort()
              .join(',')
      notify(
        store,
        profile.id,
        request.title.id,
        `available:${request.id}:${cycle}:${digest(String(payload))}`,
        'available',
        'A playable version of your requested scope is available. Audio and subtitles have not yet been verified.',
      )
    }
  })
}
export function inbox(store: Store, profile: Profile): Inbox {
  // This materializes native events once. Reading the inbox never marks them read.
  materializeInbox(store, profile)
  const scope = titleScopeSql(store, profile)
  const rows = store.all(
    `SELECT n.*,t.name title_name FROM notifications n JOIN titles t ON t.id=n.title_id WHERE n.profile_id=? AND (? IS NULL OR (t.age_rating IS NOT NULL AND t.age_rating<=?)) AND ${scope.sql} ORDER BY n.created_at DESC,n.rowid DESC LIMIT 100`,
    profile.id,
    profile.ageLimit,
    profile.ageLimit,
    ...scope.params,
  )
  return {
    unread: store.one(
      `SELECT COUNT(*) n FROM notifications n JOIN titles t ON t.id=n.title_id WHERE n.profile_id=? AND n.read_at IS NULL AND (? IS NULL OR (t.age_rating IS NOT NULL AND t.age_rating<=?)) AND ${scope.sql}`,
      profile.id,
      profile.ageLimit,
      profile.ageLimit,
      ...scope.params,
    )!.n,
    items: rows.map(inboxItem),
  }
}
/** Maps a notification row joined with `title_name` to the inbox item contract. */
export function inboxItem(r: Row): Inbox['items'][number] {
  return {
    id: r.id,
    titleId: r.title_id,
    titleName: r.title_name,
    kind: r.kind,
    message: r.message,
    issueId: r.issue_id,
    read: !!r.read_at,
    at: r.created_at,
  }
}
export function readNotifications(store: Store, profile: Profile, ids: string[] | null) {
  const scope = titleScopeSql(store, profile)
  if (ids === null)
    store.run(
      `UPDATE notifications SET read_at=COALESCE(read_at,CURRENT_TIMESTAMP) WHERE profile_id=? AND title_id IN (SELECT t.id FROM titles t WHERE (? IS NULL OR (t.age_rating IS NOT NULL AND t.age_rating<=?)) AND ${scope.sql})`,
      profile.id,
      profile.ageLimit,
      profile.ageLimit,
      ...scope.params,
    )
  else
    store.transaction(() => {
      for (const item of ids)
        store.run(
          `UPDATE notifications SET read_at=COALESCE(read_at,CURRENT_TIMESTAMP) WHERE id=? AND profile_id=? AND title_id IN (SELECT t.id FROM titles t WHERE (? IS NULL OR (t.age_rating IS NOT NULL AND t.age_rating<=?)) AND ${scope.sql})`,
          item,
          profile.id,
          profile.ageLimit,
          profile.ageLimit,
          ...scope.params,
        )
    })
}
/** Loads one report the profile may read: its own, or any visible report for an administrator. */
export function issueRow(store: Store, profile: Profile, issueId: string) {
  const row = store.one(
    `SELECT i.*,t.name title_name,t.age_rating,p.name reporter,a.name household,e.name episode_name FROM issues i JOIN titles t ON t.id=i.title_id JOIN profiles p ON p.id=i.profile_id JOIN accounts a ON a.id=p.account_id LEFT JOIN episodes e ON e.id=i.episode_id WHERE i.id=?`,
    issueId,
  )
  if (
    !row ||
    !visible(profile, row) ||
    (row.profile_id !== profile.id && !administrator(store, profile))
  )
    return fail(404, 'This report is not available for this profile.')
  return row
}
export function issueDto(store: Store, profile: Profile, row: Row): MediaIssue {
  return {
    id: row.id,
    titleId: row.title_id,
    titleName: row.title_name,
    episodeId: row.episode_id,
    episodeName: row.episode_name,
    category: row.category,
    state: row.state,
    description: row.description,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    reportedBy: row.profile_id === profile.id ? row.reporter : `${row.reporter} · ${row.household}`,
    own: row.profile_id === profile.id,
    comments: store
      .all(
        'SELECT c.*,p.name FROM issue_comments c JOIN profiles p ON p.id=c.profile_id WHERE c.issue_id=? ORDER BY c.created_at,c.rowid',
        row.id,
      )
      .map((c) => ({
        id: c.id,
        author: c.name,
        message: c.message,
        state: c.state,
        at: c.created_at,
      })),
  }
}
export function mediaIssues(store: Store, profile: Profile, all = false): MediaIssue[] {
  if (all) requireManager(store, profile, true)
  const scope = titleScopeSql(store, profile)
  return store
    .all(
      `SELECT i.id FROM issues i JOIN titles t ON t.id=i.title_id WHERE (?=1 OR i.profile_id=?) AND (? IS NULL OR (t.age_rating IS NOT NULL AND t.age_rating<=?)) AND ${scope.sql} ORDER BY i.updated_at DESC,i.rowid DESC LIMIT 100`,
      all ? 1 : 0,
      profile.id,
      profile.ageLimit,
      profile.ageLimit,
      ...scope.params,
    )
    .map((r) => issueDto(store, profile, issueRow(store, profile, r.id)))
}
export function reportIssue(
  store: Store,
  profile: Profile,
  titleId: string,
  category: MediaIssue['category'],
  description: string,
  episodeId?: string,
) {
  titleRow(store, profile, titleId)
  if (
    episodeId &&
    !store.one('SELECT id FROM episodes WHERE id=? AND title_id=?', episodeId, titleId)
  )
    fail(400, 'Choose an episode from this series.')
  if (
    store.one(
      "SELECT COUNT(*) n FROM issues WHERE profile_id=? AND created_at>datetime('now','-1 day')",
      profile.id,
    )!.n >= 40
  )
    fail(429, 'This profile has reached its daily report limit.')
  const issueId = id()
  store.transaction(() => {
    store.run(
      'INSERT INTO issues (id,profile_id,title_id,episode_id,category,description) VALUES (?,?,?,?,?,?)',
      issueId,
      profile.id,
      titleId,
      episodeId || null,
      category,
      description.trim(),
    )
    for (const admin of store.all(
      'SELECT p.id FROM profiles p JOIN accounts a ON a.id=p.account_id WHERE p.is_manager=1 AND a.is_admin=1 AND p.id<>?',
      profile.id,
    ))
      notify(
        store,
        admin.id,
        titleId,
        `issue:${issueId}`,
        'issue',
        'A new media problem was reported.',
        issueId,
      )
  })
  return issueDto(store, profile, issueRow(store, profile, issueId))
}
export function commentIssue(
  store: Store,
  profile: Profile,
  issueId: string,
  message: string,
  state?: MediaIssue['state'],
) {
  const issue = issueRow(store, profile, issueId)
  const admin = administrator(store, profile)
  if (
    !admin &&
    state &&
    state !== issue.state &&
    state !== 'closed' &&
    !(state === 'open' && ['closed', 'resolved'].includes(issue.state))
  )
    fail(403, 'Only administrators can set this report status.')
  const next = state || issue.state
  if (!message.trim() && next === issue.state)
    fail(400, 'Add a comment or change the report status.')
  if (store.one('SELECT COUNT(*) n FROM issue_comments WHERE issue_id=?', issueId)!.n >= 500)
    fail(409, 'This report has reached its reply limit. Create a follow-up report.')
  const event = id()
  store.transaction(() => {
    store.run(
      'INSERT INTO issue_comments (id,issue_id,profile_id,message,state) VALUES (?,?,?,?,?)',
      event,
      issueId,
      profile.id,
      message.trim(),
      next,
    )
    store.run('UPDATE issues SET state=?,updated_at=CURRENT_TIMESTAMP WHERE id=?', next, issueId)
    if (issue.profile_id !== profile.id)
      notify(
        store,
        issue.profile_id,
        issue.title_id,
        event,
        'issue',
        next !== issue.state
          ? `Your media report is now ${next.replace('-', ' ')}.`
          : 'An administrator replied to your media report.',
        issueId,
      )
    else
      for (const admin of store.all(
        'SELECT p.id FROM profiles p JOIN accounts a ON a.id=p.account_id WHERE p.is_manager=1 AND a.is_admin=1 AND p.id<>?',
        profile.id,
      ))
        notify(
          store,
          admin.id,
          issue.title_id,
          event,
          'issue',
          'A media report has a new reply.',
          issueId,
        )
  })
  return issueDto(store, profile, issueRow(store, profile, issueId))
}
