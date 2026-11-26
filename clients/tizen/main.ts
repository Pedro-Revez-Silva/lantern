import type {
  Bootstrap,
  Title,
  Episode,
  RequestItem,
  RequestContext,
  PlaybackSession,
  PlaybackPreferences,
  TvChannel,
  TvPlayback,
  Recording,
  Recordings,
  Discovery,
  TvGuide,
  TvProgramme,
  TvProgrammeReview,
  TvProgrammeSearch,
  TvReviewedRecording,
  MediaIssue,
  ViewingSession,
} from '../../src/lib/types.ts'
import { followingEpisode } from '../../src/lib/series.ts'
import {
  BURN_IN_DISPLAY_CHOICES,
  BURN_IN_DISPLAY_LABEL,
  BURN_IN_FORCED_NOTICE,
  BURN_IN_MODE_NOTICE,
  BURN_IN_NOTICE,
  burnInModeProblem,
  burnInRequest,
  burnInSelectable,
  burnInSuffix,
  type BurnInSubtitleMode,
} from '../../src/lib/burn-in.ts'
import { incompletePlanMessage, type DvrPlan } from '../../src/lib/dvr-plan.ts'
import {
  TUNER_POLICY_LIMITS,
  TUNER_POLICY_MODE_DETAILS,
  TUNER_POLICY_MODE_LABELS,
  TUNER_PREEMPTED_MESSAGE,
  isTunerPreempted,
  tunerPolicyLine,
  type TunerPolicyConfirmation,
  type TunerPolicyDisable,
  type TunerPolicyPreview,
  type TunerPolicyStatus,
} from '../../src/lib/dvr-tuner-policy.ts'
import {
  TUNER_POLICY_MODES,
  tunerPolicyDescription,
  tunerPolicyImpactLines,
  tunerPolicyReviewText,
  uncertainPolicyOutcome,
  type TunerPolicyDraft,
  type TunerPolicyUnknown,
} from './tuner-policy.ts'
import type {
  MediaKeepReleasePreview,
  MediaKeepScope,
  MediaKeepStatus,
} from '../../src/lib/media-keep.ts'
import {
  KEEP_BACK_BLOCKED,
  KEEP_INTRO,
  KEEP_PATH,
  KEEP_RELOADED,
  KEEP_RELOAD_FAILED,
  KEEP_UNKNOWN_KEEP,
  KEEP_UNKNOWN_RELEASE,
  keepEpisodePage,
  keepFileChoices,
  keepPrimaryLabel,
  keepReceiptText,
  keepRefusedRetry,
  keepStatusLines,
  keepStatusPath,
  newKeepRequestId,
  readKeepPreview,
  readKeepReceipt,
  readKeepStatus,
  releaseReceiptText,
  uncertainKeepOutcome,
  type KeepBody,
  type KeepUnknown,
} from './media-keep.ts'
import { recordingLifecyclePage, type ManagementHost } from './recording-lifecycle.ts'
import { managementPage, resolvePage } from './recording-retention.ts'
import { PendingStore } from './recording-pending.ts'
import {
  episodeIdentityLimits,
  episodeMatchState,
  episodeRuleExplanation,
  episodeScopeText,
  nativeEpisodeText,
  type EpisodeRule,
  type EpisodeRuleChoices,
  type EpisodeRulePreview,
  type EpisodeRuleReceipt,
  type EpisodeRules,
} from '../../src/lib/dvr-episode-identity.ts'
import {
  episodeChoicesPath,
  episodeDraftScopeText,
  episodeRuleDraftFrom,
  episodeRulePreviewBody,
  episodeRuleStatus,
  episodeRulesPath,
  newEpisodeRuleDraft,
  toggleChoice,
  uncertainOutcome,
  type EpisodeRuleTvDraft,
} from './episode-rules.ts'
import {
  dvrRuleLimits,
  isDvrRulePriority,
  normalizeProgrammeTitle,
  type DvrRule,
  type DvrRuleEdit,
  type DvrRules,
} from '../../src/lib/dvr-rules.ts'
import {
  airingPolicyExplanation,
  airingPolicyLabel,
  defaultAiringPolicy,
  dvrRuleAiringPolicies,
  guideEpisodeText,
  type DvrRuleAiringPolicy,
} from '../../src/lib/guide-evidence.ts'
import {
  versionChoice,
  versionKeyOf,
  versionResumePoint,
  versionSummary,
  versionSwitchPrompt,
  type MediaVersion,
  type MediaVersionList,
} from '../../src/lib/media-versions.ts'
import {
  SEGMENT_EVIDENCE_NOTICE,
  SEGMENT_MODE_REASON,
  SEGMENT_UNSUPPORTED_CLIENT,
  isPlayable,
} from '../../src/lib/combined-episodes.ts'
import {
  PARTS_EVIDENCE_NOTICE,
  PARTS_MODE_REASON,
  PARTS_UNSUPPORTED_CLIENT,
  partsEchoProblem,
  partsOfferProblem,
  partsStartRequest,
} from '../../src/lib/episode-parts.ts'
import {
  activeDvrEditStates,
  dvrEditJobSummary,
  editRangeProblem,
  formatEditTime,
  parseEditTime,
  type DvrEditJob,
  type DvrEditPreview,
  type DvrEditStatus,
} from '../../src/lib/dvr-edits.ts'
import { SamsungPlayer, serverOrigin, parseVtt, type AvPlay, type Cue } from './avplay.ts'
import { avplayEvidence, decoderErrorLevel, refusalKey } from './capabilities.ts'
import {
  capabilityNotice,
  capabilityRefusal,
  decideAuto,
  isAdaptiveOffer,
  negotiatedProblem,
  type AdaptiveCapabilities,
  type CapabilitySource,
} from '../../src/lib/playback-capabilities.ts'
import { LiveShift, timeshiftClock } from './timeshift.ts'
import { mediaKeys, remoteAction, moveFocus, leavesTextControl, textControl } from './remote.ts'
import { DeviceCredentials, type KeyManager } from './credentials.ts'
import { nativeTracks, nativeVideoHeight, preferredTrack, trackLanguage } from './tracks.ts'
import { eventLabel, requestDate, requestDescription, statusLabel } from '../../src/lib/requests.ts'
import {
  activeRequest,
  allSeasonsLabel,
  availabilityLabel,
  requestPlan,
  reviewLabel,
  scopeSummary,
  seasonOptions,
  type SeasonScope,
} from './requests.ts'
import {
  activityDate,
  activityTabs,
  historyLabel,
  inboxTarget,
  issueCategories,
  issueStatus,
  ownStatusChoices,
  PagedList,
  replyNotice,
  replyPlan,
  reportCategories,
  reportLabel,
  reportPlan,
  reportTargets,
  REPLY_MAX,
  REPORT_MAX,
  statusChoiceLabel,
  TV_ACTIVITY_PAGE,
  unreadLabel,
  type ActivityTab,
} from './activity.ts'
import {
  activityPagePath,
  type ActivityPage,
  type HistoryPage,
  type InboxItem,
  type InboxPage,
  type IssuePage,
} from '../../src/lib/activity-pages.ts'
import {
  loadTvSubtitleEvidence,
  tvSubtitleChoices,
  tvSubtitleEvidenceNotice,
  type SubtitleEvidenceMap,
} from './subtitle-evidence.ts'
import type {
  Collection,
  CollectionSummary,
  RecommendationSignal,
} from '../../src/lib/collections.ts'
import {
  COLLECTION_DESCRIPTION_MAX,
  COLLECTION_NAME_MAX,
  COLLECTIONS_PER_PROFILE,
  TITLES_PER_COLLECTION,
  collectionChanged,
  collectionLabel,
  collectionPlan,
  latestSummary,
  lengthHint,
  membershipLabel,
  nameProblem,
  titleCount,
} from './collections.ts'
import {
  RECOMMENDATIONS_SHOWN,
  actionLabel,
  ambiguous,
  currentFeedback,
  feedbackChoices,
  nextSignal,
  parseSignal,
  recommendedTitles,
  savedNotice,
  unknownNotice,
} from './recommendations.ts'
import {
  acknowledged,
  actionLabel as watchedAction,
  ambiguous as uncertain,
  confirmation,
  episodeLabel,
  fullSeriesScope,
  intentBody,
  meaningful,
  sameReview,
  statusLabel as watchedLabel,
  target,
  watchedHint,
  watchedSummary,
  type WatchedIntent,
} from './watched.ts'
import { emptySection, watchNext, watchNextCaption, watchNextSections } from './watch-next.ts'
import * as shelf from './library.ts'
import {
  airingLabel,
  airingWindow,
  nextProgrammePage,
  programmeQueryProblem,
  programmeReviewPath,
  programmeSearchEmpty,
  programmeSearchPath,
  programmeSearchScope,
  programmeSearchView,
  type ProgrammeSearchView,
} from './programme-search.ts'
import * as viewers from '../../src/lib/recording-viewers.ts'
import * as ownership from '../../src/lib/vod-ownership.ts'
import {
  PROGRESS_DRAIN_MS,
  ProgressManager,
  progressOwner,
  type ProgressWrite,
} from '../../src/lib/playback-progress.ts'
import * as catchup from '../../src/lib/tv-catchup.ts'
import type { TvCatchupPage, TvCatchupProgramme, TvCatchupStatus } from '../../src/lib/types.ts'

declare const LANTERN_SERVER: string
declare global {
  interface Window {
    webapis?: {
      avplay?: AvPlay
      appcommon?: {
        AppCommonScreenSaverState: { SCREEN_SAVER_ON: number; SCREEN_SAVER_OFF: number }
        setScreenSaver(state: number, success: () => void, failure: () => void): void
      }
    }
    tizen?: {
      keymanager?: KeyManager
      tvinputdevice?: { getSupportedKeys(): { name: string }[]; registerKey(name: string): void }
      application?: { getCurrentApplication(): { exit(): void } }
    }
  }
}
const element = <K extends keyof HTMLElementTagNameMap>(tag: K, text = '', className = '') => {
  const node = document.createElement(tag)
  node.textContent = text
  node.className = className
  return node
}
const clear = (node: HTMLElement) => {
  while (node.firstChild) node.removeChild(node.firstChild)
}
const labelTime = (seconds: number) =>
  `${Math.floor(seconds / 60)}:${Math.floor(seconds % 60)
    .toString()
    .padStart(2, '0')}`
const randomKey = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
const qualityOptions = [
  { id: '', label: 'Auto · highest stable' },
  ...[144, 240, 360, 480, 720, 1080, 1440, 2160].map((height) => ({
    id: String(height),
    label: `Up to ${height}p`,
  })),
]
const qualityChoices = (cap: number | null | undefined) =>
  cap != null && !qualityOptions.some((choice) => choice.id === String(cap))
    ? [...qualityOptions, { id: String(cap), label: `Up to ${cap}p` }]
    : qualityOptions
// Live and recording caps are separate from the film/series cap: provider
// ladders differ from Lantern's own VOD ladder. Absent or null means Auto.
type Preferences = PlaybackPreferences & {
  liveQualityCap?: number | null
  recordingQualityCap?: number | null
}
type QualityKind = 'live' | 'recording'
const qualityKey = { live: 'liveQualityCap', recording: 'recordingQualityCap' } as const
const qualityName = { live: 'Live TV quality', recording: 'Recording quality' } as const
const qualityNoun = { live: 'live TV quality', recording: 'recording quality' } as const
const withCap = (url: string, cap: number | null) =>
  cap == null ? url : `${url}${url.includes('?') ? '&' : '?'}cap=${cap}`
const capLabel = (cap: number | null | undefined) => (cap == null ? 'Auto' : `Up to ${cap}p`)
const languageOptions = [
  { id: 'en', label: 'English' },
  { id: 'pt-PT', label: 'Português (Portugal)' },
  { id: 'pt', label: 'Português · region unspecified' },
  { id: 'pt-BR', label: 'Português (Brasil)' },
  { id: 'es', label: 'Español' },
  { id: 'fr', label: 'Français' },
  { id: 'de', label: 'Deutsch' },
  { id: 'it', label: 'Italiano' },
  { id: 'ja', label: '日本語' },
  { id: 'ko', label: '한국어' },
  { id: 'zh', label: '中文' },
]
type Playing = {
  profile: string
  title?: Title
  episode?: Episode
  recording?: Recording
  live?: TvPlayback
  session?: PlaybackSession
  position: number
  duration: number
  key: string
  cues: Cue[]
  closed: boolean
  ended: boolean
  nativeCaptions?: boolean
  nativeSubtitles?: boolean
  /** Height cap applied to this playback's manifest; null is Auto. */
  cap?: number | null
  /** Shown when the decoder reports a picture above the cap. */
  capFallback?: (message: string) => void
  /** The exact file playing. Versioned playback saves progress against it. */
  fileId?: string
  /** One reviewed range of a combined file; its own clock, grant and position. */
  segmentId?: string | null
  /** One reviewed joined episode (docs/episode-parts.md); total clock, own grant. */
  partsId?: string | null
  /** Unique version identity (`file:<id>` or `segment:<id>`). */
  versionKey?: string
  version?: MediaVersion
  versions?: MediaVersionList
  /** Live pause/rewind for this lease; absent for every other playback. */
  shift?: LiveShift
  /** The live channel, for an explicit Retry after a recording needed its tuner. */
  channel?: TvChannel
  /** This playback's progress-save owner (src/lib/playback-progress.ts), set at its first save. */
  saveOwner?: string
  /** Known ownership or viewer loss: unsent saves are dropped and no final save is written. */
  lost?: boolean
  /** Recording only: this playback's own viewer lifetime and 15 s renewal timer. */
  viewer?: viewers.RecordingViewerLease
  /** VOD only: this attempt's confirmed source ownership and its 15 s renewal. */
  vod?: ownership.VodOwnershipLease
  /** Catch-up only (docs/provider-catchup.md): one finite lease; never saves progress. */
  catchup?: { attempt: catchup.CatchupAttempt; programme: TvCatchupProgramme; view: CatchupView }
}
/** Past programmes shown for one profile and channel, kept for Back from the player. */
type CatchupView = {
  profile: string
  channel: TvChannel
  status: TvCatchupStatus
  items: TvCatchupProgramme[]
  next: string | null
  focus: number
}
const matchState: Record<string, string> = {
  pending: 'Scheduling',
  scheduled: 'Scheduled',
  duplicate: 'Already covered',
  superseded: 'Replaced by guide change',
  skipped: 'Not scheduled',
}
const ruleStatus = (rule: DvrRule) =>
  !rule.enabled ? 'Disabled' : rule.status === 'blocked' ? 'Blocked' : 'Active'
/** Unvalidated field values kept while the viewer reviews the airing choice. */
type RuleDraft = {
  before: number | string
  after: number | string
  priority: number | string
  policy: DvrRuleAiringPolicy
}
type RuleEditDraft = RuleDraft & { title: string }
const ruleMatching = (policy: DvrRuleAiringPolicy) =>
  policy === 'guide-new-only'
    ? 'Guide episode labels are unverified, so Lantern has no series or episode identifiers. Only airings the guide labels as new are recorded; unknown, conflicting and repeat airings, renamed episodes, specials with a different title and other channels are not.'
    : 'Guide episode labels are unverified, so Lantern has no series or episode identifiers. Repeats with this title are recorded; renamed episodes, specials with a different title and other channels are not.'
type VodOptions = {
  position?: number
  audio?: number
  direct?: boolean
  fileId?: string
  /** Exact version to open (`file:<id>` or `segment:<id>`); wins over `fileId`. */
  versionKey?: string
  /** Embedded PGS stream of this exact file rendered into Auto video; file-local. */
  burnIn?: number | null
  /** All (default) or only that track's forced captions; explicit, reset with the track. */
  burnInMode?: BurnInSubtitleMode
  /** Exact caption choice to keep after a reopen ('off' or a track id). */
  subtitle?: string
}
/**
 * A watched-status page drawn from a copy the TV already holds. `unknown`
 * names a change whose outcome is not confirmed: `accepted` when the server
 * acknowledged it but the status could not be reloaded afterwards.
 */
type WatchedView = {
  title?: Title
  notice?: string
  unknown?: { intent: WatchedIntent; accepted: boolean }
  focus?: string
}

