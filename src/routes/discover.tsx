import { createFileRoute } from '@tanstack/react-router'
import { DiscoverPage } from '../components/pages'
export const Route = createFileRoute('/discover')({
  validateSearch: (search: Record<string, unknown>): { q?: string } => ({
    q: typeof search.q === 'string' ? search.q : undefined,
  }),
  component: () => {
    const search = Route.useSearch()
    return <DiscoverPage initialQuery={search.q} />
  },
})
