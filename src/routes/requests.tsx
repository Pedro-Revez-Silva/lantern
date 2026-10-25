import { createFileRoute } from '@tanstack/react-router'
import { RequestsPage } from '../components/pages'
export const Route = createFileRoute('/requests')({ component: RequestsPage })
