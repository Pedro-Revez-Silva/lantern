import {
  forwardRef,
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import {
  Bookmark,
  BookmarkCheck,
  Check,
  CircleCheck,
  Ellipsis,
  EyeOff,
  Flag,
  FolderPlus,
  Heart,
  ThumbsDown,
} from 'lucide-react'
import { useApp } from '../lib/client'
import type { Episode, Title } from '../lib/types'
import { Modal } from './ui'
import { CollectionPicker } from './collections'
import { ReportDialog } from './activity'

type Dialog = 'collection' | 'report' | 'series-watched' | null
const MENU_WIDTH = 250
const MENU_HEIGHT = 200
type MenuChoice = 'collection' | 'report' | 'dislike' | 'hide'

const menuItems = (title: Title) =>
  [
    { id: 'collection', label: 'Add to collection', icon: FolderPlus },
    { id: 'report', label: 'Report a problem', icon: Flag },
    {
      id: 'dislike',
      label: 'Less like this',
      icon: ThumbsDown,
      checked: title.recommendationSignal === 'dislike',
    },
    {
      id: 'hide',
      label: 'Hide from recommendations',
      icon: EyeOff,
      checked: title.recommendationSignal === 'hide',
    },
  ] as const

export function TitleQuickActions({ title }: { title: Title }) {
  const app = useApp(),
    [busy, setBusy] = useState(false),
    [dialog, setDialog] = useState<Dialog>(null),
    [menuOpen, setMenuOpen] = useState(false),
    [menuPlace, setMenuPlace] = useState<CSSProperties>({}),
    moreRef = useRef<HTMLButtonElement>(null),
    menuRef = useRef<HTMLDivElement>(null),
    menuId = useId()
  const missingEpisodeDetails =
    title.kind === 'series' &&
    title.seasons.some(
      (s) =>
        !s.loaded || title.episodes.filter((e) => e.season === s.number).length < s.episodeCount,
    )
  const write = async (path: string, method: string, value: object, done?: string) => {
    setBusy(true)
    try {
      await app.request(path, { method, body: JSON.stringify(value) })
      await app.refresh()
      setDialog((open) => (open === 'series-watched' ? null : open))
      if (done) app.notify(done)
    } catch (e) {
      app.notify((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  const taste = (value: 'like' | 'dislike' | 'hide' | 'none', done: string) =>
    write(`titles/${title.id}/taste`, 'POST', { taste: value }, done)
  const watched = () => {
    if (missingEpisodeDetails) {
      app.notify('Load all season details to mark the complete series watched.')
      return
    }
    if (title.kind === 'series') setDialog('series-watched')
    else
      write(
        `watched/${title.id}`,
        'POST',
        { watched: !title.completed },
        title.completed ? 'Marked unwatched.' : 'Marked watched.',
      )
  }
  const closeMenu = () => {
    setMenuOpen(false)
    moreRef.current?.focus({ preventScroll: true })
  }
  const choose = (id: MenuChoice) => {
    closeMenu()
    if (id === 'collection' || id === 'report') setDialog(id)
    else if (id === 'dislike')
      taste(
        title.recommendationSignal === 'dislike' ? 'none' : 'dislike',
        title.recommendationSignal === 'dislike'
          ? 'Feedback cleared.'
          : 'We’ll suggest less like this.',
      )
    else
      taste(
        title.recommendationSignal === 'hide' ? 'none' : 'hide',
        title.recommendationSignal === 'hide'
          ? 'Shown in recommendations again.'
          : 'Hidden from recommendations.',
      )
  }
  useEffect(() => {
    if (!menuOpen) return
    menuRef.current?.querySelector<HTMLElement>('[role^="menuitem"]')?.focus()
    const dismiss = () => closeMenu()
    window.addEventListener('resize', dismiss)
    window.addEventListener('scroll', dismiss, { passive: true })
    return () => {
      window.removeEventListener('resize', dismiss)
      window.removeEventListener('scroll', dismiss)
    }
  }, [menuOpen])
  const openMenu = () => {
    const anchor = moreRef.current?.getBoundingClientRect()
    const below = anchor ? window.innerHeight - anchor.bottom : 0
    setMenuPlace(
      !anchor || window.matchMedia('(max-width: 700px)').matches
        ? {}
        : {
            left: Math.max(12, Math.min(anchor.left, window.innerWidth - MENU_WIDTH - 12)),
            ...(below >= MENU_HEIGHT
              ? { top: anchor.bottom + 10 }
              : { bottom: window.innerHeight - anchor.top + 10 }),
          },
    )
    setMenuOpen(true)
  }
  const moveInMenu = (event: KeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(
      menuRef.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]') ?? [],
    )
    const index = items.indexOf(document.activeElement as HTMLElement)
    const target: Record<string, number> = {
      ArrowDown: (index + 1) % items.length,
      ArrowUp: (index - 1 + items.length) % items.length,
      Home: 0,
      End: items.length - 1,
    }
    if (event.key === 'Escape' || event.key === 'Tab') {
      event.preventDefault()
      event.stopPropagation()
      closeMenu()
    } else if (event.key in target) {
      event.preventDefault()
      items[target[event.key]]?.focus()
    }
  }
  const seriesWatchedLabel = title.completed ? 'Mark series unwatched' : 'Mark series watched'
  return (
    <>
      <div className="quick-actions" role="group" aria-label={`Your actions for ${title.name}`}>
        <QuickAction
          label="Watch later"
          tip={title.inList ? 'Saved for later' : 'Watch later'}
          pressed={title.inList}
          disabled={busy}
          onClick={() =>
            write(
              `titles/${title.id}/watch-later`,
              'POST',
              { saved: !title.inList },
              title.inList ? 'Removed from Watch later.' : 'Saved to Watch later.',
            )
          }
        >
          {title.inList ? <BookmarkCheck size={21} /> : <Bookmark size={21} />}
        </QuickAction>
        <QuickAction
          label="Like"
          tip={title.liked ? 'Liked' : 'Like'}
          pressed={title.liked}
          disabled={busy}
          onClick={() =>
            taste(title.liked ? 'none' : 'like', title.liked ? 'Like removed.' : 'Liked.')
          }
        >
          <Heart size={21} fill={title.liked ? 'currentColor' : 'none'} />
        </QuickAction>
        <QuickAction
          label={title.kind === 'series' ? seriesWatchedLabel : 'Watched'}
          tip={
            missingEpisodeDetails
              ? 'Load all season details first'
              : title.kind === 'series'
                ? seriesWatchedLabel
                : title.completed
                  ? 'Watched'
                  : 'Mark watched'
          }
          pressed={title.kind === 'series' ? undefined : title.completed}
          dialog={title.kind === 'series'}
          unavailable={missingEpisodeDetails}
          disabled={busy}
          onClick={watched}
        >
          <CircleCheck size={21} className={title.completed ? 'is-done' : ''} />
        </QuickAction>
        <div className="quick-more">
          <QuickAction
            ref={moreRef}
            label="More actions"
            tip="More"
            menu={menuId}
            expanded={menuOpen}
            disabled={busy}
            onClick={() => (menuOpen ? closeMenu() : openMenu())}
          >
            <Ellipsis size={21} />
          </QuickAction>
          {menuOpen &&
            createPortal(
              <>
                <div className="quick-menu-backdrop" onClick={closeMenu} />
                <div
                  ref={menuRef}
                  id={menuId}
                  className="quick-menu"
                  style={menuPlace}
                  role="menu"
                  aria-label={`More actions for ${title.name}`}
                  onKeyDown={moveInMenu}
                >
                  {menuItems(title).map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      role={'checked' in item ? 'menuitemcheckbox' : 'menuitem'}
                      aria-checked={'checked' in item ? item.checked : undefined}
                      tabIndex={-1}
                      onClick={() => choose(item.id)}
                    >
                      <item.icon size={17} aria-hidden="true" />
                      {item.label}
                    </button>
                  ))}
                </div>
              </>,
              document.body,
            )}
        </div>
      </div>
      {dialog === 'collection' && <CollectionPicker title={title} close={() => setDialog(null)} />}
      {dialog === 'report' && (
        <ReportDialog key={title.id} title={title} close={() => setDialog(null)} />
      )}
      {dialog === 'series-watched' && (
        <Modal
          title={title.completed ? 'Mark this series unwatched?' : 'Mark this series watched?'}
          onClose={() => {
            if (!busy) setDialog(null)
          }}
        >
          <p className="modal-description">
            This updates all known episodes for your profile. Marking unwatched resets their resume
            positions. Other profiles and media files are unaffected.
          </p>
          <div className="modal-actions">
            <button className="button secondary" disabled={busy} onClick={() => setDialog(null)}>
              Cancel
            </button>
            <button
              className="button primary"
              disabled={busy}
              onClick={() => write(`watched/${title.id}`, 'POST', { watched: !title.completed })}
            >
              {busy ? 'Saving…' : title.completed ? 'Mark unwatched' : 'Mark watched'}
            </button>
          </div>
        </Modal>
      )}
    </>
  )
}

const QuickAction = forwardRef<
  HTMLButtonElement,
  {
    label: string
    tip: string
    pressed?: boolean
    dialog?: boolean
    menu?: string
    expanded?: boolean
    unavailable?: boolean
    disabled: boolean
    onClick: () => void
    children: ReactNode
  }
>(function QuickAction(
  { label, tip, pressed, dialog, menu, expanded, unavailable, disabled, onClick, children },
  ref,
) {
  return (
    <span className="quick-action">
      <button
        ref={ref}
        type="button"
        className={`quick-action-button ${pressed ? 'is-on' : ''}`}
        aria-label={label}
        aria-pressed={pressed}
        aria-haspopup={menu ? 'menu' : dialog ? 'dialog' : undefined}
        aria-controls={menu && expanded ? menu : undefined}
        aria-expanded={menu ? expanded : undefined}
        aria-disabled={unavailable || undefined}
        disabled={disabled}
        onClick={onClick}
      >
        {children}
      </button>
      <span className="quick-action-tip" aria-hidden="true">
        {tip}
      </span>
    </span>
  )
})
export function EpisodeWatched({ titleId, episode }: { titleId: string; episode: Episode }) {
  const app = useApp(),
    [busy, setBusy] = useState(false)
  const toggle = async () => {
    setBusy(true)
    try {
      await app.request(`watched/${titleId}`, {
        method: 'POST',
        body: JSON.stringify({ watched: !episode.completed, episodeId: episode.id }),
      })
      await app.refresh()
    } catch (e) {
      app.notify((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <button
      className={`icon-button ${episode.completed ? 'episode-watched' : ''}`}
      disabled={busy}
      aria-label={`${episode.completed ? 'Mark unwatched' : 'Mark watched'}: ${episode.name}`}
      aria-pressed={episode.completed}
      onClick={toggle}
    >
      <Check size={18} />
    </button>
  )
}
