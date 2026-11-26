import { createFileRoute } from '@tanstack/react-router'
import { DiscoverPage } from '../components/pages'
import { validateBrowseSearch } from '../lib/browse'
export const Route = createFileRoute('/discover')({
  validateSearch: validateBrowseSearch,
  component: DiscoverPage,
})
