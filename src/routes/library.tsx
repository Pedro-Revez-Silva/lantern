import { createFileRoute } from '@tanstack/react-router'
import { LibraryPage } from '../components/pages'
export const Route = createFileRoute('/library')({ component: LibraryPage })
