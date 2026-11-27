import { createFileRoute } from '@tanstack/react-router'
import { getStore, handleRequest } from '../server/http'

const handle = async ({
  request,
  context,
}: {
  request: Request
  context?: { countedRateFamily?: string }
}) => handleRequest(await getStore(), request, context?.countedRateFamily)
export const Route = createFileRoute('/api/$')({
  server: {
    handlers: {
      GET: handle,
      POST: handle,
      DELETE: handle,
      PATCH: handle,
      HEAD: handle,
      OPTIONS: handle,
    },
  },
})
