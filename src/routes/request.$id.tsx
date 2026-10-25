import { createFileRoute } from '@tanstack/react-router'
import { RequestDetailPage } from '../components/requests'
export const Route = createFileRoute('/request/$id')({
  component: () => {
    const { id } = Route.useParams()
    return <RequestDetailPage key={id} id={id} />
  },
})
