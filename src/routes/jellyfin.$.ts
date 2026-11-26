import { createFileRoute } from '@tanstack/react-router'
import { baseCompatHandlers } from '../server/jellyfin-compat/http'

export const Route = createFileRoute('/jellyfin/$')({ server: { handlers: baseCompatHandlers } })
