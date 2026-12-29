import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { ReactNode } from 'react'
import { QueryClient } from '@tanstack/react-query'
import { RequestButton } from '../src/components/request-actions.tsx'
import { RequestManagementPage } from '../src/components/request-management.tsx'
import { LibraryPage } from '../src/components/pages.tsx'
import { RequestDetailPage, RequestsPage } from '../src/components/requests.tsx'
import type { Profile, RequestItem, Title } from '../src/lib/types.ts'
import { browser } from './helpers/combined-web.tsx'

const profile: Profile = {
  id: 'owner',
  accountId: 'home',
  accountName: 'Home',
  name: 'Owner',
  avatar: 'amber',
  ageLimit: null,
  canRequest: true,
  canRecord: true,
  locked: false,
  isManager: true,
}

const settingsCapabilities = {
  acquisition: true,
  completedDownloadReview: false,
  mediaProtection: false,
  libraryLifecycle: false,
  recordingLifecycle: false,
  jellyfinMigration: false,
  jellyfinOrganisation: false,
  seerrMigration: false,
  historyImport: false,
}

function bootstrap(acquisition: boolean, accountId = 'home') {
  const active = { ...profile, accountId, accountName: accountId === 'home' ? 'Home' : accountId }
  return {
    accounts: [
      {
        id: accountId,
        name: active.accountName,
        username: 'owner',
        isAdmin: accountId === 'home',
        canRequest: true,
        canRecord: true,
        ageLimit: null,
      },
    ],
    profiles: [active],
    activeProfile: active,
    demo: false,
    acquisition,
    jellyfinMigration: false,
    recordingsConfigured: false,
    allowSignup: false,
    capabilities: settingsCapabilities,
  }
}

const title = {
  id: 'film',
  name: 'Field Film',
  kind: 'movie',
  year: 2024,
  overview: '',
  genres: [],
  ageRating: 12,
  duration: 90,
  poster: '',
  backdrop: '',
  available: false,
  fileId: null,
  playable: null,
  resolution: null,
  requested: false,
  requestAvailability: null,
  requestCompleted: null,
  requestEpisodeId: null,
  playEpisodeId: null,
  playSeason: null,
  playbackAction: 'start',
  inList: false,
  favorite: false,
  liked: false,
  recommendationSignal: null,
  progress: 0,
  position: 0,
  completed: false,
  subtitles: [],
  sample: false,
  episodes: [],
  seasons: [],
  metadata: null,
} as Title

const requested: RequestItem = {
  id: 'interest',
  title: { ...title, requested: true },
  requestedAt: '2026-01-01T00:00:00.000Z',
  status: 'requested',
  alsoWanted: 0,
  progress: null,
  simulated: false,
  acquisition: null,
  canSimulate: false,
  events: [],
  seasons: null,
  availability: 'unavailable',
  review: { state: 'approved', note: '' },
}

const allowance = { limit: 5, used: 1, remaining: 4, resetsAt: null }

async function mount(
  element: () => ReactNode,
  routes: (path: string, method: string) => Response | undefined,
) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const instance = await browser({ raw: '', store: {} } as never, element, {
    queryClient: client,
    url: 'https://lantern.local/',
    before: (path, method) => {
      const response = routes(path, method)
      if (response) return response
      if (path === '/api/inbox') return Response.json({ unread: 0, items: [] })
      if (path === '/api/preferences')
        return Response.json({ subtitleLanguage: 'en', audioLanguage: 'original' })
      return Response.json({ error: 'Not found.' }, { status: 404 })
    },
  })
  return {
    ...instance,
    cleanup: async () => {
      await instance.cleanup()
      client.clear()
    },
  }
}

for (const acquisition of [true, false]) {
  test(`settings shows acquisition ${acquisition ? 'connected' : 'not connected'} and accurate copy`, async () => {
    const ui = await mount(
      () => <LibraryPage />,
      (path) =>
        path === '/api/bootstrap'
          ? Response.json(bootstrap(acquisition, 'demo-household'))
          : undefined,
    )
    try {
      await ui.settle(() => /Connected services/.test(ui.container.textContent ?? ''), 'settings')
      const text = ui.container.textContent ?? ''
      if (acquisition) {
        assert.match(
          text,
          /Requests route to configured acquisition services: Radarr or Sonarr routes/,
        )
        assert.match(text, /AcquisitionRequests route.*Connected/)
        assert.doesNotMatch(text, /AcquisitionRequests route.*Not connected/)
      } else {
        assert.match(text, /Requests are saved locally/)
        assert.match(text, /AcquisitionRequests are saved locally.*Not connected/)
      }
    } finally {
      await ui.cleanup()
    }
  })
}

