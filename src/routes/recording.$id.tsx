import { createFileRoute } from '@tanstack/react-router'
import { RecordingPage } from '../components/recordings'
export const Route = createFileRoute('/recording/$id')({
  component: () => {
    const { id } = Route.useParams()
    return <RecordingPage id={id} />
  },
})
