import { createFileRoute } from '@tanstack/react-router'
import { TitlePage } from '../components/pages'
import { validateTitleSearch } from '../lib/browse'
export const Route = createFileRoute('/title/$id')({
  validateSearch: validateTitleSearch,
  component: () => {
    const { id } = Route.useParams()
    return <TitlePage id={id} />
  },
})
