import { useEffect, useRef, useState } from 'react'
import { Link, useNavigate, useRouter, useRouterState, useSearch } from '@tanstack/react-router'
import {
  ArrowLeft,
  Bookmark,
  ChevronDown,
  Compass,
  Search,
  SlidersHorizontal,
  X,
} from 'lucide-react'
import {
  SegmentedControl,
  SegmentedControlIndicator,
  SegmentedControlItem,
} from '@ui-sdk/react/segmented-control'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from '@ui-sdk/react/select'
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from '@ui-sdk/react/dialog'
import { Toggle } from '@ui-sdk/react/toggle'
import { useApp, useData } from '../lib/client'
import type { CataloguePage } from '../lib/types'
import {
  browseSearch,
  browseState,
  catalogueRequestPath,
  discoverScope,
  armPlace,
  followReplacedEntry,
  historyEntry,
  originLabels,
  placeOfEntry,
  safeOriginHref,
  secondaryFilterCount,
  takePlace,
  validateBrowseSearch,
  validateTitleSearch,
  withoutSecondaryFilters,
  type BrowseKind,
  type BrowseSort,
  type BrowseState,
  type BrowseWatched,
  type TitleOrigin,
} from '../lib/browse'
import { TitleCard } from './media'
import { Empty, ErrorState, Loading } from './ui'
import { ProviderDiscovery } from './discovery'

type Facets = { genres: string[]; years: number[]; libraries: { id: string; name: string }[] }
type Option = { value: string; label: string }

const kindOptions: { value: BrowseKind; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'movie', label: 'Films' },
  { value: 'series', label: 'Series' },
]
const sortOptions: { value: BrowseSort; label: string }[] = [
  { value: 'newest', label: 'Newest first' },
  { value: 'oldest', label: 'Oldest first' },
  { value: 'name', label: 'Title A–Z' },
]
const watchedOptions: { value: BrowseWatched; label: string }[] = [
  { value: 'all', label: 'Any' },
  { value: 'unwatched', label: 'Unwatched' },
  { value: 'progress', label: 'In progress' },
  { value: 'watched', label: 'Watched' },
]
const ANY = 'any'
const optionValue = (value: string) => (value ? `v:${value}` : ANY)
const fromOption = (value: string) => (value === ANY ? '' : value.slice(2))

export function useRestorePlace(origin: TitleOrigin, ready: boolean) {
  const app = useApp(),
    router = useRouter()
  const href = useRouterState({ select: (s) => s.location.href })
  const profileId = app.profile?.id
  const attempted = useRef<string | null>(null)
  useEffect(() => {
    if (!ready || !profileId) return
    const historyKey = historyEntry(router.history.location.state).key
    const attempt = `${profileId}\u0000${href}\u0000${historyKey}`
    if (attempted.current === attempt) return
    attempted.current = attempt
    const found: { card?: HTMLElement } = {}
    const place = takePlace(profileId, origin, href, historyKey, (candidate) => {
      const sameTitle = Array.from(
        document.querySelectorAll<HTMLElement>('[data-title-id]'),
      ).filter((element) => element.dataset.titleId === candidate.titleId)
      found.card = sameTitle[candidate.occurrence] ?? sameTitle[0]
      return !!found.card
    })
    const card = found.card
    if (!place || !card) return
    window.scrollTo(0, place.scrollY)
    card.focus({ preventScroll: true })
    if (card.closest('.media-rail')) card.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [ready, href, profileId, origin, router])
}

export function useTitleOrigin(): TitleOrigin | undefined {
  return validateTitleSearch(useSearch({ strict: false }) as Record<string, unknown>).from
}

export function TitleBackLink({ titleId }: { titleId: string }) {
  const app = useApp(),
    router = useRouter()
  const origin = useTitleOrigin() ?? 'browse'
  const entry = router.history.location.state
  const own = app.profile ? placeOfEntry(app.profile.id, origin, titleId, entry) : null
  const href = safeOriginHref(origin, own?.place.href)
  const profileId = app.profile?.id
  useEffect(() => {
    if (profileId) armPlace(profileId, origin, titleId, entry)
  }, [profileId, origin, titleId, entry])
  return (
    <a
      href={href}
      className="back-link"
      onClick={(event) => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
          return
        event.preventDefault()
        if (own?.steps) router.history.go(-own.steps)
        else router.history.push(href)
      }}
    >
      <ArrowLeft size={16} aria-hidden="true" />
      Back to {originLabels[origin]}
    </a>
  )
}

