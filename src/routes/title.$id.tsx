import { createFileRoute } from '@tanstack/react-router'
import { TitlePage } from '../components/pages'
export const Route = createFileRoute('/title/$id')({
  component: () => {
    const { id } = Route.useParams()
    return <TitlePage id={id} />
  },
})
