import { createFileRoute } from '@tanstack/react-router'
import { RecordingsPage } from '../components/recordings'
export const Route = createFileRoute('/recordings')({ component: RecordingsPage })
