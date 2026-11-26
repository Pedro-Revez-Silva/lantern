import { createFileRoute } from '@tanstack/react-router'
import { rootCompatHandlers } from '../server/jellyfin-compat/http'

export const Route = createFileRoute('/UserPlayedItems/$')({
  server: { handlers: rootCompatHandlers },
})
