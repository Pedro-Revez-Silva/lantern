import { createFileRoute } from '@tanstack/react-router'
import { PlayerPage } from '../components/player'
export const Route = createFileRoute('/watch/$id')({
  validateSearch: (search: Record<string, unknown>) => ({
    episode: typeof search.episode === 'string' ? search.episode : undefined,
  }),
  component: () => {
    const { id } = Route.useParams(),
      { episode } = Route.useSearch()
    return <PlayerPage id={id} episode={episode} />
  },
})