function ChoiceSelect({
  label,
  value,
  options,
  onChange,
  className = '',
  prefix,
}: {
  label: string
  value: string
  options: Option[]
  onChange: (value: string) => void
  className?: string
  prefix?: string
}) {
  return (
    <Select
      items={options}
      value={value}
      onValueChange={(next) => {
        if (typeof next === 'string') onChange(next)
      }}
    >
      <SelectLabel className={prefix ? 'sr-only' : 'choice-label'}>{label}</SelectLabel>
      <SelectTrigger className={`choice-trigger ${className}`}>
        {prefix && (
          <span className="choice-prefix" aria-hidden="true">
            {prefix}
          </span>
        )}
        <SelectValue />
        <ChevronDown size={15} aria-hidden="true" />
      </SelectTrigger>
      <SelectContent className="choice-list">
        {options.map((option) => (
          <SelectItem key={option.value} value={option.value} className="choice-option">
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

function FiltersDialog({
  state,
  facets,
  onChange,
}: {
  state: BrowseState
  facets: ReturnType<typeof useData<Facets>>
  onChange: (next: BrowseState) => void
}) {
  const count = secondaryFilterCount(state)
  const set = (patch: Partial<BrowseState>) => onChange({ ...state, ...patch, page: 1 })
  const genres = [
    ...new Set([...(facets.data?.genres ?? []), ...(state.genre ? [state.genre] : [])]),
  ]
  const years = [
    ...new Set([...(facets.data?.years ?? []), ...(state.year != null ? [state.year] : [])]),
  ].sort((a, b) => b - a)
  const libraries = facets.data?.libraries ?? []
  const libraryOptions =
    state.source && !libraries.some((l) => l.id === state.source)
      ? [...libraries, { id: state.source, name: 'Unavailable library' }]
      : libraries
  return (
    <Dialog>
      <DialogTrigger className="button secondary filters-trigger">
        <SlidersHorizontal size={16} aria-hidden="true" />
        Filters
        {count > 0 && (
          <span className="filters-count" aria-label={`${count} active`}>
            {count}
          </span>
        )}
      </DialogTrigger>
      <DialogBackdrop className="filters-backdrop" />
      <DialogContent className="filters-dialog">
        <div className="filters-heading">
          <DialogTitle>Filter stories</DialogTitle>
          <DialogClose className="icon-button" aria-label="Close filters">
            <X size={19} />
          </DialogClose>
        </div>
        <DialogDescription className="filters-description">
          Results update as you choose.
        </DialogDescription>
        {facets.error && <ErrorState error={facets.error} retry={() => void facets.refetch()} />}
        <div className="filters-group filters-toggles">
          <Toggle
            className="filter-pill"
            pressed={state.available}
            onPressedChange={(available) => set({ available })}
          >
            <span className="status-dot" aria-hidden="true" />
            Ready to watch
          </Toggle>
          <Toggle
            className="filter-pill"
            pressed={state.favorite}
            onPressedChange={(favorite) => set({ favorite })}
          >
            Liked
          </Toggle>
        </div>
        <div className="filters-group">
          <span className="choice-label" id="viewing-status-label">
            Viewing status
          </span>
          <SegmentedControl
            aria-labelledby="viewing-status-label"
            className="segmented-choice"
            value={state.watched}
            onValueChange={(watched) => watched && set({ watched: watched as BrowseWatched })}
          >
            <SegmentedControlIndicator />
            {watchedOptions.map((option) => (
              <SegmentedControlItem key={option.value} value={option.value}>
                {option.label}
              </SegmentedControlItem>
            ))}
          </SegmentedControl>
        </div>
        <div className="filters-grid">
          <ChoiceSelect
            label="Genre"
            value={optionValue(state.genre)}
            options={[
              { value: ANY, label: 'All genres' },
              ...genres.map((g) => ({ value: optionValue(g), label: g })),
            ]}
            onChange={(value) => set({ genre: fromOption(value) })}
          />
          <ChoiceSelect
            label="Release year"
            value={state.year == null ? ANY : optionValue(String(state.year))}
            options={[
              { value: ANY, label: 'All years' },
              ...years.map((y) => ({ value: optionValue(String(y)), label: String(y) })),
            ]}
            onChange={(value) => set({ year: value === ANY ? null : Number(fromOption(value)) })}
          />
          {libraryOptions.length > 0 && (
            <ChoiceSelect
              label="Media library"
              value={optionValue(state.source)}
              options={[
                { value: ANY, label: 'All libraries' },
                ...libraryOptions.map((l) => ({ value: optionValue(l.id), label: l.name })),
              ]}
              onChange={(value) => set({ source: fromOption(value) })}
            />
          )}
        </div>
        <div className="filters-footer">
          <button
            type="button"
            className="text-button"
            disabled={count === 0}
            onClick={() => onChange(withoutSecondaryFilters(state))}
          >
            Clear filters
          </button>
          <DialogClose className="button primary">Done</DialogClose>
        </div>
      </DialogContent>
    </Dialog>
  )
}

function ActiveFilters({
  state,
  facets,
  onChange,
}: {
  state: BrowseState
  facets: Facets | undefined
  onChange: (next: BrowseState) => void
}) {
  const set = (patch: Partial<BrowseState>) => onChange({ ...state, ...patch, page: 1 })
  const chips = [
    state.available && { label: 'Ready to watch', clear: () => set({ available: false }) },
    state.favorite && { label: 'Liked', clear: () => set({ favorite: false }) },
    state.watched !== 'all' && {
      label: watchedOptions.find((o) => o.value === state.watched)!.label,
      clear: () => set({ watched: 'all' }),
    },
    state.genre && { label: state.genre, clear: () => set({ genre: '' }) },
    state.year != null && { label: String(state.year), clear: () => set({ year: null }) },
    state.source && {
      label: facets?.libraries.find((l) => l.id === state.source)?.name ?? 'Selected library',
      clear: () => set({ source: '' }),
    },
  ].filter(Boolean) as { label: string; clear: () => void }[]
  if (!chips.length) return null
  return (
    <div className="active-filters" role="group" aria-label="Active filters">
      {chips.map((chip) => (
        <button
          key={chip.label}
          type="button"
          className="filter-chip"
          aria-label={`Remove filter: ${chip.label}`}
          onClick={chip.clear}
        >
          {chip.label}
          <X size={13} aria-hidden="true" />
        </button>
      ))}
      <button
        type="button"
        className="text-button"
        onClick={() => onChange(withoutSecondaryFilters(state))}
      >
        Clear filters
      </button>
    </div>
  )
}

export function BrowseContent({ libraryOnly = false }: { libraryOnly?: boolean }) {
  const app = useApp()
  const access = `${app.profile?.id}:${app.profile?.ageLimit ?? 'none'}:${app.profile?.accountId}`
  return <BrowseView key={access} libraryOnly={libraryOnly} />
}

function BrowseView({ libraryOnly }: { libraryOnly: boolean }) {
  const navigate = useNavigate(),
    router = useRouter(),
    profileId = useApp().profile?.id
  const origin: TitleOrigin = libraryOnly ? 'browse' : 'discover'
  const location = useRouterState({ select: (s) => s.location })
  const pathname = location.pathname
  const raw = location.search as Record<string, unknown>
  const state = browseState(validateBrowseSearch(raw))
  const [text, setText] = useState(state.q)
  const draft = useRef(state.q)
  const pushed = useRef(state.q)
  const latest = useRef(state)
  const facets = useData<Facets>('catalogue-facets', 'catalogue/facets')
  const edit = (value: string) => {
    draft.current = value
    setText(value)
  }
  const go = (next: BrowseState) => {
    const current = latest.current
    const q = next.q === current.q ? draft.current : next.q
    const resolved = q === current.q ? next : { ...next, q, page: 1 }
    pushed.current = resolved.q
    edit(resolved.q)
    const replacedKey = historyEntry(router.history.location.state).key
    void navigate({
      to: pathname as never,
      search: browseSearch(resolved) as never,
      replace: true,
    }).then(() => {
      if (!profileId) return
      followReplacedEntry(profileId, origin, replacedKey, {
        href: router.state.location.href,
        historyKey: historyEntry(router.history.location.state).key,
      })
    })
  }
  useEffect(() => {
    if (state.q === pushed.current) return
    pushed.current = state.q
    edit(state.q)
  }, [state.q])
  useEffect(() => {
    latest.current = state
  })
  useEffect(() => {
    if (text === state.q) return
    const timer = setTimeout(() => go({ ...latest.current, q: text, page: 1 }), 200)
    return () => clearTimeout(timer)
  }, [text, state.q])
  const plain =
    !state.available &&
    !state.favorite &&
    state.watched === 'all' &&
    !state.genre &&
    state.year == null
  return (
    <div className="page-content browse-page">
      <div className="browse-heading">
        <h1>{libraryOnly ? 'Library' : 'Discover'}</h1>
        <nav
          className="browse-links"
          aria-label={libraryOnly ? 'Library shortcuts' : 'Discover shortcuts'}
        >
          {libraryOnly ? (
            <Link to="/discover" className="text-button">
              <Compass size={15} aria-hidden="true" />
              Discover and request
            </Link>
          ) : (
            <Link to="/browse" className="text-button">
              Library
            </Link>
          )}
          <Link to="/list" className="text-button">
            <Bookmark size={15} aria-hidden="true" />
            Watch later
          </Link>
        </nav>
      </div>
      <div className="browse-toolbar">
        <label className="search-field">
          <Search size={18} aria-hidden="true" />
          <input
            aria-label="Search films and shows"
            placeholder="Search films and shows…"
            value={text}
            maxLength={200}
            onChange={(e) => edit(e.target.value)}
          />
          {text && (
            <button
              type="button"
              className="inline-button"
              onClick={() => {
                edit('')
                go({ ...state, q: '', page: 1 })
              }}
              aria-label="Clear search"
            >
              Clear
            </button>
          )}
        </label>
        <SegmentedControl
          aria-label="Content type"
          className="segmented-choice kind-choice"
          value={state.kind}
          onValueChange={(kind) => kind && go({ ...state, kind: kind as BrowseKind, page: 1 })}
        >
          <SegmentedControlIndicator />
          {kindOptions.map((option) => (
            <SegmentedControlItem key={option.value} value={option.value}>
              {option.label}
            </SegmentedControlItem>
          ))}
        </SegmentedControl>
        <FiltersDialog state={state} facets={facets} onChange={go} />
        <ChoiceSelect
          label="Sort"
          prefix="Sort"
          className="sort-trigger"
          value={state.sort}
          options={sortOptions}
          onChange={(sort) => go({ ...state, sort: sort as BrowseSort, page: 1 })}
        />
      </div>
      <ActiveFilters state={state} facets={facets.data} onChange={go} />
      {libraryOnly ? (
        <CatalogueResults
          path={catalogueRequestPath(state, 'library')}
          state={state}
          available={state.available}
          origin={origin}
          onChange={go}
        />
      ) : (
        <DiscoverResults state={state} plain={plain} onChange={go} />
      )}
    </div>
  )
}

function DiscoverResults({
  state,
  plain,
  onChange,
}: {
  state: BrowseState
  plain: boolean
  onChange: (next: BrowseState) => void
}) {
  const scope = discoverScope(state)
  const searching = scope === 'search'
  const path = catalogueRequestPath(state, scope)
  const local = (
    <CatalogueResults
      key={scope}
      path={path}
      state={state}
      available={state.available}
      origin="discover"
      onChange={onChange}
      heading={searching ? 'In Lantern' : 'Requested or saved, not in your library yet'}
      quietWhenEmpty={!searching && plain}
      statusBadges
    />
  )
  const provider = plain ? (
    <ProviderDiscovery
      key={`${scope}:${state.q.trim()}:${state.kind}`}
      q={searching ? state.q.trim() : ''}
      kind={state.kind}
      missingOnly={!searching}
      localPath={path}
    />
  ) : null
  return searching ? (
    <>
      {local}
      {provider}
    </>
  ) : (
    <>
      {provider}
      {local}
    </>
  )
}

function CatalogueResults({
  path,
  state,
  available,
  origin,
  onChange,
  heading,
  quietWhenEmpty = false,
  statusBadges = false,
}: {
  path: string
  state: BrowseState
  available: boolean
  origin: TitleOrigin
  onChange: (next: BrowseState) => void
  heading?: string
  quietWhenEmpty?: boolean
  statusBadges?: boolean
}) {
  const titles = useData<CataloguePage>('catalogue-page', path, { keepPrevious: true })
  const updating = titles.isPlaceholderData
  const page = titles.data
  useRestorePlace(origin, !!page && !updating && !titles.isFetching)
  if (titles.error) return <ErrorState error={titles.error} retry={() => void titles.refetch()} />
  if (!page) return <Loading />
  if (!updating && !page.items.length && page.total > 0)
    return (
      <Empty
        title="The library changed."
        description="Return to the first page to browse the current stories."
      >
        <button className="button secondary" onClick={() => onChange({ ...state, page: 1 })}>
          First page
        </button>
      </Empty>
    )
  if (!updating && !page.items.length && quietWhenEmpty) return null
  if (!updating && !page.items.length)
    return (
      <Empty title="No matches" description="No stories match those filters.">
        <div className="empty-actions">
          {state.q && (
            <button
              className="button secondary"
              onClick={() => onChange({ ...state, q: '', page: 1 })}
            >
              Clear search
            </button>
          )}
          {secondaryFilterCount(state) > 0 && (
            <button
              className="button secondary"
              onClick={() => onChange(withoutSecondaryFilters(state))}
            >
              Clear filters
            </button>
          )}
        </div>
      </Empty>
    )
  const pages = Math.max(1, Math.ceil(page.total / page.limit))
  const current = Math.floor(page.offset / page.limit) + 1
  const turn = (to: number) => {
    onChange({ ...state, page: to })
    document.querySelector('.results-heading')?.scrollIntoView({ block: 'start' })
  }
  return (
    <section
      className={`browse-results ${updating ? 'is-updating' : ''}`}
      aria-busy={updating}
      aria-label={heading}
    >
      {heading && <h2 className="browse-section-title">{heading}</h2>}
      <div className="results-heading" role="status">
        <span>
          {updating
            ? 'Updating…'
            : `Showing ${page.offset + 1}–${page.offset + page.items.length} of ${page.total} ${page.total === 1 ? 'story' : 'stories'}`}
        </span>
        <span>{available ? 'In your library' : 'Watch or request, all in one place'}</span>
      </div>
      <div className="media-grid">
        {page.items.map((title) => (
          <TitleCard key={title.id} title={title} origin={origin} statusBadge={statusBadges} />
        ))}
      </div>
      <nav className="discovery-pagination" aria-label="Catalogue pages">
        <button
          className="button secondary"
          disabled={updating || current <= 1}
          onClick={() => turn(current - 1)}
        >
          Previous page
        </button>
        <span>
          Page {current} of {pages}
        </span>
        <button
          className="button secondary"
          disabled={updating || page.offset + page.items.length >= page.total}
          onClick={() => turn(current + 1)}
        >
          Next page
        </button>
      </nav>
    </section>
  )
}
