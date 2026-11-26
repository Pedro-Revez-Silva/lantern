import { getStore } from '../http.ts'
import { COMPAT_BASE_PATH } from './config.ts'
import { handleJellyfinRequest } from './router.ts'

type Handler = ({ request }: { request: Request }) => Promise<Response>
const handlers = (handler: Handler) => ({
  GET: handler,
  POST: handler,
  DELETE: handler,
  HEAD: handler,
  OPTIONS: handler,
})

export const baseCompatHandlers = handlers(async ({ request }) =>
  handleJellyfinRequest(await getStore(), request, COMPAT_BASE_PATH),
)
export const rootCompatHandlers = handlers(async ({ request }) =>
  handleJellyfinRequest(await getStore(), request),
)
