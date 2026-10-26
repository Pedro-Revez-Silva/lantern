import { createFileRoute } from '@tanstack/react-router'
import { HouseholdPage } from '../components/access'
export const Route = createFileRoute('/household')({ component: HouseholdPage })