for (const acquisition of [true, false]) {
  test(`request dialog reflects acquisition ${acquisition ? 'connected' : 'not connected'} in both states`, async () => {
    for (const existing of [null, requested]) {
      const ui = await mount(
        () => <RequestButton title={title} />,
        (path) => {
          if (path === '/api/bootstrap') return Response.json(bootstrap(acquisition))
          if (path === '/api/requests/film/context')
            return Response.json({
              requiresApproval: false,
              allowance,
              countsAgainstAllowance: true,
              canRequest: true,
              reason: null,
              existing,
              alsoWanted: 0,
            })
          return undefined
        },
      )
      try {
        await ui.settle(
          () =>
            !!ui.buttonNamed('Request to watch') &&
            !/Requests are disabled/.test(ui.container.textContent ?? ''),
          'request button',
        )
        await ui.click('Request to watch')
        await ui.settle(
          () =>
            /This saves your request|Approved requests follow|Acquisition is not connected yet/.test(
              ui.container.textContent ?? '',
            ),
          'request dialog',
        )
        const text = ui.container.textContent ?? ''
        assert.doesNotMatch(text, /PoC/)
        if (existing) {
          if (acquisition)
            assert.match(
              text,
              /Approved requests follow the configured acquisition policy\. Your request page shows automatic progress/,
            )
          else
            assert.match(
              text,
              /Acquisition is not connected yet\. Saving a request does not start a download\./,
            )
        } else if (acquisition) {
          assert.match(
            text,
            /This saves your request\. Approved requests follow automatic acquisition settings/,
          )
        } else {
          assert.match(text, /This saves your request\. Acquisition is not connected yet\./)
        }
      } finally {
        await ui.cleanup()
      }
    }
  })
}

for (const scenario of [
  {
    name: 'connected without a job',
    acquisition: true,
    request: requested,
    description: 'Your request is saved and ready for acquisition.',
  },
  {
    name: 'connected with a queued job',
    acquisition: true,
    request: { ...requested, automation: { state: 'queued', message: '', nextAt: 0 } },
    description: 'Your request is queued for automatic acquisition.',
  },
  {
    name: 'not connected',
    acquisition: false,
    request: requested,
    description: 'Your interest is saved. Acquisition is not connected yet.',
  },
]) {
  test(`request list and detail show ${scenario.name} descriptions`, async () => {
    const list = await mount(
      () => <RequestsPage />,
      (path) => {
        if (path === '/api/bootstrap') return Response.json(bootstrap(scenario.acquisition))
        if (path === '/api/requests') return Response.json([scenario.request])
        if (path === '/api/requests/allowance') return Response.json(allowance)
        return undefined
      },
    )
    try {
      await list.settle(
        () => list.container.textContent?.includes(scenario.description) ?? false,
        'list',
      )
      assert.ok((list.container.textContent ?? '').includes(scenario.description))
    } finally {
      await list.cleanup()
    }
    const detail = await mount(
      () => <RequestDetailPage id="film" />,
      (path) => {
        if (path === '/api/bootstrap') return Response.json(bootstrap(scenario.acquisition))
        if (path === '/api/requests/film') return Response.json(scenario.request)
        return undefined
      },
    )
    try {
      await detail.settle(
        () => detail.container.textContent?.includes(scenario.description) ?? false,
        'detail',
      )
      assert.ok((detail.container.textContent ?? '').includes(scenario.description))
    } finally {
      await detail.cleanup()
    }
  })
}

for (const acquisition of [true, false]) {
  test(`request review dialog reflects acquisition ${acquisition ? 'connected' : 'not connected'}`, async () => {
    const ui = await mount(
      () => <RequestManagementPage />,
      (path) => {
        if (path === '/api/bootstrap') return Response.json(bootstrap(acquisition))
        if (path === '/api/manage/requests')
          return Response.json([
            {
              ...requested,
              review: { state: 'pending', note: '' },
              requestedBy: { name: 'Maya', accountName: 'Home' },
            },
          ])
        if (path === '/api/manage/households') return Response.json([])
        if (path.startsWith('/api/manage/automation'))
          return Response.json({
            settings: {
              acquisition: true,
              library: false,
              iptv: false,
              searchMinutes: 30,
              libraryMinutes: 60,
              iptvMinutes: 360,
            },
            jobs: [],
            nextCursor: null,
          })
        return undefined
      },
    )
    try {
      await ui.settle(() => !!ui.buttonNamed('Approve'), 'managed request')
      await ui.click('Approve')
      await ui.settle(
        () => /This records a native Lantern decision/.test(ui.container.textContent ?? ''),
        'review dialog',
      )
      const text = ui.container.textContent ?? ''
      if (acquisition)
        assert.match(
          text,
          /Approved requests follow the configured acquisition policy and show automatic progress or any review still needed\./,
        )
      else assert.match(text, /Acquisition services are not connected yet\./)
    } finally {
      await ui.cleanup()
    }
  })
}
