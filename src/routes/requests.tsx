import { createFileRoute } from '@tanstack/react-router'
import { RequestsPage } from '../components/requests'
export const Route = createFileRoute('/requests')({ component: RequestsPage })
