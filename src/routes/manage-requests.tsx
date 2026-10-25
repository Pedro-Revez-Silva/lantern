import { createFileRoute } from '@tanstack/react-router'
import { RequestManagementPage } from '../components/request-management'
export const Route = createFileRoute('/manage-requests')({ component: RequestManagementPage })
