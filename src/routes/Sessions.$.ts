import { createFileRoute } from '@tanstack/react-router'
import { rootCompatHandlers } from '../server/jellyfin-compat/http'

export const Route = createFileRoute('/Sessions/$')({ server: { handlers: rootCompatHandlers } })
