import {
  createContext,
  useContext,
  useState,
  useCallback,
  useEffect,
  useRef,
  type ReactNode,
} from 'react'
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query'
import type { Bootstrap, Profile } from './types'
import { ProgressManager } from './playback-progress'

export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
    /** Optional safe machine code from the server (e.g. `tuner-preempted`). */
    public code?: string,
  ) {
    super(message)
  }
}
export async function api<T>(
  path: string,
  options: RequestInit = {},
  profileId?: string,
): Promise<T> {
  const response = await fetch(`/api/${path}`, {
    ...options,
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/json',
      'X-Lantern-Request': '1',
      ...(profileId ? { 'X-Lantern-Profile': profileId } : {}),
      ...options.headers,
    },
  })
  const result = await response.json()
  if (!response.ok)
    throw new ApiError(
      result.error || 'Something went wrong. Please try again.',
      response.status,
      typeof result.code === 'string' ? result.code : undefined,
    )
  return result
}
type AppContextValue = {
  data: Bootstrap | undefined
  loading: boolean
  error: Error | null
  profile: Profile | null
  needsPicker: boolean
  accept: (data: Bootstrap, confirmed?: boolean) => void
  select: (profileId: string, pin?: string) => Promise<void>
  switchProfile: () => Promise<void>
  request: <T>(path: string, options?: RequestInit) => Promise<T>
  notify: (message: string) => void
  refresh: () => Promise<void>
  /** Ordered playback-progress saves for this app instance, one queue per profile. */
  progress: ProgressManager
}
const AppContext = createContext<AppContextValue | null>(null)
export function AppProvider({ children }: { children: ReactNode }) {
  const client = useQueryClient()
  const bootstrap = useQuery({
    queryKey: ['bootstrap'],
    queryFn: async () => {
      const initial = await api<Bootstrap>('bootstrap')
      if (!initial.activeProfile && initial.profiles.length === 1 && !initial.profiles[0].locked)
        return api<Bootstrap>('profiles/select', {
          method: 'POST',
          body: JSON.stringify({ profileId: initial.profiles[0].id }),
        })
      // A fresh app visit returns to the picker, and revokes the previously selected profile.
      if (initial.activeProfile && (initial.profiles.length > 1 || initial.activeProfile.locked))
        return api<Bootstrap>('profiles/clear', { method: 'POST', body: '{}' })
      return initial
    },
    enabled: typeof window !== 'undefined',
    staleTime: Infinity,
    retry: 1,
  })
  const [confirmed, setConfirmed] = useState(false)
  const generation = useRef(0)
  const [notice, setNotice] = useState<{ message: string; id: number } | null>(null)
  const data = bootstrap.data,
    profile = data?.activeProfile ?? null
  const accept = useCallback(
    (next: Bootstrap, selected = false) => {
      generation.current++
      client.cancelQueries({ predicate: (q) => q.queryKey[0] !== 'bootstrap' })
      client.removeQueries({ predicate: (q) => q.queryKey[0] !== 'bootstrap' })
      client.setQueryData(['bootstrap'], next)
      setConfirmed(selected || (next.profiles.length === 1 && !!next.activeProfile))
    },
    [client],
  )
  const recoverAccess = useCallback(
    async (error: unknown, started: number) => {
      if (
        !(error instanceof ApiError) ||
        ![401, 403, 409].includes(error.status) ||
        started !== generation.current
      )
        return
      const next = await api<Bootstrap>('bootstrap').catch(() => null)
      if (
        next &&
        started === generation.current &&
        JSON.stringify(next) !== JSON.stringify(client.getQueryData(['bootstrap']))
      )
        accept(next, next.activeProfile?.id === profile?.id && confirmed)
    },
    [client, accept, profile?.id, confirmed],
  )
  const select = async (profileId: string, pin?: string) => {
    const started = generation.current
    try {
      accept(
        await api<Bootstrap>('profiles/select', {
          method: 'POST',
          body: JSON.stringify({ profileId, pin }),
        }),
        true,
      )
    } catch (error) {
      await recoverAccess(error, started)
      throw error
    }
  }
  const switchProfile = async () =>
    accept(await api<Bootstrap>('profiles/clear', { method: 'POST', body: '{}' }))
  // Queued progress writes recover with the generation captured when they were
  // made, so an old actor's late failure never resets a newer profile.
  const recover = useRef(recoverAccess)
  useEffect(() => {
    recover.current = recoverAccess
  }, [recoverAccess])
  const [progress] = useState(
    () =>
      new ProgressManager(
        async (write, signal) => {
          try {
            return await api<unknown>(
              write.path,
              { method: 'POST', keepalive: true, body: write.body, signal },
              write.profile,
            )
          } catch (error) {
            // Never awaited: recovery must not hold this profile's save queue.
            if (write.epoch !== undefined) void recover.current(error, write.epoch)
            throw error
          }
        },
        { stamp: () => generation.current },
      ),
  )
  const request = useCallback(
    async <T,>(path: string, options?: RequestInit) => {
      const started = generation.current
      try {
        return await api<T>(path, options, profile?.id)
      } catch (error) {
        await recoverAccess(error, started)
        throw error
      }
    },
    [profile?.id, recoverAccess],
  )
  const notify = useCallback((message: string) => {
    const id = Date.now()
    setNotice({ message, id })
    window.setTimeout(() => setNotice((n) => (n?.id === id ? null : n)), 5000)
  }, [])
  const refresh = useCallback(async () => {
    await client.invalidateQueries({ predicate: (q) => q.queryKey[0] !== 'bootstrap' })
  }, [client])
  return (
    <AppContext.Provider
      value={{
        data,
        profile,
        loading: bootstrap.isPending,
        error: bootstrap.error,
        needsPicker:
          !profile || (!confirmed && ((data?.profiles.length ?? 0) > 1 || profile.locked)),
        accept,
        select,
        switchProfile,
        request,
        notify,
        refresh,
        progress,
      }}
    >
      {children}
      <div className={`toast ${notice ? 'visible' : ''}`} role="status" aria-live="polite">
        {notice?.message}
      </div>
    </AppContext.Provider>
  )
}
export function useApp() {
  const value = useContext(AppContext)
  if (!value) throw new Error('Missing AppProvider')
  return value
}
export function useData<T>(
  key: string,
  path = key,
  options: {
    refetchInterval?: number | false
    refetchOnMount?: boolean | 'always'
    keepPrevious?: boolean
  } = {},
) {
  const app = useApp()
  return useQuery({
    queryKey: [key, app.profile?.id, path],
    queryFn: () => app.request<T>(path),
    enabled: !!app.profile && !app.needsPicker,
    refetchInterval: options.refetchInterval,
    refetchOnMount: options.refetchOnMount,
    placeholderData: options.keepPrevious ? keepPreviousData : undefined,
  })
}
