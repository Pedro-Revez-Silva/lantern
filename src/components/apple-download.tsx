import { useEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ApiError, useApp } from '../lib/client'
import {
  isAppleMobileBrowser,
  makeConnectUrl,
  makeOtaInstallUrl,
  makeSourceUrl,
  makeStoreLink,
  validateAppleRelease,
  validateAppleStoreGrant,
  validateAppleStoreGrantList,
  validateAppleTicket,
  type AppleRelease,
  type AppleStoreGrantItem,
} from '../lib/apple-release'

type InstallToken = {
  href: string
  expiresAt: number
  visibleUntil: number
}

type StoreToken = {
  sourcePath: string
  sourceUrl: string
  expiresAt: number
  visibleUntil: number
  grantId: string
  store: 'altstore' | 'sidestore'
  legacyAltstore: boolean
}

type PendingAction = 'install' | 'altstore' | 'sidestore' | `revoke:${string}`

type RetryAction =
  | { kind: 'install' }
  | { kind: 'altstore' }
  | { kind: 'sidestore' }
  | { kind: 'revoke'; id: string }

type ActionCapture = {
  generation: number
  identity: string
  releaseKey: string
  origin: string
}

const HANDOFF_VISIBLE_MS = 5 * 60 * 1000

const formatSize = (bytes: number) =>
  new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(bytes / 1024 / 1024)

const formatExpiry = (expiresAt: number) => new Date(expiresAt).toLocaleString()

