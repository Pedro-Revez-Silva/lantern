import { createFileRoute } from '@tanstack/react-router'
import { LibraryBrowsePage } from '../components/pages'
export const Route = createFileRoute('/browse')({ component: LibraryBrowsePage })
