import { useState } from 'react'
import { Outlet, HeadContent, Scripts, createRootRoute } from '@tanstack/react-router'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { AppProvider } from '../lib/client'
import { useSpatialNavigation } from '../lib/focus'
import '../styles.css'

export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: 'utf-8' },
      { name: 'viewport', content: 'width=device-width, initial-scale=1, viewport-fit=cover' },
      { title: 'Lantern · A good night in' },
      { name: 'theme-color', content: '#101113' },
      { name: 'referrer', content: 'no-referrer' },
      {
        name: 'description',
        content:
          'Your people. Your stories. One place. A personal media home for watching and requesting.',
      },
    ],
    links: [{ rel: 'icon', type: 'image/svg+xml', href: '/favicon.svg' }],
  }),
  component: Root,
  notFoundComponent: () => (
    <div className="empty-state">
      <h1>This story took a wrong turn.</h1>
      <a href="/" className="button primary">
        Back home
      </a>
    </div>
  ),
})
function Root() {
  const [client] = useState(
    () =>
      new QueryClient({
        defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: false, staleTime: 15000 } },
      }),
  )
  useSpatialNavigation()
  return (
    <html lang="en">
      <head>
        <HeadContent />
      </head>
      <body>
        <QueryClientProvider client={client}>
          <AppProvider>
            <Outlet />
          </AppProvider>
        </QueryClientProvider>
        <Scripts />
      </body>
    </html>
  )
}