export class TvApp {
  private credentials: DeviceCredentials
  private remembered = false
  private recovering = false
  private token = ''
  private profile: Bootstrap['activeProfile'] = null
  private bootstrap: Bootstrap | null = null
  private generation = 0
  private programmeSearchLoads = 0
  private pairingTimer: ReturnType<typeof setTimeout> | null = null
  private heartbeat: ReturnType<typeof setInterval> | null = null
  private nextTimer: ReturnType<typeof setTimeout> | null = null
  private boundaryTimer: ReturnType<typeof setTimeout> | null = null
  private captionTimer: ReturnType<typeof setTimeout> | null = null
  private playing: Playing | null = null
  /** Recording viewer closes still awaiting their reply; never awaited by navigation. */
  private viewerCloses = new Set<Promise<void>>()
  /**
   * Ordered progress saves, one queue per profile, owned by this app. Its
   * sender never awaits access recovery: recovery can stop playback and drain
   * this queue, so it is scheduled instead of joined.
   */
  private progressWrites = new ProgressManager((write) => this.sendProgress(write))
  /** Outstanding VOD stops; dispose waits for them a bounded time. */
  private vodStops = new Set<Promise<void>>()
  /** Tuner policy choices kept across refusals and reloads, for one profile. */
  private tunerDraft: TunerPolicyDraft | null = null
  private native: SamsungPlayer | null = null
  private back: () => void = () => this.exit()
  private origin: string
  private preferences: Preferences = { subtitleLanguage: 'en', audioLanguage: 'original' }
  /** Positions saved on this TV per profile and version key, for version-switch prompts. */
  private versionPositions = new Map<
    string,
    { position: number; duration: number; completed: boolean }
  >()
  /**
   * Exact Auto output configurations AVPlay refused in this app run, per
   * profile (clients/tizen/capabilities.ts). Memory only; never persisted.
   */
  private decoderRefusals = new Map<string, Set<string>>()
  private error = document.getElementById('message')!
  private captions = document.getElementById('captions')!
  private root = document.getElementById('app')!
  private controls = document.getElementById('controls')!
  private position = document.getElementById('position')!
  private onKey = (event: KeyboardEvent) => this.key(event)
  private onHide = () => {
    void this.stop()
  }
  private onVisibility = () => {
    if (!document.hidden || !this.playing) return
    if (this.playing.live) void this.stop().then(() => this.channels())
    else if (this.playing.catchup) {
      const { programme, view } = this.playing.catchup
      void this.stop().then(() =>
        this.catchupStopped(programme, view, 'Catch-up stopped when Lantern was hidden. Choose Retry to play it again.'),
      )
    } else {
      this.native?.pause()
      void this.save(this.playing).catch(() => {})
    }
  }
  constructor(server: string) {
    this.origin = serverOrigin(server)
    let keymanager: KeyManager | undefined
    try {
      keymanager = window.tizen?.keymanager
    } catch {
      /* Secure persistence is optional. */
    }
    this.credentials = new DeviceCredentials(this.origin, keymanager)
    if (window.webapis?.avplay)
      this.native = new SamsungPlayer(window.webapis.avplay, this.origin, (enabled) => {
        const api = window.webapis?.appcommon
        if (api)
          api.setScreenSaver(
            enabled
              ? api.AppCommonScreenSaverState.SCREEN_SAVER_ON
              : api.AppCommonScreenSaverState.SCREEN_SAVER_OFF,
            () => {},
            () => {},
          )
      })
    const input = window.tizen?.tvinputdevice
    try {
      const supported = new Set(input?.getSupportedKeys().map((key) => key.name))
      for (const key of mediaKeys) if (supported.has(key)) input?.registerKey(key)
    } catch {
      /* Base arrows/Enter/Back are always available. */
    }
    document.addEventListener('keydown', this.onKey)
    document.addEventListener('visibilitychange', this.onVisibility)
    window.addEventListener('pagehide', this.onHide)
  }
  async dispose() {
    this.generation++
    if (this.pairingTimer) clearTimeout(this.pairingTimer)
    this.pairingTimer = null
    document.removeEventListener('keydown', this.onKey)
    document.removeEventListener('visibilitychange', this.onVisibility)
    window.removeEventListener('pagehide', this.onHide)
    await this.stop()
    // Bounded: a slow close drains on the server, which expires the viewer anyway.
    await Promise.race([
      (async () => {
        await Promise.all([...this.viewerCloses])
        // A confirmation still in flight adds its stop when it answers.
        while (this.vodStops.size) await Promise.all([...this.vodStops])
      })(),
      new Promise((done) => setTimeout(done, 2000)),
    ])
    this.token = ''
    this.profile = null
  }
  private async response(
    path: string,
    method = 'GET',
    data?: unknown,
    profile = this.profile?.id,
    authorization?: string,
  ) {
    const url = new URL(path.startsWith('/api/') ? path : `/api/${path}`, this.origin)
    if (url.origin !== this.origin || !url.pathname.startsWith('/api/'))
      throw new Error('Invalid Lantern resource.')
    const abort = new AbortController(),
      timeout = setTimeout(() => abort.abort(), 65000)
    try {
      const response = await fetch(url.href, {
        method,
        credentials: 'omit',
        redirect: 'error',
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
        signal: abort.signal,
        headers: {
          'Content-Type': 'application/json',
          'X-Lantern-Request': '1',
          ...(authorization
            ? { Authorization: authorization }
            : this.token
              ? { Authorization: `LanternDevice ${this.token}` }
              : {}),
          ...(profile ? { 'X-Lantern-Profile': profile } : {}),
        },
        ...(data === undefined ? {} : { body: JSON.stringify(data) }),
      })
      if (!response.ok) {
        const error = await response.json().catch(() => ({}))
        throw Object.assign(
          new Error(
            error.error ||
              'Lantern could not complete this request. Check your connection and profile.',
          ),
          {
            status: response.status,
            ...(typeof error.code === 'string' ? { code: error.code } : {}),
          },
        )
      }
      return response
    } finally {
      clearTimeout(timeout)
    }
  }
  private async request<T>(
    path: string,
    method = 'GET',
    data?: unknown,
    profile = this.profile?.id,
    authorization?: string,
  ): Promise<T> {
    const sentToken = this.token
    try {
      return await (await this.response(path, method, data, profile, authorization)).json()
    } catch (error) {
      const status = (error as { status?: number }).status
      if (
        sentToken &&
        this.token === sentToken &&
        !this.recovering &&
        !authorization &&
        !['bootstrap', 'profiles/select', 'profiles/clear'].includes(path) &&
        [401, 403, 409].includes(status ?? 0)
      )
        await this.recoverAccess(sentToken).catch(() => {})
      throw error
    }
  }
  private async recoverAccess(token: string) {
    this.recovering = true
    try {
      const next = await this.request<Bootstrap>('bootstrap')
      if (
        this.token !== token ||
        (next.profiles.length && next.activeProfile?.id === this.profile?.id)
      )
        return
      await this.stop()
      this.profile = null
      if (next.profiles.length) {
        this.bootstrap = next
        this.profiles()
      } else {
        await this.credentials.forget()
        this.token = ''
        this.remembered = false
        await this.start(true)
      }
    } finally {
      this.recovering = false
    }
  }
  private message(text: string) {
    this.error.textContent = text
  }
  private button(
    text: string,
    action: () => void | Promise<unknown>,
    parent: HTMLElement = this.root,
  ) {
    const button = element('button', text)
    button.onclick = () => {
      if (button.disabled) return
      button.disabled = true
      Promise.resolve()
        .then(action)
        .catch((e) => this.message((e as Error).message))
        .finally(() => {
          button.disabled = false
        })
    }
    parent.appendChild(button)
    return button
  }
  private page(
    title: string,
    back: () => void = () => {
      void this.library()
    },
  ) {
    this.generation++
    if (this.pairingTimer) clearTimeout(this.pairingTimer)
    this.pairingTimer = null
    clear(this.root)
    clear(this.controls)
    this.message('')
    this.root.hidden = false
    this.controls.hidden = true
    document.body.classList.remove('playing')
    document.documentElement.classList.remove('playing')
    this.back = back
    this.root.appendChild(element('h1', title))
    return this.generation
  }
  private focus() {
    this.root
      .querySelector<HTMLElement>(
        'button:not(:disabled),input:not(:disabled),select:not(:disabled)',
      )
      ?.focus()
  }
  private menu() {
    const nav = element('nav')
    this.root.appendChild(nav)
    this.button('Library', () => this.library(), nav)
    this.button('Watch next', () => this.watchNext(), nav)
    this.button('Recommendations', () => this.recommendations(), nav)
    this.button('Discover', () => this.discover(), nav)
    this.button('My list', () => this.savedTitles(), nav)
    this.button('Collections', () => this.collections(), nav)
    this.button('My requests', () => this.requests(), nav)
    this.button('Activity', () => this.inbox(), nav)
    this.button('Live TV', () => this.channels(), nav)
    this.button('Recordings', () => this.recordings(), nav)
    this.button('Playback settings', () => this.playbackSettings(), nav)
    this.button(
      `Switch profile · ${this.profile?.name}`,
      async () => {
        await this.stop()
        this.bootstrap = await this.request<Bootstrap>('profiles/clear', 'POST', {})
        this.profile = null
        this.profiles()
      },
      nav,
    )
    this.button(
      'Disconnect TV',
      async () => {
        await this.stop()
        await this.request('tv-devices/disconnect', 'POST', {})
        await this.credentials.forget()
        this.token = ''
        this.remembered = false
        this.profile = null
        await this.start(true)
      },
      nav,
    )
  }
  async start(forcePairing = false) {
    const version = this.page('Connect your TV', () => this.exit())
    if (!forcePairing) {
      const saved = await this.credentials.read()
      if (version !== this.generation) return
      if (saved) {
        this.token = saved.token
        try {
          const next = await this.request<Bootstrap>('bootstrap')
          if (version !== this.generation) return
          if (next.profiles.length) {
            this.bootstrap = await this.request<Bootstrap>('profiles/clear', 'POST', {})
            if (version !== this.generation) return
            this.profile = null
            this.remembered = true
            this.profiles()
            return
          }
          await this.credentials.forget()
          this.token = ''
          this.remembered = false
        } catch {
          this.message(
            'Cannot reach Lantern. Your saved TV sign-in is retained. Retry when the server is available.',
          )
          this.button('Retry connection', () => this.start())
          this.focus()
          return
        }
      }
    }
    this.root.appendChild(element('p', 'Connecting to ' + this.origin))
    const pair = await this.request<{ token: string; code: string; expiresAt: number }>(
      'tv-pairing',
      'POST',
      { label: 'Samsung TV' },
    )
    if (version !== this.generation) return
    this.root.appendChild(
      element(
        'p',
        'On your phone or computer, open Lantern → Library and settings → Connect a device.',
      ),
    )
    this.root.appendChild(
      element('p', pair.code.slice(0, 4) + ' ' + pair.code.slice(4), 'pair-code'),
    )
    this.root.appendChild(
      element('p', 'Check this code before confirming. It expires in five minutes.'),
    )
    const remember = element('input')
    remember.type = 'checkbox'
    remember.checked = this.credentials.available
    remember.disabled = !this.credentials.available
    const rememberLabel = element(
      'label',
      this.credentials.available
        ? 'Remember this TV securely '
        : 'Secure storage unavailable · connected for this visit only ',
    )
    remember.setAttribute('aria-label', 'Remember this TV securely')
    rememberLabel.appendChild(remember)
    this.root.appendChild(rememberLabel)
    this.button('Get a new code', () => this.start(true))
    this.focus()
    const poll = async () => {
      if (version !== this.generation) return
      if (Date.now() >= pair.expiresAt) {
        this.message('This code expired. Get a new code to connect.')
        return
      }
      try {
        const status = await this.request<{ state: string; expiresAt: number }>(
          'tv-pairing/status',
          'GET',
          undefined,
          undefined,
          `LanternPair ${pair.token}`,
        )
        if (version !== this.generation) return
        if (status.state === 'approved') {
          this.token = pair.token
          this.bootstrap = await this.request<Bootstrap>('bootstrap')
          if (remember.checked)
            this.remembered = await this.credentials.remember(pair.token, status.expiresAt)
          else {
            await this.credentials.forget()
            this.remembered = false
          }
          if (version === this.generation) {
            this.profiles()
            if (remember.checked && !this.remembered)
              this.message('Connected for this visit. Secure storage could not remember this TV.')
          }
          return
        }
      } catch {
        if (version === this.generation)
          this.message(
            'Waiting for the server. Check your connection; the code is still shown above.',
          )
      }
      if (version === this.generation)
        this.pairingTimer = setTimeout(() => {
          void poll()
        }, 2500)
    }
    void poll()
  }
  private profiles() {
    this.page('Who’s watching?', () => this.exit())
    const grid = element('div', '', 'grid')
    this.root.appendChild(grid)
    for (const profile of this.bootstrap?.profiles ?? [])
      this.button(
        profile.name + (profile.locked ? ' · PIN' : ''),
        () => {
          if (profile.locked) {
            this.page(`PIN for ${profile.name}`, () => this.profiles())
            const pin = element('input')
            pin.type = 'password'
            pin.inputMode = 'numeric'
            pin.maxLength = 8
            pin.setAttribute('aria-label', `PIN for ${profile.name}`)
            this.root.appendChild(pin)
            this.button('Unlock profile', async () => {
              const value = pin.value
              pin.value = ''
              await this.selectProfile(profile.id, value)
            })
            this.focus()
          } else return this.selectProfile(profile.id)
        },
        grid,
      )
    this.focus()
  }
  private async selectProfile(profileId: string, pin?: string) {
    this.bootstrap = await this.request<Bootstrap>('profiles/select', 'POST', { profileId, pin })
    this.profile = this.bootstrap.activeProfile
    if (!this.profile) throw new Error('Choose a valid profile.')
    this.preferences = await this.request<Preferences>('preferences')
    await this.library()
  }
  /** Returns false when the server accepted the save but could not store a quality cap field. */
  private async updatePreferences(input: Partial<Preferences>, profile = this.profile?.id) {
    if (!profile || this.profile?.id !== profile) throw new Error('Choose your profile again.')
    const token = this.token
    const saved = await this.request<Partial<Preferences> | null>(
      'preferences',
      'POST',
      input,
      profile,
    )
    if (this.profile?.id === profile && this.token === token)
      this.preferences = { ...this.preferences, ...input }
    // A server without these fields strips them from the save; keep the choice
    // in memory for this profile visit and tell the viewer instead of implying it persisted.
    return Object.values(qualityKey).every(
      (key) => !(key in input) || (!!saved && typeof saved === 'object' && key in saved),
    )
  }
  private unsavedQualityNotice(kind?: QualityKind) {
    return `${kind ? qualityName[kind] : 'Live TV and recording quality'} applies on this TV until you switch profile or restart: this Lantern server cannot save it yet.`
  }
  private async playbackSettings() {
    const navigation = await this.stopForNavigation()
    if (!navigation()) return
    const version = this.page('Playback settings')
    this.menu()
    const server = await this.request<Preferences>('preferences')
    if (version !== this.generation) return
    // Retain visit-only caps when this server does not store them.
    const visit: Partial<Preferences> = {}
    for (const key of Object.values(qualityKey))
      if (!(key in server) && key in this.preferences) visit[key] = this.preferences[key]
    const preferences: Preferences = { ...server, ...visit }
    this.preferences = preferences
    this.root.appendChild(
      element(
        'p',
        `Saved for ${this.profile!.name} across Lantern clients. Audio uses the source default when the preferred track is unavailable. Subtitles stay off when the exact language is unavailable.`,
      ),
    )
    const languages = (current: string, first: { id: string; label: string }) => {
      const choices = [first, ...languageOptions]
      if (!choices.some((choice) => choice.id === current))
        choices.push({ id: current, label: current })
      return choices
    }
    const audio = this.select(
        'Audio language',
        languages(preferences.audioLanguage, { id: 'original', label: 'Source default' }),
        preferences.audioLanguage,
        () => {},
        this.root,
      ),
      role = this.select(
        'Preferred audio role',
        [
          { id: 'main', label: 'Main' },
          { id: 'commentary', label: 'Commentary' },
          { id: 'description', label: 'Audio description' },
        ],
        preferences.audioRole ?? 'main',
        () => {},
        this.root,
      ),
      subtitles = this.select(
        'Subtitle language',
        languages(preferences.subtitleLanguage, { id: 'off', label: 'Off' }),
        preferences.subtitleLanguage,
        () => {},
        this.root,
      ),
      quality = this.select(
        'Film and series quality',
        qualityChoices(preferences.qualityCap),
        String(preferences.qualityCap ?? ''),
        () => {},
        this.root,
      ),
      currentLive = preferences.liveQualityCap ?? null,
      currentRecording = preferences.recordingQualityCap ?? null,
      liveQuality = this.select(
        qualityName.live,
        qualityChoices(currentLive),
        String(currentLive ?? ''),
        () => {},
        this.root,
      ),
      recordingQuality = this.select(
        qualityName.recording,
        qualityChoices(currentRecording),
        String(currentRecording ?? ''),
        () => {},
        this.root,
      )
    this.root.appendChild(
      element(
        'p',
        'Audio roles apply when the stream identifies them. Quality caps keep the picture at or below the chosen height. Live channels and recordings only offer versions their source declares; when none fits, the TV asks before playing at source quality.',
      ),
    )
    const profile = this.profile!.id
    this.button('Save playback settings', async () => {
      const cap = (value: string) => (value ? Number(value) : null)
      const input: Partial<Preferences> = {
        audioLanguage: audio.value,
        audioRole: role.value as PlaybackPreferences['audioRole'],
        subtitleLanguage: subtitles.value,
        qualityCap: cap(quality.value),
      }
      // Only send live/recording caps when they change, so unchanged settings
      // still save cleanly on a server that predates these fields.
      if (cap(liveQuality.value) !== (this.preferences.liveQualityCap ?? null))
        input.liveQualityCap = cap(liveQuality.value)
      if (cap(recordingQuality.value) !== (this.preferences.recordingQualityCap ?? null))
        input.recordingQualityCap = cap(recordingQuality.value)
      const stored = await this.updatePreferences(input, profile)
      if (version === this.generation)
        this.message(
          stored
            ? 'Playback settings saved.'
            : `Playback settings saved. ${this.unsavedQualityNotice()}`,
        )
    })
    this.focus()
  }
  /**
   * Title cards; `reasons` adds the server's recommendation reason when it has
   * one, and `caption` replaces the year and action line under the name.
   */
  private titleGrid(
    titles: Title[],
    reasons = false,
    caption = (title: Title) =>
      `${title.year} · ${title.available ? (title.position ? 'Resume' : 'Watch') : title.requested ? 'Requested' : 'Request'}`,
  ) {
    const grid = element('div', '', 'grid')
    this.root.appendChild(grid)
    for (const title of titles) {
      const card = this.button('', () => this.details(title.id), grid)
      card.className = 'card'
      if (title.poster) {
        const image = element('img')
        const url = new URL(title.poster, this.origin)
        if (url.origin === this.origin || url.origin === 'https://image.tmdb.org')
          image.src = url.href
        image.alt = ''
        card.appendChild(image)
      }
      card.appendChild(element('strong', title.name))
      card.appendChild(element('span', caption(title)))
      if (reasons && typeof title.reason === 'string' && title.reason) {
        // Its own line, so the reason reads apart from the year and action.
        const reason = card.appendChild(element('span', title.reason, 'reason'))
        reason.style.display = 'block'
      }
    }
    if (!titles.length) this.root.appendChild(element('p', 'No titles match.'))
    return grid
  }
  // ------------------------------------------------------------------ library
  /**
   * The applied Library search, filters and sort for one profile visit. The
   * visit is the selected profile object itself: choosing any profile again,
   * disconnecting or restarting the app starts from the default Library.
   */
  private libraryVisit: { visit: object; applied: shelf.LibraryCriteria } | null = null
  /** Counts Library loads so a late reply never replaces a newer one. */
  private libraryLoads = 0
  /** This visit's applied criteria (a copy); the defaults for a new visit. */
  private libraryApplied(): shelf.LibraryCriteria {
    const visit = this.profile
    if (!visit) return shelf.defaultCriteria()
    if (this.libraryVisit?.visit !== visit)
      this.libraryVisit = { visit, applied: shelf.defaultCriteria() }
    return { ...this.libraryVisit.applied }
  }
  /** Stores criteria for the visit that chose them; false once that visit is over. */
  private libraryApply(visit: object | null, criteria: shelf.LibraryCriteria) {
    if (!visit || visit !== this.profile) return false
    this.libraryVisit = { visit, applied: { ...criteria } }
    return true
  }
  /**
   * The Library: this profile's catalogue from GET catalogue, in the server's
   * order. Search (title names and descriptions) and Filters and sort send
   * the existing catalogue query fields; the server does all matching and
   * ordering. The default is the plain `catalogue` request: every title this
   * profile can see, newest release year first. Applied criteria stay for
   * this profile visit, so Back from title details keeps them. Browsing is
   * read-only and cards open the ordinary details. See docs/tizen-library.md.
   */
  private async library() {
    const navigation = await this.stopForNavigation()
    if (!navigation()) return
    const visit = this.profile,
      profile = visit?.id,
      who = visit?.name ?? 'this profile'
    const version = this.page('Your library.', () => this.exit())
    this.menu()
    const applied = this.libraryApplied()
    const label = element('label', 'Search your library '),
      input = element('input')
    input.type = 'search'
    input.maxLength = shelf.SEARCH_MAX
    input.value = applied.q
    input.setAttribute('aria-label', 'Search library')
    label.appendChild(input)
    this.root.appendChild(label)
    this.say('Search looks in title names and descriptions, together with your filters.')
    const panel = element('div', '', 'library-results')
    /**
     * Applies and loads criteria. Each press sends one request (its button
     * stays disabled until the reply); a newer load replaces an older one,
     * whose late reply is dropped.
     */
    const show = async (criteria: shelf.LibraryCriteria, from: 'page' | 'search' | 'panel') => {
      if (!this.shown(version, profile) || !this.libraryApply(visit, criteria)) return
      input.value = criteria.q
      await this.libraryResults(panel, criteria, version, visit!, who, from, {
        search: () => search,
        reload: (next, origin) => show(next, origin),
      })
    }
    const search = this.button('Search', () =>
      show(
        { ...this.libraryApplied(), q: input.value.trim().slice(0, shelf.SEARCH_MAX) },
        'search',
      ),
    )
    this.button('Filters and sort', () => this.libraryFilters())
    this.root.appendChild(panel)
    await show(applied, 'page')
  }
  /**
   * Draws one Library load into `panel`: the applied criteria, Clear buttons,
   * then the results, an empty state, or a failure with Retry. A reply for an
   * earlier page, profile or load is dropped, whether it resolves or rejects.
   * Loading, failures and unreadable replies are never shown as "no matches".
   */
  private async libraryResults(
    panel: HTMLElement,
    criteria: shelf.LibraryCriteria,
    version: number,
    visit: object,
    who: string,
    from: 'page' | 'search' | 'panel',
    page: {
      search: () => HTMLElement
      reload: (next: shelf.LibraryCriteria, from: 'panel') => Promise<void>
    },
  ) {
    const profile = this.profile?.id,
      ticket = ++this.libraryLoads
    const current = () =>
      this.shown(version, profile) && this.profile === visit && ticket === this.libraryLoads
    /** Keeps focus on Search: its press has been answered, so it is usable again. */
    const refocus = () => {
      const search = page.search() as HTMLButtonElement
      search.disabled = false
      search.focus()
    }
    clear(panel)
    this.message('')
    this.say(`Showing: ${shelf.criteriaSummary(criteria)}`, panel).setAttribute('role', 'status')
    const clears: HTMLElement[] = []
    if (criteria.q)
      clears.push(
        this.button('Clear search', () => page.reload({ ...criteria, q: '' }, 'panel'), panel),
      )
    if (shelf.filtersActive(criteria) || criteria.sort !== 'newest')
      clears.push(
        this.button(
          'Clear filters and sort',
          () => page.reload({ ...shelf.defaultCriteria(), q: criteria.q }, 'panel'),
          panel,
        ),
      )
    const status = this.say('Loading library…', panel)
    status.setAttribute('role', 'status')
    let reply: unknown,
      failure: Error | null = null
    try {
      reply = await this.request<unknown>(shelf.catalogueQuery(criteria), 'GET', undefined, profile)
    } catch (error) {
      failure = error as Error
    }
    if (!current()) return
    status.remove()
    const titles = failure ? null : shelf.parseTitles(reply)
    if (!titles) {
      if (failure) this.message(failure.message)
      this.say(
        failure
          ? 'Lantern could not load the library. Your search and filters are kept.'
          : 'Lantern could not read the library reply. Your search and filters are kept.',
        panel,
      )
      this.button('Retry', () => page.reload(criteria, 'panel'), panel).focus()
      return
    }
    if (!titles.length) {
      // An answered, empty result keeps its (empty) results grid, as the Library always has.
      const empty = element('div', '', 'grid')
      empty.setAttribute('aria-label', `Library for ${who}`)
      panel.appendChild(empty)
      this.say(
        shelf.isDefault(criteria)
          ? `No titles in the library for ${who} yet.`
          : `No titles match this search and these filters for ${who}.`,
        panel,
      )
      if (from === 'page') this.focus()
      else if (from === 'search') refocus()
      else (clears[0] ?? page.search()).focus()
      return
    }
    this.say(shelf.resultCount(titles.length), panel)
    const grid = this.titleGrid(titles)
    grid.setAttribute('aria-label', `Library for ${who}`)
    panel.appendChild(grid)
    if (from === 'page') this.focus()
    else if (from === 'search') refocus()
    else grid.querySelector<HTMLElement>('button')?.focus()
  }
  /**
   * Filters and sort for the Library. Choices are a draft: they load and
   * write nothing until Apply filters, and Cancel or Back discards them.
   * Genres, release years and media libraries come only from GET
   * catalogue/facets for this profile; a selected one the facets no longer
   * list stays selected and says so until it is changed. Every criterion is a
   * short list of buttons, so the remote never lands in a native select.
   */
  private async libraryFilters() {
    const navigation = await this.stopForNavigation()
    if (!navigation()) return
    const visit = this.profile,
      profile = visit?.id,
      who = visit?.name ?? 'this profile'
    const applied = this.libraryApplied()
    let draft: shelf.LibraryCriteria = { ...applied }
    let facets: shelf.LibraryFacets | 'loading' | 'failed' | 'unreadable' = 'loading'
    let showing: 'overview' | keyof typeof shelf.criterionHints = 'overview'
    const cancel = () => {
      void this.library()
    }
    const version = this.page('Filters and sort.', cancel)
    const heading = this.root.querySelector('h1')!
    const body = element('div', '', 'library-filters')
    this.root.appendChild(body)
    const here = () => this.shown(version, profile) && this.profile === visit
    const listed = () => (typeof facets === 'object' ? facets : null)
    const missing = {
      genre: () => !!draft.genre && !!listed() && !listed()!.genres.includes(draft.genre),
      year: () =>
        !!draft.year && !!listed() && !listed()!.years.some((y) => String(y) === draft.year),
      sourceLibrary: () =>
        !!draft.sourceLibrary &&
        !!listed() &&
        !listed()!.libraries.some((library) => library.id === draft.sourceLibrary),
    }
    const unlisted = (text: string, gone: boolean) =>
      gone ? `${text} · ${shelf.NO_LONGER_LISTED}` : text
    const libraryName = (library: shelf.LibraryFacet) =>
      library.available ? library.name : `${library.name} · offline right now`
    type Option = { label: string; selected: boolean; pick: () => void }
    const criteria: Record<
      keyof typeof shelf.criterionHints,
      { name: string; value: () => string; options: () => Option[] }
    > = {
      kind: {
        name: 'Type',
        value: () => shelf.kindLabel(draft.kind),
        options: () =>
          shelf.kindChoices.map(([id, label]) => ({
            label,
            selected: draft.kind === id,
            pick: () => (draft.kind = id),
          })),
      },
      available: {
        name: 'Availability',
        value: () => shelf.availableLabel(draft.available),
        options: () =>
          [false, true].map((on) => ({
            label: shelf.availableLabel(on),
            selected: draft.available === on,
            pick: () => (draft.available = on),
          })),
      },
      favorite: {
        name: 'Favourites',
        value: () => shelf.favoriteLabel(draft.favorite),
        options: () =>
          [false, true].map((on) => ({
            label: shelf.favoriteLabel(on),
            selected: draft.favorite === on,
            pick: () => (draft.favorite = on),
          })),
      },
      watched: {
        name: 'Viewing state',
        value: () => shelf.watchedLabel(draft.watched),
        options: () =>
          shelf.watchedChoices.map(([id, label]) => ({
            label,
            selected: draft.watched === id,
            pick: () => (draft.watched = id),
          })),
      },
      genre: {
        name: 'Genre',
        value: () => unlisted(draft.genre || 'Any genre', missing.genre()),
        options: () => {
          const names = listed()?.genres ?? []
          const shown =
            draft.genre && !names.includes(draft.genre) ? [draft.genre, ...names] : names
          return [
            { label: 'Any genre', selected: !draft.genre, pick: () => (draft.genre = '') },
            ...shown.map((genre) => ({
              label: unlisted(genre, genre === draft.genre && missing.genre()),
              selected: draft.genre === genre,
              pick: () => (draft.genre = genre),
            })),
          ]
        },
      },
      year: {
        name: 'Release year',
        value: () => unlisted(draft.year || 'Any year', missing.year()),
        options: () => {
          const years = (listed()?.years ?? []).map(String)
          const shown = draft.year && !years.includes(draft.year) ? [draft.year, ...years] : years
          return [
            { label: 'Any year', selected: !draft.year, pick: () => (draft.year = '') },
            ...shown.map((year) => ({
              label: unlisted(year, year === draft.year && missing.year()),
              selected: draft.year === year,
              pick: () => (draft.year = year),
            })),
          ]
        },
      },
      sourceLibrary: {
        name: 'Media library',
        value: () =>
          unlisted(
            draft.sourceLibrary ? draft.sourceLibraryName || draft.sourceLibrary : 'All libraries',
            missing.sourceLibrary(),
          ),
        options: () => {
          const libraries = listed()?.libraries ?? []
          const kept =
            draft.sourceLibrary && !libraries.some((l) => l.id === draft.sourceLibrary)
              ? [
                  {
                    label: unlisted(
                      draft.sourceLibraryName || draft.sourceLibrary,
                      missing.sourceLibrary(),
                    ),
                    selected: true,
                    pick: () => {},
                  },
                ]
              : []
          return [
            {
              label: 'All libraries',
              selected: !draft.sourceLibrary,
              pick: () => {
                draft.sourceLibrary = ''
                draft.sourceLibraryName = ''
              },
            },
            ...kept,
            ...libraries.map((library) => ({
              label: libraryName(library),
              selected: draft.sourceLibrary === library.id,
              pick: () => {
                draft.sourceLibrary = library.id
                draft.sourceLibraryName = library.name
              },
            })),
          ]
        },
      },
      catalogued: {
        name: 'Catalogued files',
        value: () => shelf.cataloguedLabel(draft.catalogued),
        options: () =>
          [false, true].map((on) => ({
            label: shelf.cataloguedLabel(on),
            selected: draft.catalogued === on,
            pick: () => (draft.catalogued = on),
          })),
      },
      sort: {
        name: 'Sort',
        value: () => shelf.sortLabel(draft.sort),
        options: () =>
          shelf.sortChoices.map(([id, label]) => ({
            label,
            selected: draft.sort === id,
            pick: () => (draft.sort = id),
          })),
      },
    }
    const faceted = new Set(['genre', 'year', 'sourceLibrary'])
    const facetNotice = () =>
      facets === 'loading'
        ? 'Loading genres, release years and media libraries…'
        : facets === 'failed'
          ? 'Lantern could not load genres, release years and media libraries. The other choices still work.'
          : facets === 'unreadable'
            ? 'Lantern could not read genres, release years and media libraries. The other choices still work.'
            : ''
    const loadFacets = async () => {
      facets = 'loading'
      redraw()
      let reply: unknown,
        failed = false
      try {
        reply = await this.request<unknown>('catalogue/facets', 'GET', undefined, profile)
      } catch (error) {
        failed = true
        if (here()) this.message((error as Error).message)
      }
      if (!here()) return
      facets = failed ? 'failed' : (shelf.parseFacets(reply) ?? 'unreadable')
      if (!failed) this.message('')
      // A listed library keeps its current name; an unlisted one keeps the name it was chosen under.
      const named = listed()?.libraries.find((library) => library.id === draft.sourceLibrary)
      if (named) draft.sourceLibraryName = named.name
      redraw()
    }
    const focusKey = () => (document.activeElement as HTMLElement | null)?.dataset?.key
    const redraw = () => {
      if (!here()) return
      const key = focusKey()
      if (showing === 'overview') overview(key)
      else choose(showing, key)
    }
    const overview = (key?: string) => {
      showing = 'overview'
      this.back = cancel
      heading.textContent = 'Filters and sort.'
      clear(body)
      this.say(`Applied now: ${shelf.criteriaSummary(applied)}`, body)
      this.say(`Your choices: ${shelf.criteriaSummary(draft)}`, body).setAttribute('role', 'status')
      this.say('Nothing changes until you choose Apply filters.', body)
      const notice = facetNotice()
      if (notice) this.say(notice, body).setAttribute('role', 'status')
      if (facets === 'failed' || facets === 'unreadable') {
        const retry = this.button('Retry loading choices', loadFacets, body)
        retry.dataset.key = 'retry'
      }
      if (missing.genre() || missing.year() || missing.sourceLibrary())
        this.say(
          `Some choices are no longer listed for ${who}. They still apply until you change them.`,
          body,
        )
      for (const [id, criterion] of Object.entries(criteria)) {
        const button = this.button(
          `${criterion.name} · ${criterion.value()}`,
          () => choose(id as keyof typeof criteria),
          body,
        )
        button.dataset.key = id
      }
      const apply = this.button(
        'Apply filters',
        async () => {
          if (!here() || !this.libraryApply(visit, draft)) return
          await this.library()
        },
        body,
      )
      apply.dataset.key = 'apply'
      const reset = this.button(
        'Reset choices to defaults',
        () => {
          draft = { ...shelf.defaultCriteria(), q: draft.q }
          overview('reset')
        },
        body,
      )
      reset.dataset.key = 'reset'
      this.button('Cancel', cancel, body).dataset.key = 'cancel'
      const target =
        (key && body.querySelector<HTMLElement>(`[data-key="${key}"]`)) ||
        body.querySelector<HTMLElement>('[data-key="kind"]')
      target?.focus()
    }
    const choose = (id: keyof typeof criteria, key?: string) => {
      showing = id
      const back = () => overview(id)
      this.back = back
      clear(body)
      const criterion = criteria[id]
      heading.textContent = `${criterion.name}.`
      this.say(shelf.criterionHints[id], body)
      if (faceted.has(id)) {
        const notice = facetNotice()
        if (notice) this.say(notice, body).setAttribute('role', 'status')
        if (id === 'sourceLibrary' && listed() && !listed()!.libraries.length)
          this.say(`No media libraries are listed for ${who}.`, body)
      }
      let selected: HTMLElement | null = null
      for (const [index, option] of criterion.options().entries()) {
        const button = this.button(
          option.selected ? `${option.label} · Selected` : option.label,
          () => {
            option.pick()
            overview(id)
          },
          body,
        )
        button.setAttribute('aria-pressed', String(option.selected))
        button.dataset.key = `option-${index}`
        if (option.selected) selected ??= button
      }
      if (faceted.has(id) && (facets === 'failed' || facets === 'unreadable'))
        this.button('Retry loading choices', loadFacets, body).dataset.key = 'retry'
      this.button('Back to filters', back, body).dataset.key = 'done'
      const target = (key && body.querySelector<HTMLElement>(`[data-key="${key}"]`)) || selected
      target?.focus()
    }
    overview()
    await loadFacets()
  }
  private async savedTitles() {
    const version = this.page('My list.')
    this.menu()
    const titles = await this.request<Title[]>('list')
    if (version !== this.generation) return
    this.titleGrid(titles)
    this.focus()
  }
  private async discover(q = '', page = 1) {
    const version = this.page('Discover.')
    this.menu()
    const data = await this.request<Discovery>(
      `discovery?${new URLSearchParams({ q, page: String(page) })}`,
    )
    if (version !== this.generation) return
    if (!data.configured) {
      this.root.appendChild(
        element(
          'p',
          'Discover needs a TMDB connection on the server. Browse your existing library instead.',
        ),
      )
      this.focus()
      return
    }
    const input = element('input')
    input.type = 'search'
    input.value = q
    input.setAttribute('aria-label', 'Search films and series')
    this.root.appendChild(input)
    this.button('Search', () => this.discover(input.value))
    for (const item of data.results)
      this.button(`${item.name} · ${item.year} · ${item.kind}`, async () => {
        if (item.titleId) return this.details(item.titleId)
        const title = await this.request<Title>('metadata/import', 'POST', {
          kind: item.kind,
          providerId: item.providerId,
        })
        await this.details(title.id)
      })
    if (data.restricted)
      this.root.appendChild(
        element('p', 'This profile sees only titles already classified for its content limit.'),
      )
    if (page > 1) this.button('Previous page', () => this.discover(q, page - 1))
    if (page < data.pages) this.button('Next page', () => this.discover(q, page + 1))
    this.focus()
  }
  private async details(id: string) {
    const navigation = await this.stopForNavigation()
    if (!navigation()) return
    const version = this.page('Loading title…')
    const title = await this.request<Title>(`titles/${encodeURIComponent(id)}`)
    if (version !== this.generation) return
    this.page(title.name)
    this.root.appendChild(
      element(
        'p',
        `${title.year} · ${title.ageRating == null ? 'Unclassified' : title.ageRating + '+'}`,
      ),
    )
    this.root.appendChild(element('p', title.overview))
    const episode = title.episodes.find((e) => e.id === title.playEpisodeId)
    if (title.kind === 'movie' ? title.fileId : episode && isPlayable(episode)) {
      this.button(title.position && !title.completed ? 'Resume' : 'Play', () =>
        this.playVod(title, episode),
      )
      const shown = this.generation,
        versions = await this.versions(title, episode).catch(() => null)
      if (shown !== this.generation) return
      if (versions && versions.versions.length > 1)
        this.button('Choose version', () => this.chooseVersion(title, episode, versions))
    }
    // A request may cover only some seasons; its details show the exact scope.
    if (title.requested) {
      this.button('Track request', () => this.requestDetails(id))
      if (title.kind === 'series' && this.profile?.canRequest)
        this.button('Change requested seasons', () => this.confirmRequest(title))
    } else if (this.profile?.canRequest)
      this.button('Request to watch', () => this.confirmRequest(title))
    else this.root.appendChild(element('p', 'Requests are disabled for this profile.'))
    this.button(title.inList ? 'Remove from my list' : 'Save to my list', async () => {
      await this.request(`list/${id}`, 'POST', {})
      await this.details(id)
    })
    this.button(title.favorite ? 'Remove favourite' : 'Favourite', async () => {
      await this.request(`favorites/${id}`, 'POST', { favorite: !title.favorite })
      await this.details(id)
    })
    // Offered for every accessible title, including ones without files; it never plays.
    this.button(`Watched status · ${watchedSummary(title)}`, () => this.watchedStatus(id))
    this.button('Manage collections', () => this.manageCollections(title))
    // Offered for every accessible title, including ones without files.
    this.button('Recommendation feedback', () => this.recommendationFeedback(title))
    // Offered even when nothing is playable: a missing file is a problem to report.
    this.button('Report a problem', () => this.reportProblem(title.id))
    // Native-administrator permanent protection (docs/media-protections-ui.md).
    if (this.nativeAdmin() && !title.sample)
      this.button('Permanent protection', () => this.keepMenu(title))
    // Native-episode recording rules (docs/dvr-episode-identity.md).
    if (
      title.kind === 'series' &&
      !title.sample &&
      this.profile?.canRecord &&
      this.profile.accountId !== 'demo-household'
    )
      this.button('Episode recording rules', () => this.episodeRules(title.id, title.name))
    for (const episode of title.episodes) {
      const b = this.button(
        `S${episode.season} E${episode.number} · ${episode.name}${episode.completed ? ' · Watched' : ''}${isPlayable(episode) ? '' : ' · Unavailable'}`,
        () => this.playVod(title, episode),
      )
      b.disabled = !isPlayable(episode)
    }
    for (const season of title.seasons.filter((season) => !season.loaded))
      this.button(`Load Season ${season.number} episodes`, async () => {
        await this.request(`metadata/${title.id}/seasons/${season.number}`, 'POST', {})
        await this.details(title.id)
      })
    this.button('Back to library', () => this.library())
    this.focus()
  }
  /** True while this page and profile are still the ones on screen. */
  private shown(version: number, profile: string | undefined) {
    return version === this.generation && !!profile && this.profile?.id === profile
  }
  /** Request-page failures belong to the page and profile that started them. */
  private async requestPageData<T>(path: string, version: number, profile: string | undefined) {
    try {
      const data = await this.request<T>(path, 'GET', undefined, profile)
      return this.shown(version, profile) ? data : null
    } catch (error) {
      if (this.shown(version, profile)) this.message((error as Error).message)
      return null
    }
  }
  /** A remote-friendly toggle: acts synchronously and keeps focus where it is. */
  private toggle(action: () => void, parent: HTMLElement) {
    const button = element('button')
    button.type = 'button'
    button.onclick = () => {
      if (!button.disabled) action()
    }
    parent.appendChild(button)
    return button
  }
  // ------------------------------------------------------- permanent protection
  /**
   * Native-administrator permanent keeps (docs/media-protections-ui.md): the
   * title, a bounded page of its known native episodes, and the files of the
   * chosen item. Metadata only; the server stays authoritative throughout.
   */
  private keepMenu(title: Title, start = 0) {
    const back = () => this.keepMenu(title, start)
    this.page(`Permanent protection · ${title.name}`, () => {
      void this.details(title.id)
    })
    this.root.appendChild(element('p', KEEP_INTRO))
    this.button(`Title · ${title.name}`, () =>
      this.keepScope({ kind: 'title', id: title.id }, `Title · ${title.name}`, back),
    )
    if (title.kind === 'series') {
      const page = keepEpisodePage(title.episodes, start)
      if (!page.items.length) this.root.appendChild(element('p', 'No known episodes.'))
      for (const episode of page.items)
        this.button(`Episode · S${episode.season} E${episode.number} · ${episode.name}`, () =>
          this.keepItem(title, episode, page.from),
        )
      if (page.previous !== null)
        this.button('Earlier episodes', () => this.keepMenu(title, page.previous!))
      if (page.next !== null) this.button('More episodes', () => this.keepMenu(title, page.next!))
      this.button('Back to title', () => this.details(title.id))
      this.focus()
      return
    }
    void this.keepFiles(title, undefined, back, () => this.details(title.id), 'Back to title')
  }
  private keepItem(title: Title, episode: Episode, start: number) {
    const back = () => this.keepItem(title, episode, start)
    const label = `Episode · S${episode.season} E${episode.number} · ${episode.name}`
    this.page(`Permanent protection · ${title.name}`, () => {
      this.keepMenu(title, start)
    })
    this.button(label, () => this.keepScope({ kind: 'episode', id: episode.id }, label, back))
    void this.keepFiles(title, episode, back, () => this.keepMenu(title, start), 'Back to episodes')
  }
  /** Appends the item's available files, then the way back, on the page still shown. */
  private async keepFiles(
    title: Title,
    episode: Episode | undefined,
    back: () => void,
    leave: () => unknown,
    leaveLabel: string,
  ) {
    const alive = this.pageGuard()
    const waiting = element('p', 'Listing files…')
    this.root.appendChild(waiting)
    let list: MediaVersionList | null = null,
      failure = ''
    try {
      list = await this.versions(title, episode)
    } catch (e) {
      failure = (e as Error).message
    }
    if (!alive()) return
    waiting.remove()
    const files = keepFileChoices(list)
    if (failure)
      this.root.appendChild(element('p', `Lantern could not list these files. ${failure}`))
    else if (!files.length)
      this.root.appendChild(element('p', 'No available file is catalogued here.'))
    for (const file of files)
      this.button(file.label, () =>
        this.keepScope({ kind: 'file', id: file.fileId }, file.label, back),
      )
    this.button(leaveLabel, () => void leave())
    this.focus()
  }
  private focusLabel(label?: string) {
    const target = label
      ? Array.from(this.root.querySelectorAll('button')).find(
          (b) => b.textContent === label && !b.disabled,
        )
      : undefined
    if (target) target.focus()
    else this.focus()
  }
  /** Disables every control while one write runs; the next page replaces them. */
  private lockKeepPage() {
    for (const button of Array.from(this.root.querySelectorAll('button'))) button.disabled = true
  }
  /**
   * One scope's protection. Loading or unreadable status is never shown as
   * unprotected. An unknown keep offers only the exact retry, a reload or an
   * explicit Leave; remote Back does not discard it.
   */
  private async keepScope(
    scope: MediaKeepScope,
    label: string,
    back: () => unknown,
    view: { status?: MediaKeepStatus; notice?: string; unknown?: KeepUnknown; focus?: string } = {},
  ) {
    const leave = () => void back()
    const unknown = view.unknown?.kind === 'keep' ? view.unknown : null
    this.page(label, () => {
      if (unknown) this.message(KEEP_BACK_BLOCKED)
      else leave()
    })
    const profile = this.profile?.id
    const alive = this.pageGuard()
    const line = (text: string) => this.root.appendChild(element('p', text))
    if (unknown) {
      line(KEEP_UNKNOWN_KEEP)
      if (view.notice) line(view.notice)
      this.button('Send the same keep again', () =>
        this.keepSend(scope, label, back, unknown.body, true),
      )
      this.button('Reload protection', () => this.keepReload(scope, label, back, unknown))
      this.button('Leave (outcome stays unconfirmed)', leave)
      this.focusLabel(view.focus)
      return
    }
    let status = view.status
    if (!status) {
      const waiting = line('Checking permanent protection…')
      try {
        status = readKeepStatus(
          await this.request<unknown>(keepStatusPath(scope), 'GET', undefined, profile),
          scope,
        )
      } catch (e) {
        if (!alive()) return
        waiting.remove()
        line(
          `Lantern could not read this protection, so it is not known whether it is kept. ${(e as Error).message}`,
        )
        if (view.notice) line(view.notice)
        this.button('Read protection again', () => this.keepScope(scope, label, back))
        this.button('Back', leave)
        this.focusLabel(view.focus)
        return
      }
      if (!alive()) return
      waiting.remove()
    }
    const state = status
    for (const text of keepStatusLines(state)) line(text)
    if (view.notice) line(view.notice)
    if (state.kept)
      this.button('Review removing this keep', () => this.keepPreview(scope, label, back, state))
    else
      this.button('Keep permanently', () =>
        this.keepSend(
          scope,
          label,
          back,
          { scope, expectedRevision: state.revision, requestId: newKeepRequestId(), note: '' },
          false,
        ),
      )
    this.button('Refresh protection', () => this.keepScope(scope, label, back))
    this.button('Back', leave)
    this.focusLabel(view.focus)
  }
  /** Sends exactly this positive keep; a retry repeats the same request ID and body. */
  private async keepSend(
    scope: MediaKeepScope,
    label: string,
    back: () => unknown,
    body: KeepBody,
    retry: boolean,
  ) {
    const alive = this.pageGuard(),
      profile = this.profile?.id
    this.lockKeepPage()
    let receipt: ReturnType<typeof readKeepReceipt>
    try {
      receipt = readKeepReceipt(
        await this.request<unknown>(`${KEEP_PATH}/keep`, 'POST', body, profile),
        scope,
      )
    } catch (e) {
      if (!alive()) return
      const unknown: KeepUnknown = { kind: 'keep', body }
      if (uncertainKeepOutcome(e))
        return this.keepScope(scope, label, back, {
          unknown,
          notice: retry ? 'Lantern still did not confirm this keep.' : '',
          focus: 'Send the same keep again',
        })
      if (retry)
        return this.keepScope(scope, label, back, {
          unknown,
          notice: keepRefusedRetry((e as Error).message),
          focus: 'Reload protection',
        })
      return this.keepScope(scope, label, back, {
        notice: (e as Error).message,
        focus: 'Keep permanently',
      })
    }
    if (!alive()) return
    await this.keepScope(scope, label, back, {
      status: receipt.status,
      notice: keepReceiptText(receipt),
      focus: keepPrimaryLabel(receipt.status),
    })
  }
  /** Reads current protection to resolve an unknown outcome; a failed read keeps it unknown. */
  private async keepReload(
    scope: MediaKeepScope,
    label: string,
    back: () => unknown,
    unknown: KeepUnknown,
    acknowledged = false,
  ) {
    const alive = this.pageGuard(),
      profile = this.profile?.id
    this.lockKeepPage()
    let status: MediaKeepStatus
    try {
      status = readKeepStatus(
        await this.request<unknown>(keepStatusPath(scope), 'GET', undefined, profile),
        scope,
      )
    } catch {
      if (!alive()) return
      if (unknown.kind === 'keep')
        return this.keepScope(scope, label, back, {
          unknown,
          notice: KEEP_RELOAD_FAILED,
          focus: 'Reload protection',
        })
      return this.keepReview(scope, label, back, unknown.review, {
        unknown: true,
        acknowledged,
        notice: KEEP_RELOAD_FAILED,
        focus: 'Reload protection',
      })
    }
    if (!alive()) return
    await this.keepScope(scope, label, back, {
      status,
      notice: KEEP_RELOADED,
      focus: keepPrimaryLabel(status),
    })
  }
  private async keepPreview(
    scope: MediaKeepScope,
    label: string,
    back: () => unknown,
    status: MediaKeepStatus,
  ) {
    const alive = this.pageGuard(),
      profile = this.profile?.id
    this.lockKeepPage()
    let preview: MediaKeepReleasePreview
    try {
      preview = readKeepPreview(
        await this.request<unknown>(
          `${KEEP_PATH}/release-previews`,
          'POST',
          { scope, expectedRevision: status.revision, note: '' },
          profile,
        ),
        scope,
      )
    } catch (e) {
      if (!alive()) return
      return this.keepScope(scope, label, back, {
        notice: uncertainKeepOutcome(e)
          ? 'Lantern could not prepare the review. The keep is unchanged; try again.'
          : (e as Error).message,
        focus: 'Review removing this keep',
      })
    }
    if (alive()) this.keepReview(scope, label, back, preview)
  }
  /** Server facts and explanation first; the safe choice comes first and takes focus. */
  private keepReview(
    scope: MediaKeepScope,
    label: string,
    back: () => unknown,
    preview: MediaKeepReleasePreview,
    view: { unknown?: boolean; acknowledged?: boolean; notice?: string; focus?: string } = {},
  ) {
    const unknown = !!view.unknown
    let acknowledged = !!view.acknowledged
    const keepCurrent = () =>
      this.keepScope(scope, label, back, { focus: 'Review removing this keep' })
    this.page('Review removing a permanent keep', () => {
      if (unknown) this.message(KEEP_BACK_BLOCKED)
      else void keepCurrent()
    })
    const line = (text: string) => this.root.appendChild(element('p', text))
    line(label)
    line(`This removes only the keep set directly on this ${scope.kind}. ${preview.explanation}`)
    for (const text of keepStatusLines(preview.status)) line(text)
    line(`This review expires at ${new Date(preview.expiresAt).toLocaleString()}.`)
    if (unknown) line(KEEP_UNKNOWN_RELEASE)
    if (view.notice) line(view.notice)
    if (!unknown) this.button('Keep current protection', keepCurrent)
    const ackLabel = () =>
      `${acknowledged ? 'Acknowledged' : 'Not acknowledged'} · Removing this keep may let a future, separately reviewed cleanup act on this ${scope.kind}`
    const ack = this.toggle(() => {
      acknowledged = !acknowledged
      ack.textContent = ackLabel()
    }, this.root)
    ack.textContent = ackLabel()
    this.button(unknown ? 'Confirm this removal again' : 'Remove this keep', () => {
      if (!acknowledged) throw new Error('Acknowledge what removing this keep means first.')
      return this.keepConfirm(scope, label, back, preview, unknown)
    })
    if (unknown) {
      this.button('Reload protection', () =>
        this.keepReload(scope, label, back, { kind: 'release', review: preview }, acknowledged),
      )
      this.button('Leave (outcome stays unconfirmed)', () => void back())
    }
    this.focusLabel(view.focus)
  }
  /** Confirms exactly this review; repeating it is safe and never reapplies an old removal. */
  private async keepConfirm(
    scope: MediaKeepScope,
    label: string,
    back: () => unknown,
    preview: MediaKeepReleasePreview,
    retry: boolean,
  ) {
    const alive = this.pageGuard(),
      profile = this.profile?.id
    this.lockKeepPage()
    let receipt: ReturnType<typeof readKeepReceipt>
    try {
      receipt = readKeepReceipt(
        await this.request<unknown>(
          `${KEEP_PATH}/release-previews/${preview.id}/confirm`,
          'POST',
          { digest: preview.digest, acknowledge: true },
          profile,
        ),
        scope,
      )
    } catch (e) {
      if (!alive()) return
      if (uncertainKeepOutcome(e))
        return this.keepReview(scope, label, back, preview, {
          unknown: true,
          acknowledged: true,
          notice: retry ? 'Lantern still did not confirm this removal.' : '',
          focus: 'Confirm this removal again',
        })
      if (retry)
        return this.keepReview(scope, label, back, preview, {
          unknown: true,
          acknowledged: true,
          notice: keepRefusedRetry((e as Error).message),
          focus: 'Reload protection',
        })
      // Definite refusal (expired, changed or stale): nothing was removed.
      return this.keepScope(scope, label, back, { notice: (e as Error).message })
    }
    if (!alive()) return
    await this.keepScope(scope, label, back, {
      status: receipt.status,
      notice: releaseReceiptText(receipt),
      focus: keepPrimaryLabel(receipt.status),
    })
  }
  /**
   * Request editor. A film keeps the ordinary confirmation; a series chooses
   * all seasons (including future additions) or an exact nonempty set of its
   * known native seasons. It opens on this profile's existing scope, follows
   * the web dialog's update/re-request rules and sends only an allowed, changed
   * choice. The server stays authoritative for permissions, allowance and seasons.
   */
  private async confirmRequest(
    title: Title,
    back: () => void = () => {
      void this.details(title.id)
    },
  ) {
    const profile = this.profile?.id,
      who = this.profile?.name ?? 'this profile'
    const loading = this.page('Checking your request…', back)
    const context = await this.requestPageData<RequestContext>(
      `requests/${encodeURIComponent(title.id)}/context`,
      loading,
      profile,
    )
    if (!context) return
    const existing = context.existing,
      active = activeRequest(existing),
      series = title.kind === 'series'
    const version = this.page(
      active
        ? `Change your request for ${title.name}?`
        : existing
          ? `Request ${title.name} again?`
          : `Request ${title.name}?`,
      back,
    )
    const say = (text: string) => this.root.appendChild(element('p', text))
    let chosen: SeasonScope = series ? (existing?.seasons ?? null) : null,
      busy = false
    say(`For ${who}. ${title.year} · ${series ? 'Series' : 'Film'}.`)
    if (existing) {
      say(
        `Current request: ${series ? `${scopeSummary(existing.seasons)} · ` : ''}${statusLabel(existing.status)}`,
      )
      say(`Availability: ${availabilityLabel(existing)}`)
    }
    const options = series ? seasonOptions(title, existing?.seasons ?? null) : [],
      listed = options.filter((option) => option.listed).map((option) => option.number)
    const seasonButtons: [(typeof options)[number], HTMLButtonElement][] = []
    let all: HTMLButtonElement | null = null,
      pick: HTMLButtonElement | null = null
    const render = () => {
      const plan = requestPlan(title, context, chosen)
      if (all && pick) {
        all.textContent = `${allSeasonsLabel}${chosen === null ? ' · Selected' : ''}`
        all.setAttribute('aria-pressed', String(chosen === null))
        all.disabled = busy
        pick.textContent = `Choose seasons${chosen === null ? '' : ' · Selected'}`
        pick.setAttribute('aria-pressed', String(chosen !== null))
        pick.disabled = busy || !options.length
      }
      for (const [option, button] of seasonButtons) {
        const included = chosen?.includes(option.number) ?? false
        button.hidden = chosen === null
        button.disabled = busy
        button.setAttribute('aria-pressed', String(included))
        button.textContent = `${option.label} · ${
          option.listed
            ? `${option.available} of ${option.total} episodes available`
            : 'no longer listed for this series'
        } · ${included ? 'Included' : 'Not included'}`
      }
      summary.textContent = series
        ? `Request scope: ${plan.seasons === null ? allSeasonsLabel : plan.seasons.length ? scopeSummary(plan.seasons) : 'no seasons chosen'}`
        : 'Request scope: this film'
      problem.textContent = plan.blocked ?? ''
      confirm.textContent = busy
        ? plan.mode === 'update'
          ? 'Updating request…'
          : 'Saving request…'
        : plan.label
      confirm.disabled = busy || !!plan.blocked
      return plan
    }
    if (series) {
      this.root.appendChild(element('h2', 'Which seasons?'))
      const group = element('div')
      group.setAttribute('role', 'group')
      group.setAttribute('aria-label', 'Requested seasons')
      this.root.appendChild(group)
      all = this.toggle(() => {
        chosen = null
        render()
      }, group)
      pick = this.toggle(() => {
        if (chosen === null) chosen = existing?.seasons ? [...existing.seasons] : [...listed]
        render()
      }, group)
      for (const option of options)
        seasonButtons.push([
          option,
          this.toggle(() => {
            if (chosen === null) return
            chosen = chosen.includes(option.number)
              ? chosen.filter((season) => season !== option.number)
              : [...chosen, option.number]
            render()
          }, group),
        ])
      if (!options.length)
        say(
          'No seasons are listed for this series yet. You can request all seasons, including future additions.',
        )
    }
    const summary = element('p')
    summary.setAttribute('role', 'status')
    this.root.appendChild(summary)
    say(
      context.requiresApproval
        ? active
          ? 'Changing this request sends it for household approval again.'
          : 'New requests in this household need administrator approval.'
        : 'Your request belongs to this profile. Once available, the title is shared with everyone who can access it.',
    )
    if (context.alsoWanted > 0)
      say(
        `${context.alsoWanted} other ${context.alsoWanted === 1 ? 'profile wants' : 'profiles want'} this too. Your interest is kept separately.`,
      )
    say(
      `${context.allowance.remaining} of ${context.allowance.limit} household requests remaining over the last 24 hours. ${
        context.countsAgainstAllowance
          ? 'Saving uses one request.'
          : 'This title is already counted; saving uses no extra request.'
      }`,
    )
    if (context.allowance.remaining === 0 && context.allowance.resetsAt)
      say(`The next allowance becomes available ${requestDate(context.allowance.resetsAt, true)}.`)
    say(
      this.bootstrap?.acquisition
        ? 'Saving records your request. Approved requests follow the household acquisition settings; nothing becomes playable until files are imported.'
        : 'Saving records your request. Acquisition is not connected, so this does not start a download.',
    )
    const problem = element('p')
    problem.setAttribute('role', 'alert')
    this.root.appendChild(problem)
    const confirm = element('button')
    const submit = async () => {
      if (busy || !this.shown(version, profile)) return
      const plan = requestPlan(title, context, chosen)
      if (plan.blocked) return
      busy = true
      render()
      this.message('')
      try {
        const saved = await this.request<RequestItem>(
          `requests/${encodeURIComponent(title.id)}`,
          'POST',
          { seasons: plan.seasons },
          profile,
        )
        if (!this.shown(version, profile)) return
        const pending = saved.review.state === 'pending'
        this.showRequest(
          saved,
          plan.mode === 'update'
            ? pending
              ? 'Request updated. The change is awaiting household approval.'
              : 'Request updated.'
            : pending
              ? `Request saved for ${who}. It is awaiting household approval.`
              : `Request saved for ${who}.`,
        )
      } catch (e) {
        if (!this.shown(version, profile)) return
        busy = false
        render()
        this.message((e as Error).message)
        ;(confirm.disabled ? cancel : confirm).focus()
      }
    }
    confirm.onclick = () => {
      void submit()
    }
    this.root.appendChild(confirm)
    const cancel = this.button('Cancel', back)
    render()
    this.focus()
  }
  private async requests(history = false) {
    const profile = this.profile?.id
    const version = history
      ? this.page('Request history.', () => {
          void this.requests()
        })
      : this.page('My requests.')
    this.menu()
    const requests = await this.requestPageData<RequestItem[]>(
      history ? 'requests?history=true' : 'requests',
      version,
      profile,
    )
    if (!requests) return
    const listed = history ? requests.filter((request) => request.status === 'withdrawn') : requests
    for (const request of listed)
      this.button(
        `${request.title.name} · ${request.title.kind === 'series' ? `${scopeSummary(request.seasons)} · ` : ''}${statusLabel(request.status)}`,
        () => this.requestDetails(request.title.id),
      )
    if (!listed.length)
      this.root.appendChild(
        element(
          'p',
          history
            ? 'Withdrawn requests appear here. You can request them again.'
            : 'Your requests will appear here.',
        ),
      )
    this.button(history ? 'Active requests' : 'Withdrawn requests', () => this.requests(!history))
    this.focus()
  }
  private async requestDetails(id: string) {
    const profile = this.profile?.id
    const version = this.page('Tracking request…', () => {
      void this.requests()
    })
    const item = await this.requestPageData<RequestItem>(
      `requests/${encodeURIComponent(id)}`,
      version,
      profile,
    )
    if (!item) return
    this.showRequest(item)
  }
  /** This profile's request: scope, review, availability and the changes it permits. */
  private showRequest(item: RequestItem, notice = '') {
    const id = item.title.id,
      series = item.title.kind === 'series',
      again = () => {
        void this.requestDetails(id)
      }
    this.page(item.title.name, () => {
      void this.requests()
    })
    const say = (text: string) => this.root.appendChild(element('p', text))
    if (notice) say(notice).setAttribute('role', 'status')
    say(
      `${statusLabel(item.status)}${item.progress == null ? '' : ` · ${Math.round(item.progress)}%`}${item.simulated ? ' · Demo simulation' : ''}`,
    )
    say(requestDescription(item))
    if (series) say(`Requested seasons: ${scopeSummary(item.seasons)}`)
    say(`Review: ${reviewLabel(item)}`)
    say(`Availability: ${availabilityLabel(item)}`)
    if (item.acquisition) say(item.acquisition.message)
    if (item.alsoWanted > 0)
      say(
        `${item.alsoWanted} other ${item.alsoWanted === 1 ? 'profile wants' : 'profiles want'} this too. Their requests are separate from yours.`,
      )
    for (const event of item.events) say(`${eventLabel(event)} · ${requestDate(event.at, true)}`)
    const canRequest = !!this.profile?.canRequest,
      closed = item.status === 'withdrawn' || item.status === 'declined'
    if (canRequest && closed)
      this.button('Request again', () => this.confirmRequest(item.title, again))
    else if (canRequest && series)
      this.button('Change requested seasons', () => this.confirmRequest(item.title, again))
    else if (!canRequest && (closed || series))
      say('Requests are disabled for this profile, so this request cannot be changed.')
    this.button('Title details', () => this.details(id))
    this.button('Refresh status', again)
    if (item.status !== 'withdrawn')
      this.button('Withdraw request', () => this.confirmWithdraw(item))
    this.focus()
  }
  /** Withdraws only this profile's interest; Keep request is the safe first focus. */
  private confirmWithdraw(item: RequestItem) {
    const profile = this.profile?.id,
      id = item.title.id,
      back = () => {
        void this.requestDetails(id)
      }
    const version = this.page(`Withdraw ${item.title.name}?`, back)
    const say = (text: string) => this.root.appendChild(element('p', text))
    say(
      `This withdraws only ${this.profile?.name ?? 'this profile'}’s request${item.title.kind === 'series' ? ` (${scopeSummary(item.seasons)})` : ''}. Your request history stays available and you can request it again later.`,
    )
    say(
      'Nothing is deleted: files already in the library, viewing history and other profiles’ requests are kept.',
    )
    if (item.alsoWanted > 0)
      say(
        `${item.alsoWanted} other ${item.alsoWanted === 1 ? 'profile is' : 'profiles are'} still interested.`,
      )
    say('Withdrawing does not refund a request used in the last 24 hours.')
    const keep = this.button('Keep request', back)
    const withdraw = element('button', 'Withdraw request')
    let busy = false
    withdraw.onclick = () => {
      if (busy || !this.shown(version, profile)) return
      busy = true
      withdraw.disabled = true
      withdraw.textContent = 'Withdrawing…'
      this.message('')
      void this.request<RequestItem>(`requests/${encodeURIComponent(id)}`, 'DELETE', {}, profile)
        .then((result) => {
          if (!this.shown(version, profile)) return
          this.showRequest(
            result,
            'Request withdrawn. It stays in your request history; nothing else changed.',
          )
        })
        .catch((e) => {
          if (!this.shown(version, profile)) return
          busy = false
          withdraw.disabled = false
          withdraw.textContent = 'Withdraw request'
          this.message((e as Error).message)
          keep.focus()
        })
    }
    this.root.appendChild(withdraw)
    keep.focus()
  }
  // ------------------------------------------------------------------ activity
  /**
   * Activity section tabs. Each tab is its own page, so leaving one discards
   * its in-flight loads, marks and drafts through the page generation.
   */
  private activityTabs(current: ActivityTab, inboxLabel = 'Inbox') {
    const nav = element('nav')
    nav.setAttribute('aria-label', 'Activity sections')
    this.root.appendChild(nav)
    const open = {
      inbox: () => this.inbox(),
      history: () => this.history(),
      reports: () => this.reports(),
    }
    let selected: HTMLButtonElement | null = null
    for (const tab of activityTabs) {
      const button = this.button(tab.id === 'inbox' ? inboxLabel : tab.label, open[tab.id], nav)
      if (tab.id === current) {
        button.setAttribute('aria-current', 'page')
        selected = button
      }
    }
    return selected!
  }
  /**
   * Shared bounded list for the three Activity tabs: the first page, then
   * **Load older** following only server cursors. Every reply is applied only
   * while the page and profile that asked are still shown. A 409 (the list's
   * profile, age limit or filter context changed) restarts from the newest
   * page when that page is still shown.
   */
  private async activityList<T extends { id: string }, P extends ActivityPage<T>>(options: {
    tab: ActivityTab
    title: string
    list: 'notifications' | 'history' | 'issues'
    noun: string
    empty: string
    intro: string[]
    notice?: string
    restart: (notice: string) => void
    /** Runs before rows are shown; returns the tab label for the first page. */
    first?: (page: P) => string
    clearRows?: () => void
    row: (item: T, parent: HTMLElement) => HTMLButtonElement
  }) {
    const profile = this.profile?.id
    const version = this.page(options.title)
    this.menu()
    const path = (cursor: string | null) =>
      activityPagePath(options.list, { limit: TV_ACTIVITY_PAGE, cursor, all: false })
    const data = await this.requestPageData<P>(path(null), version, profile)
    if (!data) {
      if (!this.shown(version, profile)) return null
      const tab = this.activityTabs(options.tab)
      this.button('Try again', () => options.restart(''))
      tab.focus()
      return null
    }
    const tab = this.activityTabs(options.tab, options.first?.(data))
    const notice = element('p', options.notice ?? '')
    notice.setAttribute('role', 'status')
    this.root.appendChild(notice)
    for (const text of options.intro) this.root.appendChild(element('p', text))
    const header = element('div')
    this.root.appendChild(header)
    let listed = new PagedList<T>()
    const list = element('div')
    list.setAttribute('role', 'list')
    list.setAttribute('aria-label', options.title.replace(/\.$/, ''))
    this.root.appendChild(list)
    const rows = new Map<string, HTMLButtonElement>()
    const show = (items: T[]) => {
      for (const item of items) {
        const wrapper = element('div')
        wrapper.setAttribute('role', 'listitem')
        wrapper.dataset.activityId = item.id
        list.appendChild(wrapper)
        rows.set(item.id, options.row(item, wrapper))
      }
    }
    show(listed.add(data))
    const empty = element('p')
    this.root.appendChild(empty)
    const older = element('button', `Load older ${options.noun}`),
      progress = element('p')
    progress.setAttribute('role', 'status')
    let loading = false,
      paused = false,
      revision = 0
    const settled = () => {
      older.hidden = !listed.cursor
      older.disabled = paused || loading
      older.removeAttribute('aria-busy')
      empty.textContent = listed.items.length ? '' : options.empty
      empty.hidden = !!listed.items.length
      progress.textContent =
        listed.items.length && !listed.cursor
          ? `Showing all ${listed.items.length} ${options.noun}. There is nothing older.`
          : ''
    }
    older.onclick = () => {
      const cursor = listed.cursor
      if (loading || paused || !cursor || !this.shown(version, profile)) return
      const requestedRevision = revision
      loading = true
      older.disabled = true
      older.setAttribute('aria-busy', 'true')
      older.textContent = `Loading older ${options.noun}…`
      progress.textContent = `Loading older ${options.noun}…`
      this.message('')
      this.request<P>(path(cursor), 'GET', undefined, profile)
        .then((page) => {
          if (!this.shown(version, profile) || requestedRevision !== revision) return
          loading = false
          const before = listed.items.length,
            added = listed.add(page),
            focused = document.activeElement
          show(added)
          older.textContent = `Load older ${options.noun}`
          settled()
          if (focused && focused !== older && focused !== document.body) return
          // Keep the remote where it was: on Load older while more exist,
          // otherwise on the first newly shown row (or the last row).
          ;(listed.cursor
            ? older
            : (rows.get(added[0]?.id ?? '') ?? rows.get(listed.items[before - 1]?.id ?? '') ?? tab)
          ).focus()
        })
        .catch((error) => {
          if (!this.shown(version, profile) || requestedRevision !== revision) return
          loading = false
          if ((error as { status?: number }).status === 409) {
            options.restart(
              `This list changed for this profile. Showing the newest ${options.noun} again.`,
            )
            return
          }
          older.textContent = `Retry loading older ${options.noun}`
          settled()
          progress.textContent = ''
          this.message((error as Error).message)
          older.focus()
        })
    }
    this.root.appendChild(older)
    this.root.appendChild(progress)
    settled()
    // A read mutation invalidates pages captured before it. Re-read the loaded
    // prefix before asserting any new row state, preserving logical focus.
    const pause = () => {
      revision++
      paused = true
      loading = false
      older.textContent = `Load older ${options.noun}`
      settled()
    }
    const resume = () => {
      paused = false
      settled()
    }
    const refresh = async () => {
      pause()
      const requestedRevision = revision,
        target = Math.max(TV_ACTIVITY_PAGE, listed.items.length),
        refreshed = new PagedList<T>()
      let firstPage: P | null = null
      list.setAttribute('aria-busy', 'true')
      try {
        do {
          const next = await this.request<P>(path(refreshed.cursor), 'GET', undefined, profile)
          if (!this.shown(version, profile) || requestedRevision !== revision) return null
          firstPage ??= next
          refreshed.add(next)
        } while (refreshed.cursor && refreshed.items.length < target)
        const focused = document.activeElement as HTMLElement | null,
          wrapper = focused?.closest<HTMLElement>('[role="listitem"]'),
          focusedId = wrapper?.dataset.activityId,
          buttonIndex = wrapper
            ? Array.from(wrapper.querySelectorAll('button')).indexOf(focused as HTMLButtonElement)
            : -1
        options.clearRows?.()
        clear(list)
        rows.clear()
        listed = refreshed
        show(listed.items)
        older.textContent = `Load older ${options.noun}`
        resume()
        return {
          data: firstPage!,
          restoreFocus: (fallback: HTMLElement) => {
            if (focused?.isConnected && focused !== document.body && !focused.matches(':disabled'))
              return
            const row = focusedId ? rows.get(focusedId) : undefined
            const buttons = row
              ?.closest('[role="listitem"]')
              ?.querySelectorAll<HTMLButtonElement>('button')
            const target = buttons?.[buttonIndex]
            ;(target && !target.disabled ? target : (row ?? fallback)).focus()
          },
        }
      } catch (error) {
        if (!this.shown(version, profile) || requestedRevision !== revision) return null
        if ((error as { status?: number }).status === 409) {
          options.restart(
            `This list changed for this profile. Showing the newest ${options.noun} again.`,
          )
          return null
        }
        resume()
        throw error
      } finally {
        if (this.shown(version, profile) && requestedRevision === revision)
          list.removeAttribute('aria-busy')
      }
    }
    return {
      version,
      profile,
      data,
      get listed() {
        return listed
      },
      rows,
      header,
      notice,
      tab,
      older,
      pause,
      resume,
      refresh,
    }
  }
  /**
   * Personal inbox. Opening it or a notification never marks anything read;
   * **Mark read** and **Mark all read** are explicit and one at a time.
   */
  private async inbox(notice = '') {
    let unread = 0,
      marking: false | 'one' | 'all' = false,
      stateUnknown = false
    const items = new Map<
      string,
      {
        item: InboxItem
        state: HTMLElement
        open: HTMLButtonElement
        mark: HTMLButtonElement | null
      }
    >()
    const paint = (id: string) => {
      const row = items.get(id)
      if (row)
        row.state.textContent = `${row.item.titleName} · ${stateUnknown ? 'Read state unavailable' : row.item.read ? 'Read' : 'Unread'} · ${activityDate(row.item.at)}`
    }
    const first = () => items.values().next().value?.open
    const page = await this.activityList<InboxItem, InboxPage>({
      tab: 'inbox',
      title: 'Inbox.',
      list: 'notifications',
      noun: 'notifications',
      empty: 'All quiet for now. Updates to your requests and reports will appear here.',
      intro: [
        'Updates to your requests and media reports, newest first. Opening the inbox or a notification never marks it read.',
      ],
      notice,
      restart: (text) => {
        void this.inbox(text)
      },
      first: (data) => {
        unread = data.unread
        return `Inbox · ${unreadLabel(unread)}`
      },
      clearRows: () => items.clear(),
      row: (item, parent) => {
        const state = element('p'),
          target = inboxTarget(item)
        parent.appendChild(state)
        parent.appendChild(element('p', item.message))
        const open = this.button(
          `${target.label} · ${item.titleName}`,
          () =>
            target.kind === 'report'
              ? this.report(target.id, () => {
                  void this.inbox()
                })
              : target.kind === 'request'
                ? this.requestDetails(target.id)
                : this.details(target.id),
          parent,
        )
        let mark: HTMLButtonElement | null = null
        if (!item.read) {
          mark = element('button', `Mark read · ${item.titleName}`)
          mark.disabled = !!marking || stateUnknown
          mark.onclick = () => markRead([item.id], mark!)
          parent.appendChild(mark)
        }
        items.set(item.id, { item, state, open, mark })
        paint(item.id)
        return open
      },
    })
    if (!page) return
    const { version, profile, header, tab } = page
    const status = element('p')
    status.setAttribute('role', 'status')
    header.appendChild(status)
    header.appendChild(
      element(
        'p',
        'Mark all read marks every notification this profile can currently see as read, including older ones not loaded below. Nothing can be marked unread again.',
      ),
    )
    const all = element('button')
    all.onclick = () => markRead(null, all)
    header.appendChild(all)
    const retry = this.button('Refresh inbox', () => this.inbox(), header)
    retry.hidden = true
    const render = () => {
      status.textContent = stateUnknown
        ? 'Read state is unavailable. Refresh the inbox before marking more notifications.'
        : unread
          ? `${unread} unread ${unread === 1 ? 'notification' : 'notifications'} for this profile.`
          : 'No unread notifications for this profile.'
      tab.textContent = stateUnknown ? 'Inbox · Refresh needed' : `Inbox · ${unreadLabel(unread)}`
      all.textContent = marking === 'all' ? 'Marking all read…' : 'Mark all read'
      all.disabled = !!marking || stateUnknown || unread === 0
      retry.hidden = !stateUnknown
      for (const row of items.values()) if (row.mark) row.mark.disabled = !!marking || stateUnknown
    }
    const markRead = (ids: string[] | null, trigger: HTMLButtonElement) => {
      if (marking || stateUnknown || !this.shown(version, profile)) return
      marking = ids ? 'one' : 'all'
      const one = ids ? items.get(ids[0]) : undefined
      let accepted = false
      page.pause()
      if (one?.mark) one.mark.textContent = 'Marking read…'
      render()
      this.message('')
      void this.request('notifications/read', 'POST', ids ? { ids } : { all: true }, profile)
        .then(async () => {
          if (!this.shown(version, profile)) return
          accepted = true
          const fresh = await page.refresh()
          if (!fresh || !this.shown(version, profile)) return
          unread = fresh.data.unread
          marking = false
          render()
          fresh.restoreFocus(
            (ids ? items.get(ids[0])?.open : all.disabled ? null : all) ?? first() ?? tab,
          )
        })
        .catch((error) => {
          if (!this.shown(version, profile)) return
          marking = false
          stateUnknown = accepted
          if (stateUnknown) {
            page.pause()
            for (const id of items.keys()) paint(id)
          } else page.resume()
          if (one?.mark) one.mark.textContent = `Mark read · ${one.item.titleName}`
          render()
          this.message(
            accepted
              ? 'The read request was accepted, but notification state could not be refreshed.'
              : (error as Error).message,
          )
          ;(accepted ? retry : trigger).focus()
        })
    }
    render()
    tab.focus()
  }
  /** This profile's own viewing sessions. Read-only: browsing changes nothing. */
  private async history(notice = '') {
    const page = await this.activityList<ViewingSession, HistoryPage>({
      tab: 'history',
      title: 'Viewing history.',
      list: 'history',
      noun: 'viewing entries',
      empty: 'Your viewing activity will appear here.',
      intro: [
        'Viewing sessions Lantern recorded for this profile, newest first. A position is the last point the player reported, not how long anyone watched.',
        'Browsing this list never changes your history, progress or watched state. Use the web app for history import and export.',
      ],
      notice,
      restart: (text) => {
        void this.history(text)
      },
      row: (session, parent) =>
        this.button(historyLabel(session), () => this.details(session.titleId), parent),
    })
    page?.tab.focus()
  }
  /** Reports this profile made, even for administrators (all=false). */
  private async reports(notice = '') {
    const page = await this.activityList<MediaIssue, IssuePage>({
      tab: 'reports',
      title: 'My reports.',
      list: 'issues',
      noun: 'reports',
      empty: 'Media problems you report appear here.',
      intro: [
        'Media problems you reported from this profile, newest activity first. Report a new problem from a title’s details, or manage household reports in Lantern on the web.',
      ],
      notice,
      restart: (text) => {
        void this.reports(text)
      },
      row: (issue, parent) =>
        this.button(
          reportLabel(issue),
          () =>
            this.report(issue.id, () => {
              void this.reports()
            }),
          parent,
        ),
    })
    page?.tab.focus()
  }
  /** Loads one report by its exact ID; the server decides whether this profile may read it. */
  private async report(id: string, back: () => void) {
    const profile = this.profile?.id
    const version = this.page('Loading report…', back)
    const issue = await this.requestPageData<MediaIssue>(
      `activity/issues/${encodeURIComponent(id)}`,
      version,
      profile,
    )
    if (!issue) {
      if (!this.shown(version, profile)) return
      this.button('Back', back)
      this.focus()
      return
    }
    this.showReport(issue, back)
  }
  /** A report conversation with the reply and status choices this reporter may make. */
  private showReport(issue: MediaIssue, back: () => void, notice = '') {
    const profile = this.profile?.id
    const version = this.page(`Report · ${issue.titleName}`, back)
    const say = (text: string, parent: HTMLElement = this.root) => {
      const node = element('p', text)
      parent.appendChild(node)
      return node
    }
    say(notice).setAttribute('role', 'status')
    this.button('Back', back)
    this.button(`Title details · ${issue.titleName}`, () => this.details(issue.titleId))
    say(`${issue.titleName}${issue.episodeName ? ` · Episode: ${issue.episodeName}` : ''}`)
    say(
      `${issueCategories[issue.category] ?? issue.category} · Status: ${issueStatus(issue.state)}`,
    )
    say(`Reported by ${issue.reportedBy} · ${activityDate(issue.createdAt)}`)
    this.root.appendChild(element('h2', 'Description'))
    say(issue.description)
    this.root.appendChild(element('h2', 'Conversation'))
    if (!issue.comments.length) say('No replies yet.')
    for (const comment of issue.comments) {
      say(`${comment.author} · ${issueStatus(comment.state)} · ${activityDate(comment.at)}`)
      say(comment.message || 'Status updated.')
    }
    if (!issue.own) {
      say('This report belongs to another profile. Manage household reports in Lantern on the web.')
      this.focus()
      return
    }
    this.root.appendChild(element('h2', 'Reply'))
    const label = element('label', 'Your reply ', 'field'),
      draft = element('textarea')
    draft.maxLength = REPLY_MAX
    draft.rows = 4
    draft.setAttribute('aria-label', `Reply about ${issue.titleName}`)
    label.appendChild(draft)
    this.root.appendChild(label)
    let chosen: MediaIssue['state'] = issue.state,
      busy = false
    const group = element('div')
    group.setAttribute('role', 'group')
    group.setAttribute('aria-label', 'Report status')
    this.root.appendChild(group)
    const choices = ownStatusChoices(issue).map(
      (state) =>
        [
          state,
          this.toggle(() => {
            if (busy) return
            chosen = state
            render()
          }, group),
        ] as const,
    )
    const hint = say('')
    const send = element('button')
    this.root.appendChild(send)
    const render = () => {
      const plan = replyPlan(issue, draft.value, chosen)
      for (const [state, button] of choices) {
        button.textContent = `${statusChoiceLabel(issue, state)}${state === chosen ? ' · Selected' : ''}`
        button.setAttribute('aria-pressed', String(state === chosen))
        button.disabled = busy
      }
      draft.disabled = busy
      hint.textContent = plan.blocked ?? ''
      send.textContent = busy ? 'Sending…' : plan.label
      send.disabled = busy || !!plan.blocked
      return plan
    }
    // Typing only updates the send label; nothing is sent until Send is chosen.
    draft.addEventListener('input', () => render())
    send.onclick = () => {
      if (busy || !this.shown(version, profile)) return
      const plan = replyPlan(issue, draft.value, chosen)
      if (plan.blocked) return
      busy = true
      render()
      this.message('')
      this.request<MediaIssue>(`issues/${encodeURIComponent(issue.id)}`, 'POST', plan.body, profile)
        .then((updated) => {
          if (!this.shown(version, profile)) return
          this.showReport(updated, back, replyNotice(plan))
        })
        .catch((error) => {
          if (!this.shown(version, profile)) return
          busy = false
          render()
          this.message((error as Error).message)
          ;(send.disabled ? draft : send).focus()
        })
    }
    render()
    this.focus()
  }
  /**
   * Personal media-problem report editor, following the web report dialog and
   * `POST /api/issues`. It reloads the title for the starting profile, offers
   * the six problem types, and for a series the series in general or one known
   * episode (unavailable episodes included). Typing only updates the hint;
   * nothing is sent until Send report, and Cancel or Back before that writes
   * nothing. Every result is applied only while this page and profile are
   * still shown. The server re-checks title access, the episode and the daily
   * limit. See docs/tizen-reporting.md.
   */
  private async reportProblem(
    titleId: string,
    back: () => void = () => {
      void this.details(titleId)
    },
  ) {
    const profile = this.profile?.id,
      who = this.profile?.name ?? 'this profile'
    const loading = this.page('Loading report form…', back)
    const title = await this.requestPageData<Title>(
      `titles/${encodeURIComponent(titleId)}`,
      loading,
      profile,
    )
    if (!title) {
      if (!this.shown(loading, profile)) return
      this.button('Back', back)
      this.focus()
      return
    }
    const version = this.page(`Report a problem with ${title.name}`, back)
    const say = (text: string, parent: HTMLElement = this.root) => {
      const node = element('p', text)
      parent.appendChild(node)
      return node
    }
    say(
      `For ${who}. Describe what happened so an administrator can investigate. Your report and any replies are private to this profile and server administrators.`,
    )
    say(
      'Reporting does not promise a fix, and it does not request or download anything. Replies appear in Activity.',
    )
    let category: MediaIssue['category'] = 'playback',
      target: string | null = null,
      busy = false
    const groupOf = (heading: string, label: string) => {
      this.root.appendChild(element('h2', heading))
      const group = element('div')
      group.setAttribute('role', 'group')
      group.setAttribute('aria-label', label)
      this.root.appendChild(group)
      return group
    }
    const types = groupOf('Problem type', 'Problem type')
    const categoryButtons = reportCategories.map(
      (choice) =>
        [
          choice,
          this.toggle(() => {
            if (busy) return
            category = choice
            render()
          }, types),
        ] as const,
    )
    const targets = reportTargets(title)
    const episodes = title.kind === 'series' ? groupOf('Episode', 'Episode') : null
    const targetButtons = episodes
      ? targets.map(
          (choice) =>
            [
              choice,
              this.toggle(() => {
                if (busy) return
                target = choice.episodeId
                render()
              }, episodes),
            ] as const,
        )
      : []
    if (title.kind === 'series' && title.seasons.some((season) => !season.loaded))
      say(
        'Episodes from seasons that are not loaded are not listed. Report the series in general, or load the season from the title details first.',
      )
    this.root.appendChild(element('h2', 'What went wrong?'))
    const label = element('label', 'Description ', 'field'),
      draft = element('textarea')
    draft.maxLength = REPORT_MAX
    draft.rows = 5
    draft.placeholder = 'What were you trying to watch? What happened instead?'
    draft.setAttribute('aria-label', `What went wrong with ${title.name}?`)
    label.appendChild(draft)
    this.root.appendChild(label)
    const summary = say('')
    summary.setAttribute('role', 'status')
    const hint = say('')
    const send = element('button')
    this.root.appendChild(send)
    const cancel = this.button('Cancel', back)
    const render = () => {
      const plan = reportPlan(title, category, target, draft.value)
      for (const [choice, button] of categoryButtons) {
        button.textContent = `${issueCategories[choice]}${choice === category ? ' · Selected' : ''}`
        button.setAttribute('aria-pressed', String(choice === category))
        button.disabled = busy
      }
      for (const [choice, button] of targetButtons) {
        button.textContent = `${choice.label}${choice.episodeId === target ? ' · Selected' : ''}`
        button.setAttribute('aria-pressed', String(choice.episodeId === target))
        button.disabled = busy
      }
      const about = targets.find((choice) => choice.episodeId === target)?.label ?? title.name
      summary.textContent = `Reporting: ${issueCategories[category]} · ${title.kind === 'series' ? about : title.name}`
      draft.disabled = busy
      cancel.disabled = busy
      hint.textContent = plan.blocked ?? ''
      send.textContent = busy ? 'Sending report…' : plan.label
      send.disabled = busy || !!plan.blocked
      send.setAttribute('aria-busy', String(busy))
      return plan
    }
    // Typing only updates the hint; nothing is sent until Send report is chosen.
    draft.addEventListener('input', () => render())
    send.onclick = () => {
      if (busy || !this.shown(version, profile)) return
      const plan = reportPlan(title, category, target, draft.value)
      if (plan.blocked) return
      busy = true
      render()
      this.message('')
      this.request<MediaIssue>('issues', 'POST', plan.body, profile)
        .then((saved) => {
          if (!this.shown(version, profile)) return
          this.showReport(
            saved,
            () => {
              void this.reports()
            },
            `Report saved for ${who}. It is private to this profile and server administrators. Replies appear here and in your Activity inbox.`,
          )
        })
        .catch((error) => {
          if (!this.shown(version, profile)) return
          busy = false
          render()
          this.message((error as Error).message)
          ;(send.disabled ? draft : send).focus()
        })
    }
    render()
    this.focus()
  }
  // --------------------------------------------------------------- collections
  /**
   * Loads one collections resource for the page and profile that asked. While
   * it loads the page says so; a failure shows the server's message with Retry
   * and a Back path. Results and errors for a page or profile that is no longer
   * shown are discarded. See docs/tizen-collections.md.
   */
  private async collectionLoad<T>(
    path: string,
    version: number,
    profile: string | undefined,
    retry: () => void,
    back: () => void,
    what = 'collections',
  ) {
    const status = element('p', `Loading ${what}…`)
    status.setAttribute('role', 'status')
    this.root.appendChild(status)
    const data = await this.requestPageData<T>(path, version, profile)
    if (!this.shown(version, profile)) return null
    status.remove()
    if (data) return data
    this.root.appendChild(element('p', `Lantern could not load ${what}.`))
    const again = this.button('Retry', retry)
    this.button('Back', back)
    again.focus()
    return null
  }
  /** The latest server copy of one of this profile's collections, fetched before a change. */
  private latestCollection(id: string, profile: string | undefined) {
    return this.request<Collection>(
      `collections/${encodeURIComponent(id)}`,
      'GET',
      undefined,
      profile,
    )
  }
  private say(text: string, parent: HTMLElement = this.root) {
    const node = element('p', text)
    parent.appendChild(node)
    return node
  }
  /** This profile's active (or archived) collections, newest change first. */
  private async collections(archived = false, notice = '') {
    const profile = this.profile?.id,
      who = this.profile?.name ?? 'this profile'
    const version = archived
      ? this.page('Archived collections.', () => {
          void this.collections()
        })
      : this.page('Collections.')
    this.menu()
    this.say(notice).setAttribute('role', 'status')
    const list = await this.collectionLoad<CollectionSummary[]>(
      `collections?archived=${archived}`,
      version,
      profile,
      () => {
        void this.collections(archived)
      },
      archived
        ? () => {
            void this.collections()
          }
        : () => {
            void this.library()
          },
    )
    if (!list) return
    this.say(
      archived
        ? 'Archived collections keep their names, descriptions and titles. Open one to browse it or restore it; its titles can be changed again after restoring.'
        : `Private to ${who}. Other profiles, including household administrators, cannot see or change these collections. Add titles from a title’s details with Manage collections.`,
    )
    this.say(
      `Each profile can keep up to ${COLLECTIONS_PER_PROFILE} collections, including archived ones, with up to ${TITLES_PER_COLLECTION} titles in each.`,
    )
    const create = archived
      ? null
      : this.button('Create collection', () =>
          this.collectionEditor(null, () => {
            void this.collections()
          }),
        )
    const other = this.button(
      archived ? 'Show active collections' : 'Show archived collections',
      () => this.collections(!archived),
    )
    this.root.appendChild(element('h2', archived ? 'Archived' : 'Your collections'))
    const group = element('div')
    group.setAttribute('role', 'group')
    group.setAttribute('aria-label', archived ? 'Archived collections' : 'Your collections')
    this.root.appendChild(group)
    const rows = list.map((collection) => {
      const row = this.button(
        collectionLabel(collection),
        () => this.collection(collection.id),
        group,
      )
      if (collection.description) {
        const description = this.say(collection.description, group)
        description.id = `collection-${collection.id}`
        row.setAttribute('aria-describedby', description.id)
      }
      return row
    })
    if (!list.length)
      this.say(
        archived
          ? 'No archived collections. Archived collections appear here and can be restored.'
          : 'No collections yet. Create one, then add titles from their details.',
        group,
      )
    ;(rows[0] ?? create ?? other).focus()
  }
  /** One collection by its exact ID; the server decides whether this profile owns it. */
  private async collection(id: string, notice = '') {
    const profile = this.profile?.id
    const back = () => {
      void this.collections()
    }
    const version = this.page('Loading collection…', back)
    const item = await this.collectionLoad<Collection>(
      `collections/${encodeURIComponent(id)}`,
      version,
      profile,
      () => {
        void this.collection(id, notice)
      },
      back,
      'this collection',
    )
    if (item) this.showCollection(item, notice)
  }
  /** Collection details: visible titles, metadata and the archive or restore action. */
  private showCollection(item: Collection, notice = '') {
    const profile = this.profile?.id
    const back = () => {
      void this.collections(item.archived)
    }
    const version = this.page(item.name, back)
    this.say(notice).setAttribute('role', 'status')
    this.say(item.description || 'No description.')
    this.say(
      `${item.archived ? 'Archived' : 'Active'} · ${titleCount(item.count)} available to this profile`,
    )
    if (item.archived)
      this.say(
        'This collection is archived. Its titles are kept and you can still open them. Restore it to add or remove titles.',
      )
    this.button(item.archived ? 'Back to archived collections' : 'Back to collections', back)
    this.button('Edit details', () =>
      this.collectionEditor(item, () => {
        void this.collection(item.id)
      }),
    )
    if (item.archived) {
      const restore = element('button', 'Restore collection')
      let busy = false
      const idle = () => {
        busy = false
        restore.disabled = false
        restore.textContent = 'Restore collection'
        restore.setAttribute('aria-busy', 'false')
      }
      restore.onclick = () => {
        if (busy || !this.shown(version, profile)) return
        busy = true
        restore.disabled = true
        restore.textContent = 'Restoring…'
        restore.setAttribute('aria-busy', 'true')
        this.message('')
        // Reload first: restoring sends the full metadata, so it must be the latest.
        void this.latestCollection(item.id, profile)
          .then(async (latest) => {
            if (!this.shown(version, profile)) return
            if (collectionChanged(item, latest))
              return this.showCollection(
                latest,
                `This collection changed since it was shown, so nothing was restored. ${latestSummary(latest)}. Review it, then choose again.`,
              )
            const saved = await this.request<Collection>(
              `collections/${encodeURIComponent(item.id)}`,
              'POST',
              { name: latest.name, description: latest.description, archived: false },
              profile,
            )
            if (!this.shown(version, profile)) return
            this.showCollection(
              saved,
              'Collection restored. You can add and remove its titles again.',
            )
          })
          .catch((error) => {
            if (!this.shown(version, profile)) return
            idle()
            const text = (error as Error).message
            this.message(
              nameProblem(text)
                ? `${text} Another active collection already uses this name. Edit this collection’s name, then restore it.`
                : text,
            )
            restore.focus()
          })
      }
      this.root.appendChild(restore)
      idle()
    } else this.button('Archive collection', () => this.confirmArchive(item))
    this.root.appendChild(element('h2', 'Titles'))
    if (item.titles.length) this.titleGrid(item.titles)
    else this.say('No titles available to this profile are in this collection.')
    if (!item.archived)
      this.say('Add or remove titles from a title’s details with Manage collections.')
    this.focus()
  }
  /**
   * Archive confirmation. Keep collection is the safe first focus. Confirming
   * reloads the collection and sends its latest metadata; if it changed since
   * this review, the latest copy is shown for review instead. The server has
   * no revision check, so a change made between that reload and the save can
   * still be overwritten by the reloaded name and description.
   */
  private confirmArchive(item: Collection, notice = '') {
    const profile = this.profile?.id
    const back = () => {
      void this.collection(item.id)
    }
    const version = this.page(`Archive ${item.name}?`, back)
    this.say(notice).setAttribute('role', 'status')
    this.say(
      `Archiving keeps “${item.name}”, its description and all of its titles. It moves to Archived collections, where you can still open it and restore it at any time.`,
    )
    this.say(
      'While it is archived, titles cannot be added or removed. Nothing is deleted: titles, files, requests, watch progress and viewing history are unchanged.',
    )
    this.say(
      `Description: ${item.description || 'None'} · ${titleCount(item.count)} available to this profile`,
    )
    const keep = this.button('Keep collection', back)
    const archive = element('button', 'Archive collection')
    let busy = false
    archive.onclick = () => {
      if (busy || !this.shown(version, profile)) return
      busy = true
      keep.disabled = true
      archive.disabled = true
      archive.textContent = 'Archiving…'
      archive.setAttribute('aria-busy', 'true')
      this.message('')
      void this.latestCollection(item.id, profile)
        .then(async (latest) => {
          if (!this.shown(version, profile)) return
          if (latest.archived)
            return this.showCollection(
              latest,
              'This collection is already archived. Nothing was changed.',
            )
          if (collectionChanged(item, latest))
            return this.confirmArchive(
              latest,
              `This collection changed since you reviewed it, so nothing was archived. ${latestSummary(latest)}. Review it, then confirm again.`,
            )
          const saved = await this.request<Collection>(
            `collections/${encodeURIComponent(item.id)}`,
            'POST',
            { name: latest.name, description: latest.description, archived: true },
            profile,
          )
          if (!this.shown(version, profile)) return
          this.showCollection(
            saved,
            'Collection archived. Its titles are kept; restore it from Archived collections at any time.',
          )
        })
        .catch((error) => {
          if (!this.shown(version, profile)) return
          busy = false
          keep.disabled = false
          archive.disabled = false
          archive.textContent = 'Archive collection'
          archive.setAttribute('aria-busy', 'false')
          this.message((error as Error).message)
          keep.focus()
        })
    }
    this.root.appendChild(archive)
    keep.focus()
  }
  /**
   * Create (`existing` null) or edit a collection's name and description.
   * Typing only updates the hints; nothing is sent until the save button, and
   * Cancel or Back before that writes nothing. An edit reloads the collection
   * first and keeps its current archive state; if the server copy changed
   * since the editor opened, the typed text is kept and the latest copy is
   * shown before anything is saved.
   */
  private collectionEditor(
    existing: CollectionSummary | null,
    back: () => void,
    done?: (saved: Collection) => void,
  ) {
    const profile = this.profile?.id,
      who = this.profile?.name ?? 'this profile'
    const version = this.page(existing ? `Edit ${existing.name}` : 'Create a collection', back)
    let baseline: CollectionSummary | null = existing,
      busy = false
    this.say(
      existing
        ? 'Change the name or description. Nothing is saved until you choose Save changes.'
        : `A private collection for ${who}. Nothing is created until you choose Create collection.`,
    )
    this.say(
      `Names must differ from your other active collections. Each profile can keep up to ${COLLECTIONS_PER_PROFILE} collections, including archived ones.`,
    )
    if (existing?.archived) this.say('This collection is archived. Saving keeps it archived.')
    const notice = this.say('')
    notice.setAttribute('role', 'status')
    const nameLabel = element('label', 'Collection name ', 'field'),
      name = element('input')
    name.type = 'text'
    name.maxLength = COLLECTION_NAME_MAX
    name.value = existing?.name ?? ''
    name.setAttribute('aria-label', 'Collection name')
    nameLabel.appendChild(name)
    this.root.appendChild(nameLabel)
    const descriptionLabel = element('label', 'Description ', 'field'),
      description = element('textarea')
    description.maxLength = COLLECTION_DESCRIPTION_MAX
    description.rows = 4
    description.value = existing?.description ?? ''
    description.setAttribute('aria-label', 'Collection description')
    descriptionLabel.appendChild(description)
    this.root.appendChild(descriptionLabel)
    const counts = this.say(''),
      hint = this.say('')
    const save = element('button')
    this.root.appendChild(save)
    const cancel = this.button('Cancel', back)
    const render = () => {
      const plan = collectionPlan(name.value, description.value, baseline)
      counts.textContent = lengthHint(name.value, description.value)
      hint.textContent = plan.blocked ?? ''
      name.disabled = busy
      description.disabled = busy
      cancel.disabled = busy
      save.textContent = busy ? (existing ? 'Saving…' : 'Creating…') : plan.label
      save.disabled = busy || !!plan.blocked
      save.setAttribute('aria-busy', String(busy))
      return plan
    }
    name.addEventListener('input', () => render())
    description.addEventListener('input', () => render())
    const finish = (saved: Collection) => {
      if (done) done(saved)
      else
        this.showCollection(
          saved,
          existing
            ? 'Collection details saved.'
            : `Collection created for ${who}. Add titles from their details with Manage collections.`,
        )
    }
    save.onclick = () => {
      if (busy || !this.shown(version, profile)) return
      const plan = render()
      if (plan.blocked) return
      busy = true
      render()
      this.message('')
      const send = async () => {
        if (!baseline) return this.request<Collection>('collections', 'POST', plan.body, profile)
        const latest = await this.latestCollection(baseline.id, profile)
        if (!this.shown(version, profile)) return null
        if (collectionChanged(baseline, latest)) {
          baseline = latest
          busy = false
          const next = render()
          notice.textContent = `This collection changed since you opened it, so nothing was saved. ${latestSummary(latest)}. Your typed text is kept; ${next.blocked ? 'it now matches the latest copy.' : 'choose Save changes again to apply it.'}`
          ;(save.disabled ? cancel : save).focus()
          return null
        }
        return this.request<Collection>(
          `collections/${encodeURIComponent(baseline.id)}`,
          'POST',
          { ...plan.body, archived: latest.archived },
          profile,
        )
      }
      send()
        .then((saved) => {
          if (saved && this.shown(version, profile)) finish(saved)
        })
        .catch((error) => {
          if (!this.shown(version, profile)) return
          busy = false
          render()
          const text = (error as Error).message
          this.message(text)
          ;(nameProblem(text) ? name : save.disabled ? cancel : save).focus()
        })
    }
    render()
    name.focus()
  }
  /**
   * This profile's active collections for one accessible title, each with the
   * server's exact `included` state. Choosing a row sends one add or remove;
   * the row then shows the server's answer. Nothing is added automatically,
   * archived collections are not offered and are never restored from here,
   * and the title's list, favourite and progress state are untouched.
   */
  private async manageCollections(title: Title, notice = '') {
    const profile = this.profile?.id,
      who = this.profile?.name ?? 'this profile'
    const back = () => {
      void this.details(title.id)
    }
    const reload = () => {
      void this.manageCollections(title)
    }
    const loading = this.page(`Collections for ${title.name}`, back)
    const list = await this.collectionLoad<CollectionSummary[]>(
      `collections?title=${encodeURIComponent(title.id)}`,
      loading,
      profile,
      reload,
      back,
      'your collections',
    )
    if (!list) return
    const version = this.page(`Collections for ${title.name}`, back)
    const status = this.say(notice)
    status.setAttribute('role', 'status')
    this.say(
      `Choose a collection to add or remove ${title.name}. Only ${who}’s active collections are listed, and each choice is saved straight away. Your list, favourites and watch progress are not changed.`,
    )
    this.say(
      'Archived collections are not listed. Restore one from Collections to change its titles.',
    )
    const group = element('div')
    group.setAttribute('role', 'group')
    group.setAttribute('aria-label', `Collections for ${title.name}`)
    this.root.appendChild(group)
    let busy = false,
      pending: CollectionSummary | null = null
    const rows = list.map((collection) => {
      const row = { ...collection, included: !!collection.included, uncertain: false }
      const button = this.toggle(() => {
        if (busy || !this.shown(version, profile)) return
        const included = !row.included
        busy = true
        pending = row
        render()
        this.message('')
        status.textContent = included ? `Adding to ${row.name}…` : `Removing from ${row.name}…`
        this.request<Collection>(
          `collections/${encodeURIComponent(row.id)}/titles/${encodeURIComponent(title.id)}`,
          'POST',
          { included },
          profile,
        )
          .then((saved) => {
            if (!this.shown(version, profile)) return
            row.included = saved.titles.some((item) => item.id === title.id)
            row.count = saved.count
            row.name = saved.name
            row.uncertain = false
            busy = false
            pending = null
            render()
            status.textContent = row.included
              ? `${title.name} is in ${row.name}.`
              : `${title.name} is not in ${row.name}.`
            button.focus()
          })
          .catch((error) => {
            if (!this.shown(version, profile)) return
            busy = false
            pending = null
            const statusCode = (error as { status?: number }).status
            row.uncertain = row.uncertain || !statusCode || statusCode >= 500
            render()
            status.textContent = row.uncertain
              ? `${row.name} change could not be confirmed. The row shows its last known state. Choose it again to retry the same change, or reload your collections.`
              : `${row.name} was not changed. Choose it again to retry, or reload your collections.`
            this.message((error as Error).message)
            button.focus()
          })
      }, group)
      return [row, button] as const
    })
    const render = () => {
      for (const [row, button] of rows) {
        button.textContent =
          pending === row
            ? `${row.name} · ${row.included ? 'Removing…' : 'Adding…'}`
            : `${row.uncertain ? 'Last known: ' : ''}${membershipLabel(row)} · ${titleCount(row.count)}`
        button.setAttribute('aria-pressed', row.uncertain ? 'mixed' : String(row.included))
        button.setAttribute('aria-busy', String(pending === row))
        button.disabled = busy
      }
    }
    render()
    if (!rows.length)
      this.say(
        `You have no active collections yet. Create one, then add ${title.name} to it.`,
        group,
      )
    const create = this.button('Create collection', () =>
      this.collectionEditor(null, reload, (saved) => {
        void this.manageCollections(
          title,
          `Created “${saved.name}”. Choose it to add ${title.name}.`,
        )
      }),
    )
    this.button('Reload collections', reload)
    this.button('Back to title details', back)
    ;(rows[0]?.[1] ?? create).focus()
  }
  // ---------------------------------------------------------------- watch next
  /**
   * Continue watching, Next episodes and Ready requests for this profile (GET
   * feed → `continuing`, `nextUp`, `ready`), each in the server's order with
   * the server-named episode on its card. Ready requests leave out titles
   * already listed above, as the web Home does. Browsing writes nothing and
   * never plays: a card opens the ordinary title details. Loads, failures and
   * retries belong to the page and profile that asked. See docs/tizen-watch-next.md.
   */
  private async watchNext() {
    const profile = this.profile?.id,
      who = this.profile?.name ?? 'this profile'
    const again = () => {
      void this.watchNext()
    }
    const back = () => {
      void this.library()
    }
    const version = this.page('Watch next.', back)
    this.menu()
    const loaded = await this.collectionLoad<unknown>(
      'feed',
      version,
      profile,
      again,
      back,
      'Watch next',
    )
    if (!loaded) return
    const lists = watchNext(loaded)
    if (!lists) {
      this.say('Lantern could not read Watch next. Nothing was changed.')
      this.button('Retry', again).focus()
      this.button('Back', back)
      return
    }
    this.say(
      `What ${who} can pick up next on this server, from ${who}’s watch progress and requests, in Lantern’s order. Open a title for its details; nothing plays from this page.`,
    )
    this.say(
      'Saved positions are where playback last reported, not time watched. Ready means the requested media is on this server; audio and subtitle languages are not checked here.',
    )
    if (watchNextSections.every(([key]) => !lists[key].length)) {
      this.say(
        `Nothing to pick up for ${who} right now. Start something from the library, or request a title.`,
      )
      this.button('Reload Watch next', again).focus()
      return
    }
    for (const [key, heading] of watchNextSections) {
      const titles = lists[key]
      this.root.appendChild(element('h2', heading))
      if (!titles.length) {
        this.say(emptySection[key])
        continue
      }
      this.titleGrid(titles, false, watchNextCaption[key]).setAttribute(
        'aria-label',
        `${heading} for ${who}`,
      )
    }
    this.button('Reload Watch next', again)
    this.root.querySelector<HTMLElement>('.grid button')?.focus()
  }
  // ----------------------------------------------------------- recommendations
  /**
   * The server's suggestions for this profile (GET feed → `recommended`), in
   * the server's order with its reason on each card. Browsing writes nothing;
   * a card opens the ordinary title details. Loads, failures and retries
   * belong to the page and profile that asked. See docs/tizen-recommendations.md.
   */
  private async recommendations() {
    const profile = this.profile?.id,
      who = this.profile?.name ?? 'this profile'
    const again = () => {
      void this.recommendations()
    }
    const back = () => {
      void this.library()
    }
    const version = this.page('Recommendations.', back)
    this.menu()
    const feed = await this.collectionLoad<unknown>(
      'feed',
      version,
      profile,
      again,
      back,
      'recommendations',
    )
    if (!feed) return
    const titles = recommendedTitles(feed)
    if (!titles) {
      this.say('Lantern could not read recommendations.')
      this.button('Retry', again).focus()
      this.button('Back', back)
      return
    }
    this.say(
      `Suggestions for ${who}, chosen by Lantern from this server’s titles and ${who}’s requests, list, favourites, watch progress and recommendation feedback. Lantern shows up to ${RECOMMENDATIONS_SHOWN}, in its own order.`,
    )
    this.say(
      'Open a title for its details. To change these suggestions, choose Recommendation feedback on a title’s details.',
    )
    if (!titles.length) {
      this.say(`No recommendations for ${who} right now. Browse the library or Discover instead.`)
      this.button('Reload recommendations', again).focus()
      return
    }
    this.titleGrid(titles, true)
    const grid = this.root.querySelector<HTMLElement>('.grid')
    grid?.setAttribute('aria-label', `Recommended for ${who}`)
    this.button('Reload recommendations', again)
    grid?.querySelector<HTMLElement>('button')?.focus()
  }
  /**
   * This profile's recommendation feedback for one accessible title. Choices
   * are enabled only after the current signal loads; a failed load is never
   * read as "no feedback". Each press sends one explicit signal (the selected
   * choice clears, as on the web) and the page shows the server's answer. A
   * lost or unreadable reply leaves the outcome unknown: choices stay disabled
   * until Reload feedback reads the saved state or Retry sends the exact same
   * signal again. A later refusal never resolves an earlier unknown outcome.
   */
  private async recommendationFeedback(title: Title) {
    const profile = this.profile?.id,
      who = this.profile?.name ?? 'this profile',
      path = `recommendations/${encodeURIComponent(title.id)}/feedback`,
      heading = `Recommendation feedback for ${title.name}`
    const back = () => {
      void this.details(title.id)
    }
    const again = () => {
      void this.recommendationFeedback(title)
    }
    const loading = this.page(heading, back)
    const loaded = await this.collectionLoad<unknown>(
      path,
      loading,
      profile,
      again,
      back,
      'your recommendation feedback',
    )
    if (loaded === null) return
    const initial = parseSignal(loaded)
    if (initial === undefined) {
      this.say('Lantern could not read your recommendation feedback. Nothing was changed.')
      this.button('Retry', again).focus()
      this.button('Back', back)
      return
    }
    let confirmed: RecommendationSignal = initial,
      busy = false,
      from: HTMLButtonElement | null = null,
      /** The exact signal whose save could not be confirmed. */
      unknown: { signal: RecommendationSignal } | null = null
    const version = this.page(heading, back)
    const current = this.say('')
    current.setAttribute('role', 'status')
    const status = this.say('')
    status.setAttribute('aria-live', 'polite')
    this.say(
      `For ${who} only. Feedback changes the suggestions on ${who}’s Recommendations page; other profiles are not affected.`,
    )
    this.say(
      'Like favours titles like this one. Less like this stops suggesting this title and suggests similar titles less. Hide from recommendations stops suggesting this title only.',
    )
    this.say(
      `Hiding does not remove ${title.name} from your library or search and does not stop playback. Feedback never changes your list, favourites, watched state, resume points or requests.`,
    )
    this.say(
      'Choosing the selected option again clears it, as does Reset feedback. Suggestions also change for other reasons, so no title’s place in them is guaranteed.',
    )
    const group = element('div')
    group.setAttribute('role', 'group')
    group.setAttribute('aria-label', 'Recommendation feedback')
    this.root.appendChild(group)
    const choices = feedbackChoices.map(([signal, label]) => {
      const button = this.toggle(() => {
        if (!unknown) send(nextSignal(confirmed, signal), button)
      }, group)
      return { signal, label, button }
    })
    const reset = element('button', 'Reset feedback')
    reset.type = 'button'
    reset.onclick = () => {
      if (!reset.disabled && !unknown && confirmed !== null) send(null, reset)
    }
    const actions = element('div')
    this.root.appendChild(actions)
    const retry = this.toggle(() => {
      if (unknown) send(unknown.signal, retry)
    }, actions)
    const reload = this.toggle(() => refresh(), actions)
    this.button('Back to title details', back, actions)
    const render = () => {
      for (const { signal, label, button } of choices) {
        const selected = confirmed === signal
        button.textContent = `${label}${selected ? (unknown ? ' · Last confirmed' : ' · Selected') : ''}${from === button ? ' · Saving…' : ''}`
        button.setAttribute(
          'aria-pressed',
          unknown ? (selected || unknown.signal === signal ? 'mixed' : 'false') : String(selected),
        )
        button.setAttribute('aria-busy', String(from === button))
        button.disabled = busy || !!unknown
      }
      // Reset is offered only for a confirmed signal; the uncertain state has Retry instead.
      if (confirmed !== null && !unknown) group.appendChild(reset)
      else reset.remove()
      reset.textContent = from === reset ? 'Reset feedback · Saving…' : 'Reset feedback'
      reset.setAttribute('aria-busy', String(from === reset))
      reset.disabled = busy
      if (unknown) actions.insertBefore(retry, reload)
      else retry.remove()
      retry.textContent = unknown
        ? `Retry ${actionLabel(unknown.signal)}${from === retry ? ' · Saving…' : ''}`
        : ''
      retry.setAttribute('aria-busy', String(from === retry))
      retry.disabled = busy
      reload.textContent = from === reload ? 'Reloading feedback…' : 'Reload feedback'
      reload.setAttribute('aria-busy', String(from === reload))
      reload.disabled = busy
      current.textContent = unknown
        ? unknownNotice(unknown.signal, confirmed)
        : currentFeedback(confirmed)
    }
    /** Keeps focus on the control that acted, or the nearest sensible choice when it left. */
    const refocus = (pressed: HTMLButtonElement) =>
      (unknown
        ? retry
        : pressed.isConnected && !pressed.disabled
          ? pressed
          : (choices.find((choice) => choice.signal === confirmed) ?? choices[0]).button
      ).focus()
    const send = (signal: RecommendationSignal, pressed: HTMLButtonElement) => {
      if (busy || !this.shown(version, profile)) return
      busy = true
      from = pressed
      this.message('')
      status.textContent = `Saving ${actionLabel(signal)} for ${who}…`
      render()
      this.request<unknown>(path, 'POST', { signal }, profile)
        .then((answer) => {
          if (!this.shown(version, profile)) return
          const saved = parseSignal(answer)
          // An unreadable success may still follow a real save.
          if (saved === undefined) throw new Error('Lantern sent a reply this TV could not read.')
          busy = false
          from = null
          unknown = null
          confirmed = saved
          render()
          status.textContent = savedNotice(saved, who)
          refocus(pressed)
        })
        .catch((error) => {
          if (!this.shown(version, profile)) return
          busy = false
          from = null
          const earlier = unknown
          if (ambiguous(error)) unknown = { signal }
          render()
          status.textContent = !unknown
            ? `Your feedback was not changed. Choose again to retry, or reload your feedback.`
            : earlier && !ambiguous(error)
              ? `${actionLabel(signal)} was refused, so the earlier choice is still unconfirmed. Reload feedback to check what is saved.`
              : `${actionLabel(signal)} could not be confirmed.`
          this.message((error as Error).message)
          refocus(pressed)
        })
    }
    const refresh = () => {
      if (busy || !this.shown(version, profile)) return
      busy = true
      from = reload
      this.message('')
      status.textContent = 'Reloading your feedback…'
      render()
      this.request<unknown>(path, 'GET', undefined, profile)
        .then((answer) => {
          if (!this.shown(version, profile)) return
          const latest = parseSignal(answer)
          if (latest === undefined) throw new Error('Lantern sent a reply this TV could not read.')
          busy = false
          from = null
          unknown = null
          confirmed = latest
          render()
          status.textContent = `Reloaded for ${who}.`
          reload.focus()
        })
        .catch((error) => {
          if (!this.shown(version, profile)) return
          busy = false
          from = null
          render()
          status.textContent = unknown
            ? 'Feedback could not be reloaded, so the earlier choice is still unconfirmed.'
            : 'Feedback could not be reloaded. The last confirmed feedback is shown.'
          this.message((error as Error).message)
          reload.focus()
        })
    }
    render()
    ;(choices.find((choice) => choice.signal === confirmed) ?? choices[0]).button.focus()
  }
  /**
   * This profile's watched status for one accessible title, with explicit
   * film, known-episode and reviewed whole-series changes (see
   * docs/tizen-watched.md). It never plays, requests or downloads anything.
   * A whole series is offered only when every known season's details are
   * loaded; individual known episodes, unavailable ones and Specials included,
   * stay usable. Every change is re-read for review and again before it is
   * sent; the status painted afterwards is always a fresh server copy, and an
   * unconfirmed outcome stays visible until Reload status reads the saved state.
   */
  private async watchedStatus(id: string, view: WatchedView = {}) {
    const profile = this.profile?.id,
      who = this.profile?.name ?? 'this profile'
    const back = () => {
      void this.details(id)
    }
    let title = view.title
    if (!title) {
      const loading = this.page('Watched status', back)
      const loaded = await this.collectionLoad<Title>(
        `titles/${encodeURIComponent(id)}`,
        loading,
        profile,
        () => {
          void this.watchedStatus(id)
        },
        back,
        'watched status',
      )
      if (!loaded) return
      title = loaded
    }
    const shown = title,
      unknown = view.unknown
    this.page(`Watched status for ${title.name}`, back)
    const status = this.say(view.notice ?? '')
    status.setAttribute('role', 'status')
    status.setAttribute('aria-live', 'polite')
    if (unknown)
      this.say(
        unknown.accepted
          ? `Lantern accepted ${watchedAction(unknown.intent)} for ${target(unknown.intent, title)}, but could not reload the status afterwards. The status below is the last confirmed one, from before that change. Choose Reload status to see the current status.`
          : `Lantern could not confirm whether ${watchedAction(unknown.intent)} for ${target(unknown.intent, title)} was saved. It may or may not have been applied. The status below is the last confirmed one. Choose Retry to send the same change again, or Reload status to check what is saved.`,
      )
    this.say(
      `For ${who} only. Watched marks and resume points belong to this profile; other profiles are not affected.`,
    )
    this.say(
      'Lantern shows what it has saved for this profile. Not marked watched does not mean it was never watched, for example elsewhere or before Lantern.',
    )
    const last = unknown ? 'Last confirmed · ' : ''
    /** Any press on this page disables its other controls until the next page is drawn. */
    const lock = () => {
      for (const b of Array.from(this.root.querySelectorAll('button'))) b.disabled = true
    }
    const action = (intent: WatchedIntent) => {
      const b = this.button(watchedAction(intent), () => {
        lock()
        return this.reviewWatched(shown, intent)
      })
      b.disabled = !!unknown || !meaningful(intent, shown)
      return b
    }
    if (title.kind === 'movie') {
      this.say(
        `${last}${title.name}: ${watchedLabel(title)}${title.fileId ? '' : ' · No playable file'}.`,
      )
      action({ watched: true, scope: 'film' })
      action({ watched: false, scope: 'film' })
      this.say(watchedHint(title))
    } else {
      const scope = fullSeriesScope(title)
      this.say(
        `${last}${scope.watched} of ${scope.ids.length} known episodes watched${scope.inProgress ? `, ${scope.inProgress} in progress` : ''}.`,
      )
      if (scope.ready && !scope.tooLarge) {
        this.say(
          `Entire series: ${target({ watched: true, scope: 'series', episodeIds: scope.ids }, title)}.`,
        )
        action({ watched: true, scope: 'series', episodeIds: scope.ids })
        action({ watched: false, scope: 'series', episodeIds: scope.ids })
      } else if (!scope.ready) {
        this.say(
          scope.ids.length
            ? 'To change the entire series at once, first load the missing season details from the title details page:'
            : 'No episodes are known for this series yet. Load season details from the title details page first.',
        )
        for (const line of scope.missing) this.say(line)
        if (scope.ids.length) this.say('Each known episode below can still be changed on its own.')
      } else
        this.say(
          'This series has too many episodes to change at once from the TV. Change individual episodes below.',
        )
      const list = element('div')
      list.setAttribute('role', 'group')
      list.setAttribute('aria-label', 'Known episodes')
      this.root.appendChild(list)
      for (const episode of title.episodes) {
        const b = this.button(
          `${episodeLabel(title, episode)} · ${watchedLabel(episode)}${isPlayable(episode) ? '' : ' · No file'}`,
          () => this.watchedEpisode(shown, episode.id),
          list,
        )
        b.disabled = !!unknown
      }
    }
    const actions = element('div')
    this.root.appendChild(actions)
    if (unknown && !unknown.accepted)
      this.button(
        `Retry ${watchedAction(unknown.intent)}`,
        () => {
          lock()
          return this.commitWatched(shown, unknown.intent, this.generation, profile, true)
        },
        actions,
      )
    this.button(
      'Reload status',
      () => {
        lock()
        return this.reloadWatched(shown, unknown)
      },
      actions,
    )
    this.button('Back to title details', back, actions)
    const wanted =
      view.focus &&
      Array.from(this.root.querySelectorAll('button')).find(
        (b) => !b.disabled && (b.textContent ?? '').startsWith(view.focus!),
      )
    if (wanted) wanted.focus()
    else this.focus()
  }
  /** One known episode's status and its explicit changes; it never plays. */
  private watchedEpisode(title: Title, episodeId: string) {
    const episode = title.episodes.find((e) => e.id === episodeId)
    if (!episode) return this.watchedStatus(title.id)
    const who = this.profile?.name ?? 'this profile',
      label = episodeLabel(title, episode)
    this.page(`${title.name}: ${label}`, () => {
      void this.watchedStatus(title.id, { focus: label })
    })
    const status = this.say(
      `${watchedLabel(episode)}${isPlayable(episode) ? '' : ' · No playable file'}.`,
    )
    status.setAttribute('role', 'status')
    this.say(`For ${who} only. Other episodes and other profiles are not changed.`)
    for (const watched of [true, false]) {
      const intent: WatchedIntent = { watched, scope: 'episode', episodeId }
      const b = this.button(watchedAction(intent), () => {
        for (const other of Array.from(this.root.querySelectorAll('button'))) other.disabled = true
        return this.reviewWatched(title, intent)
      })
      b.disabled = !meaningful(intent, title)
    }
    this.say(watchedHint(episode))
    this.button('Back to watched status', () => this.watchedStatus(title.id, { focus: label }))
    this.focus()
  }
  /** Re-reads the title before confirmation; a changed status or scope is shown for review instead. */
  private async reviewWatched(reviewed: Title, intent: WatchedIntent) {
    const profile = this.profile?.id
    const version = this.page('Checking watched status…', () => {
      void this.watchedStatus(reviewed.id)
    })
    const checking = this.say('Checking the latest status before you confirm…')
    checking.setAttribute('role', 'status')
    let latest: Title
    try {
      latest = await this.request<Title>(
        `titles/${encodeURIComponent(reviewed.id)}`,
        'GET',
        undefined,
        profile,
      )
    } catch (error) {
      if (!this.shown(version, profile)) return
      await this.watchedStatus(reviewed.id, {
        title: reviewed,
        notice: 'Lantern could not check the latest status, so nothing was changed.',
      })
      this.message((error as Error).message)
      return
    }
    if (!this.shown(version, profile)) return
    if (!sameReview(intent, reviewed, latest))
      return this.watchedStatus(reviewed.id, {
        title: latest,
        notice:
          'The watched status or episode list changed, so nothing was changed. Review the latest status below.',
      })
    this.confirmWatched(latest, intent)
  }
  /** Safe-first confirmation: Keep current status has focus and writes nothing. */
  private confirmWatched(reviewed: Title, intent: WatchedIntent) {
    const profile = this.profile?.id,
      who = this.profile?.name ?? 'this profile',
      text = confirmation(intent, reviewed, who)
    const back = () => {
      void this.watchedStatus(reviewed.id)
    }
    const version = this.page(text.heading, back)
    for (const line of text.lines) this.say(line)
    if (intent.scope === 'series') {
      this.say('Episodes covered:')
      const list = element('ul')
      for (const episode of reviewed.episodes.filter((e) => intent.episodeIds.includes(e.id)))
        list.appendChild(
          element('li', `${episodeLabel(reviewed, episode)} · ${watchedLabel(episode)}`),
        )
      this.root.appendChild(list)
    }
    const status = this.say('')
    status.setAttribute('role', 'status')
    const actions = element('div')
    this.root.appendChild(actions)
    const keep = this.button('Keep current status', back, actions)
    let busy = false
    const confirm = this.toggle(() => {
      if (busy || !this.shown(version, profile)) return
      busy = true
      // Once sent there is nothing to cancel, so Keep current status leaves.
      keep.remove()
      confirm.disabled = true
      confirm.textContent = `${text.action} · Saving…`
      confirm.setAttribute('aria-busy', 'true')
      status.textContent = `Checking the latest status again, then saving for ${who}…`
      void this.commitWatched(reviewed, intent, version, profile)
    }, actions)
    confirm.textContent = text.action
    keep.focus()
  }
  /**
   * Re-reads, then sends one explicit change and reloads the saved status. A
   * lost, failed or unreadable reply leaves the outcome unknown; `earlier`
   * marks a retry of such a change, so a refusal keeps it unconfirmed.
   */
  private async commitWatched(
    reviewed: Title,
    intent: WatchedIntent,
    version: number,
    profile: string | undefined,
    earlier = false,
  ) {
    const id = reviewed.id,
      who = this.profile?.name ?? 'this profile',
      label = watchedAction(intent),
      path = `titles/${encodeURIComponent(id)}`,
      retry = `Retry ${label}`,
      focus = intent.scope === 'episode' ? undefined : label
    const show = async (view: WatchedView, error?: unknown) => {
      if (!this.shown(version, profile)) return
      await this.watchedStatus(id, view)
      if (error) this.message((error as Error).message)
    }
    let latest: Title
    try {
      latest = await this.request<Title>(path, 'GET', undefined, profile)
    } catch (error) {
      return show(
        earlier
          ? {
              title: reviewed,
              unknown: { intent, accepted: false },
              notice:
                'The status could not be checked, so the earlier change is still unconfirmed. Nothing more was sent.',
              focus: retry,
            }
          : {
              title: reviewed,
              notice: 'Lantern could not check the latest status, so nothing was changed.',
            },
        error,
      )
    }
    if (!this.shown(version, profile)) return
    if (!sameReview(intent, reviewed, latest))
      return show({
        title: latest,
        notice: earlier
          ? 'The status changed since the last confirmed copy, so the earlier change may have been applied. Review the latest status below; nothing more was sent.'
          : 'The watched status or episode list changed, so nothing was changed. Review the latest status below.',
      })
    let answer: unknown
    try {
      answer = await this.request<unknown>(
        `watched/${encodeURIComponent(id)}`,
        'POST',
        intentBody(intent),
        profile,
      )
    } catch (error) {
      const unsure = uncertain(error)
      return show(
        {
          title: latest,
          unknown: unsure || earlier ? { intent, accepted: false } : undefined,
          notice: unsure
            ? `${label} could not be confirmed.`
            : earlier
              ? `${label} was refused, so the earlier attempt is still unconfirmed. Reload status to check what is saved.`
              : `Lantern refused ${label}, so it was not applied.`,
          focus: unsure || earlier ? retry : undefined,
        },
        error,
      )
    }
    if (!this.shown(version, profile)) return
    if (!acknowledged(answer))
      return show({
        title: latest,
        unknown: { intent, accepted: false },
        notice: `Lantern sent a reply this TV could not read, so ${label} could not be confirmed.`,
        focus: retry,
      })
    let saved: Title
    try {
      saved = await this.request<Title>(path, 'GET', undefined, profile)
    } catch (error) {
      return show(
        {
          title: latest,
          unknown: { intent, accepted: true },
          notice: `${label} was accepted, but the status could not be reloaded.`,
          focus: 'Reload status',
        },
        error,
      )
    }
    if (!this.shown(version, profile)) return
    const episode =
      intent.scope === 'episode' ? saved.episodes.find((e) => e.id === intent.episodeId) : null
    return show({
      title: saved,
      notice: `Saved for ${who}: ${label} for ${target(intent, saved)}.`,
      focus: episode ? episodeLabel(saved, episode) : focus,
    })
  }
  /** Reads the saved status; a failure keeps the last confirmed copy and any unconfirmed change. */
  private async reloadWatched(last: Title, unknown?: WatchedView['unknown']) {
    const profile = this.profile?.id,
      who = this.profile?.name ?? 'this profile',
      version = this.generation
    let latest: Title
    try {
      latest = await this.request<Title>(
        `titles/${encodeURIComponent(last.id)}`,
        'GET',
        undefined,
        profile,
      )
    } catch (error) {
      if (!this.shown(version, profile)) return
      await this.watchedStatus(last.id, {
        title: last,
        unknown,
        notice: unknown
          ? 'The status could not be reloaded, so the earlier change is still unconfirmed.'
          : 'The status could not be reloaded. The last confirmed status is shown.',
        focus: 'Reload status',
      })
      this.message((error as Error).message)
      return
    }
    if (!this.shown(version, profile)) return
    await this.watchedStatus(last.id, {
      title: latest,
      notice: `Reloaded for ${who}.`,
      focus: 'Reload status',
    })
  }
  private async channels(q = '', group = '', favorite = false, limit = 60) {
    const navigation = await this.stopForNavigation()
    if (!navigation()) return
    const version = this.page('Live TV.')
    this.menu()
    const guide = await this.request<TvGuide>(
      `tv?${new URLSearchParams({ q, group, favorite: String(favorite), limit: String(limit) })}`,
    )
    if (version !== this.generation) return
    const search = element('input')
    search.type = 'search'
    search.value = q
    search.setAttribute('aria-label', 'Search channels')
    this.root.appendChild(search)
    this.button('Search channels', () => this.channels(search.value, group, favorite))
    this.button('Find a programme', () => this.programmeSearch())
    this.button(favorite ? 'Show all channels' : 'Favourites only', () =>
      this.channels(q, group, !favorite),
    )
    const groups = element('select')
    groups.setAttribute('aria-label', 'Channel group')
    for (const value of ['', ...guide.groups]) {
      const option = element('option', value || 'All groups')
      option.value = value
      groups.appendChild(option)
    }
    groups.value = group
    groups.onchange = () => {
      void this.channels(q, groups.value, favorite).catch((e) => this.message((e as Error).message))
    }
    this.root.appendChild(groups)
    const grid = element('div', '', 'grid')
    this.root.appendChild(grid)
    for (const channel of guide.channels) {
      this.button(
        `${channel.number} · ${channel.name}${channel.now ? ' · ' + channel.now.title : ''}`,
        () => this.channelDetails(channel.id),
        grid,
      )
    }
    if (guide.more && limit < 500)
      this.button('Show more channels', () =>
        this.channels(q, group, favorite, Math.min(500, limit + 60)),
      )
    if (guide.more && limit >= 500)
      this.root.appendChild(element('p', 'Search or choose a group to narrow the channel list.'))
    if (!guide.channels.length)
      this.root.appendChild(
        element('p', 'No channels are available. Configure your IPTV source on the server.'),
      )
    this.focus()
  }
  private async channelDetails(id: string) {
    const version = this.page('Loading channel…', () => {
      void this.channels()
    })
    const channel = await this.request<TvChannel>(`tv/channel/${id}`)
    if (version !== this.generation) return
    const shown = this.page(channel.name, () => {
      void this.channels()
    })
    const watch = this.button('Watch channel', () => this.playLive(channel))
    watch.disabled = !channel.available || !channel.playbackAllowed
    this.button(channel.favorite ? 'Remove favourite' : 'Favourite channel', async () => {
      await this.request(`tv/favorite/${id}`, 'POST', { favorite: !channel.favorite })
      await this.channelDetails(id)
    })
    const archive = element('div')
    this.root.appendChild(archive)
    void this.catchupEntry(channel, shown, archive)
    if (channel.now) this.root.appendChild(element('p', 'Now · ' + channel.now.title))
    const canRecord =
      this.profile?.canRecord && this.bootstrap?.recordingsConfigured && !channel.sample
    if (canRecord && channel.playbackAllowed)
      this.button('Record channel', () => this.confirmRecording(channel))
    // One "record every airing" action per exact title keeps remote navigation short.
    const ruleTitles = new Set<string>()
    for (const programme of channel.programmes) {
      const label = guideEpisodeText(programme.guideEpisode)
      this.root.appendChild(
        element(
          'p',
          `${new Date(programme.start).toLocaleString()} · ${programme.title}${label ? ` · ${label}` : ''}`,
        ),
      )
      if (
        canRecord &&
        !programme.restricted &&
        programme.end &&
        Date.parse(programme.end) > Date.now()
      ) {
        this.button(`Record ${programme.title}`, () => this.confirmRecording(channel, programme))
        const key = normalizeProgrammeTitle(programme.title)
        if (key && !ruleTitles.has(key)) {
          ruleTitles.add(key)
          this.button(`Record every ${programme.title}`, () => this.confirmRule(channel, programme))
        }
      }
    }
    this.focus()
  }
  // ------------------------------------------------------------ programme search
  /**
   * Live TV → Find a programme (docs/programme-search.md). Explicit submit only.
   * `view` is this profile's retained query, pages and focused result; another
   * profile's view is never shown. Nothing here opens a player or stream.
   */
  private async programmeSearch(view: ProgrammeSearchView | null = null, operation?: number) {
    const currentOperation = operation ?? ++this.programmeSearchLoads
    const navigation = await this.stopForNavigation()
    if (!navigation() || currentOperation !== this.programmeSearchLoads) return
    const profile = this.profile?.id
    if (view && view.profile !== profile) view = null
    this.page('Find a programme.', () => {
      void this.channels()
    })
    this.say(programmeSearchScope)
    const query = element('input')
    query.type = 'search'
    query.maxLength = 200
    query.value = view?.query ?? ''
    query.setAttribute('aria-label', 'Programme title')
    this.root.appendChild(query)
    this.button('Search programmes', () => {
      const problem = programmeQueryProblem(query.value)
      if (problem) throw new Error(problem)
      return this.loadProgrammes(query.value.trim(), null, null)
    })
    if (view?.warning) this.say(view.warning)
    const empty = view ? programmeSearchEmpty(view) : null
    if (empty) this.say(empty)
    const grid = element('div', '', 'grid')
    this.root.appendChild(grid)
    const current = view
    current?.results.forEach((result, index) =>
      this.button(airingLabel(result), () => this.programmeReview(current, index), grid),
    )
    if (current?.cursor)
      this.button('More airings', () => this.loadProgrammes(current.query, current.cursor, current))
    const focus = current && current.focus >= 0 ? grid.children[current.focus] : null
    if (focus) (focus as HTMLElement).focus()
    else query.focus()
  }
  /**
   * One search page, guarded by page and profile on success and rejection. A
   * stale continuation offers a fresh first page; other failures offer Retry.
   * The shown results stay until a reply replaces them.
   */
  private async loadProgrammes(
    query: string,
    cursor: string | null,
    view: ProgrammeSearchView | null,
  ) {
    const operation = ++this.programmeSearchLoads,
      shown = this.pageGuard(),
      guard = () => operation === this.programmeSearchLoads && shown(),
      profile = this.profile?.id
    const status = this.say(cursor ? 'Loading more airings…' : 'Searching upcoming programmes…')
    status.setAttribute('role', 'status')
    let page: TvProgrammeSearch
    try {
      page = await this.request<TvProgrammeSearch>(
        programmeSearchPath(query, cursor),
        'GET',
        undefined,
        profile,
      )
    } catch (error) {
      status.remove()
      if (!guard()) return
      const stale = !!cursor && (error as { status?: number }).status === 409
      this.message(
        stale
          ? 'The guide or your access changed since these results loaded.'
          : (error as Error).message,
      )
      this.button(stale ? 'Refresh results' : 'Retry', () =>
        this.loadProgrammes(query, stale ? null : cursor, stale ? null : view),
      ).focus()
      return
    }
    status.remove()
    if (!guard()) return
    await this.programmeSearch(
      cursor && view ? nextProgrammePage(view, page) : programmeSearchView(profile, query, page),
      operation,
    )
  }
  private async programmeReview(view: ProgrammeSearchView, index: number) {
    const result = view.results[index],
      profile = this.profile?.id
    const back = () => {
      void this.programmeSearch({ ...view, focus: index })
    }
    const version = this.page('Loading programme…', back)
    const review = await this.collectionLoad<TvProgrammeReview>(
      programmeReviewPath(result),
      version,
      profile,
      () => {
        void this.programmeReview(view, index)
      },
      back,
      'this programme',
    )
    if (review) this.showProgrammeReview(view, index, review)
  }
  /** Exact airing review: channel, complete start/end, metadata and labels. */
  private showProgrammeReview(view: ProgrammeSearchView, index: number, review: TvProgrammeReview) {
    const back = () => {
      void this.programmeSearch({ ...view, focus: index })
    }
    const p = review.programme
    this.page(p.title, back)
    this.say(`${review.channel.number} · ${review.channel.name} · ${review.channel.group}`)
    this.say(airingWindow(p.start, p.end))
    const labels = [
      p.ageRating != null ? `${p.ageRating}+` : '',
      p.category,
      guideEpisodeText(p.guideEpisode),
      ...p.ratings.map((r) => (r.system ? `${r.system}: ${r.value}` : r.value)),
    ].filter(Boolean)
    if (labels.length) this.say(labels.join(' · '))
    if (p.description) this.say(p.description)
    this.say('This is one upcoming airing. The server checks it again when you confirm.')
    if (review.recording.allowed && this.profile?.canRecord)
      this.button('Record this airing', () => this.confirmReviewedRecording(view, index, review))
    else this.say(review.recording.reason ?? 'Recording is unavailable for this profile.')
    this.button('Back to results', back)
    this.focus()
  }
  /**
   * Explicit padding and priority for one reviewed airing. The request carries
   * the server's review evidence, never client times; a changed airing is
   * refused and offers a new review. The button stays disabled while sending,
   * and nothing is retried automatically.
   */
  private confirmReviewedRecording(
    view: ProgrammeSearchView,
    index: number,
    review: TvProgrammeReview,
  ) {
    const back = () => this.showProgrammeReview(view, index, review)
    this.page(`Record ${review.programme.title}?`, back)
    this.say(`${review.channel.number} · ${review.channel.name}`)
    this.say(airingWindow(review.programme.start, review.programme.end))
    this.say('Capture uses a TV tuner. Existing recordings are kept.')
    const before = this.numberField('Minutes before', 0, 0, 30),
      after = this.numberField('Minutes after', 0, 0, 60),
      priority = this.numberField('Recording priority (0–100)', 50, 0, 100)
    const guard = this.pageGuard(),
      profile = this.profile?.id,
      actions = element('div')
    this.button('Confirm recording', async () => {
      const limit = 'Choose a whole number within each recording limit.'
      const body = {
        programmeId: review.programme.id,
        review: review.review,
        paddingBeforeSeconds: this.wholeNumber(before, limit) * 60,
        paddingAfterSeconds: this.wholeNumber(after, limit) * 60,
        priority: this.wholeNumber(priority, limit),
      }
      clear(actions)
      let recording: TvReviewedRecording
      try {
        recording = await this.request<TvReviewedRecording>(
          `recordings/${encodeURIComponent(review.channel.id)}/schedule`,
          'POST',
          body,
          profile,
        )
      } catch (error) {
        if (!guard()) return
        if ((error as { status?: number }).status === 409)
          this.button('Review again', () => this.programmeReview(view, index), actions)
        throw error
      }
      if (!guard()) return
      const shown = await this.recordingDetails(recording.id)
      if (shown && recording.reviewOutcome === 'existing' && this.profile?.id === profile)
        this.message(
          ['scheduled', 'recording'].includes(recording.state)
            ? 'This confirmation already scheduled this recording. Nothing new was added.'
            : `This confirmation’s recording is now ${recording.state}. Nothing new was scheduled.`,
        )
    })
    this.button('Cancel', back)
    this.root.appendChild(actions)
    this.focus()
  }
  private confirmRecording(channel: TvChannel, programme?: TvProgramme) {
    this.page(`Record ${programme?.title ?? channel.name}?`, () => {
      void this.channelDetails(channel.id)
    })
    this.root.appendChild(element('p', 'Capture uses a TV tuner. Existing recordings are kept.'))
    const number = (text: string, initial: number, min: number, max: number) => {
      const label = element('label', text + ' '),
        input = element('input')
      input.type = 'number'
      input.min = String(min)
      input.max = String(max)
      input.value = String(initial)
      input.setAttribute('aria-label', text)
      label.appendChild(input)
      this.root.appendChild(label)
      return input
    }
    const minutes = programme ? null : number('Record for (minutes)', 30, 1, 480)
    const before = programme ? number('Minutes before', 0, 0, 30) : null
    const after = programme ? number('Minutes after', 0, 0, 60) : null
    const priority = number('Recording priority (0–100)', 50, 0, 100)
    this.button('Confirm recording', async () => {
      for (const input of [minutes, before, after, priority])
        if (
          input &&
          (!Number.isInteger(Number(input.value)) ||
            Number(input.value) < Number(input.min) ||
            Number(input.value) > Number(input.max))
        )
          throw new Error('Choose a whole number within each recording limit.')
      const recording = await this.request<Recording>(
        `recordings/${channel.id}/schedule`,
        'POST',
        programme
          ? {
              programmeId: programme.id,
              paddingBeforeSeconds: Number(before!.value) * 60,
              paddingAfterSeconds: Number(after!.value) * 60,
              priority: Number(priority.value),
            }
          : { durationSeconds: Number(minutes!.value) * 60, priority: Number(priority.value) },
      )
      await this.recordingDetails(recording.id)
    })
    this.button('Cancel', () => this.channelDetails(channel.id))
    this.focus()
  }
  private async recordings(cursor = '', previous: string[] = []) {
    const navigation = await this.stopForNavigation()
    if (!navigation()) return
    const version = this.page('Your recordings.')
    this.menu()
    this.button('Recording conflicts and priorities', () => this.recordingPlan())
    this.button('Recording rules', () => this.recordingRules())
    this.button('Episode rules', () => this.episodeRules())
    const data = await this.request<Recordings>(
      `recordings?${new URLSearchParams({ limit: '50', ...(cursor ? { cursor } : {}) })}`,
    )
    if (version !== this.generation) return
    for (const item of data.items)
      this.button(
        `${item.title} · ${item.state}${item.position && !item.completed ? ' · Resume' : ''}`,
        () => this.recordingDetails(item.id),
      )
    if (data.nextCursor)
      this.button('Older recordings', () =>
        this.recordings(data.nextCursor!, [...previous, cursor]),
      )
    if (previous.length)
      this.button('Newer recordings', () =>
        this.recordings(previous[previous.length - 1], previous.slice(0, -1)),
      )
    if (!data.items.length)
      this.root.appendChild(
        element(
          'p',
          data.configured
            ? 'No recordings yet.'
            : 'Configure recording storage and use a native household to watch recordings.',
        ),
      )
    this.focus()
  }
  private async recordingPlan() {
    const version = this.page('Recording schedule', () => {
      void this.recordings()
    })
    const plan = await this.request<DvrPlan>('recordings/plan')
    if (version !== this.generation) return
    this.root.appendChild(
      element(
        'p',
        `${plan.tuners} shared tuners. The forecast includes padding.${plan.tunerGroups ? ' Provider tuner-group budgets also apply.' : ''} Live viewers, source failures and retry delays can change the result. Captures already running keep their tuner.`,
      ),
    )
    if (plan.tunerPolicy) this.root.appendChild(element('p', tunerPolicyLine(plan.tunerPolicy)))
    if (!plan.complete) this.root.appendChild(element('p', incompletePlanMessage(plan)))
    if (this.nativeAdmin()) this.button('Tuner policy', () => this.tunerPolicy())
    if (this.unrestrictedAdmin())
      this.button('Recording media management', () => this.recordingManagement())
    for (const item of plan.items) {
      const outcome =
        item.state === 'capturing'
          ? 'Capturing now'
          : item.state === 'conflict'
            ? 'Tuner conflict: the full window may be missed'
            : item.state === 'delayed'
              ? `Delayed: earliest estimated start ${new Date(item.captureStartsAt!).toLocaleString()}`
              : 'Tuner expected to be available'
      this.root.appendChild(
        element(
          'p',
          `${item.title} · ${new Date(item.startsAt).toLocaleString()} · Priority ${item.priority} · ${outcome}`,
        ),
      )
      this.button(`Review ${item.title}`, () => this.recordingDetails(item.id))
    }
    if (plan.complete && !plan.items.length)
      this.root.appendChild(element('p', 'No upcoming recordings to manage.'))
    this.button('Refresh schedule', () => this.recordingPlan())
    this.focus()
  }
  // -------------------------------------------------------------- tuner policy
  private nativeAdmin() {
    const profile = this.profile
    return (
      !!profile?.isManager &&
      profile.accountId !== 'demo-household' &&
      !!this.bootstrap?.accounts.find((a) => a.id === profile.accountId)?.isAdmin
    )
  }
  /**
   * Native-administrator tuner policy (docs/dvr-tuner-policy.md): current
   * status, three modes, a bounded lead time and safe aggregate impact. The
   * server stays authoritative for authority, revisions and every decision.
   */
  private async tunerPolicy(notice = '', unknown: TunerPolicyUnknown = null) {
    this.page('Tuner policy', () => {
      void this.recordingPlan()
    })
    const alive = this.pageGuard()
    let status: TunerPolicyStatus
    try {
      status = await this.request<TunerPolicyStatus>('manage/tuner-policy')
    } catch (e) {
      if (alive()) this.message((e as Error).message)
      return
    }
    if (!alive()) return
    const profile = this.profile!.id
    if (this.tunerDraft?.profile !== profile)
      this.tunerDraft = {
        profile,
        mode: status.policy.state === 'on' ? status.policy.mode : 'reserve',
        lead: String(status.policy.leadSeconds),
      }
    const draft = this.tunerDraft
    const line = (text: string) => this.root.appendChild(element('p', text))
    line(tunerPolicyDescription(status))
    if (status.policy.message) line(status.policy.message)
    if (unknown?.kind === 'disable') {
      line(
        'Lantern did not confirm whether the tuner policy was turned off. Turning it off again is safe: it never overrides a newer decision by another administrator.',
      )
      this.button('Turn off again', () => this.tunerDisable(unknown.revision))
    }
    line(
      `${status.tuners.limit} live channel tuners${status.tuners.tunerGroups ? ' with provider tuner-group budgets' : ''}. Budgets count channels, not network connections.`,
    )
    for (const text of tunerPolicyImpactLines(status.impact, status.policy.mode)) line(text)
    const choices = new Map<string, HTMLButtonElement>()
    const label = (mode: (typeof TUNER_POLICY_MODES)[number]) =>
      `${draft.mode === mode ? 'Chosen' : 'Not chosen'} · ${TUNER_POLICY_MODE_LABELS[mode]}`
    for (const mode of TUNER_POLICY_MODES) {
      // Toggles in place so the remote keeps its focus.
      const choice = this.toggle(() => {
        draft.mode = mode
        for (const [key, button] of choices)
          button.textContent = label(key as (typeof TUNER_POLICY_MODES)[number])
      }, this.root)
      choice.textContent = label(mode)
      choices.set(mode, choice)
      line(TUNER_POLICY_MODE_DETAILS[mode])
    }
    const lead = this.numberField(
      'Seconds before a recording starts',
      draft.lead,
      TUNER_POLICY_LIMITS.leadSeconds.min,
      TUNER_POLICY_LIMITS.leadSeconds.max,
    )
    lead.oninput = () => {
      draft.lead = lead.value
    }
    line('Recording padding is already part of each saved window and is not added again.')
    this.button(status.policy.state === 'on' ? 'Review change' : 'Review tuner policy', () => {
      if (draft.mode === 'share') {
        if (status.policy.state === 'off') throw new Error('Tuners are already shared.')
        return this.tunerDisable(status.policy.revision)
      }
      const seconds = this.wholeNumber(
        lead,
        `Choose a lead time from ${TUNER_POLICY_LIMITS.leadSeconds.min} to ${TUNER_POLICY_LIMITS.leadSeconds.max} whole seconds.`,
      )
      return this.tunerPreview(draft.mode, seconds, status.policy.revision)
    })
    if (status.policy.state !== 'off')
      this.button('Turn off tuner policy', () => this.tunerDisable(status.policy.revision))
    this.button('Back to recording schedule', () => this.recordingPlan())
    if (notice) this.message(notice)
    this.focus()
  }
  private async tunerPreview(
    mode: Exclude<(typeof TUNER_POLICY_MODES)[number], 'share'>,
    leadSeconds: number,
    expectedRevision: number,
  ) {
    const alive = this.pageGuard()
    let preview: TunerPolicyPreview
    try {
      preview = await this.request<TunerPolicyPreview>('manage/tuner-policy/previews', 'POST', {
        mode,
        leadSeconds,
        expectedRevision,
      })
    } catch (e) {
      if (!alive()) return
      // The draft is kept; a refusal is shown on the reloaded policy page.
      await this.tunerPolicy(
        uncertainPolicyOutcome(e)
          ? 'Lantern could not prepare the review. Nothing was changed; try again.'
          : (e as Error).message,
      )
      return
    }
    if (alive()) this.tunerReview(preview)
  }
  private tunerReview(preview: TunerPolicyPreview, unknown = false, acknowledged = false) {
    this.page(preview.change ? 'Review tuner policy change' : 'Turn on the tuner policy', () => {
      void this.tunerPolicy()
    })
    const line = (text: string) => this.root.appendChild(element('p', text))
    for (const text of tunerPolicyReviewText(preview.proposal.mode, preview.proposal.leadSeconds))
      line(text)
    for (const text of tunerPolicyImpactLines(preview.impact, preview.proposal.mode)) line(text)
    line(
      `Only totals are shown; no household’s programmes or channels. This review expires at ${new Date(preview.expiresAt).toLocaleString()}.`,
    )
    if (unknown)
      line(
        'Lantern did not confirm whether this was saved. Confirming this same review again is safe; it is applied at most once and never replaces a newer decision.',
      )
    // The safe choice comes first and takes focus.
    if (!unknown) this.button('Keep current policy', () => this.tunerPolicy())
    const ack = this.toggle(() => {
      acknowledged = !acknowledged
      ack.textContent = ackLabel()
    }, this.root)
    const ackLabel = () =>
      `${acknowledged ? 'Acknowledged' : 'Not acknowledged'} · I understand this changes live TV for every household${preview.proposal.mode === 'preempt' ? ' and can stop live channels' : ''}`
    ack.textContent = ackLabel()
    this.button(unknown ? 'Confirm this review again' : 'Turn on tuner policy', async () => {
      if (!acknowledged) throw new Error('Acknowledge how this changes live TV first.')
      const alive = this.pageGuard()
      let result: TunerPolicyConfirmation
      try {
        result = await this.request<TunerPolicyConfirmation>(
          `manage/tuner-policy/previews/${preview.id}/confirm`,
          'POST',
          { digest: preview.digest, acknowledge: true },
        )
      } catch (e) {
        if (!alive()) return
        if (uncertainPolicyOutcome(e)) this.tunerReview(preview, true, acknowledged)
        else await this.tunerPolicy((e as Error).message)
        return
      }
      if (!alive()) return
      await this.tunerPolicy(
        result.superseded
          ? 'This review was already confirmed, but a later decision replaced it. The current policy is shown.'
          : result.replayed
            ? 'This review was already confirmed. The current policy is shown.'
            : 'Tuner policy saved.',
      )
    })
    if (unknown) this.button('Reload status', () => this.tunerPolicy())
    this.focus()
  }
  /** Turns off the exact revision shown; a retry repeats the same request. */
  private async tunerDisable(revision: number) {
    const alive = this.pageGuard()
    let result: TunerPolicyDisable
    try {
      result = await this.request<TunerPolicyDisable>('manage/tuner-policy/disable', 'POST', {
        expectedRevision: revision,
      })
    } catch (e) {
      if (!alive()) return
      if (uncertainPolicyOutcome(e)) await this.tunerPolicy('', { kind: 'disable', revision })
      else await this.tunerPolicy((e as Error).message)
      return
    }
    if (!alive()) return
    if (this.tunerDraft?.mode === 'share') this.tunerDraft.mode = 'reserve'
    await this.tunerPolicy(
      result.outcome === 'replayed' && result.superseded
        ? 'It was already turned off, and a later decision has since changed it. The current policy is shown.'
        : 'Tuners are shared without reservations. Channels already playing and recordings already running are unchanged.',
    )
  }
  // ------------------------------------------------------------ recording rules
  /**
   * True while the page and profile that started an async rule action are still
   * shown. Checked synchronously after every network wait so a slow response
   * cannot replace a newer page (remote Back) or another profile's screen.
   */
  private pageGuard() {
    const generation = this.generation,
      profile = this.profile?.id
    return () => generation === this.generation && profile === this.profile?.id
  }
  private numberField(text: string, initial: number | string, min: number, max: number) {
    const label = element('label', text + ' '),
      input = element('input')
    input.type = 'number'
    input.min = String(min)
    input.max = String(max)
    input.step = '1'
    input.value = String(initial)
    input.setAttribute('aria-label', text)
    label.appendChild(input)
    this.root.appendChild(label)
    return input
  }
  private wholeNumber(input: HTMLInputElement, message: string) {
    const value = Number(input.value)
    if (
      input.value.trim() === '' ||
      !Number.isInteger(value) ||
      value < Number(input.min) ||
      value > Number(input.max)
    )
      throw new Error(message)
    return value
  }
  /**
   * Explicit airing choice. "All matching airings" is first and focused; the
   * page explains both before anything is saved. Back keeps the current choice.
   */
  private chooseAiringPolicy(
    current: DvrRuleAiringPolicy,
    choose: (policy: DvrRuleAiringPolicy) => void,
    back: () => void,
  ) {
    this.page('Which airings should this rule record?', back)
    for (const policy of dvrRuleAiringPolicies)
      this.root.appendChild(
        element('p', `${airingPolicyLabel[policy]} · ${airingPolicyExplanation[policy]}`),
      )
    this.root.appendChild(element('p', `Current choice · ${airingPolicyLabel[current]}`))
    for (const policy of dvrRuleAiringPolicies)
      this.button(airingPolicyLabel[policy], () => choose(policy))
    this.button('Cancel', back)
    this.focus()
  }
  /** Focuses the airing control after returning from the airing choice. */
  private focusButtonStartingWith(prefix: string) {
    const found = Array.from(this.root.querySelectorAll('button')).find((b) =>
      b.textContent?.startsWith(prefix),
    )
    if (found) found.focus()
    else this.focus()
  }
  private confirmRule(
    channel: TvChannel,
    programme: TvProgramme,
    draft: RuleDraft = {
      before: 0,
      after: 0,
      priority: dvrRuleLimits.defaultPriority,
      policy: defaultAiringPolicy,
    },
    returning = false,
  ) {
    this.page(`Record every ${programme.title}?`, () => {
      void this.channelDetails(channel.id)
    })
    const alive = this.pageGuard(),
      profile = this.profile?.id
    this.root.appendChild(
      element(
        'p',
        `Lantern schedules each future programme on ${channel.name} whose guide title is exactly “${programme.title}”, ignoring only letter case and spacing.`,
      ),
    )
    this.root.appendChild(element('p', ruleMatching(draft.policy)))
    this.root.appendChild(
      element(
        'p',
        'Programmes that have started, have no end time or are outside this profile’s content limits are skipped. Each recording uses a tuner and counts towards the ten-recording limit. Existing recordings are kept.',
      ),
    )
    const before = this.numberField(
      'Minutes before',
      draft.before,
      0,
      dvrRuleLimits.paddingBeforeSeconds / 60,
    )
    const after = this.numberField(
      'Minutes after',
      draft.after,
      0,
      dvrRuleLimits.paddingAfterSeconds / 60,
    )
    const priority = this.numberField(
      'Rule priority (0–100)',
      draft.priority,
      dvrRuleLimits.priorityMin,
      dvrRuleLimits.priorityMax,
    )
    this.root.appendChild(
      element(
        'p',
        'Recordings this rule schedules get its priority. Higher priorities go first among due recordings; captures already running keep their tuner.',
      ),
    )
    const current = (): RuleDraft => ({
      before: before.value,
      after: after.value,
      priority: priority.value,
      policy: draft.policy,
    })
    this.button(`Airings · ${airingPolicyLabel[draft.policy]}`, () =>
      this.chooseAiringPolicy(
        draft.policy,
        (policy) => this.confirmRule(channel, programme, { ...current(), policy }, true),
        () => this.confirmRule(channel, programme, current(), true),
      ),
    )
    this.root.appendChild(element('p', airingPolicyExplanation[draft.policy]))
    this.button('Create rule', async () => {
      const body = {
        channelId: channel.id,
        programmeId: programme.id,
        paddingBeforeSeconds:
          this.wholeNumber(before, 'Choose up to 30 minutes before the programme.') * 60,
        paddingAfterSeconds:
          this.wholeNumber(after, 'Choose up to 60 minutes after the programme.') * 60,
        priority: this.wholeNumber(priority, 'Choose a whole rule priority from 0 to 100.'),
        airingPolicy: draft.policy,
      }
      if (!alive()) return
      const rule = await this.request<DvrRule>('dvr-rules', 'POST', body, profile)
      if (!alive()) return
      this.showRule(
        rule,
        `Rule created. ${rule.scheduledCount} recording${rule.scheduledCount === 1 ? '' : 's'} scheduled now.`,
      )
    })
    this.button('Cancel', () => this.channelDetails(channel.id))
    if (returning) this.focusButtonStartingWith('Airings · ')
    else this.focus()
  }
  private async recordingRules(own = false, notice = '') {
    this.page('Recording rules', () => {
      void this.recordings()
    })
    const alive = this.pageGuard()
    this.root.appendChild(element('p', 'Loading recording rules…'))
    const data = await this.request<DvrRules>(`dvr-rules${own ? '?own=true' : ''}`)
    if (!alive()) return false
    this.page('Recording rules', () => {
      void this.recordings()
    })
    this.root.appendChild(
      element(
        'p',
        'Each rule records future programmes with one exact title on one channel. Choose a programme in Live TV to add a rule.',
      ),
    )
    if (!data.configured)
      this.root.appendChild(
        element('p', 'Recording storage is not configured, so rules are paused.'),
      )
    if (this.profile?.isManager)
      this.button(own ? 'Show household rules' : 'Only my rules', () => this.recordingRules(!own))
    for (const rule of data.items)
      this.button(
        `${rule.title} · ${rule.channelName} · ${ruleStatus(rule)} · Priority ${rule.priority}${rule.own ? '' : ` · ${rule.ownerName}`}`,
        () => this.ruleDetails(rule.id),
      )
    if (!data.items.length)
      this.root.appendChild(
        element(
          'p',
          own || !this.profile?.isManager
            ? 'No recording rules yet.'
            : 'No recording rules in this household yet.',
        ),
      )
    if (data.more) this.root.appendChild(element('p', 'Showing the first 100 rules.'))
    this.button('Refresh rules', () => this.recordingRules(own))
    this.focus()
    if (notice) this.message(notice)
    return true
  }
  private async ruleDetails(id: string, notice = '') {
    this.page('Loading recording rule…', () => {
      void this.recordingRules()
    })
    const alive = this.pageGuard()
    const rule = await this.request<DvrRule>(`dvr-rules/${encodeURIComponent(id)}`)
    if (!alive()) return false
    this.showRule(rule, notice)
    return true
  }
  private showRule(rule: DvrRule, notice = '') {
    this.page(rule.title, () => {
      void this.recordingRules()
    })
    this.root.appendChild(
      element('p', `${rule.channelName} · ${ruleStatus(rule)} · Priority ${rule.priority}`),
    )
    this.root.appendChild(element('p', `Airings · ${airingPolicyLabel[rule.airingPolicy]}`))
    this.root.appendChild(
      element('p', `Owner · ${rule.ownerName}${rule.own ? ' (this profile)' : ''}`),
    )
    this.root.appendChild(
      element(
        'p',
        `Padding · ${rule.paddingBeforeSeconds / 60} min before, ${rule.paddingAfterSeconds / 60} min after · ${rule.scheduledCount} upcoming recording${rule.scheduledCount === 1 ? '' : 's'}`,
      ),
    )
    if (rule.message) this.root.appendChild(element('p', rule.message))
    if (rule.evaluatedAt)
      this.root.appendChild(
        element('p', `Last checked · ${new Date(rule.evaluatedAt).toLocaleString()}`),
      )
    this.root.appendChild(
      element(
        'p',
        rule.restricted
          ? 'This rule includes programmes outside this profile’s content limits, so its title and matches are hidden.'
          : rule.airingPolicy === 'guide-new-only'
            ? 'Records future programmes on this channel with exactly this title only when the guide labels them as new. Airings the guide marks as repeats, labels inconsistently or does not label are skipped. Renamed episodes and other channels are not matched. Priority and airings apply to recordings the rule schedules from now on.'
            : 'Records every future programme on this channel with exactly this title, including repeats. Renamed episodes and other channels are not matched. Priority applies to recordings the rule schedules from now on.',
      ),
    )
    if (rule.canManage) {
      if (rule.enabled)
        this.button('Check guide now', async () => {
          const alive = this.pageGuard(),
            profile = this.profile?.id
          const next = await this.request<DvrRule>(
            `dvr-rules/${encodeURIComponent(rule.id)}/evaluate`,
            'POST',
            {},
            profile,
          )
          if (!alive()) return
          this.showRule(next, 'Guide checked.')
        })
      if (rule.enabled) this.button('Disable rule', () => this.stopRule(rule, 'disable'))
      else this.button('Enable rule', () => this.enableRule(rule))
      if ((rule.canEdit || rule.canPrioritize) && !rule.restricted)
        this.button('Edit rule', () => this.editRule(rule))
      this.button('Delete rule', () => this.stopRule(rule, 'delete'))
    }
    this.button('Refresh', () => this.ruleDetails(rule.id))
    if (rule.matches.length) this.root.appendChild(element('h2', 'Matched programmes'))
    for (const match of rule.matches) {
      this.root.appendChild(
        element(
          'p',
          `${new Date(match.startsAt).toLocaleString()} · ${match.title} · ${matchState[match.state] ?? match.state}${match.recordingState ? ` (${match.recordingState})` : ''}${match.state === 'skipped' && match.message ? ` · ${match.message}` : ''}`,
        ),
      )
      if (match.recordingId && !match.restricted && match.state === 'scheduled')
        this.button(`Review recording · ${new Date(match.startsAt).toLocaleString()}`, () =>
          this.recordingDetails(match.recordingId!),
        )
    }
    if (rule.events.length) {
      this.root.appendChild(element('h2', 'Recent activity'))
      for (const event of rule.events.slice(0, 5))
        this.root.appendChild(
          element('p', `${new Date(event.at).toLocaleString()} · ${event.message}`),
        )
    }
    this.focus()
    if (notice) this.message(notice)
  }
  private enableRule(rule: DvrRule) {
    this.page('Enable this rule?', () => this.showRule(rule))
    const alive = this.pageGuard(),
      profile = this.profile?.id
    this.root.appendChild(
      element(
        'p',
        'Lantern rechecks the owner’s permissions, binds the rule to the channel’s current source and schedules matching future programmes. Recordings a viewer stopped individually are not recreated.',
      ),
    )
    this.button('Enable rule', async () => {
      const next = await this.request<DvrRule>(
        `dvr-rules/${encodeURIComponent(rule.id)}`,
        'POST',
        { enabled: true, expectedRevision: rule.revision } satisfies DvrRuleEdit,
        profile,
      )
      if (!alive()) return
      this.showRule(next, 'Rule enabled.')
    })
    this.button('Cancel', () => this.showRule(rule))
    this.focus()
  }
  /** Disable or delete. Keeping scheduled recordings is the first, focused choice. */
  private stopRule(rule: DvrRule, mode: 'disable' | 'delete') {
    const verb = mode === 'delete' ? 'Delete' : 'Disable'
    this.page(`${verb} this rule?`, () => this.showRule(rule))
    this.root.appendChild(
      element(
        'p',
        mode === 'delete'
          ? 'The rule and its match history are removed. Recordings, captured media and viewing history are kept.'
          : 'No new programmes will be scheduled. Recordings, captured media and history are kept.',
      ),
    )
    this.button(`Keep recordings and ${verb.toLowerCase()}`, () =>
      this.submitStopRule(rule, mode, false),
    )
    if (rule.scheduledCount)
      this.button('Also stop unstarted recordings…', () => this.confirmStopRule(rule, mode))
    this.button('Cancel', () => this.showRule(rule))
    this.focus()
  }
  private confirmStopRule(rule: DvrRule, mode: 'disable' | 'delete') {
    const verb = mode === 'delete' ? 'Delete' : 'Disable'
    this.page('Stop unstarted recordings?', () => this.stopRule(rule, mode))
    this.root.appendChild(
      element(
        'p',
        `Up to ${rule.scheduledCount} upcoming recording${rule.scheduledCount === 1 ? '' : 's'} this rule created and that have not started will be stopped. Recordings already capturing, captured media and viewing history are kept.`,
      ),
    )
    this.button('Go back', () => this.stopRule(rule, mode))
    this.button(`${verb} and stop unstarted recordings`, () =>
      this.submitStopRule(rule, mode, true),
    )
    this.focus()
  }
  private async submitStopRule(
    rule: DvrRule,
    mode: 'disable' | 'delete',
    cancelScheduled: boolean,
  ) {
    const alive = this.pageGuard(),
      profile = this.profile?.id,
      path = `dvr-rules/${encodeURIComponent(rule.id)}`
    if (mode === 'delete') {
      const result = await this.request<{ stopped: number }>(
        `${path}/delete`,
        'POST',
        { cancelScheduled, expectedRevision: rule.revision },
        profile,
      )
      if (!alive()) return
      await this.recordingRules(
        false,
        cancelScheduled
          ? `Rule deleted. ${result.stopped} unstarted recording${result.stopped === 1 ? '' : 's'} stopped; captures and history are kept.`
          : 'Rule deleted. Recordings and history are kept.',
      )
      return
    }
    const next = await this.request<DvrRule>(
      path,
      'POST',
      { enabled: false, cancelScheduled, expectedRevision: rule.revision } satisfies DvrRuleEdit,
      profile,
    )
    if (!alive()) return
    this.showRule(next, 'Rule disabled.')
  }
  private editRule(
    rule: DvrRule,
    draft: RuleEditDraft = {
      title: rule.title,
      before: rule.paddingBeforeSeconds / 60,
      after: rule.paddingAfterSeconds / 60,
      priority: rule.priority,
      policy: rule.airingPolicy,
    },
    returning = false,
  ) {
    this.page('Edit recording rule', () => this.showRule(rule))
    this.root.appendChild(
      element(
        'p',
        'Changes apply only to programmes this rule schedules from now on. Recordings already scheduled keep their window and priority; change one from its recording details.',
      ),
    )
    let title: HTMLInputElement | null = null,
      before: HTMLInputElement | null = null,
      after: HTMLInputElement | null = null,
      priority: HTMLInputElement | null = null
    if (rule.canEdit) {
      const label = element('label', 'Exact programme title ', 'field')
      title = element('input')
      title.type = 'text'
      title.maxLength = dvrRuleLimits.titleLength
      title.value = draft.title
      title.setAttribute('aria-label', 'Exact programme title')
      label.appendChild(title)
      this.root.appendChild(label)
      before = this.numberField(
        'Minutes before',
        draft.before,
        0,
        dvrRuleLimits.paddingBeforeSeconds / 60,
      )
      after = this.numberField(
        'Minutes after',
        draft.after,
        0,
        dvrRuleLimits.paddingAfterSeconds / 60,
      )
    }
    if (rule.canPrioritize)
      priority = this.numberField(
        'Rule priority (0–100)',
        draft.priority,
        dvrRuleLimits.priorityMin,
        dvrRuleLimits.priorityMax,
      )
    if (rule.canEdit) {
      const current = (): RuleEditDraft => ({
        title: title ? title.value : draft.title,
        before: before ? before.value : draft.before,
        after: after ? after.value : draft.after,
        priority: priority ? priority.value : draft.priority,
        policy: draft.policy,
      })
      this.button(`Airings · ${airingPolicyLabel[draft.policy]}`, () =>
        this.chooseAiringPolicy(
          draft.policy,
          (policy) => this.editRule(rule, { ...current(), policy }, true),
          () => this.editRule(rule, current(), true),
        ),
      )
      this.root.appendChild(element('p', airingPolicyExplanation[draft.policy]))
    }
    this.button('Review changes', () => {
      const next = {
        title: title ? title.value.trim() : rule.title,
        before: before
          ? this.wholeNumber(before, 'Choose up to 30 minutes before the programme.')
          : rule.paddingBeforeSeconds / 60,
        after: after
          ? this.wholeNumber(after, 'Choose up to 60 minutes after the programme.')
          : rule.paddingAfterSeconds / 60,
        priority: priority
          ? this.wholeNumber(priority, 'Choose a whole rule priority from 0 to 100.')
          : rule.priority,
        policy: draft.policy,
      }
      if (title && !normalizeProgrammeTitle(next.title)) throw new Error('Enter a programme title.')
      if (next.title.length > dvrRuleLimits.titleLength)
        throw new Error('Use a title up to 200 characters.')
      if (!isDvrRulePriority(next.priority))
        throw new Error('Choose a whole rule priority from 0 to 100.')
      const changes: DvrRuleEdit = {}
      if (rule.canEdit && next.title !== rule.title) changes.title = next.title
      if (rule.canEdit && next.before * 60 !== rule.paddingBeforeSeconds)
        changes.paddingBeforeSeconds = next.before * 60
      if (rule.canEdit && next.after * 60 !== rule.paddingAfterSeconds)
        changes.paddingAfterSeconds = next.after * 60
      if (rule.canPrioritize && next.priority !== rule.priority) changes.priority = next.priority
      // Unchanged airings are omitted, like older clients; the server keeps them.
      if (rule.canEdit && next.policy !== rule.airingPolicy) changes.airingPolicy = next.policy
      if (!Object.keys(changes).length) throw new Error('No changes to save.')
      this.confirmRuleEdit(rule, next, changes)
    })
    this.button('Cancel', () => this.showRule(rule))
    if (returning) this.focusButtonStartingWith('Airings · ')
    else this.focus()
  }
  private confirmRuleEdit(rule: DvrRule, draft: RuleEditDraft, changes: DvrRuleEdit) {
    this.page('Save rule changes?', () => this.editRule(rule, draft))
    const alive = this.pageGuard(),
      profile = this.profile?.id
    if (changes.title !== undefined)
      this.root.appendChild(element('p', `Exact title · ${changes.title}`))
    if (changes.paddingBeforeSeconds !== undefined || changes.paddingAfterSeconds !== undefined)
      this.root.appendChild(
        element('p', `Padding · ${draft.before} min before, ${draft.after} min after`),
      )
    if (changes.priority !== undefined)
      this.root.appendChild(element('p', `Priority · ${rule.priority} → ${changes.priority}`))
    if (changes.airingPolicy !== undefined) {
      this.root.appendChild(
        element(
          'p',
          `Airings · ${airingPolicyLabel[rule.airingPolicy]} → ${airingPolicyLabel[changes.airingPolicy]}`,
        ),
      )
      this.root.appendChild(element('p', airingPolicyExplanation[changes.airingPolicy]))
    }
    this.root.appendChild(
      element(
        'p',
        `Only recordings scheduled from now on use these settings. ${rule.scheduledCount === 1 ? '1 recording already scheduled keeps its' : `${rule.scheduledCount} recordings already scheduled keep their`} current window and priority.${changes.airingPolicy !== undefined ? ' Existing schedules also keep the airings choice they were created with.' : ''}`,
      ),
    )
    this.button('Save changes', async () => {
      const next = await this.request<DvrRule>(
        `dvr-rules/${encodeURIComponent(rule.id)}`,
        'POST',
        { ...changes, expectedRevision: rule.revision } satisfies DvrRuleEdit,
        profile,
      )
      if (!alive()) return
      this.showRule(next, 'Rule saved. Only recordings scheduled from now on use these settings.')
    })
    this.button('Keep editing', () => this.editRule(rule, draft))
    this.button('Cancel', () => this.showRule(rule))
    this.focus()
  }
  // ------------------------------------------------- native-episode rules
  // Reviewed guide-to-native episode links feed these rules
  // (docs/dvr-episode-identity.md). Every page that waits on the network
  // checks pageGuard() afterwards; drafts are kept across Back and refusals.
  /**
   * One network step for the page and profile that started it. A late answer
   * (success or failure) after Back, a new page or a profile switch is discarded.
   */
  private async pageRequest<T>(
    alive: () => boolean,
    path: string,
    method = 'GET',
    data?: unknown,
    profile = this.profile?.id,
  ): Promise<T | null> {
    try {
      const value = await this.request<T>(path, method, data, profile)
      return alive() ? value : null
    } catch (error) {
      if (alive()) throw error
      return null
    }
  }
  private async episodeRules(titleId?: string, titleName?: string, notice = '') {
    const back = titleId
      ? () => {
          void this.details(titleId)
        }
      : () => {
          void this.recordings()
        }
    this.page('Episode rules', back)
    const alive = this.pageGuard()
    this.root.appendChild(element('p', 'Loading episode rules…'))
    const data = await this.pageRequest<EpisodeRules>(alive, episodeRulesPath(titleId))
    if (!data) return false
    this.page(titleName ? `Episode rules · ${titleName}` : 'Episode rules', back)
    this.root.appendChild(element('p', episodeRuleExplanation))
    if (!data.configured)
      this.root.appendChild(
        element('p', 'Recording storage is not configured, so rules are paused.'),
      )
    const reopen = () => this.episodeRules(titleId, titleName)
    for (const rule of data.items)
      this.button(
        `${rule.seriesName} · ${episodeScopeText(rule.scope)} · ${episodeRuleStatus(rule)}`,
        () => this.episodeRuleDetails(rule.id, reopen),
      )
    if (!data.items.length)
      this.root.appendChild(
        element(
          'p',
          titleId
            ? 'You have no episode rules for this series.'
            : 'No episode rules yet. Add one from a series’ details.',
        ),
      )
    this.root.appendChild(
      element('p', `${data.used} of ${data.limit} recording rules used (both kinds).`),
    )
    if (titleId && data.canRecord && data.configured)
      this.button('New episode rule', () =>
        this.episodeRuleDraft(newEpisodeRuleDraft(titleId, titleName ?? ''), reopen),
      )
    this.button('Refresh rules', reopen)
    this.focus()
    if (notice) this.message(notice)
    return true
  }
  private async episodeRuleDetails(id: string, back: () => void, notice = '') {
    this.page('Loading episode rule…', back)
    const alive = this.pageGuard()
    const rule = await this.pageRequest<EpisodeRule>(
      alive,
      `dvr-episodes/rules/${encodeURIComponent(id)}`,
    )
    if (!rule) return false
    this.showEpisodeRule(rule, back, notice)
    return true
  }
  private showEpisodeRule(rule: EpisodeRule, back: () => void, notice = '') {
    this.page(`${rule.seriesName} · episode rule`, back)
    const say = (text: string) => this.root.appendChild(element('p', text))
    say(`${episodeRuleStatus(rule)} · ${episodeScopeText(rule.scope)}`)
    if (rule.scope.kind === 'episodes')
      say(rule.scope.episodes.map((e) => nativeEpisodeText(e)).join('; '))
    say(
      `Channels · ${rule.channels.map((c) => `${c.name}${c.current ? '' : ' (needs review)'}`).join(', ')}`,
    )
    say(
      `Airings · ${airingPolicyLabel[rule.airingPolicy]} · Padding ${rule.paddingBeforeSeconds / 60} min before, ${rule.paddingAfterSeconds / 60} min after · Priority ${rule.priority}`,
    )
    say(`${rule.scheduledCount} upcoming recording${rule.scheduledCount === 1 ? '' : 's'}`)
    if (rule.message) say(rule.message)
    const reload = () => this.episodeRuleDetails(rule.id, back)
    if (rule.enabled) {
      this.button('Check guide now', async () => {
        const alive = this.pageGuard(),
          profile = this.profile?.id
        const next = await this.pageRequest<EpisodeRule>(
          alive,
          `dvr-episodes/rules/${encodeURIComponent(rule.id)}/evaluate`,
          'POST',
          {},
          profile,
        )
        if (!next) return
        this.showEpisodeRule(next, back, 'Guide checked.')
      })
      this.button('Disable rule', () => this.stopEpisodeRule(rule, 'disable', back))
    }
    if (this.profile?.canRecord)
      this.button(rule.enabled ? 'Review changes' : 'Review and enable', () =>
        this.episodeRuleDraft(episodeRuleDraftFrom(rule), () => this.showEpisodeRule(rule, back)),
      )
    this.button('Delete rule', () => this.stopEpisodeRule(rule, 'delete', back))
    this.button('Refresh', reload)
    if (rule.matches.length) this.root.appendChild(element('h2', 'Matched airings'))
    for (const m of rule.matches.slice(0, 10))
      say(
        `${new Date(m.startsAt).toLocaleString()} · ${m.channelName} · ${m.title}${m.episode ? ` · ${nativeEpisodeText(m.episode)}` : ''} · ${episodeMatchState[m.state]}${m.recordingState ? ` (${m.recordingState})` : ''}${m.state !== 'scheduled' && m.message ? ` · ${m.message}` : ''}`,
      )
    if (rule.events.length) {
      this.root.appendChild(element('h2', 'Recent activity'))
      for (const event of rule.events.slice(0, 5))
        say(`${new Date(event.at).toLocaleString()} · ${event.message}`)
    }
    this.focus()
    if (notice) this.message(notice)
  }
  /** Keeping recordings is the first, focused choice; stopping them is a second explicit step. */
  private stopEpisodeRule(rule: EpisodeRule, mode: 'disable' | 'delete', back: () => void) {
    const verb = mode === 'delete' ? 'Delete' : 'Disable'
    this.page(`${verb} this episode rule?`, () => this.showEpisodeRule(rule, back))
    this.root.appendChild(
      element(
        'p',
        mode === 'delete'
          ? 'The rule and its match history are removed. Recordings, their episode identity, captured media and viewing history are kept.'
          : 'No new airings will be scheduled. Recordings, captured media and history are kept.',
      ),
    )
    const submit = async (cancelScheduled: boolean) => {
      const alive = this.pageGuard(),
        profile = this.profile?.id
      const result = await this.pageRequest<EpisodeRule | { stopped: number }>(
        alive,
        `dvr-episodes/rules/${encodeURIComponent(rule.id)}/${mode}`,
        'POST',
        { cancelScheduled, expectedRevision: rule.revision },
        profile,
      )
      if (!result) return
      if (mode === 'delete') back()
      else this.showEpisodeRule(result as EpisodeRule, back, 'Rule disabled.')
    }
    this.button(`Keep recordings and ${verb.toLowerCase()}`, () => submit(false))
    if (rule.scheduledCount)
      this.button('Also stop unstarted recordings…', () => {
        this.page('Stop unstarted recordings?', () => this.stopEpisodeRule(rule, mode, back))
        this.root.appendChild(
          element(
            'p',
            'Upcoming recordings this rule created that have not started will be stopped. Recordings already capturing, captured media and viewing history are kept.',
          ),
        )
        this.button('Go back', () => this.stopEpisodeRule(rule, mode, back))
        this.button(`${verb} and stop unstarted recordings`, () => submit(true))
        this.focus()
      })
    this.button('Cancel', () => this.showEpisodeRule(rule, back))
    this.focus()
  }
  /**
   * The draft page. Channels, episodes and airings open their own bounded
   * pages; Back from each keeps the draft and returns focus to its control.
   */
  private async episodeRuleDraft(draft: EpisodeRuleTvDraft, back: () => void, focus = '') {
    this.page(draft.ruleId ? 'Change episode rule' : 'New episode rule', back)
    const alive = this.pageGuard()
    this.root.appendChild(element('p', 'Loading channels and episodes…'))
    const choices = await this.pageRequest<EpisodeRuleChoices>(
      alive,
      episodeChoicesPath(draft.titleId),
    )
    if (!choices) return false
    this.page(draft.ruleId ? 'Change episode rule' : 'New episode rule', back)
    const say = (text: string) => this.root.appendChild(element('p', text))
    say(`${choices.series.name}. ${episodeRuleExplanation}`)
    if (choices.reason) say(choices.reason)
    say(
      choices.linkedEpisodes
        ? `${choices.linkedEpisodes} episode${choices.linkedEpisodes === 1 ? '' : 's'} of this series currently ${choices.linkedEpisodes === 1 ? 'has' : 'have'} a reviewed guide link.`
        : 'No episode of this series has a reviewed guide link yet; a rule schedules nothing until an administrator reviews links.',
    )
    const names = new Map(choices.channels.map((c) => [c.id, c.name]))
    const before = this.numberField(
      'Minutes before',
      draft.before,
      0,
      dvrRuleLimits.paddingBeforeSeconds / 60,
    )
    const after = this.numberField(
      'Minutes after',
      draft.after,
      0,
      dvrRuleLimits.paddingAfterSeconds / 60,
    )
    const priority = this.numberField(
      'Rule priority (0–100)',
      draft.priority,
      dvrRuleLimits.priorityMin,
      dvrRuleLimits.priorityMax,
    )
    const current = (): EpisodeRuleTvDraft => ({
      ...draft,
      before: before.value,
      after: after.value,
      priority: priority.value,
    })
    const reopen = (next: EpisodeRuleTvDraft, control: string) =>
      this.episodeRuleDraft(next, back, control)
    this.button(
      `Channels · ${draft.channelIds.length ? draft.channelIds.map((id) => names.get(id) ?? 'Unavailable channel').join(', ') : 'None chosen'}`,
      () => this.episodeRuleChannels(current(), choices, reopen),
    )
    this.button(`Episodes · ${episodeDraftScopeText(draft)}`, () =>
      this.episodeRuleScope(current(), reopen),
    )
    this.button(`Airings · ${airingPolicyLabel[draft.policy]}`, () =>
      this.chooseAiringPolicy(
        draft.policy,
        (policy) => void reopen({ ...current(), policy }, 'Airings · '),
        () => void reopen(current(), 'Airings · '),
      ),
    )
    this.button('Review rule', async () => {
      const next = current()
      const body = episodeRulePreviewBody(next)
      const alive = this.pageGuard(),
        profile = this.profile?.id
      const preview = await this.pageRequest<EpisodeRulePreview>(
        alive,
        'dvr-episodes/rules/previews',
        'POST',
        body,
        profile,
      )
      if (!preview) return
      this.reviewEpisodeRule(next, preview, back)
    })
    this.button('Cancel', back)
    if (focus) this.focusButtonStartingWith(focus)
    else this.focus()
    return true
  }
  private episodeRuleChannels(
    draft: EpisodeRuleTvDraft,
    choices: EpisodeRuleChoices,
    done: (draft: EpisodeRuleTvDraft, control: string) => void,
  ) {
    let chosen = draft.channelIds.slice()
    const finish = () => done({ ...draft, channelIds: chosen }, 'Channels · ')
    this.page('Which channels?', finish)
    this.root.appendChild(
      element(
        'p',
        `Choose up to ${episodeIdentityLimits.channelsPerRule} channels. Airings on other channels are never recorded by this rule.`,
      ),
    )
    if (!choices.channels.length)
      this.root.appendChild(
        element('p', 'No channel available to this profile has a current programme guide.'),
      )
    const list = element('div')
    this.root.appendChild(list)
    for (const channel of choices.channels) {
      const label = () =>
        `${chosen.indexOf(channel.id) >= 0 ? 'Chosen' : 'Not chosen'} · ${channel.name}`
      const toggle = this.toggle(() => {
        const next = toggleChoice(chosen, channel.id, episodeIdentityLimits.channelsPerRule)
        if (!next) {
          this.message(`Choose up to ${episodeIdentityLimits.channelsPerRule} channels.`)
          return
        }
        chosen = next
        toggle.textContent = label()
      }, list)
      toggle.textContent = label()
    }
    this.button('Done', finish)
    this.focus()
  }
  private episodeRuleScope(
    draft: EpisodeRuleTvDraft,
    done: (draft: EpisodeRuleTvDraft, control: string) => void,
  ) {
    this.page('Which episodes?', () => done(draft, 'Episodes · '))
    this.root.appendChild(element('p', `Current choice · ${episodeDraftScopeText(draft)}`))
    this.root.appendChild(
      element(
        'p',
        'All episodes includes episodes added to the catalogue later. A chosen list never grows by itself.',
      ),
    )
    this.button('All episodes, including episodes added later', () =>
      done({ ...draft, scope: 'all' }, 'Episodes · '),
    )
    this.button('Choose episodes…', () => this.episodeRuleSeason(draft, null, done))
    this.button('Cancel', () => done(draft, 'Episodes · '))
    this.focus()
  }
  private async episodeRuleSeason(
    draft: EpisodeRuleTvDraft,
    season: number | null,
    done: (draft: EpisodeRuleTvDraft, control: string) => void,
  ) {
    this.page('Choose episodes', () => this.episodeRuleScope(draft, done))
    const alive = this.pageGuard()
    const choices = await this.pageRequest<EpisodeRuleChoices>(
      alive,
      episodeChoicesPath(draft.titleId, season),
    )
    if (!choices) return false
    let chosen = draft.episodeIds.slice()
    const labels = { ...draft.episodeLabels }
    const keep = (): EpisodeRuleTvDraft => ({
      ...draft,
      scope: chosen.length ? 'episodes' : draft.scope === 'episodes' ? null : draft.scope,
      episodeIds: chosen,
      episodeLabels: labels,
    })
    this.page(
      choices.season == null ? 'Choose episodes' : `Choose episodes · Season ${choices.season}`,
      () => this.episodeRuleScope(keep(), done),
    )
    this.root.appendChild(
      element(
        'p',
        `${chosen.length} chosen of up to ${episodeIdentityLimits.episodesPerRule}. Episodes added later are not included.`,
      ),
    )
    for (const s of choices.seasons)
      if (s.number !== choices.season)
        this.button(`Season ${s.number} (${s.episodes})`, () =>
          this.episodeRuleSeason(keep(), s.number, done),
        )
    const list = element('div')
    this.root.appendChild(list)
    for (const episode of choices.episodes) {
      const text = nativeEpisodeText(episode)
      const label = () =>
        `${chosen.indexOf(episode.episodeId) >= 0 ? 'Chosen' : 'Not chosen'} · ${text}`
      const toggle = this.toggle(() => {
        const next = toggleChoice(chosen, episode.episodeId, episodeIdentityLimits.episodesPerRule)
        if (!next) {
          this.message(`Choose up to ${episodeIdentityLimits.episodesPerRule} episodes.`)
          return
        }
        chosen = next
        labels[episode.episodeId] = text
        toggle.textContent = label()
      }, list)
      toggle.textContent = label()
    }
    if (!choices.episodes.length)
      this.root.appendChild(element('p', 'This series has no episodes in the catalogue yet.'))
    this.button('Done', () => done(keep(), 'Episodes · '))
    this.focus()
    return true
  }
  /** Explicit review: the safe "Keep editing" is first and focused. */
  private reviewEpisodeRule(
    draft: EpisodeRuleTvDraft,
    preview: EpisodeRulePreview,
    back: () => void,
    unknown = false,
  ) {
    this.page(unknown ? 'Was this rule saved?' : 'Save this episode rule?', () =>
      this.episodeRuleDraft(draft, back),
    )
    const say = (text: string) => this.root.appendChild(element('p', text))
    say(`${preview.series.name} · ${episodeScopeText(preview.scope)}`)
    if (preview.scope.kind === 'episodes')
      say(preview.scope.episodes.map((e) => nativeEpisodeText(e)).join('; '))
    say(`Channels · ${preview.channels.map((c) => c.name).join(', ')}`)
    say(
      `Airings · ${airingPolicyLabel[preview.airingPolicy]} · Padding ${preview.paddingBeforeSeconds / 60}/${preview.paddingAfterSeconds / 60} min · Priority ${preview.priority}`,
    )
    say(
      preview.linkedEpisodes
        ? `${preview.linkedEpisodes} covered episode${preview.linkedEpisodes === 1 ? '' : 's'} currently ${preview.linkedEpisodes === 1 ? 'has' : 'have'} a reviewed guide link.`
        : 'No covered episode has a reviewed guide link yet, so nothing is scheduled until an administrator reviews links.',
    )
    if (preview.previous && !preview.previous.enabled)
      say('Saving enables this rule and binds the chosen channels’ current sources.')
    if (preview.previous)
      say('Existing schedules, captures and history keep the identity they were made with.')
    say(`This review expires at ${new Date(preview.expiresAt).toLocaleTimeString()}.`)
    if (unknown)
      say(
        'Lantern did not confirm whether the rule was saved. Confirming this same review again is safe; it is applied at most once and shows the rule as stored now.',
      )
    const confirm = async () => {
      const alive = this.pageGuard(),
        profile = this.profile?.id
      try {
        const receipt = await this.pageRequest<EpisodeRuleReceipt>(
          alive,
          `dvr-episodes/rules/previews/${encodeURIComponent(preview.id)}/confirm`,
          'POST',
          { digest: preview.digest, acknowledge: true },
          profile,
        )
        if (!receipt) return
        const text = `${receipt.replayed ? 'This review was already confirmed. ' : ''}${receipt.superseded ? 'A later change replaced it. ' : ''}${receipt.rule ? `Stored now: ${receipt.rule.enabled ? 'enabled' : 'disabled'}, ${receipt.rule.scheduledCount} scheduled.` : 'This rule has since been deleted.'}`
        if (receipt.rule) this.showEpisodeRule(receipt.rule, back, text)
        else back()
      } catch (error) {
        if (!alive()) return
        if (uncertainOutcome(error)) this.reviewEpisodeRule(draft, preview, back, true)
        else {
          // Refused: back to the retained draft with the server's reason.
          if (await this.episodeRuleDraft(draft, back)) this.message((error as Error).message)
        }
      }
    }
    if (!unknown) this.button('Keep editing', () => this.episodeRuleDraft(draft, back))
    this.button(unknown ? 'Confirm this review again' : 'Confirm rule', confirm)
    if (unknown) this.button('Reload rules', back)
    this.focus()
  }
  private async recordingDetails(id: string) {
    const version = this.page('Loading recording…', () => {
      void this.recordings()
    })
    const [recording, trims] = await Promise.all([
      this.request<Recording>(`recordings/${id}`),
      this.trimStatus(id),
    ])
    if (version !== this.generation) return false
    const shown = this.page(recording.title, () => {
      void this.recordings()
    })
    this.root.appendChild(element('p', recording.description))
    this.root.appendChild(
      element('p', `${recording.channelName} · ${recording.state} · ${recording.message}`),
    )
    if (recording.available)
      this.button(
        recording.position && !recording.completed ? 'Resume recording' : 'Play recording',
        async () => {
          const latest = await this.request<Recording>(`recordings/${id}`)
          await this.playRecording(latest)
        },
      )
    else
      this.root.appendChild(
        element(
          'p',
          recording.restricted
            ? 'Unavailable for this profile.'
            : ['scheduled', 'recording'].includes(recording.state)
              ? 'Playback becomes available after the first fragments are captured.'
              : 'Recording media is unavailable. An administrator can review its media availability.',
        ),
      )
    if (
      recording.canManage &&
      (['scheduled', 'recording'].includes(recording.state) ||
        (['partial', 'failed', 'blocked', 'cancelled'].includes(recording.state) &&
          recording.endsAt > Date.now()))
    ) {
      const action = ['scheduled', 'recording'].includes(recording.state) ? 'stop' : 'retry'
      this.button(action === 'stop' ? 'Stop recording' : 'Retry remaining time', () => {
        this.page(
          action === 'stop' ? 'Stop this recording?' : 'Retry the remaining window?',
          () => {
            void this.recordingDetails(id)
          },
        )
        this.root.appendChild(element('p', 'Captured media and personal history are preserved.'))
        this.button('Confirm', async () => {
          await this.request(`recordings/${id}/control`, 'POST', { action })
          await this.recordingDetails(id)
        })
        this.button('Cancel', () => this.recordingDetails(id))
        this.focus()
      })
    }
    if (recording.canManage && !recording.restricted)
      this.button('Edit title and description', () => this.editRecording(recording))
    if (recording.canManage && !recording.restricted && recording.state === 'scheduled')
      this.button('Change recording priority', () => {
        this.page('Recording priority', () => {
          void this.recordingDetails(id)
        })
        const label = element('label', 'Recording priority (0–100) '),
          input = element('input')
        input.type = 'number'
        input.min = '0'
        input.max = '100'
        input.value = String(recording.priority)
        input.setAttribute('aria-label', 'Recording priority (0–100)')
        label.appendChild(input)
        this.root.appendChild(label)
        this.root.appendChild(
          element(
            'p',
            'Higher priorities go first among due recordings. Active captures keep their tuner.',
          ),
        )
        this.button('Save priority', async () => {
          const priority = Number(input.value)
          if (!Number.isInteger(priority) || priority < 0 || priority > 100)
            throw new Error('Choose a whole priority from 0 to 100.')
          await this.request(`recordings/${id}/priority`, 'POST', {
            priority,
            expectedPriority: recording.priority,
          })
          await this.recordingDetails(id)
        })
        this.button('Cancel', () => this.recordingDetails(id))
        this.focus()
      })
    if (this.nativeAdmin() && !recording.restricted)
      this.button('Permanent protection', () =>
        this.keepScope({ kind: 'recording', id }, `Recording · ${recording.title}`, () =>
          this.recordingDetails(id),
        ),
      )
    if (this.unrestrictedAdmin() && !recording.restricted)
      this.button('Recording media availability', () => this.recordingLifecycle(id))
    if (trims) this.trimSection(recording, trims)
    this.button('Refresh', () => this.recordingDetails(id))
    this.focus()
    return shown === this.generation
  }
  // ------------------------------------------- recording media availability
  /**
   * Reviewed recording media hide/recovery, its on/off policy and recording
   * retention (docs/recording-lifecycle.md, docs/recording-retention-samsung.md),
   * implemented in clients/tizen/recording-{lifecycle,retention,pending}.ts.
   * Unrestricted native server administrators only; unconfirmed writes are
   * recorded in the TV's key manager before they are sent.
   */
  private pendingWrites: PendingStore | null = null
  private unrestrictedAdmin() {
    return this.nativeAdmin() && this.profile?.ageLimit === null
  }
  private managementHost(): ManagementHost {
    if (!this.pendingWrites) {
      let keymanager: KeyManager | undefined
      try {
        keymanager = window.tizen?.keymanager
      } catch {
        /* Without secure storage, management writes are refused before sending. */
      }
      this.pendingWrites = new PendingStore(keymanager)
    }
    const host: ManagementHost = {
      page: (title, back) => {
        this.page(title, back)
      },
      line: (text) => this.root.appendChild(element('p', text)),
      button: (text, action) => this.button(text, action as () => void | Promise<unknown>),
      toggle: (action) => this.toggle(action, this.root),
      request: (path, method, body, profile) => this.request(path, method, body, profile),
      guard: () => this.pageGuard(),
      actor: () =>
        this.unrestrictedAdmin() && this.profile
          ? { origin: this.origin, account: this.profile.accountId, profile: this.profile.id }
          : null,
      focus: (label) => this.focusLabel(label),
      message: (text) => this.message(text),
      lock: () => this.lockKeepPage(),
      pending: this.pendingWrites,
      recording: (id) => this.recordingDetails(id),
      home: (notice) => managementPage(host, notice),
      resolve: (entry) => resolvePage(host, entry),
      schedule: () => this.recordingPlan(),
      numberInput: (label, value, min, max) => this.numberField(label, value, min, max),
    }
    return host
  }
  private recordingLifecycle(id: string) {
    return recordingLifecyclePage(this.managementHost(), id)
  }
  private recordingManagement() {
    return managementPage(this.managementHost())
  }
  // ------------------------------------------------------- trimmed copies
  // A trim saves the reviewed frames as a NEW recording; the original never
  // changes. Every awaited request below is followed by a synchronous
  // pageGuard() check so a slow reply cannot replace a newer page or profile.
  /** Trim status, or null when this server has no trim support yet. */
  private async trimStatus(id: string) {
    try {
      return await this.request<DvrEditStatus>(
        `recording-edits?${new URLSearchParams({ recording: id })}`,
      )
    } catch {
      return null
    }
  }
  private trimSection(recording: Recording, status: DvrEditStatus) {
    const from = status.derivedFrom
    if (from) {
      this.root.appendChild(
        element(
          'p',
          `Trimmed copy (${formatEditTime(from.start)}–${formatEditTime(from.end)}) of ${from.sourceTitle ?? 'a recording this profile cannot open'}. The original is unchanged; this copy has its own viewing history.`,
        ),
      )
      if (from.sourceAvailable)
        this.button('Open original recording', () => this.recordingDetails(from.sourceId))
    }
    if (status.canTrim) this.button('Create trimmed copy', () => this.trimRange(recording))
    else if (recording.canManage && status.reason)
      this.root.appendChild(element('p', `Trimming unavailable · ${status.reason}`))
    const lines = new Map<string, HTMLElement>()
    for (const job of status.jobs) {
      const line = element('p', `Trim ${dvrEditJobSummary(job)} · ${job.message}`)
      line.dataset.trimJob = job.id
      lines.set(job.id, line)
      this.root.appendChild(line)
      if (job.state === 'complete' && job.copyId) {
        const copy = job.copyId
        this.button(`Open copy · ${formatEditTime(job.start)}–${formatEditTime(job.end)}`, () =>
          this.recordingDetails(copy),
        )
      }
      if (job.canCancel)
        this.button(`Cancel trim · ${formatEditTime(job.start)}–${formatEditTime(job.end)}`, () =>
          this.trimAction(recording, job, 'cancel'),
        )
      if (job.canRetry)
        this.button(`Retry trim · ${formatEditTime(job.start)}–${formatEditTime(job.end)}`, () =>
          this.trimAction(recording, job, 'retry'),
        )
    }
    if (status.jobs.some((j) => activeDvrEditStates.includes(j.state)))
      this.watchTrims(recording, lines)
  }
  /** Updates job lines in place (focus stays put) until no trim is active or the page changes. */
  private watchTrims(recording: Recording, lines: Map<string, HTMLElement>) {
    const alive = this.pageGuard()
    const poll = async () => {
      if (!alive()) return
      const status = await this.trimStatus(recording.id)
      if (!alive() || !status) return
      let active = false
      for (const job of status.jobs) {
        const line = lines.get(job.id)
        if (line) line.textContent = `Trim ${dvrEditJobSummary(job)} · ${job.message}`
        if (activeDvrEditStates.includes(job.state)) active = true
        if (job.state === 'complete' && job.copyId && line && !line.dataset.opened) {
          line.dataset.opened = '1'
          const copy = job.copyId
          line.after(
            this.button(`Open copy · ${formatEditTime(job.start)}–${formatEditTime(job.end)}`, () =>
              this.recordingDetails(copy),
            ),
          )
        }
      }
      if (active) setTimeout(() => void poll(), 4000)
    }
    setTimeout(() => void poll(), 4000)
  }
  private async trimAction(recording: Recording, job: DvrEditJob, action: 'cancel' | 'retry') {
    const alive = this.pageGuard()
    await this.request<DvrEditJob>(`recording-edits/${job.id}/${action}`, 'POST', {})
    if (!alive()) return
    if (await this.recordingDetails(recording.id))
      this.message(
        action === 'cancel' ? 'Trim cancelled. The original is unchanged.' : 'Trim queued again.',
      )
  }
  private trimRange(
    recording: Recording,
    draft = { start: formatEditTime(0), end: formatEditTime(recording.duration) },
    notice = '',
  ) {
    this.page('Create a trimmed copy', () => {
      void this.recordingDetails(recording.id)
    })
    this.root.appendChild(
      element(
        'p',
        'Lantern saves the frames you choose as a new recording. This recording, its media and everyone’s viewing history stay exactly as they are.',
      ),
    )
    const field = (label: string, value: string) => {
      const wrapper = element('label', label + ' ', 'field'),
        input = element('input')
      input.type = 'text'
      input.inputMode = 'decimal'
      input.value = value
      input.setAttribute('aria-label', label)
      wrapper.appendChild(input)
      this.root.appendChild(wrapper)
      return input
    }
    const start = field('Trim start', draft.start),
      end = field('Trim end', draft.end)
    this.root.appendChild(
      element(
        'p',
        `Use h:mm:ss.mmm or seconds. The start frame is kept; the end frame is not. This recording lasts ${formatEditTime(recording.duration)}.`,
      ),
    )
    this.button('Review frames', async () => {
      const from = parseEditTime(start.value),
        to = parseEditTime(end.value),
        problem = editRangeProblem(from, to, recording.duration)
      if (problem) throw new Error(problem)
      await this.reviewTrim(recording, from!, to!, { start: start.value, end: end.value })
    })
    this.button('Cancel', () => this.recordingDetails(recording.id))
    this.focus()
    if (notice) this.message(notice)
  }
  private async reviewTrim(
    recording: Recording,
    from: number,
    to: number,
    draft: { start: string; end: string },
  ) {
    const alive = this.pageGuard()
    const preview = await this.request<DvrEditPreview>('recording-edits/preview', 'POST', {
      recordingId: recording.id,
      start: from,
      end: to,
    })
    if (!alive()) return
    this.showTrimReview(recording, preview, draft)
  }
  private showTrimReview(
    recording: Recording,
    preview: DvrEditPreview,
    draft: { start: string; end: string },
  ) {
    this.page('Review trimmed copy', () => this.trimRange(recording, draft))
    const line = (text: string) => this.root.appendChild(element('p', text))
    line(
      `Starts on the frame shown at ${formatEditTime(preview.start.time)} (frame ${preview.start.frame}).`,
    )
    line(
      preview.end.endOfRecording
        ? `Ends with the last frame of the recording (${formatEditTime(preview.end.time)}).`
        : `Stops before the frame shown at ${formatEditTime(preview.end.time)} (frame ${preview.end.frame}).`,
    )
    line(
      `${formatEditTime(preview.duration)} · about ${preview.approximateFrames} frames · ${preview.video.width}×${preview.video.height} ${preview.video.codec} ${preview.video.range}`,
    )
    line(`New recording · ${preview.copyTitle}`)
    for (const t of preview.tracks)
      line(`${t.name}${t.language ? ` (${t.language})` : ''} · ${t.detail}`)
    for (const note of preview.notes) line(note)
    if (preview.existingCopyId) line('A trimmed copy of exactly these frames already exists.')
    // The safe choice comes first and takes focus.
    this.button('Keep original only', () => this.recordingDetails(recording.id))
    if (preview.existingCopyId) {
      const copy = preview.existingCopyId
      this.button('Open existing copy', () => this.recordingDetails(copy))
    } else
      this.button('Create trimmed copy', async () => {
        const alive = this.pageGuard()
        try {
          await this.request<DvrEditJob>('recording-edits', 'POST', {
            recordingId: recording.id,
            start: preview.requested.start,
            end: preview.requested.end,
            confirmation: preview.confirmation,
          })
        } catch (e) {
          if (!alive()) return
          if ((e as { status?: number }).status === 409) {
            this.trimRange(recording, draft, `Review again · ${(e as Error).message}`)
            return
          }
          throw e
        }
        if (!alive()) return
        if (await this.recordingDetails(recording.id))
          this.message('Trim queued. The copy appears here once it is saved; the original stays.')
      })
    const step = preview.frameDuration
    const nudge = (label: string, which: 'start' | 'end', frames: number) =>
      this.button(label, () => {
        const target =
          (which === 'start' ? preview.start.time : preview.end.time) + step * frames + step / 2
        const next = {
          start: which === 'start' ? Math.max(0, target) : preview.requested.start,
          end: which === 'end' ? Math.max(0, target) : preview.requested.end,
        }
        return this.reviewTrim(recording, next.start, next.end, {
          start: formatEditTime(next.start),
          end: formatEditTime(next.end),
        })
      })
    nudge('Start −1 frame', 'start', -1)
    nudge('Start +1 frame', 'start', 1)
    nudge('End −1 frame', 'end', -1)
    if (!preview.end.endOfRecording) nudge('End +1 frame', 'end', 1)
    this.button('Change times', () => this.trimRange(recording, draft))
    this.focus()
  }
  private editRecording(
    recording: Recording,
    draft = { title: recording.title, description: recording.description },
  ) {
    this.page('Edit recording details', () => {
      void this.recordingDetails(recording.id)
    })
    this.root.appendChild(
      element(
        'p',
        'Everyone who can see this recording sees its title and description. Captured media, content limits and viewing history stay unchanged.',
      ),
    )
    const field = <T extends HTMLInputElement | HTMLTextAreaElement>(label: string, input: T) => {
      const wrapper = element('label', label + ' ', 'field')
      input.setAttribute('aria-label', label)
      wrapper.appendChild(input)
      this.root.appendChild(wrapper)
      return input
    }
    const title = field('Recording title', element('input'))
    title.type = 'text'
    title.maxLength = 200
    title.value = draft.title
    const description = field('Recording description', element('textarea'))
    description.maxLength = 4000
    description.rows = 5
    description.value = draft.description
    this.button('Review changes', () => {
      const next = { title: title.value.trim(), description: description.value.trim() }
      if (!next.title) throw new Error('Enter a recording title.')
      if (next.title.length > 200) throw new Error('Use a title up to 200 characters.')
      if (next.description.length > 4000)
        throw new Error('Use a description up to 4000 characters.')
      if (
        next.title === recording.title.trim() &&
        next.description === recording.description.trim()
      )
        throw new Error('No changes to save.')
      this.confirmRecordingEdit(recording, next)
    })
    this.button('Cancel', () => this.recordingDetails(recording.id))
    this.focus()
  }
  private confirmRecordingEdit(recording: Recording, next: { title: string; description: string }) {
    const version = this.page('Save recording details?', () => this.editRecording(recording, next))
    this.root.appendChild(element('p', `Title · ${next.title}`))
    this.root.appendChild(element('p', `Description · ${next.description || 'No description'}`))
    this.button('Save changes', async () => {
      // Reload for useful review UI; the server revision also guards a change
      // between this read and the write.
      const latest = await this.request<Recording>(`recordings/${recording.id}`)
      if (version !== this.generation) return
      if (!latest.canManage || latest.restricted)
        throw new Error('This profile can no longer edit this recording.')
      if (latest.title !== recording.title || latest.description !== recording.description) {
        this.editRecording(latest, next)
        this.message('This recording changed elsewhere. Review the latest details before saving.')
        return
      }
      await this.request<Recording>(`recordings/${recording.id}/metadata`, 'POST', {
        ...next,
        revision: recording.metadataRevision,
      })
      if (version !== this.generation) return
      if (await this.recordingDetails(recording.id)) this.message('Recording details saved.')
    })
    this.button('Keep editing', () => this.editRecording(recording, next))
    this.button('Cancel', () => this.recordingDetails(recording.id))
    this.focus()
  }
  /** Alternate files of a movie or episode; null when the server has no version routes. */
  private async versions(title: Title, episode?: Episode) {
    try {
      return await this.request<MediaVersionList>(
        `media-versions/${encodeURIComponent(title.id)}${episode ? `?episode=${encodeURIComponent(episode.id)}` : ''}`,
      )
    } catch (error) {
      if ((error as { status?: number }).status === 404) return null
      throw error
    }
  }
  /** Local positions per profile and version key: two ranges of one file never collide. */
  private versionKey(key: string, profile = this.profile?.id) {
    return `${profile}:${key}`
  }
  private chooseVersion(title: Title, episode: Episode | undefined, list: MediaVersionList) {
    this.page(episode ? `${title.name} · ${episode.name}` : title.name, () => {
      void this.details(title.id)
    })
    this.root.appendChild(
      element(
        'p',
        'Different editions can have different running times and timing. Each version keeps its own position.',
      ),
    )
    for (const item of list.versions) {
      const start = versionResumePoint(
        item,
        this.versionPositions.get(this.versionKey(versionKeyOf(item))),
      )
      this.button(
        `${versionSummary(item)} · ${start > 0 ? `Resume at ${labelTime(start)}` : 'Start'}${item.selected ? ' · Last watched' : ''}`,
        () => this.playVod(title, episode, { versionKey: versionKeyOf(item), position: start }),
      )
    }
    this.button('Back to title', () => this.details(title.id))
    this.focus()
  }
  /** Explicit switch: save this version, then restart or resume the other one on its own timeline. */
  private async confirmVersion(context: Playing, target: MediaVersion) {
    const from = context.version!,
      title = context.title!,
      episode = context.episode,
      position = context.position
    if (context.profile !== this.profile?.id) return
    const navigation = await this.stopForNavigation()
    if (!navigation()) return
    const resumeAt = versionResumePoint(
      target,
      this.versionPositions.get(this.versionKey(versionKeyOf(target), context.profile)),
    )
    const copy = versionSwitchPrompt(from, target, position, resumeAt)
    const keep = () => this.playVod(title, episode, { versionKey: versionKeyOf(from), position })
    this.page(copy.heading, () => {
      void keep().catch((e) => this.message((e as Error).message))
    })
    this.root.appendChild(element('p', copy.body))
    this.root.appendChild(element('p', versionSummary(target)))
    if (target.note) this.root.appendChild(element('p', target.note))
    if (copy.resume)
      this.button(copy.resume, () =>
        this.playVod(title, episode, { versionKey: versionKeyOf(target), position: resumeAt }),
      )
    this.button(copy.restart, () =>
      this.playVod(title, episode, { versionKey: versionKeyOf(target), position: 0 }),
    )
    this.button(copy.cancel, keep)
    this.focus()
  }
  private async playVod(title: Title, episode?: Episode, options: VodOptions = {}) {
    if (!this.native)
      throw new Error('Samsung AVPlay is unavailable. Run this package on a supported Samsung TV.')
    const navigation = await this.stopForNavigation()
    if (!navigation()) return
    const version = this.page('Preparing playback…', () => {
      void this.details(title.id)
    })
    const versions = await this.versions(title, episode)
    if (version !== this.generation) return
    const wanted =
      options.versionKey ??
      (options.fileId ? `file:${options.fileId}` : (versions?.selectedVersionKey ?? undefined))
    const chosen = versions
      ? (versions.versions.find((v) => versionKeyOf(v) === wanted) ??
        (wanted ? undefined : versions.versions.find((v) => v.fileId === versions.selectedFileId)))
      : undefined
    if (versions && !chosen)
      throw new Error(
        options.fileId || options.versionKey
          ? 'This version is no longer available. Choose another version.'
          : 'This episode has no playable file.',
      )
    // A reviewed range or joined episode never falls back to a whole-file route.
    if (
      !versions &&
      episode &&
      !episode.fileId &&
      (episode.playable?.segmentId || episode.playable?.partsId)
    )
      throw new Error(
        episode.playable?.partsId ? PARTS_UNSUPPORTED_CLIENT : SEGMENT_UNSUPPORTED_CLIENT,
      )
    const fileId = chosen?.fileId ?? episode?.fileId ?? title.fileId
    if (!fileId) throw new Error('This episode has no playable file.')
    const segmentId = chosen?.segmentId ?? null,
      partsId = chosen?.partsId ?? null,
      key = chosen ? versionKeyOf(chosen) : `file:${fileId}`
    if (segmentId && options.direct) throw new Error(SEGMENT_MODE_REASON)
    // A joined episode needs a well-formed offer and Auto; never one member file.
    if (chosen?.sourceKind === 'parts' || partsId) {
      const problem = partsOfferProblem(chosen!)
      if (problem) throw new Error(problem)
      if (options.direct) throw new Error(PARTS_MODE_REASON)
    }
    const initialPosition =
      options.position ??
      (chosen
        ? versionResumePoint(chosen)
        : (episode?.completed ?? title.completed)
          ? 0
          : (episode?.position ?? title.position))
    // Burned captions need Auto: Original never silently drops a chosen track.
    const burnIn = options.burnIn ?? null
    const burnInMode: BurnInSubtitleMode = burnIn == null ? 'all' : (options.burnInMode ?? 'all')
    if (burnIn != null && options.direct) throw new Error(BURN_IN_MODE_NOTICE)
    const request = {
      fileId,
      mode: options.direct ? 'direct' : 'auto',
      audioTrack: options.audio,
      cap: this.preferences.qualityCap ?? null,
      startTime: initialPosition,
      ...burnInRequest(burnIn, burnInMode),
      ...(segmentId ? { segmentId } : {}),
      ...(partsId ? partsStartRequest(partsId) : {}),
    }
    let data: PlaybackSession
    try {
      data = await this.request<PlaybackSession>(
        versions ? `media-versions/${encodeURIComponent(title.id)}/playback` : 'playback',
        'POST',
        versions ? { ...request, episodeId: episode?.id ?? null } : request,
      )
      if (
        version === this.generation &&
        data.fileId === fileId &&
        (data.burnInSubtitleTrack ?? null) !== burnIn
      ) {
        // An older server ignores the field: never play that session captionless.
        await this.request(`playback/${data.id}/stop`, 'POST', {}).catch(() => {})
        throw new Error('This server cannot burn these captions into the video.')
      }
      // Forced captions only must be acknowledged exactly: an older server omits
      // the mode and would draw every caption, so it is never played instead.
      const display =
        version === this.generation && data.fileId === fileId
          ? burnInModeProblem(burnIn, burnInMode, data)
          : null
      if (display) {
        await this.request(`playback/${data.id}/stop`, 'POST', {}).catch(() => {})
        throw new Error(display)
      }
    } catch (error) {
      if (burnIn == null || version !== this.generation) throw error
      // Visible refusal with an explicit way back to the same place: every
      // caption of this track (from Forced only) or none. Nothing plays meanwhile.
      const forced = burnInMode === 'forced-only'
      this.message(
        `${(error as Error).message} ${forced ? 'Show all captions or turn captions off' : 'Turn captions off'} to keep watching.`,
      )
      if (forced)
        this.button('Show all captions', () =>
          this.playVod(title, episode, {
            ...options,
            position: initialPosition,
            burnIn,
            burnInMode: 'all',
            subtitle: `embedded-${burnIn}`,
          }),
        )
      this.button('Turn off captions', () =>
        this.playVod(title, episode, {
          ...options,
          position: initialPosition,
          burnIn: null,
          burnInMode: 'all',
          subtitle: 'off',
        }),
      )
      this.focus()
      return
    }
    if (version !== this.generation || data.fileId !== fileId) {
      await this.request(`playback/${data.id}/stop`, 'POST', {})
      if (version !== this.generation) return
      throw new Error('The server opened a different file. Reopen playback.')
    }
    // The session must echo exactly this range on its own clock before AVPlay opens it.
    const echoed = segmentId
      ? data.segmentId === segmentId &&
        data.versionKey === key &&
        data.timeline === 'episode-relative' &&
        data.mode === 'adaptive' &&
        data.startTime === 0 &&
        Number.isFinite(data.mediaTimeOffset) &&
        data.mediaTimeOffset! >= 0 &&
        data.mediaTimeOffset! <= 0.1 &&
        Number.isFinite(data.duration) &&
        data.duration > 0 &&
        // Progress of a range saves only against its own session grant.
        /^[a-f0-9]{48}$/.test(data.progressGrant ?? '')
      : data.segmentId == null
    if (!echoed) {
      await this.request(`playback/${data.id}/stop`, 'POST', {}).catch(() => {})
      throw new Error('The server did not open this exact episode range. Reopen playback.')
    }
    // A joined episode opens only on its exact echo; any other session never as one.
    const joined = partsEchoProblem(
      partsId && chosen?.parts
        ? { partsId, versionKey: key, count: chosen.parts.count, digest: chosen.parts.digest }
        : null,
      data,
    )
    if (joined) {
      await this.request(`playback/${data.id}/stop`, 'POST', {}).catch(() => {})
      throw new Error(joined)
    }
    const profile = this.profile!.id
    // Source ownership (docs/playback-ownership.md): only an omitted offer is an
    // older server. Anything else unreadable is refused, never played untracked.
    const owned = ownership.vodOwnershipMode(data)
    const retry: VodOptions = {
      ...options,
      versionKey: versions ? key : undefined,
      position: initialPosition,
      burnIn,
      burnInMode,
    }
    if (owned === 'unsupported') {
      await this.stopVodSession(data.id, profile)
      if (version !== this.generation) return
      return this.vodStopped(title, episode, ownership.VOD_OWNERSHIP_UNSUPPORTED, retry)
    }
    // Device check before AVPlay opens (docs/playback-capabilities.md). AVPlay
    // has no pre-open decoder query, so only refusals it reported earlier in
    // this visit can narrow the authorized ladder. Older servers offer nothing.
    if (data.mode === 'adaptive' && isAdaptiveOffer(data.capabilities)) {
      const offer = data.capabilities,
        evidence = avplayEvidence(offer, this.refusals(profile)),
        expected = decideAuto(offer.levels, evidence)
      let answer: PlaybackSession
      try {
        answer = await this.request<PlaybackSession>(
          `playback/${data.id}/capabilities`,
          'POST',
          evidence,
          profile,
        )
      } catch (error) {
        if (expected.refused && (error as { status?: number }).status === 422) {
          // The server ended the session itself; nothing opened or saved.
          if (version === this.generation)
            this.capabilityRefused(title, episode, options, {
              offer,
              source: evidence.source,
              profile,
              position: initialPosition,
              versionKey: versions ? key : undefined,
              direct: !segmentId && !partsId && burnIn == null,
            })
          return
        }
        await this.request(`playback/${data.id}/stop`, 'POST', {}, profile).catch(() => {})
        if (version !== this.generation) return
        throw error
      }
      if (
        version !== this.generation ||
        expected.refused ||
        negotiatedProblem(data, evidence, answer) ||
        ownership.vodOwnershipMode(answer) !== owned
      ) {
        await this.request(`playback/${data.id}/stop`, 'POST', {}, profile).catch(() => {})
        if (version !== this.generation) return
        throw new Error('The server’s device check did not match this playback. Reopen playback.')
      }
      data = answer
    }
    let lease: ownership.VodOwnershipLease | null = null
    if (owned === 'tracked') {
      // Confirmed with the captured profile before AVPlay receives any URL.
      lease = new ownership.VodOwnershipLease(data, profile, (path) =>
        this.request(path, 'POST', {}, profile),
      )
      let confirmed: PlaybackSession | null
      // Disposal waits (bounded) for this answer and the stop it may need.
      let answered!: () => void
      const pending = new Promise<void>((done) => (answered = done))
      this.vodStops.add(pending)
      void pending.finally(() => this.vodStops.delete(pending))
      try {
        try {
          confirmed = await lease.confirm()
        } catch (error) {
          await this.stopVodSession(data.id, profile)
          if (version !== this.generation || this.profile?.id !== profile) return
          return this.vodStopped(title, episode, (error as Error).message, retry)
        }
        // Back, disposal or a profile switch meanwhile: stopped, never opened.
        if (!confirmed || version !== this.generation || this.profile?.id !== profile) {
          lease.close()
          await this.stopVodSession(data.id, profile)
          return
        }
      } finally {
        answered()
      }
      data = confirmed
    }
    const context: Playing = {
      profile,
      title,
      episode,
      session: data,
      position: initialPosition,
      duration: data.duration,
      key: randomKey(),
      cues: [],
      closed: false,
      ended: false,
      fileId,
      segmentId,
      partsId,
      versionKey: key,
      version: chosen,
      versions: versions ?? undefined,
      ...(lease ? { vod: lease } : {}),
    }
    this.playing = context
    let lost = false
    // Renewal keeps going while paused; it belongs to this context and ends with it.
    lease?.heartbeats(() => {
      lost = true
      void this.vodOwnershipLost(context, { ...retry, position: context.position })
    })
    try {
      await this.openPlayer(
        context,
        data.url,
        versions && versions.versions.length > 1 && chosen
          ? `${title.name} · ${chosen.displayName}`
          : title.name,
        initialPosition,
      )
    } catch (e) {
      // A lost lease cancelled a pending prepare and already shows its own Retry page.
      if (lost) return
      throw e
    }
    if (context.closed) return
    // Reopening for audio, quality or mode stays on this exact version.
    const same = { versionKey: versions ? key : undefined }
    if (versions && chosen && versions.versions.length > 1)
      this.select(
        'Version',
        versions.versions.map((v) => ({ id: versionChoice(v), label: versionSummary(v) })),
        versionChoice(chosen),
        async (value) => {
          const target = versions.versions.find((v) => versionChoice(v) === value)
          if (target && versionKeyOf(target) !== key && !context.closed)
            await this.confirmVersion(context, target)
        },
      )
    if (segmentId || partsId) {
      // No Original or Remux for a reviewed range or a joined episode: either
      // would expose one whole physical file.
      const note = element('p', partsId ? PARTS_MODE_REASON : SEGMENT_MODE_REASON)
      note.setAttribute('role', 'note')
      this.controls.appendChild(note)
    } else {
      const original = this.button(
        options.direct ? 'Use adaptive Auto' : 'Use Original file',
        () =>
          this.playVod(title, episode, {
            ...same,
            position: context.position,
            direct: !options.direct,
          }),
        this.controls,
      )
      if (burnIn != null) {
        original.disabled = true
        original.title = BURN_IN_MODE_NOTICE
      }
    }
    const audio = this.select(
      'Audio',
      data.audio.map((track) => ({ id: String(track.index), label: track.label })),
      String(data.selectedAudio ?? data.audio[0]?.index ?? ''),
      async (value) => {
        const track = data.audio.find((t) => t.index === Number(value))
        if (track) {
          await this.updatePreferences(
            {
              audioLanguage: track.language,
              audioRole: track.role,
            },
            context.profile,
          )
          if (context.closed) return
          await this.playVod(title, episode, {
            ...same,
            position: context.position,
            audio: track.index,
            burnIn,
            burnInMode,
          })
        }
      },
    )
    audio.disabled = options.direct === true
    this.select(
      'Quality',
      qualityChoices(this.preferences.qualityCap),
      String(this.preferences.qualityCap ?? ''),
      async (value) => {
        await this.updatePreferences({ qualityCap: value ? Number(value) : null }, context.profile)
        if (context.closed) return
        await this.playVod(title, episode, {
          ...same,
          position: context.position,
          audio: options.audio,
          burnIn,
          burnInMode,
        })
      },
    ).disabled = options.direct === true
    // Sidecars belong to the playing file only; never another version's captions.
    // A reviewed range shows only its session's clipped captions, on its own clock.
    const tracks = [
      ...(segmentId
        ? (data.sidecars ?? [])
        : partsId
          ? []
          : (chosen ? chosen.subtitles : (episode?.subtitles ?? title.subtitles)).map((track) => ({
              ...track,
              url: `/api/subtitles/${track.id}?profile=${context.profile}`,
            }))),
      ...data.subtitles.filter((t) => t.supported && t.url),
    ]
    // Bitmap tracks are server-rendered and only chosen explicitly; the language
    // preference selects text tracks alone, and never on top of burned captions.
    const bitmaps = data.subtitles.filter((t) => !t.supported && t.burnIn)
    const selected =
      burnIn != null || options.subtitle === 'off' || this.preferences.subtitleLanguage === 'off'
        ? undefined
        : options.subtitle
          ? tracks.find((t) => t.id === options.subtitle)
          : tracks.find(
              (t) =>
                trackLanguage(t.language) === trackLanguage(this.preferences.subtitleLanguage) &&
                trackLanguage(t.language) !== 'und',
            )
    let subtitleGeneration = 0
    const load = async (id: string, generation = subtitleGeneration) => {
      context.cues = []
      this.captions.textContent = ''
      const track = tracks.find((t) => t.id === id)
      if (track?.url) {
        let text: string
        try {
          text = await (await this.response(track.url, 'GET', undefined, context.profile)).text()
        } catch (error) {
          // Session-scoped (range) captions end with their session: a late load is moot.
          if (context.closed) return
          throw error
        }
        const cues = parseVtt(text)
        if (!context.closed && generation === subtitleGeneration && subtitleSelect.value === id)
          context.cues = cues
      }
    }
    let evidence: SubtitleEvidenceMap = new Map()
    const choices = [
      { id: 'off', label: 'Off' },
      ...tracks.map((t) => ({ id: t.id, label: t.label })),
      ...bitmaps.map((t) => ({ id: t.id, label: `${t.label}${burnInSuffix(t)}` })),
    ]
    const evidenceNote = element('p')
    evidenceNote.setAttribute('role', 'note')
    evidenceNote.hidden = true
    const showEvidence = (id: string) => {
      if (segmentId || partsId) {
        evidenceNote.textContent = partsId ? PARTS_EVIDENCE_NOTICE : SEGMENT_EVIDENCE_NOTICE
        evidenceNote.hidden = false
        return
      }
      const track = tracks.find((t) => t.id === id)
      const notice = tvSubtitleEvidenceNotice(evidence, id, track?.language ?? '')
      evidenceNote.textContent = notice ?? ''
      evidenceNote.hidden = !notice
    }
    const changeText = async (id: string) => {
      const generation = ++subtitleGeneration
      showEvidence(id)
      await this.updatePreferences(
        {
          subtitleLanguage: tracks.find((t) => t.id === id)?.language ?? 'off',
        },
        context.profile,
      )
      if (context.closed || generation !== subtitleGeneration) return
      await load(id, generation)
      if (!context.closed && generation === subtitleGeneration) showEvidence(id)
    }
    const subtitleSelect = this.select(
      'Subtitles',
      choices,
      burnIn != null ? `embedded-${burnIn}` : (selected?.id ?? 'off'),
      async (id) => {
        const bitmap = bitmaps.find((t) => t.id === id && burnInSelectable(t))
        if (!bitmap && burnIn == null) return changeText(id)
        // Choosing a bitmap track, or leaving one, reopens this exact file in Auto
        // at the current position (like an audio change).
        ++subtitleGeneration
        await this.updatePreferences(
          { subtitleLanguage: (bitmap ?? tracks.find((t) => t.id === id))?.language ?? 'off' },
          context.profile,
        )
        if (context.closed) return
        await this.playVod(title, episode, {
          ...same,
          position: context.position,
          audio: options.audio,
          burnIn: bitmap?.index ?? null,
          // A display choice belongs to one track: a new choice starts at All.
          burnInMode: 'all',
          subtitle: id,
        })
      },
    )
    for (const option of Array.from(subtitleSelect.options)) {
      const bitmap = bitmaps.find((t) => t.id === option.value)
      if (bitmap && !burnInSelectable(bitmap)) option.disabled = true
    }
    if (burnIn != null) {
      // Explicit display choice for this track: reopens the exact file at the
      // same position; the select stays disabled until that attempt settles.
      this.select(BURN_IN_DISPLAY_LABEL, BURN_IN_DISPLAY_CHOICES, burnInMode, async (value) => {
        if (context.closed || value === burnInMode) return
        await this.playVod(title, episode, {
          ...same,
          position: context.position,
          audio: options.audio,
          burnIn,
          burnInMode: value === 'forced-only' ? 'forced-only' : 'all',
          subtitle: `embedded-${burnIn}`,
        })
      })
      const notice = element('p', BURN_IN_NOTICE)
      notice.setAttribute('role', 'status')
      this.controls.appendChild(notice)
      if (burnInMode === 'forced-only') {
        const forced = element('p', BURN_IN_FORCED_NOTICE)
        forced.setAttribute('role', 'note')
        this.controls.appendChild(forced)
      }
    }
    {
      const caps = data.capabilities,
        check = element('p', `Device check: ${capabilityNotice(caps, 'TV')}`)
      check.className = 'device-check'
      if (!caps || (caps.output === 'adaptive' && caps.decision?.state === 'bounded'))
        check.setAttribute('role', 'status')
      this.controls.appendChild(check)
      if (caps?.output === 'adaptive' && this.refusals(context.profile).size) {
        this.button(
          'Clear this visit’s TV decoder observations',
          () => {
            if (context.closed || context.profile !== this.profile?.id) return
            this.decoderRefusals.delete(context.profile)
            check.textContent =
              'TV decoder observations cleared. Reopen Auto to restore its usual qualities; this playback keeps its current qualities.'
            check.setAttribute('role', 'status')
            this.controls.querySelector<HTMLElement>('select')?.focus()
          },
          this.controls,
        )
      }
    }
    this.controls.appendChild(evidenceNote)
    if (segmentId || partsId) {
      // Whole-file caption checks never describe a range's or joined episode's timing.
      evidenceNote.textContent = partsId ? PARTS_EVIDENCE_NOTICE : SEGMENT_EVIDENCE_NOTICE
      evidenceNote.hidden = false
      if (selected) await load(selected.id)
      return
    }
    // Advisory lookup runs after playback opens and never delays the controls.
    // Back, another version or another profile discards a late response.
    void loadTvSubtitleEvidence((path) => this.request(path, 'GET', undefined, context.profile), {
      titleId: title.id,
      episodeId: episode?.id ?? null,
      fileId,
    }).then((result) => {
      if (
        context.closed ||
        this.playing !== context ||
        context.profile !== this.profile?.id ||
        version !== this.generation
      )
        return
      evidence = result
      for (const choice of tvSubtitleChoices(choices, evidence)) {
        const option = Array.from(subtitleSelect.options).find((o) => o.value === choice.id)
        if (option) option.textContent = choice.label
      }
      showEvidence(subtitleSelect.value)
    })
    if (selected) await load(selected.id)
  }
  private async playLive(channel: TvChannel, options: { cap?: number | null } = {}) {
    if (!this.native) throw new Error('Samsung AVPlay is unavailable on this device.')
    const navigation = await this.stopForNavigation()
    if (!navigation()) return
    const version = this.page('Tuning channel…', () => {
      void this.channels()
    })
    channel = await this.request<TvChannel>(`tv/channel/${channel.id}`)
    if (version !== this.generation) return
    const boundary = channel.accessChangeAt
      ? performance.now() +
        Math.max(0, Date.parse(channel.accessChangeAt) - Date.parse(channel.serverTime) - 1000)
      : null
    const profile = this.profile!.id
    const live = channel.sample
      ? undefined
      : // `clock` advertises the snapshot clock this app understands.
        await this.request<TvPlayback>(
          `tv/playback/${channel.id}?clock=${timeshiftClock}`,
          'POST',
          {},
        )
    if (version !== this.generation) {
      if (live) await this.request(`tv/session/${live.id}`, 'DELETE', undefined, profile)
      return
    }
    // Demo channels play a file, not an HLS ladder, so a cap does not apply.
    const saved = this.preferences.liveQualityCap ?? null,
      cap = live ? (options.cap === undefined ? saved : options.cap) : null,
      uncapped = () => this.playLive(channel, { cap: null }),
      leave = () => {
        void this.channelDetails(channel.id)
      }
    if (live && cap != null) {
      let problem: string | null
      try {
        problem = await this.qualityProblem(withCap(live.streamUrl, cap), profile)
      } catch (error) {
        await this.request(`tv/session/${live.id}`, 'DELETE', undefined, profile).catch(() => {})
        throw error
      }
      if (version !== this.generation || problem) {
        // Release the tuner lease before showing the choice or after cancellation.
        await this.request(`tv/session/${live.id}`, 'DELETE', undefined, profile).catch(() => {})
        if (problem && version === this.generation)
          this.qualityUnavailable(problem, 'live', uncapped, leave)
        return
      }
    }
    const context: Playing = {
      profile,
      live,
      channel,
      position: 0,
      duration: 0,
      key: randomKey(),
      cues: [],
      closed: false,
      ended: false,
      cap,
      capFallback: (message) => this.qualityUnavailable(message, 'live', uncapped, leave),
    }
    this.playing = context
    await this.openPlayer(
      context,
      live
        ? withCap(live.streamUrl, cap)
        : `/api/tv/stream/${channel.id}?profile=${context.profile}`,
      channel.name,
      0,
      true,
    )
    if (context.closed) return
    if (boundary != null)
      this.boundaryTimer = setTimeout(
        () => {
          void this.stop()
            .then(() => this.channels())
            .then(() =>
              this.message(
                'The programme changed. Open the channel again to check your profile’s access.',
              ),
            )
        },
        Math.max(0, boundary - performance.now()),
      )
    this.nativeTracks()
    if (live) {
      this.liveShift(context, channel, live)
      // In a paused range a quality change rematches the same point on the
      // same pipeline; otherwise it retunes live exactly as before.
      this.qualityControl(context, 'live', saved, () => {
        if (context.shift?.viewing) {
          context.cap = this.preferences.liveQualityCap ?? null
          return context.shift.rematch()
        }
        return this.playLive(channel)
      })
    }
    await this.enforceCap(context)
  }
  /** Pause/rewind controls for one live lease. Never releases the lease itself. */
  private liveShift(context: Playing, channel: TvChannel, live: TvPlayback) {
    const valid = () =>
      !context.closed && this.playing === context && this.profile?.id === context.profile
    const note = element('p')
    note.setAttribute('role', 'status')
    const choices = element('div')
    const shift = new LiveShift(
      {
        request: async (path, method = 'GET', data) => {
          try {
            return await this.request(path, method, data, context.profile)
          } catch (e) {
            // A pending pause/rewind reply cannot outlive a lease a recording stopped.
            if (isTunerPreempted(e) && valid()) void this.liveInterrupted(context)
            throw e
          }
        },
        session: live.id,
        openView: async (view, offset) => {
          if (!valid()) return
          await this.reopenNative(context, withCap(view.streamUrl, context.cap ?? null), offset)
          if (valid()) clear(choices)
        },
        openLive: async () => {
          if (!valid()) return
          await this.reopenNative(context, withCap(live.streamUrl, context.cap ?? null), 0, true)
          if (valid()) clear(choices)
        },
        clear: () => {
          this.native?.close()
          this.clearCaptions()
        },
        player: {
          pause: () => this.native?.pause(),
          play: () => this.native?.play(),
          seek: (seconds) => this.native?.seek(seconds),
          get position() {
            return context.position
          },
        },
        current: valid,
        message: (text) => {
          if (valid()) this.message(text)
        },
        choices: (text, oldest) => {
          if (!valid()) return
          clear(choices)
          choices.appendChild(element('p', text))
          if (oldest) this.button('Oldest available', () => shift.oldest(), choices)
          this.button('Return to live', () => shift.live(), choices)
          choices.querySelector('button')?.focus()
        },
      },
      live.timeshift ?? null,
    )
    context.shift = shift
    const show = () => {
      const capability = shift.capability
      note.textContent =
        capability && !capability.available && capability.message ? capability.message : ''
      buttons.hidden = !capability || !['starting', null].includes(capability.reason)
    }
    const buttons = element('div')
    this.button('Back 30s', () => shift.move(-30), buttons)
    this.button('Forward 30s', () => shift.move(30), buttons)
    this.button('Return to live', () => shift.live(), buttons)
    this.controls.appendChild(buttons)
    this.controls.appendChild(note)
    this.controls.appendChild(choices)
    const update = shift.update.bind(shift)
    shift.update = (next) => {
      update(next)
      if (valid()) show()
    }
    show()
  }
  /** Reopen AVPlay for the same live lease (snapshot or live) and reapply tracks. */
  private async reopenNative(context: Playing, url: string, offset: number, live = false) {
    if (!this.native || context.closed) return
    // AVPlay cannot read the server's explanation of a capped manifest.
    if (context.cap != null) {
      const problem = await this.qualityProblem(url, context.profile)
      if (problem) throw new Error(problem)
    }
    // Back, Stop or a profile switch during that check must not open AVPlay.
    if (context.closed || this.playing !== context || this.profile?.id !== context.profile) return
    await this.native.open(this.playerOptions(context, url, offset, live))
    if (context.closed) return
    for (const label of ['Audio', 'Subtitles'])
      this.controls.querySelector(`select[aria-label="${label}"]`)?.parentElement?.remove()
    this.controls.querySelectorAll('[data-tracks]').forEach((node) => node.remove())
    this.nativeTracks()
    await this.enforceCap(context)
  }
  private async playRecording(
    recording: Recording,
    options: { cap?: number | null; position?: number } = {},
  ) {
    if (!this.native) throw new Error('Samsung AVPlay is unavailable on this device.')
    const navigation = await this.stopForNavigation()
    if (!navigation()) return
    const version = this.page('Opening recording…', () => {
      void this.recordingDetails(recording.id)
    })
    const profile = this.profile!.id,
      saved = this.preferences.recordingQualityCap ?? null,
      cap = options.cap === undefined ? saved : options.cap,
      position = options.position ?? (recording.completed ? 0 : recording.position),
      uncapped = () =>
        this.playRecording(recording, { cap: null, position: current?.position ?? position }),
      leave = () => {
        void this.recordingDetails(recording.id)
      },
      mode = viewers.recordingViewerMode(recording),
      // Every viewer call carries this captured profile; close never retries under another.
      lease =
        mode === 'tracked'
          ? new viewers.RecordingViewerLease(recording.id, profile, (path, method) =>
              method === 'DELETE'
                ? this.response(path, method, {}, profile).then((r) => r.body?.cancel())
                : this.request(path, method, {}, profile),
            )
          : null,
      stale = () => version !== this.generation || this.profile?.id !== profile
    let current: Playing | null = null
    if (mode === 'unsupported')
      return this.recordingStopped(recording, viewers.RECORDING_VIEWER_UNSUPPORTED, null)
    let base = viewers.legacyRecordingMaster(recording.id, profile)
    if (lease) {
      let receipt: viewers.RecordingViewer | null
      try {
        receipt = await lease.open()
      } catch (e) {
        if (stale()) return
        return this.recordingStopped(recording, (e as Error).message, { cap, position })
      }
      // Back or a profile switch while starting: the late grant is closed, never opened.
      if (!receipt || stale()) {
        this.closeViewer(lease)
        return
      }
      base = receipt.masterUrl
    }
    const url = withCap(base, cap)
    if (cap != null) {
      let problem: string | null
      try {
        problem = await this.qualityProblem(url, profile)
      } catch (e) {
        if (!lease) throw e
        this.closeViewer(lease)
        if (stale()) return
        return this.recordingStopped(recording, (e as Error).message, { cap, position })
      }
      // Neither a newer page nor the explanation page keeps a player open.
      if ((problem || stale()) && lease) this.closeViewer(lease)
      if (version !== this.generation) return
      if (problem) {
        this.qualityUnavailable(problem, 'recording', uncapped, leave)
        return
      }
    }
    const context: Playing = {
      profile,
      recording,
      position,
      duration: recording.duration,
      key: randomKey(),
      cues: [],
      closed: false,
      ended: false,
      cap,
      capFallback: (message) => this.qualityUnavailable(message, 'recording', uncapped, leave),
      ...(lease ? { viewer: lease } : {}),
    }
    current = context
    this.playing = context
    let lost = false
    // Renewal keeps going while paused; it belongs to this context and ends with it.
    lease?.heartbeats(() => {
      lost = true
      void this.recordingViewerLost(context)
    })
    try {
      await this.openPlayer(context, url, recording.title, context.position)
    } catch (e) {
      // A lost viewer cancelled preparation and already shows its own Retry page.
      if (lost) return
      throw e
    }
    if (context.closed) return
    this.nativeTracks()
    this.qualityControl(context, 'recording', saved, async () => {
      // Reload state so a growing recording keeps its correct end-of-stream handling.
      const latest = await this.request<Recording>(
        `recordings/${recording.id}`,
        'GET',
        undefined,
        profile,
      )
      if (!context.closed) await this.playRecording(latest, { position: context.position })
    })
    await this.enforceCap(context)
  }
  /** Best-effort, unawaited close after local teardown; dispose waits a bounded time. */
  private closeViewer(lease: viewers.RecordingViewerLease) {
    void lease.close()
    const settled = lease.settled
    this.viewerCloses.add(settled)
    void settled.finally(() => this.viewerCloses.delete(settled))
  }
  /** A renewal failed: stop and clear the picture, keep the position, wait for explicit Retry. */
  private async recordingViewerLost(context: Playing) {
    if (context.closed || this.playing !== context) return
    context.lost = true
    const navigation = await this.stopForNavigation()
    if (!navigation()) return
    this.recordingStopped(context.recording!, viewers.RECORDING_VIEWER_LOST, {
      cap: context.cap ?? null,
      position: context.position,
    })
  }
  /**
   * The viewer could not be started or renewed. No automatic restart: Retry
   * reloads the recording and opens a fresh viewer; `retry` null offers Back only.
   */
  private recordingStopped(
    recording: Recording,
    message: string,
    retry: { cap: number | null; position: number } | null,
  ) {
    const profile = this.profile?.id
    const version = this.page('Recording stopped', () => {
      void this.recordingDetails(recording.id)
    })
    this.root.appendChild(element('p', message))
    if (retry)
      this.button('Retry', async () => {
        if (version !== this.generation || profile !== this.profile?.id) return
        const latest = await this.request<Recording>(`recordings/${recording.id}`)
        if (version === this.generation && profile === this.profile?.id)
          await this.playRecording(latest, retry)
      })
    this.button('Back to recording', () => this.recordingDetails(recording.id))
    this.focus()
  }
  /** Fetch a capped manifest first: AVPlay cannot read the server's explanation. */
  private async qualityProblem(url: string, profile: string) {
    try {
      const response = await this.response(url, 'GET', undefined, profile)
      await response.body?.cancel().catch(() => {})
      return null
    } catch (error) {
      if ((error as { status?: number }).status === 422) return (error as Error).message
      throw error
    }
  }
  private qualityUnavailable(
    message: string,
    kind: QualityKind,
    uncapped: () => Promise<unknown>,
    back: () => void,
  ) {
    this.page('Quality unavailable', back)
    this.root.appendChild(element('p', message))
    this.root.appendChild(
      element(
        'p',
        `Watching at source quality applies to this playback only. Your saved ${qualityNoun[kind]} stays ${capLabel(this.preferences[qualityKey[kind]])}.`,
      ),
    )
    this.button('Watch at source quality this time', uncapped)
    this.button(`Change ${qualityNoun[kind]}`, () => this.playbackSettings())
    this.button('Back', back)
    this.focus()
  }
  private qualityControl(
    context: Playing,
    kind: QualityKind,
    saved: number | null,
    reopen: () => Promise<unknown>,
  ) {
    const cap = context.cap ?? null
    if (cap !== saved)
      this.controls.appendChild(
        element('p', `Source quality for this playback only. Saved: ${capLabel(saved)}.`),
      )
    this.select('Quality', qualityChoices(cap), String(cap ?? ''), async (value) => {
      if (context.closed) return
      const stored = await this.updatePreferences(
        { [qualityKey[kind]]: value ? Number(value) : null },
        context.profile,
      )
      if (context.closed) return
      await reopen()
      if (!stored) this.message(this.unsavedQualityNotice(kind))
    })
  }
  private capExceeded(context: Playing) {
    if (context.closed || context.cap == null || !this.native) return null
    const height = nativeVideoHeight(this.native.currentTracks)
    return height != null && height > context.cap ? height : null
  }
  /** Decoder backstop: the manifest filter is authoritative, but never keep a larger picture. */
  private async enforceCap(context: Playing) {
    const height = this.capExceeded(context)
    if (height == null) return false
    const cap = context.cap
    const navigation = await this.stopForNavigation()
    if (!navigation()) return true
    const message = `The TV reported ${height}p video, above the ${cap}p quality cap, so Lantern stopped playback.`
    if (context.capFallback) context.capFallback(message)
    else this.message(message)
    return true
  }
  private select(
    label: string,
    options: { id: string; label: string }[],
    value: string,
    change: (value: string) => Promise<unknown> | void,
    parent: HTMLElement = this.controls,
  ) {
    const wrapper = element('label', label + ' '),
      select = element('select')
    select.setAttribute('aria-label', label)
    for (const option of options) {
      const node = element('option', option.label)
      node.value = option.id
      select.appendChild(node)
    }
    select.value = value
    let previous = value
    select.onchange = () => {
      if (select.disabled) return
      const chosen = select.value
      select.disabled = true
      void Promise.resolve()
        .then(() => change(chosen))
        .then(() => {
          previous = chosen
        })
        .catch((e) => {
          select.value = previous
          this.message((e as Error).message)
        })
        .finally(() => {
          select.disabled = false
        })
    }
    wrapper.appendChild(select)
    parent.appendChild(wrapper)
    return select
  }
  private nativeTracks() {
    if (!this.native || !this.playing || this.playing.closed) return
    const context = this.playing,
      native = this.native,
      tracks = nativeTracks(native.tracks),
      sourceAudio = nativeTracks(native.currentTracks).find(
        (track) =>
          track.type === 'AUDIO' &&
          tracks.some((candidate) => candidate.type === 'AUDIO' && candidate.index === track.index),
      ),
      audio = preferredTrack(tracks, 'AUDIO', this.preferences),
      subtitles = preferredTrack(tracks, 'TEXT', this.preferences)
    context.nativeCaptions = true
    context.nativeSubtitles = false
    let selectedAudio = sourceAudio?.index,
      selectedSubtitle: number | null = null,
      audioChanged = false
    const notices: string[] = []
    try {
      if (audio) {
        native.selectTrack('AUDIO', audio.index)
        selectedAudio = audio.index
        audioChanged = audio.index !== sourceAudio?.index
      } else if (this.preferences.audioLanguage !== 'original')
        notices.push('Preferred audio unavailable; using source audio.')
    } catch (error) {
      notices.push((error as Error).message)
    }
    try {
      if (subtitles) {
        native.selectTrack('TEXT', subtitles.index)
        selectedSubtitle = subtitles.index
        context.nativeSubtitles = true
      } else if (this.preferences.subtitleLanguage !== 'off')
        notices.push('Preferred subtitles unavailable; subtitles are off.')
    } catch (error) {
      notices.push((error as Error).message)
    }
    if (notices.length) {
      const notice = element('p', notices.join(' '))
      // Marked so a live pause/rewind reopen replaces it instead of repeating it.
      notice.dataset.tracks = ''
      this.controls.appendChild(notice)
    }
    this.select(
      'Audio',
      [
        { id: 'source', label: 'Source default' },
        ...tracks
          .filter((t) => t.type === 'AUDIO')
          .map((t) => ({ id: String(t.index), label: t.label })),
      ],
      selectedAudio == null ? 'source' : String(selectedAudio),
      async (id) => {
        if (context.closed) return
        const track = tracks.find((track) => track.type === 'AUDIO' && String(track.index) === id),
          previous = selectedAudio
        if (id === 'source') {
          if (!sourceAudio && audioChanged)
            throw new Error('Reopen playback to restore source audio.')
          if (sourceAudio) native.selectTrack('AUDIO', sourceAudio.index)
        } else {
          if (!track) throw new Error('This track is no longer available.')
          native.selectTrack('AUDIO', track.index)
        }
        try {
          if (id === 'source')
            await this.updatePreferences(
              { audioLanguage: 'original', audioRole: 'main' },
              context.profile,
            )
          else if (track!.language !== 'und')
            await this.updatePreferences(
              { audioLanguage: track!.language, audioRole: track!.role ?? 'main' },
              context.profile,
            )
          else
            this.message(
              'This track has no language label. The choice applies to this playback only.',
            )
        } catch (error) {
          if (context.closed) throw error
          let restored = false
          if (previous != null) {
            try {
              native.selectTrack('AUDIO', previous)
              restored = true
            } catch {
              /* The decoder may no longer expose the previous track. */
            }
          }
          if (restored) throw error
          this.message(
            'Audio changed for this playback, but the preference could not be saved. Try again when connected.',
          )
        }
        selectedAudio = id === 'source' ? sourceAudio?.index : track!.index
        audioChanged = id !== 'source'
      },
    )
    this.select(
      'Subtitles',
      [
        { id: 'off', label: 'Off' },
        ...tracks
          .filter((t) => t.type === 'TEXT')
          .map((t) => ({ id: String(t.index), label: t.label })),
      ],
      selectedSubtitle == null ? 'off' : String(selectedSubtitle),
      async (id) => {
        if (context.closed) return
        const track = tracks.find((track) => track.type === 'TEXT' && String(track.index) === id),
          previous = selectedSubtitle
        this.clearCaptions()
        if (id === 'off') native.hideNativeSubtitles()
        else {
          if (!track) throw new Error('This track is no longer available.')
          native.selectTrack('TEXT', track.index)
        }
        context.nativeSubtitles = id !== 'off'
        try {
          if (id === 'off' || track!.language !== 'und')
            await this.updatePreferences(
              { subtitleLanguage: id === 'off' ? 'off' : track!.language },
              context.profile,
            )
          else
            this.message(
              'This track has no language label. The choice applies to this playback only.',
            )
        } catch (error) {
          if (!context.closed) {
            this.clearCaptions()
            previous == null ? native.hideNativeSubtitles() : native.selectTrack('TEXT', previous)
            context.nativeSubtitles = previous != null
          }
          throw error
        }
        selectedSubtitle = id === 'off' ? null : track!.index
      },
    )
  }
  private clearCaptions() {
    if (this.captionTimer) clearTimeout(this.captionTimer)
    this.captionTimer = null
    this.captions.textContent = ''
  }
  private async openPlayer(
    context: Playing,
    url: string,
    title: string,
    initialPosition: number,
    live = false,
  ) {
    document.body.classList.add('playing')
    document.documentElement.classList.add('playing')
    this.root.hidden = true
    this.controls.hidden = false
    clear(this.controls)
    this.controls.appendChild(element('strong', title))
    this.button(
      'Back',
      async () => {
        await this.stop()
        this.back()
      },
      this.controls,
    )
    this.button(
      'Play / pause',
      () => (context.shift?.active ? context.shift.toggle() : this.native?.toggle()),
      this.controls,
    )
    if (!live) {
      this.button('Rewind 10s', () => this.native?.seek(context.position - 10), this.controls)
      this.button('Forward 10s', () => this.native?.seek(context.position + 10), this.controls)
    }
    try {
      await this.native!.open(this.playerOptions(context, url, initialPosition, live))
      if (context.closed) return
      this.message('')
      let busy = false
      this.heartbeat = setInterval(() => {
        if (busy || context.closed) return
        if (this.capExceeded(context) != null) {
          void this.enforceCap(context).catch((e) => this.message((e as Error).message))
          return
        }
        busy = true
        const update = context.live
          ? this.request<TvPlayback>(
              `tv/session/${context.live.id}`,
              'POST',
              {},
              context.profile,
            ).then((next) => {
              if (!context.closed) context.shift?.update(next.timeshift)
            })
          : this.save(context)
        void update
          .catch((e) => {
            if (context.live && isTunerPreempted(e)) void this.liveInterrupted(context)
            else void this.stop().finally(() => this.message((e as Error).message))
          })
          .finally(() => {
            busy = false
          })
      }, 10000)
      this.controls.querySelector('button')?.focus()
    } catch (e) {
      await this.stop()
      this.root.hidden = false
      document.body.classList.remove('playing')
      document.documentElement.classList.remove('playing')
      throw e
    }
  }
  /** AVPlay open options for one playback context; also used to reopen a live lease. */
  private playerOptions(context: Playing, url: string, initialPosition: number, live: boolean) {
    return {
      url,
      token: this.token,
      position: initialPosition,
      live,
      mediaTimeOffset: context.segmentId ? context.session?.mediaTimeOffset : undefined,
      width: window.innerWidth,
      height: window.innerHeight,
      onTime: (seconds: number) => {
        if (context.closed) return
        context.position = seconds
        this.position.textContent = context.shift
          ? context.shift.label()
          : live
            ? 'Live'
            : `${labelTime(seconds)} / ${labelTime(context.duration)}`
        if (!context.nativeCaptions)
          this.captions.textContent = context.cues
            .filter((cue) => cue.start <= seconds && seconds < cue.end)
            .map((cue) => cue.text)
            .join('\n')
      },
      onEnded: () => {
        if (context.shift?.viewing) {
          void context.shift.ended()
          return
        }
        void this.ended(context).catch((e) => this.message((e as Error).message))
      },
      onError: (message: string, code?: string, detail?: string) => {
        // A snapshot error keeps the live lease and offers an explicit choice.
        if (context.shift?.viewing) {
          void context.shift.failed()
          return
        }
        if (context.catchup) {
          void this.catchupLost(context, new catchup.CatchupError(message))
          return
        }
        // Read before stop() closes AVPlay and its stream information.
        const observed = this.recordDecoderRefusal(context, code, detail)
        if (context.live && !observed) {
          void this.liveFailed(context, message)
          return
        }
        void this.stop().finally(() => this.message(observed ?? message))
      },
      onBuffer: (waiting: boolean) => {
        if (!context.closed) this.message(waiting ? 'Buffering…' : '')
      },
      onSubtitle: (text: string, duration: number) => {
        if (context.closed || !context.nativeCaptions || !context.nativeSubtitles) return
        this.clearCaptions()
        this.captions.textContent = text.replace(/<[^>]*>/g, '')
        this.captionTimer = setTimeout(
          () => {
            if (!context.closed) this.captions.textContent = ''
            this.captionTimer = null
          },
          Math.min(30000, Math.max(0, duration)),
        )
      },
    }
  }
  private refusals(profile: string) {
    let set = this.decoderRefusals.get(profile)
    if (!set) this.decoderRefusals.set(profile, (set = new Set()))
    return set
  }
  /**
   * Records an AVPlay "not supported" refusal against the exact Auto rung it
   * reported playing. Returns the viewer message, or null for other errors.
   */
  private recordDecoderRefusal(
    context: Playing,
    code: string | undefined,
    detail: string | undefined,
  ) {
    const caps = context.session?.capabilities
    if (
      context.closed ||
      context.live ||
      context.recording ||
      context.session?.mode !== 'adaptive' ||
      caps?.output !== 'adaptive' ||
      context.profile !== this.profile?.id ||
      !this.native
    )
      return null
    const level = decoderErrorLevel(
      caps,
      context.session.levels,
      this.native.currentTracks,
      code,
      detail,
    )
    if (!level) return null
    const refused = this.refusals(context.profile)
    while (refused.size >= 128) refused.delete(refused.values().next().value!)
    refused.add(refusalKey(caps, level))
    return `AVPlay reported a decoder-format error for this file at ${level.height}p (H.264 ${level.videoCodec}, ${level.width}×${level.videoHeight}). Reopen Auto to omit that quality for this file during this visit, or choose Original. You can clear TV decoder observations in the playback controls.`
  }
  /** Every authorized Auto rung was refused by AVPlay earlier: explicit, manual recovery only. */
  private capabilityRefused(
    title: Title,
    episode: Episode | undefined,
    options: VodOptions,
    refusal: {
      offer: AdaptiveCapabilities
      source: CapabilitySource
      profile: string
      position: number
      versionKey?: string
      direct: boolean
    },
  ) {
    this.page('Auto unavailable on this TV', () => {
      void this.details(title.id)
    })
    this.root.appendChild(element('p', capabilityRefusal(refusal.offer, 'TV', refusal.source)))
    const reopen = (next: VodOptions) =>
      this.playVod(title, episode, {
        ...options,
        versionKey: refusal.versionKey ?? options.versionKey,
        position: refusal.position,
        ...next,
      })
    if (refusal.direct)
      this.button('Use Original file (not checked)', () =>
        reopen({ direct: true, audio: undefined }),
      )
    this.button('Retry Auto without this visit’s TV observations', () => {
      if (refusal.profile !== this.profile?.id) return
      this.decoderRefusals.delete(refusal.profile)
      return reopen({})
    })
    this.button('Back to title', () => this.details(title.id))
    this.focus()
  }
  /**
   * Captures one progress write now (exact profile, path, body, grant and the
   * verified position) and sends it in order. `final` fences this playback's
   * saves (completion or disposal). Rejects on a failed or unconfirmed write,
   * as the request did before; a superseded or refused write resolves quietly.
   */
  private async save(context: Playing, completed = false, final = false) {
    completed ||= context.ended
    if (context.lost) return
    let path: string, body: unknown
    if (context.recording) {
      path = `recordings/${context.recording.id}/progress`
      body = { position: context.position, completed }
    } else if (context.title && context.duration) {
      const entry = {
        itemId: context.episode?.id ?? context.title.id,
        position: Math.min(context.position, context.duration),
        duration: context.duration,
        completed,
        sessionKey: context.key,
      }
      if (context.versions && context.fileId) {
        this.versionPositions.set(
          this.versionKey(context.versionKey ?? `file:${context.fileId}`, context.profile),
          entry,
        )
        path = `media-versions/${encodeURIComponent(context.title.id)}/progress`
        body = {
          ...entry,
          fileId: context.fileId,
          ...(context.segmentId
            ? { segmentId: context.segmentId, grant: context.session?.progressGrant }
            : {}),
          // A joined episode saves its total position against its own grant only.
          ...(context.partsId
            ? { partsId: context.partsId, grant: context.session?.progressGrant }
            : {}),
        }
      } else {
        path = `progress/${context.title.id}`
        body = entry
      }
    } else return
    if (!context.saveOwner) context.saveOwner = progressOwner('tv')
    const result = await this.progressWrites.enqueue({
      owner: context.saveOwner,
      profile: context.profile,
      path,
      body: JSON.stringify(body),
      kind: final || completed ? 'final' : 'partial',
    })
    if (result.state === 'failed') throw result.error
    if (result.state === 'unknown')
      throw new Error('Lantern did not confirm that your position was saved.')
    return result.state === 'saved' ? result.value : undefined
  }
  /** The progress sender: the same origin, profile and headers as `request`, without joining recovery. */
  private sendProgress(write: ProgressWrite) {
    const sentToken = this.token
    return this.response(write.path, 'POST', JSON.parse(write.body), write.profile)
      .then((response) => response.json())
      .catch((error) => {
        const status = (error as { status?: number }).status
        if (
          sentToken &&
          this.token === sentToken &&
          !this.recovering &&
          [401, 403, 409].includes(status ?? 0)
        )
          // Scheduled, never awaited: recovery may stop playback and drain this queue.
          setTimeout(() => {
            if (this.token === sentToken && !this.recovering)
              void this.recoverAccess(sentToken).catch(() => {})
          }, 0)
        throw error
      })
  }
  /** Waits (bounded) for this playback's captured saves; afterwards nothing of it starts. */
  private async drainSaves(context: Playing) {
    if (!context.saveOwner) return
    const state = await this.progressWrites.drain(
      context.profile,
      context.saveOwner,
      PROGRESS_DRAIN_MS,
    )
    if (state === 'timeout') this.progressWrites.abandon(context.profile, context.saveOwner)
    else this.progressWrites.fence(context.profile, context.saveOwner)
  }
  private async ended(context: Playing) {
    if (context.closed) return
    if (context.catchup) return this.catchupEnded(context)
    if (
      (!context.title && !context.recording) ||
      (context.recording && !['complete', 'partial', 'cancelled'].includes(context.recording.state))
    ) {
      await this.stop()
      this.message('This stream ended. Return and refresh the source.')
      return
    }
    if (context.position < context.duration - 2) {
      await this.save(context)
      this.message('The stream ended early. Retry to continue from your saved position.')
      return
    }
    context.ended = true
    await this.save(context, true)
    if (context.closed) return
    this.native?.close()
    if (context.viewer) this.closeViewer(context.viewer)
    context.vod?.close()
    if (this.heartbeat) clearInterval(this.heartbeat)
    this.heartbeat = null
    if (context.session) await this.stopVodSession(context.session.id, context.profile)
    if (context.closed) return
    const next =
      context.title && context.episode
        ? followingEpisode(context.title.episodes, context.title.seasons, context.episode).episode
        : null
    if (next && isPlayable(next)) {
      this.message('Next episode in five seconds…')
      this.button(
        'Stay here',
        () => {
          if (this.nextTimer) clearTimeout(this.nextTimer)
          this.nextTimer = null
          this.message('Episode finished.')
        },
        this.controls,
      )
      this.nextTimer = setTimeout(() => {
        if (!context.closed)
          void this.playVod(context.title!, next).catch((e) => this.message((e as Error).message))
      }, 5000)
    } else {
      this.message('Finished. Your progress is saved.')
      if (context.title)
        this.button(
          'Play again',
          () =>
            this.playVod(context.title!, context.episode, {
              position: 0,
              versionKey: context.versions ? context.versionKey : undefined,
            }),
          this.controls,
        )
      else if (context.recording)
        this.button(
          'Play again',
          () => this.playRecording({ ...context.recording!, position: 0 }),
          this.controls,
        )
    }
  }
  /** A save may be slow; an older action must not replace a later page/profile. */
  /**
   * A live player failed: ask the lease once whether a recording stopped it,
   * so the viewer sees that private reason instead of a generic error.
   */
  private async liveFailed(context: Playing, message: string) {
    try {
      await this.request(`tv/session/${context.live!.id}`, 'POST', {}, context.profile)
    } catch (e) {
      if (isTunerPreempted(e) && !context.closed && this.playing === context)
        return this.liveInterrupted(context)
    }
    if (context.closed || this.playing !== context) return
    await this.stop()
    this.message(message)
  }
  /**
   * A recording needed this lease's tuner: stop playback and pending pause or
   * rewind actions, then wait for an explicit Retry. Nothing reclaims the tuner.
   */
  private async liveInterrupted(context: Playing) {
    if (context.closed || this.playing !== context) return
    const channel = context.channel
    await this.stop()
    if (context.profile !== this.profile?.id) return
    this.page('Live TV stopped', () => {
      void this.channels()
    })
    this.root.appendChild(element('p', TUNER_PREEMPTED_MESSAGE))
    if (channel) this.button('Retry', () => this.playLive(channel))
    this.button('Back to channels', () => this.channels())
    this.focus()
  }
  private async stopForNavigation() {
    const generation = this.generation,
      profile = this.profile?.id
    await this.stop()
    return () => generation === this.generation && profile === this.profile?.id
  }
  private async stop() {
    const context = this.playing
    if (this.heartbeat) clearInterval(this.heartbeat)
    if (this.nextTimer) clearTimeout(this.nextTimer)
    if (this.boundaryTimer) clearTimeout(this.boundaryTimer)
    this.heartbeat = null
    this.nextTimer = null
    this.boundaryTimer = null
    if (!context || context.closed) return
    context.closed = true
    this.playing = null
    // The final position is captured before the native player closes; a known
    // loss writes nothing and drops unsent saves.
    if (context.lost) {
      if (context.saveOwner) this.progressWrites.abandon(context.profile, context.saveOwner)
    } else void this.save(context, context.ended, true).catch(() => {})
    this.native?.close()
    // Renewal stops now; the recording viewer stays until the final save drains.
    context.viewer?.stopRenewal()
    if (context.catchup) this.closeCatchup(context.catchup.attempt)
    context.vod?.close()
    this.clearCaptions()
    this.position.textContent = ''
    // Bounded drain, then the original closes are always sent.
    await this.drainSaves(context)
    if (context.viewer) this.closeViewer(context.viewer)
    if (context.live)
      await this.request(
        `tv/session/${context.live.id}`,
        'DELETE',
        undefined,
        context.profile,
      ).catch(() => {})
    if (context.session) await this.stopVodSession(context.session.id, context.profile)
  }
  /**
   * One VOD stop with the captured profile, after local teardown. Bounded: a
   * slow or refused stop never freezes navigation; the server lease expires.
   */
  private stopVodSession(session: string, profile: string) {
    const sent = this.request(ownership.vodOwnershipPaths.stop(session), 'POST', {}, profile).then(
      () => {},
      () => {},
    )
    this.vodStops.add(sent)
    void sent.finally(() => this.vodStops.delete(sent))
    return Promise.race([sent, new Promise<void>((done) => setTimeout(done, 2000))])
  }
  /** A renewal failed: stop and clear the picture, keep the position, wait for explicit Retry. */
  private async vodOwnershipLost(context: Playing, retry: VodOptions) {
    if (context.closed || this.playing !== context) return
    context.lost = true
    const navigation = await this.stopForNavigation()
    if (!navigation()) return
    this.vodStopped(context.title!, context.episode, ownership.VOD_OWNERSHIP_LOST, retry)
  }
  /**
   * Ownership could not be confirmed or renewed. Nothing restarts on its own:
   * Retry reopens the same version, audio, captions and verified position.
   */
  private vodStopped(
    title: Title,
    episode: Episode | undefined,
    message: string,
    retry: VodOptions,
  ) {
    const profile = this.profile?.id
    const version = this.page('Playback stopped', () => {
      void this.details(title.id)
    })
    this.root.appendChild(element('p', message))
    this.button('Retry', async () => {
      if (version !== this.generation || profile !== this.profile?.id) return
      await this.playVod(title, episode, retry)
    })
    this.button('Back to title', () => this.details(title.id))
    this.focus()
  }
  // ------------------------------------------------------------ catch-up
  /**
   * Past programmes of a channel (docs/provider-catchup.md). An older server
   * without the route shows nothing; an unavailable channel says why.
   */
  private async catchupEntry(channel: TvChannel, version: number, slot: HTMLElement) {
    const profile = this.profile?.id
    let page: TvCatchupPage
    try {
      page = await this.request<TvCatchupPage>(`tv/catchup/${encodeURIComponent(channel.id)}`)
    } catch {
      return
    }
    if (version !== this.generation || profile !== this.profile?.id) return
    if (catchup.catchupPageProblem(page, channel.id)) return
    if (!page.status.available) {
      slot.appendChild(element('p', page.status.message ?? ''))
      return
    }
    const view: CatchupView = {
      profile: profile!,
      channel,
      status: page.status,
      items: page.programmes,
      next: page.next,
      focus: -1,
    }
    this.button('Earlier programmes', () => this.catchupList(channel, view), slot)
  }
  private async catchupList(channel: TvChannel, view: CatchupView | null = null, notice = '') {
    const navigation = await this.stopForNavigation()
    if (!navigation()) return
    const profile = this.profile?.id
    if (view && (view.profile !== profile || view.channel.id !== channel.id)) view = null
    const version = this.page(`Earlier on ${channel.name}`, () => {
      void this.channelDetails(channel.id)
    })
    if (notice) this.say(notice)
    if (!view) {
      const page = await this.request<TvCatchupPage>(`tv/catchup/${encodeURIComponent(channel.id)}`)
      if (version !== this.generation || profile !== this.profile?.id) return
      const problem = catchup.catchupPageProblem(page, channel.id)
      if (problem) {
        this.say(problem)
        this.focus()
        return
      }
      view = { profile: profile!, channel, status: page.status, items: page.programmes, next: page.next, focus: -1 }
    }
    const current = view
    if (!current.status.available) this.say(current.status.message ?? '')
    else if (!current.items.length) this.say('No finished programmes are available for catch-up right now.')
    const grid = element('div', '', 'grid')
    this.root.appendChild(grid)
    current.items.forEach((programme, index) => {
      const button = this.button(
        `${catchup.catchupTime(programme.start)} · ${programme.title}`,
        () => {
          current.focus = index
          return this.playCatchup(channel, programme, current)
        },
        grid,
      )
      if (!programme.playable) {
        button.disabled = true
        if (programme.message) grid.appendChild(element('p', programme.message))
      }
    })
    if (current.next)
      this.button('Older programmes', async () => {
        const asked = current.next!
        let page: TvCatchupPage
        try {
          page = await this.request<TvCatchupPage>(
            `tv/catchup/${encodeURIComponent(channel.id)}?cursor=${encodeURIComponent(asked)}`,
          )
        } catch (e) {
          if (version !== this.generation || profile !== this.profile?.id) return
          if ((e as { status?: number }).status === 409)
            return this.catchupList(channel, null, 'The past programme list changed. Showing the newest programmes again.')
          throw e
        }
        if (version !== this.generation || profile !== this.profile?.id) return
        await this.catchupList(channel, {
          ...current,
          items: [...current.items, ...page.programmes],
          next: page.next,
          focus: current.items.length,
        })
      })
    this.button('Back to channel', () => this.channelDetails(channel.id))
    const focus = current.focus >= 0 ? (grid.children[current.focus] as HTMLElement | undefined) : null
    if (focus && !(focus as HTMLButtonElement).disabled) focus.focus()
    else this.focus()
  }
  /** One finite attempt: verified lease before AVPlay, renewal while paused, close once. */
  private async playCatchup(channel: TvChannel, programme: TvCatchupProgramme, view: CatchupView) {
    if (!this.native) throw new Error('Samsung AVPlay is unavailable on this device.')
    const navigation = await this.stopForNavigation()
    if (!navigation()) return
    const profile = this.profile!.id
    const version = this.page('Opening programme…', () => {
      void this.catchupList(channel, view)
    })
    this.say(`${catchup.catchupTime(programme.start)} · ${programme.title}`)
    this.button('Cancel', () => this.catchupList(channel, view))
    this.focus()
    const attempt = new catchup.CatchupAttempt(
      { channelId: channel.id, programme, profileId: profile },
      (path, method, body) =>
        method === 'DELETE'
          ? this.response(path, method, {}, profile).then((r) => r.body?.cancel())
          : this.request(path, method, body ?? {}, profile),
    )
    const stale = () => version !== this.generation || this.profile?.id !== profile
    let lease: Awaited<ReturnType<catchup.CatchupAttempt['open']>>
    try {
      lease = await attempt.open()
    } catch (e) {
      if (stale()) return
      return this.catchupStopped(
        programme,
        view,
        isTunerPreempted(e) ? TUNER_PREEMPTED_MESSAGE : (e as Error).message,
      )
    }
    // Back, Cancel or a profile switch while starting: closed, never opened.
    if (!lease || stale()) {
      this.closeCatchup(attempt)
      return
    }
    const context: Playing = {
      profile,
      position: 0,
      duration: lease.duration,
      key: randomKey(),
      cues: [],
      closed: false,
      ended: false,
      channel,
      catchup: { attempt, programme, view },
    }
    this.playing = context
    attempt.heartbeats((error) => void this.catchupLost(context, error))
    await this.openPlayer(context, lease.streamUrl, programme.title, 0)
    if (context.closed) return
    if (lease.alignment === 'provider') this.controls.appendChild(element('p', catchup.CATCHUP_UNVERIFIED))
    this.button(
      'Return to live',
      async () => {
        await this.stop()
        await this.playLive(channel)
      },
      this.controls,
    )
    this.nativeTracks()
  }
  /** Best-effort, unawaited close after local teardown; dispose waits a bounded time. */
  private closeCatchup(attempt: catchup.CatchupAttempt) {
    const settled = attempt.close()
    this.viewerCloses.add(settled)
    void settled.finally(() => this.viewerCloses.delete(settled))
  }
  /** Renewal or playback failed: the picture goes now, nothing restarts by itself. */
  private async catchupLost(context: Playing, error: catchup.CatchupError) {
    if (context.closed || this.playing !== context || !context.catchup) return
    const { programme, view } = context.catchup
    const navigation = await this.stopForNavigation()
    if (!navigation()) return
    this.catchupStopped(
      programme,
      view,
      isTunerPreempted(error)
        ? TUNER_PREEMPTED_MESSAGE
        : error.status
          ? `${error.message} ${catchup.CATCHUP_LOST}`
          : catchup.CATCHUP_LOST,
    )
  }
  private catchupStopped(programme: TvCatchupProgramme, view: CatchupView, message: string) {
    const profile = this.profile?.id,
      channel = view.channel
    const version = this.page('Catch-up stopped', () => {
      void this.catchupList(channel, view)
    })
    this.say(`${catchup.catchupTime(programme.start)} · ${programme.title}`)
    this.say(message)
    this.button('Retry', () => {
      if (version !== this.generation || profile !== this.profile?.id) return
      return this.playCatchup(channel, programme, view)
    })
    this.button('Back to programmes', () => this.catchupList(channel, view))
    this.focus()
  }
  /** Natural end: its own lease closes; replay or Back are explicit. */
  private catchupEnded(context: Playing) {
    const { attempt, programme, view } = context.catchup!
    context.ended = true
    this.native?.close()
    this.closeCatchup(attempt)
    if (this.heartbeat) clearInterval(this.heartbeat)
    this.heartbeat = null
    this.message('This programme finished.')
    this.button('Play again', () => this.playCatchup(view.channel, programme, view), this.controls)
    this.button(
      'Back to programmes',
      async () => {
        await this.stop()
        await this.catchupList(view.channel, view)
      },
      this.controls,
    )
    ;(this.controls.querySelector('button:last-of-type') as HTMLElement | null)?.focus()
  }
  private key(event: KeyboardEvent) {
    const action = remoteAction(event.keyCode)
    if (action === 'back') {
      event.preventDefault()
      void this.stop().then(() => this.back())
      return
    }
    if (this.playing?.shift?.active && action && action !== 'stop') {
      // Live pause/rewind owns the media keys while it is available or held.
      event.preventDefault()
      const shift = this.playing.shift
      if (action === 'toggle') void shift.toggle()
      if (action === 'pause') void shift.pause()
      if (action === 'play') void shift.resume()
      if (action === 'rewind') void shift.move(-30)
      if (action === 'forward') void shift.move(30)
      return
    }
    if (this.playing && action) {
      event.preventDefault()
      if (action === 'play') this.native?.play()
      if (action === 'pause') this.native?.pause()
      if (action === 'toggle') this.native?.toggle()
      if (action === 'forward' && !this.playing.live) this.native?.seek(this.playing.position + 30)
      if (action === 'rewind' && !this.playing.live) this.native?.seek(this.playing.position - 10)
      if (action === 'stop') void this.stop().then(() => this.back())
      return
    }
    const direction = (
      { 37: 'ArrowLeft', 38: 'ArrowUp', 39: 'ArrowRight', 40: 'ArrowDown' } as Record<
        number,
        string
      >
    )[event.keyCode]
    if (!direction) return
    const active = document.activeElement
    if (!active?.matches(textControl)) {
      event.preventDefault()
      moveFocus(direction, document)
    } else if (leavesTextControl(direction, active)) {
      event.preventDefault()
      moveFocus(direction, document, true)
    }
  }
  private exit() {
    this.page('Leave Lantern?', () => {
      void this.library()
    })
    this.root.appendChild(
      element(
        'p',
        this.remembered
          ? 'This TV will stay connected securely. Choose your profile when you return.'
          : 'This TV will need a new connection code next time. Your progress and requests stay saved.',
      ),
    )
    this.button('Stay', () => (this.token && this.profile ? this.library() : this.start()))
    this.button('Exit Lantern', async () => {
      await this.stop()
      window.tizen?.application?.getCurrentApplication().exit()
    })
    this.focus()
  }
}
if (typeof document !== 'undefined') {
  try {
    void new TvApp(LANTERN_SERVER).start().catch(() => {
      document.getElementById('message')!.textContent =
        'Cannot reach Lantern. Check the server address and connection, then restart the TV app.'
    })
  } catch {
    document.getElementById('message')!.textContent =
      'This package needs a valid Lantern server address. Rebuild with --server.'
  }
}
