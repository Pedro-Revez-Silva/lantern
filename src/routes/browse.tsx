import { createFileRoute } from '@tanstack/react-router'
import { LibraryBrowsePage } from '../components/pages'
import { validateBrowseSearch } from '../lib/browse'
export const Route = createFileRoute('/browse')({
  validateSearch: validateBrowseSearch,
  component: LibraryBrowsePage,
})
