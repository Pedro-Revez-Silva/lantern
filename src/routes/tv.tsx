import { createFileRoute } from '@tanstack/react-router'
import { TvPage } from '../components/tv'
export const Route = createFileRoute('/tv')({ component: TvPage })
