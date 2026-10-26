import { AsyncLocalStorage } from 'node:async_hooks'
import { fail, type Store } from './store.ts'

type Execution = {
  signal: AbortSignal
  checkpoint: () => void
  linkDownload: (id: string) => void
}
const execution = new AsyncLocalStorage<Execution>()
export function checkpoint(store: Store) {
  if (store.closed) fail(499, 'The server is stopping.')
  execution.getStore()?.checkpoint()
}
export function executionSignal(store: Store, milliseconds: number) {
  return AbortSignal.any([
    store.lifecycle.signal,
    ...(execution.getStore() ? [execution.getStore()!.signal] : []),
    AbortSignal.timeout(milliseconds),
  ])
}
export function linkDownload(id: string) {
  execution.getStore()?.linkDownload(id)
}
export function isBackgroundExecution() {
  return !!execution.getStore()
}
export function withExecution<T>(context: Execution, action: () => Promise<T>) {
  return execution.run(context, action)
}
