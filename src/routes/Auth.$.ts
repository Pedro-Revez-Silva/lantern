import { createFileRoute } from '@tanstack/react-router'
import { rootCompatHandlers } from '../server/jellyfin-compat/http'

export const Route = createFileRoute('/Auth/$')({ server: { handlers: rootCompatHandlers } })
