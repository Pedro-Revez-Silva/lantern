import { createContext, useContext, useState, useCallback, type ReactNode } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { Bootstrap, Profile } from './types'

export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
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
    throw new ApiError(result.error || 'Something went wrong. Please try again.', response.status)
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
}
const AppContext = createContext<AppContextValue | null>(null)
export function AppProvider({ children }: { children: ReactNode }) {
  const client = useQueryClient()
  const bootstrap = useQuery({
    queryKey: ['bootstrap'],
    queryFn: async () => {
      const initial = await api<Bootstrap>('bootstrap')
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
  const [notice, setNotice] = useState<{ message: string; id: number } | null>(null)
  const data = bootstrap.data,
    profile = data?.activeProfile ?? null
  const accept = useCallback(
    (next: Bootstrap, selected = false) => {
      client.cancelQueries({ predicate: (q) => q.queryKey[0] !== 'bootstrap' })
      client.removeQueries({ predicate: (q) => q.queryKey[0] !== 'bootstrap' })
      client.setQueryData(['bootstrap'], next)
      setConfirmed(selected || (next.profiles.length === 1 && !!next.activeProfile))
    },
    [client],
  )
  const select = async (profileId: string, pin?: string) =>
    accept(
      await api<Bootstrap>('profiles/select', {
        method: 'POST',
        body: JSON.stringify({ profileId, pin }),
      }),
      true,
    )
  const switchProfile = async () =>
    accept(await api<Bootstrap>('profiles/clear', { method: 'POST', body: '{}' }))
  const request = useCallback(
    <T,>(path: string, options?: RequestInit) => api<T>(path, options, profile?.id),
    [profile?.id],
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
  options: { refetchInterval?: number | false } = {},
) {
  const app = useApp()
  return useQuery({
    queryKey: [key, app.profile?.id, path],
    queryFn: () => app.request<T>(path),
    enabled: !!app.profile && !app.needsPicker,
    refetchInterval: options.refetchInterval,
  })
}
