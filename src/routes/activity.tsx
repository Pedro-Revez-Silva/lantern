import { createFileRoute } from '@tanstack/react-router'
import { ActivityPage } from '../components/activity'
export const Route = createFileRoute('/activity')({ component: ActivityPage })
