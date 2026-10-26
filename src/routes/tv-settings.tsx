import { createFileRoute } from '@tanstack/react-router'
import { TvSettingsPage } from '../components/tv-settings'
export const Route = createFileRoute('/tv-settings')({ component: TvSettingsPage })