export function AppleDownloadSection() {
  const app = useApp()
  const queryClient = useQueryClient()
  const currentOrigin =
    typeof window !== 'undefined' && window.location.protocol === 'https:' ? window.location.origin : null
  const identity = app.profile ? `${app.profile.accountId}:${app.profile.id}` : ''
  const enabled =
    !!app.profile && !app.needsPicker && app.profile.accountId !== 'demo-household' && !!currentOrigin
  const releaseQuery = useQuery({
    queryKey: ['apple-app-release', app.profile?.accountId, app.profile?.id],
    queryFn: ({ signal }) =>
      app.request<unknown>('apple-app/release', {
        cache: 'no-store',
        redirect: 'error',
        signal,
      }),
    enabled,
    retry: false,
    gcTime: 0,
    refetchOnMount: 'always',
  })
  const release =
    enabled && !releaseQuery.isError ? validateAppleRelease(releaseQuery.data, currentOrigin ?? undefined) : null
  const sideload = release?.distributionKind === 'sideload'
  const otaAvailable = !sideload && !!release?.manifestPath
  const storeSourceAvailable = sideload && !!release?.altstoreSourcePath
  const grantsQuery = useQuery({
    queryKey: ['apple-app-altstore-grants', app.profile?.accountId, app.profile?.id],
    queryFn: ({ signal }) =>
      app.request<unknown>('apple-app/altstore-grants', {
        cache: 'no-store',
        redirect: 'error',
        signal,
      }),
    enabled: enabled && !!release,
    retry: false,
    gcTime: 0,
    refetchOnMount: 'always',
  })

  const [pending, setPending] = useState<PendingAction | null>(null)
  const [ticket, setTicket] = useState<InstallToken | null>(null)
  const [storeToken, setStoreToken] = useState<StoreToken | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  const [retry, setRetry] = useState<RetryAction | null>(null)
  const [copyFallback, setCopyFallback] = useState(false)
  const [legacyAltstore, setLegacyAltstore] = useState(false)

  const mountedRef = useRef(true)
  const generationRef = useRef(0)
  const busyRef = useRef(false)
  const abortRef = useRef<AbortController | null>(null)
  const awayRef = useRef(false)
  const grantWritesRef = useRef(0)
  const grantsStaleRef = useRef(false)
  const identityRef = useRef(identity)
  const releaseKey = release
    ? `${release.buildNumber}:${release.sha256}:${release.distributionKind}:${release.manifestPath ? '1' : '0'}:${release.altstoreSourcePath ? '1' : '0'}`
    : ''
  const releaseKeyRef = useRef(releaseKey)
  const originRef = useRef(currentOrigin)
  const copyInputRef = useRef<HTMLInputElement | null>(null)
  identityRef.current = identity
  releaseKeyRef.current = releaseKey
  originRef.current = currentOrigin

  const abortActive = () => {
    const controller = abortRef.current
    abortRef.current = null
    if (controller) controller.abort()
  }

  const reconcileGrants = () => {
    if (!mountedRef.current) return
    if (awayRef.current || (typeof document !== 'undefined' && document.hidden)) {
      grantsStaleRef.current = true
      return
    }
    grantsStaleRef.current = false
    void queryClient.invalidateQueries({ queryKey: ['apple-app-altstore-grants'] })
  }

  const invalidate = (clearMessage: boolean) => {
    generationRef.current += 1
    busyRef.current = false
    if (grantWritesRef.current > 0) grantsStaleRef.current = true
    abortActive()
    setPending(null)
    setTicket(null)
    setStoreToken(null)
    setRetry(null)
    setCopyFallback(false)
    if (clearMessage) setMessage(null)
  }

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      generationRef.current += 1
      busyRef.current = false
      const controller = abortRef.current
      abortRef.current = null
      if (controller) controller.abort()
    }
  }, [])

  useEffect(() => {
    invalidate(true)
  }, [identity])

  useEffect(() => {
    invalidate(false)
  }, [releaseKey])

  useEffect(() => {
    if (!release) invalidate(true)
  }, [release === null])

  useEffect(() => {
    const timers: number[] = []
    if (ticket) {
      const delay = Math.max(0, Math.min(ticket.expiresAt, ticket.visibleUntil) - Date.now())
      timers.push(
        window.setTimeout(
          () =>
            setTicket((current) =>
              current && current.href === ticket.href && current.expiresAt === ticket.expiresAt ? null : current,
            ),
          delay,
        ),
      )
    }
    if (storeToken) {
      const delay = Math.max(0, Math.min(storeToken.expiresAt, storeToken.visibleUntil) - Date.now())
      timers.push(
        window.setTimeout(
          () =>
            setStoreToken((current) =>
              current && current.grantId === storeToken.grantId && current.expiresAt === storeToken.expiresAt
                ? null
                : current,
            ),
          delay,
        ),
      )
    }
    return () => {
      for (const timer of timers) window.clearTimeout(timer)
    }
  }, [ticket, storeToken])

  useEffect(() => {
    if (!storeToken) setCopyFallback(false)
  }, [storeToken])

  useEffect(() => {
    const onReturn = () => {
      awayRef.current = false
      if (grantsStaleRef.current) reconcileGrants()
    }
    const onVisibility = () => {
      if (typeof document !== 'undefined' && document.hidden) invalidate(true)
      else onReturn()
    }
    const onPageHide = () => {
      awayRef.current = true
      invalidate(true)
    }
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('pagehide', onPageHide)
    window.addEventListener('pageshow', onReturn)
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('pagehide', onPageHide)
      window.removeEventListener('pageshow', onReturn)
    }
  }, [])

  if (!release || !currentOrigin) return null

  const appleMobile = typeof window !== 'undefined' && isAppleMobileBrowser(window.navigator)
  const connectUrl = makeConnectUrl(currentOrigin)
  const grantItems = validateAppleStoreGrantList(grantsQuery.data)
  const grantsFailed = grantsQuery.isError || (grantsQuery.data !== undefined && grantItems === null)
  const grantsLoading = !grantsFailed && grantsQuery.data === undefined
  const activeGrantItems = (grantItems ?? []).filter((item) => item.expiresAt > Date.now())
  const manualStoreHref = storeToken
    ? makeStoreLink(
        storeToken.store === 'sidestore'
          ? 'sidestore'
          : legacyAltstore
            ? 'altstore'
            : 'altstore-classic',
        storeToken.sourcePath,
        currentOrigin,
      )
    : null

  const stillCurrent = (captured: ActionCapture) =>
    mountedRef.current &&
    generationRef.current === captured.generation &&
    identityRef.current === captured.identity &&
    releaseKeyRef.current === captured.releaseKey &&
    originRef.current === captured.origin &&
    typeof document !== 'undefined' &&
    !document.hidden

  const capture = (): ActionCapture => ({
    generation: generationRef.current,
    identity,
    releaseKey,
    origin: currentOrigin,
  })

  const openSystemUrl = (href: string) => {
    window.location.assign(href)
  }

  const install = async () => {
    if (busyRef.current || pending || !release || !release.manifestPath) return
    const capturedRelease: AppleRelease = release
    const captured = capture()
    const controller = new AbortController()
    abortActive()
    abortRef.current = controller
    busyRef.current = true
    setPending('install')
    setTicket(null)
    setStoreToken(null)
    setMessage(null)
    setRetry(null)
    setCopyFallback(false)
    try {
      const result = await app.request<unknown>('apple-app/install-ticket', {
        method: 'POST',
        cache: 'no-store',
        redirect: 'error',
        signal: controller.signal,
        body: JSON.stringify({
          buildNumber: capturedRelease.buildNumber,
          sha256: capturedRelease.sha256,
        }),
      })
      if (!stillCurrent(captured) || abortRef.current !== controller) return
      const valid = validateAppleTicket(
        result,
        { buildNumber: capturedRelease.buildNumber, sha256: capturedRelease.sha256 },
        Date.now(),
      )
      if (!valid) {
        setMessage('The installer response was not valid. Tap Retry to request a fresh installation link.')
        setRetry({ kind: 'install' })
        return
      }
      const href = makeOtaInstallUrl(valid.manifestPath, captured.origin)
      if (!href) {
        setMessage('The installer link was not valid. Tap Retry to request a fresh installation link.')
        setRetry({ kind: 'install' })
        return
      }
      setTicket({
        href,
        expiresAt: valid.expiresAt,
        visibleUntil: Math.min(valid.expiresAt, Date.now() + HANDOFF_VISIBLE_MS),
      })
      try {
        openSystemUrl(href)
        setMessage(
          'Handed to iOS. Confirm the installation prompt on your device. This does not confirm that installation succeeded.',
        )
      } catch {
        setMessage(
          'Installation handoff was blocked. Open this page in Safari, then tap Continue installation or Retry.',
        )
        setRetry({ kind: 'install' })
      }
    } catch (error) {
      if (!stillCurrent(captured) || abortRef.current !== controller) return
      if (error instanceof ApiError && error.status === 409) {
        setMessage('The available release changed. Review the updated build and install again.')
        await releaseQuery.refetch().catch(() => {})
      } else {
        setMessage('The installation link could not be created. Tap Retry to try again.')
        setRetry({ kind: 'install' })
      }
    } finally {
      if (abortRef.current === controller) abortRef.current = null
      if (stillCurrent(captured)) {
        busyRef.current = false
        setPending(null)
      }
    }
  }

  const addToStore = async (store: 'altstore' | 'sidestore') => {
    if (busyRef.current || pending || !release || !release.altstoreSourcePath) return
    const capturedRelease: AppleRelease = release
    const captured = capture()
    const legacy = store === 'altstore' && legacyAltstore
    const controller = new AbortController()
    abortActive()
    abortRef.current = controller
    busyRef.current = true
    setPending(store)
    setStoreToken(null)
    setTicket(null)
    setMessage(null)
    setRetry(null)
    setCopyFallback(false)
    grantWritesRef.current += 1
    try {
      const result = await app.request<unknown>('apple-app/altstore-grants', {
        method: 'POST',
        cache: 'no-store',
        redirect: 'error',
        signal: controller.signal,
        body: JSON.stringify({
          buildNumber: capturedRelease.buildNumber,
          sha256: capturedRelease.sha256,
        }),
      })
      if (!stillCurrent(captured) || abortRef.current !== controller) {
        reconcileGrants()
        return
      }
      const grant = validateAppleStoreGrant(
        result,
        { buildNumber: capturedRelease.buildNumber, sha256: capturedRelease.sha256 },
        Date.now(),
      )
      if (!grant) {
        setMessage('The private store link could not be created. Download the IPA or tap Retry.')
        setRetry({ kind: store })
        return
      }
      const sourceUrl = makeSourceUrl(grant.sourcePath, captured.origin)
      const href = makeStoreLink(
        store === 'sidestore' ? 'sidestore' : legacy ? 'altstore' : 'altstore-classic',
        grant.sourcePath,
        captured.origin,
      )
      if (!sourceUrl || !href) {
        setMessage('The private store link was not valid. Download the IPA or tap Retry.')
        setRetry({ kind: store })
        return
      }
      setStoreToken({
        sourcePath: grant.sourcePath,
        sourceUrl,
        expiresAt: grant.expiresAt,
        visibleUntil: Math.min(grant.expiresAt, Date.now() + HANDOFF_VISIBLE_MS),
        grantId: grant.id,
        store,
        legacyAltstore: legacy,
      })
      void queryClient.invalidateQueries({
        queryKey: ['apple-app-altstore-grants', app.profile?.accountId, app.profile?.id],
      })
      const storeName = store === 'sidestore' ? 'SideStore' : 'AltStore'
      try {
        openSystemUrl(href)
        setMessage(
          `Handed to ${storeName}. Confirm adding the source in the store. The private link works until ${formatExpiry(grant.expiresAt)}.`,
        )
      } catch {
        setMessage(
          `The ${storeName} handoff was blocked. Open this page in Safari, then tap Continue in ${storeName} or copy the source link.`,
        )
      }
    } catch (error) {
      if (!stillCurrent(captured) || abortRef.current !== controller) {
        reconcileGrants()
        return
      }
      if (error instanceof ApiError && error.status === 409) {
        setMessage('The available release changed. Tap Add to AltStore or Add to SideStore again.')
        setRetry({ kind: store })
        await releaseQuery.refetch().catch(() => {})
      } else {
        setMessage('The private store link could not be created. Download the IPA or tap Retry.')
        setRetry({ kind: store })
      }
    } finally {
      grantWritesRef.current -= 1
      if (abortRef.current === controller) abortRef.current = null
      if (stillCurrent(captured)) {
        busyRef.current = false
        setPending(null)
      }
    }
  }

  const revokeGrant = async (id: string) => {
    if (busyRef.current || pending || !/^[0-9a-f]{32}$/.test(id)) return
    const captured = capture()
    const controller = new AbortController()
    abortActive()
    abortRef.current = controller
    busyRef.current = true
    setPending(`revoke:${id}`)
    setMessage(null)
    setRetry(null)
    grantWritesRef.current += 1
    try {
      await app.request<unknown>(`apple-app/altstore-grants/${id}`, {
        method: 'DELETE',
        cache: 'no-store',
        redirect: 'error',
        signal: controller.signal,
      })
      if (!stillCurrent(captured) || abortRef.current !== controller) {
        reconcileGrants()
        return
      }
      setStoreToken((current) => (current?.grantId === id ? null : current))
      await queryClient.invalidateQueries({
        queryKey: ['apple-app-altstore-grants', app.profile?.accountId, app.profile?.id],
      })
      setMessage('Private store access revoked.')
    } catch (error) {
      if (!stillCurrent(captured) || abortRef.current !== controller) {
        reconcileGrants()
        return
      }
      if (error instanceof ApiError && error.status === 409) {
        setMessage('The available release changed. Refresh and try revoking again.')
      } else {
        setMessage('The private store link could not be revoked. Tap Retry to try again.')
        setRetry({ kind: 'revoke', id })
      }
    } finally {
      grantWritesRef.current -= 1
      if (abortRef.current === controller) abortRef.current = null
      if (stillCurrent(captured)) {
        busyRef.current = false
        setPending(null)
      }
    }
  }

  const copySource = async (sourceUrl: string) => {
    const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined
    if (!clipboard?.writeText) {
      setCopyFallback(true)
      setMessage('Copying is not available here. Select the source link below.')
      return
    }
    try {
      await clipboard.writeText(sourceUrl)
      setCopyFallback(false)
      setMessage('Source link copied.')
    } catch {
      setCopyFallback(true)
      setMessage('Copying the source link failed. Select the source link below.')
    }
  }

  const runRetry = () => {
    if (!retry || busyRef.current) return
    if (retry.kind === 'install') {
      if (release.manifestPath) void install()
    } else if (retry.kind === 'altstore' || retry.kind === 'sidestore') void addToStore(retry.kind)
    else void revokeGrant(retry.id)
  }

  const channelCopy =
    release.distributionKind === 'adhoc'
      ? 'This iPhone or iPad must be registered for this build.'
      : release.distributionKind === 'enterprise'
        ? 'For eligible organization-enrolled devices. You may need to trust your organization in Settings before opening Lantern.'
        : 'A re-signable IPA for AltStore Classic or SideStore on your own device. Free Personal Team provisioning expires after seven days.'

  const ticketVisible = !!ticket && ticket.expiresAt > Date.now() && ticket.visibleUntil > Date.now()
  const storeTokenVisible = !!storeToken && storeToken.expiresAt > Date.now() && storeToken.visibleUntil > Date.now()

  return (
    <section className="settings-section apple-download">
      <div className="settings-section-title">
        <h2>Get Lantern for iPhone &amp; iPad</h2>
      </div>
      <div className="settings-card">
        <div className="setting-row">
          <div>
            <p className="apple-download-summary">
              Version {release.versionName} · iOS {release.minOSVersion} or later · {formatSize(release.sizeBytes)} MiB
            </p>
            <p>{channelCopy}</p>
          </div>
          <div className="apple-download-actions">
            {otaAvailable &&
              (appleMobile ? (
                <button
                  className="button primary compact"
                  disabled={pending !== null}
                  onClick={() => void install()}
                >
                  Install on iPhone / iPad
                </button>
              ) : (
                <p className="apple-download-hint">Open this page in Safari on the registered device.</p>
              ))}
            <a
              className="button secondary compact"
              href={release.ipaPath}
              download
              referrerPolicy="no-referrer"
              rel="noreferrer"
            >
              Download IPA
            </a>
          </div>
        </div>
        {sideload && (
          <div className="setting-row">
            <div>
              <h3>Add through AltStore or SideStore</h3>
              {storeSourceAvailable ? (
                <p>
                  Anyone with this private link can download future Lantern builds until it expires or you revoke it.
                </p>
              ) : (
                <p>
                  Private store updates are unavailable on this server. Download the IPA and add it manually in
                  AltStore or SideStore.
                </p>
              )}
              {storeSourceAvailable && (
                <label className="apple-download-option">
                  <input
                    type="checkbox"
                    checked={legacyAltstore}
                    onChange={(event) => setLegacyAltstore(event.target.checked)}
                  />
                  Use legacy AltStore link
                </label>
              )}
            </div>
            {storeSourceAvailable && (
              <div className="apple-download-actions">
                <button
                  className="button secondary compact"
                  disabled={pending !== null}
                  onClick={() => void addToStore('altstore')}
                >
                  Add to AltStore
                </button>
                <button
                  className="button secondary compact"
                  disabled={pending !== null}
                  onClick={() => void addToStore('sidestore')}
                >
                  Add to SideStore
                </button>
              </div>
            )}
          </div>
        )}
        {storeToken && storeTokenVisible && (
          <div className="setting-row">
            <div>
              <h3>{storeToken.store === 'sidestore' ? 'Continue in SideStore' : 'Continue in AltStore'}</h3>
              <p>
                The private source link works until {formatExpiry(storeToken.expiresAt)}. Opening the store still
                requires your confirmation there.
              </p>
            </div>
            <div className="apple-download-actions">
              {manualStoreHref && (
                <a
                  className="button primary compact"
                  href={manualStoreHref}
                  referrerPolicy="no-referrer"
                  rel="noreferrer"
                >
                  {storeToken.store === 'sidestore' ? 'Continue in SideStore' : 'Continue in AltStore'}
                </a>
              )}
              <button className="button secondary compact" onClick={() => void copySource(storeToken.sourceUrl)}>
                Copy source link
              </button>
            </div>
            {copyFallback && (
              <div className="apple-download-actions">
                <input
                  ref={copyInputRef}
                  type="text"
                  readOnly
                  aria-label="Private source link"
                  value={storeToken.sourceUrl}
                  onFocus={(event) => event.currentTarget.select()}
                />
                <button
                  className="button secondary compact"
                  onClick={() => {
                    copyInputRef.current?.focus()
                    copyInputRef.current?.select()
                  }}
                >
                  Select source link
                </button>
              </div>
            )}
          </div>
        )}
        {ticket && ticketVisible && (
          <div className="setting-row">
            <div>
              <h3>Installation link ready</h3>
              <p>
                Tap Continue installation if iOS did not open the system installer. This link expires at{' '}
                {formatExpiry(ticket.expiresAt)} and does not confirm that installation succeeded.
              </p>
            </div>
            <div className="apple-download-actions">
              <a
                className="button primary compact"
                href={ticket.href}
                referrerPolicy="no-referrer"
                rel="noreferrer"
              >
                Continue installation
              </a>
            </div>
          </div>
        )}
        <div className="setting-row">
          <div>
            <h3>Active store links</h3>
            <p>Manage private store links for this profile. Revoking removes access to future builds.</p>
            {grantsFailed ? (
              <p className="apple-download-message" role="alert">
                Active store links could not be loaded.
              </p>
            ) : grantsLoading ? (
              <p>Loading active store links…</p>
            ) : activeGrantItems.length > 0 ? (
              <ul className="apple-download-grants">
                {activeGrantItems.map((item: AppleStoreGrantItem) => (
                  <li key={item.id}>
                    <span>Expires {formatExpiry(item.expiresAt)}</span>
                    <button
                      className="button secondary compact"
                      disabled={pending !== null}
                      onClick={() => void revokeGrant(item.id)}
                    >
                      Revoke
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p>No active store links.</p>
            )}
          </div>
          <div className="apple-download-actions">
            <button
              className="button secondary compact"
              disabled={pending !== null || grantsQuery.isFetching}
              onClick={() => void grantsQuery.refetch()}
            >
              Refresh links
            </button>
          </div>
        </div>
        {message && (
          <div className="setting-row">
            <p className="apple-download-message" role="status">
              {message}
            </p>
            {retry && (
              <div className="apple-download-actions">
                <button className="button secondary compact" disabled={pending !== null} onClick={runRetry}>
                  Retry
                </button>
              </div>
            )}
          </div>
        )}
        {connectUrl && (
          <div className="setting-row">
            <p>
              After installing, open Lantern to connect to this server. Pairing with this server still requires
              approval in Connect a device.
            </p>
            <a
              className="button secondary compact"
              href={connectUrl}
              referrerPolicy="no-referrer"
              rel="noreferrer"
            >
              Open Lantern
            </a>
          </div>
        )}
      </div>
    </section>
  )
}
