import { useState, type ReactNode } from 'react'
import { Link, useNavigate } from '@tanstack/react-router'
import {
  ArrowUpRight,
  Bell,
  Bookmark,
  ChevronDown,
  Compass,
  Film,
  Home,
  Search,
  Settings2,
  Ticket,
  Tv,
} from 'lucide-react'
import { useApp, useData } from '../lib/client'
import type { Inbox } from '../lib/types'
import { Avatar, Brand } from './ui'
import { Gate } from './auth'

const navigation = [
  { to: '/' as const, label: 'Home', icon: Home },
  { to: '/browse' as const, label: 'Library', icon: Film },
  { to: '/discover' as const, label: 'Discover', icon: Compass },
  { to: '/tv' as const, label: 'Live TV', icon: Tv },
  { to: '/requests' as const, label: 'My requests', icon: Ticket },
  { to: '/list' as const, label: 'My list', icon: Bookmark },
]
export function Shell({
  children,
  cinematic = false,
}: {
  children: ReactNode
  cinematic?: boolean
}) {
  const app = useApp(),
    navigate = useNavigate()
  const [search, setSearch] = useState(false),
    [q, setQ] = useState('')
  const changeProfile = async () => {
    try {
      await app.switchProfile()
      await navigate({ to: '/profiles' })
    } catch (e) {
      app.notify((e as Error).message)
    }
  }
  return (
    <Gate>
      <div className={`app-shell ${cinematic ? 'cinematic' : ''}`}>
        <a className="skip-link" href="#main-content">
          Skip to content
        </a>
        <header className="site-header">
          <Brand />
          <nav className="desktop-nav" aria-label="Main navigation">
            {navigation.map((n) => (
              <Link
                key={n.to}
                to={n.to}
                activeOptions={{ exact: n.to === '/' }}
                activeProps={{ className: 'active' }}
              >
                {n.label}
              </Link>
            ))}
          </nav>
          <div className="header-actions">
            <InboxLink />
            <button
              className={`icon-button search-trigger ${search ? 'active' : ''}`}
              aria-label="Search films and shows"
              onClick={() => setSearch(!search)}
            >
              <Search size={21} />
            </button>
            <Link
              to="/library"
              className="icon-button library-link"
              aria-label="Library and settings"
            >
              <Settings2 size={20} />
            </Link>
            <span className="header-separator" />
            <button
              className="profile-switch"
              aria-label={`Switch profile, currently ${app.profile?.name}`}
              onClick={changeProfile}
            >
              <Avatar profile={app.profile!} />
              <span>{app.profile?.name}</span>
              <ChevronDown size={15} />
            </button>
          </div>
        </header>
        {search && (
          <form
            className="header-search"
            onSubmit={(e) => {
              e.preventDefault()
              navigate({ to: '/discover', search: { q } })
              setSearch(false)
            }}
          >
            <Search size={20} />
            <input
              autoFocus
              aria-label="Search catalogue"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="A film, a show, a new favourite…"
            />
            <button className="text-button">
              Search
              <ArrowUpRight size={16} />
            </button>
          </form>
        )}
        <main id="main-content">{children}</main>
        <footer className="site-footer">
          <span>
            <span className="footer-spark">✦</span> A good night in.
          </span>
          <span>
            {app.data?.demo
              ? 'Preview catalogue · Blender open films'
              : 'Your library. Your people. Your Lantern.'}
            <Link to="/library">
              <Film size={13} />
              Library
            </Link>
          </span>
        </footer>
        <nav className="mobile-nav" aria-label="Mobile navigation">
          {navigation
            .filter((n) => !['/discover', '/list'].includes(n.to))
            .map((n) => (
              <Link
                key={n.to}
                to={n.to}
                activeOptions={{ exact: n.to === '/' }}
                activeProps={{ className: 'active' }}
              >
                <n.icon size={21} />
                <span>
                  {n.label === 'My requests'
                    ? 'Requests'
                    : n.label === 'My list'
                      ? 'My list'
                      : n.label}
                </span>
              </Link>
            ))}
        </nav>
      </div>
    </Gate>
  )
}

function InboxLink() {
  const inbox = useData<Inbox>('notifications', 'notifications', { refetchInterval: 30000 })
  const unread = inbox.data?.unread ?? 0
  return (
    <Link
      to="/activity"
      className="icon-button inbox-link"
      aria-label={
        unread ? `Activity, ${unread} unread update${unread === 1 ? '' : 's'}` : 'Activity'
      }
    >
      <Bell size={20} />
      {unread > 0 && <span className="inbox-count">{unread > 99 ? '99+' : unread}</span>}
    </Link>
  )
}
