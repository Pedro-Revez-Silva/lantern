import { createFileRoute } from '@tanstack/react-router'
import { LivePage } from '../components/tv'
export const Route = createFileRoute('/live/$id')({
  component: () => {
    const { id } = Route.useParams()
    return <LivePage key={id} id={id} />
  },
})
