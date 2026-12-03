import { useQuery } from '@tanstack/react-query'
import { useApp } from '../lib/client'

type AndroidRelease = {
  schemaVersion: number
  packageName: string
  versionCode: number
  versionName: string
  sizeBytes: number
  sha256: string
  apkPath: string
}

function validRelease(value: AndroidRelease | null | undefined): value is AndroidRelease {
  return (
    !!value &&
    value.schemaVersion === 1 &&
    value.packageName === 'local.lantern.client' &&
    Number.isInteger(value.versionCode) &&
    value.versionCode >= 1 &&
    value.versionCode <= 2_100_000_000 &&
    typeof value.versionName === 'string' &&
    /^[a-zA-Z0-9._+-]{1,64}$/.test(value.versionName) &&
    Number.isInteger(value.sizeBytes) &&
    value.sizeBytes > 0 &&
    value.sizeBytes <= 256 * 1024 * 1024 &&
    typeof value.sha256 === 'string' &&
    /^[0-9a-f]{64}$/.test(value.sha256) &&
    value.apkPath === `/api/android-app/${value.versionCode}-${value.sha256}.apk`
  )
}

export function AndroidDownloadSection() {
  const app = useApp()
  const release = useQuery({
    queryKey: ['android-app-release', app.profile?.id],
    queryFn: ({ signal }) =>
      app.request<AndroidRelease>('android-app/release', { cache: 'no-store', signal }),
    enabled: !!app.profile && !app.needsPicker && app.profile.accountId !== 'demo-household',
    retry: false,
    gcTime: 0,
    refetchOnMount: 'always',
  })
  if (
    !app.profile ||
    app.needsPicker ||
    app.profile.accountId === 'demo-household' ||
    release.isError ||
    !validRelease(release.data)
  )
    return null

  const size = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(
    release.data.sizeBytes / 1024 / 1024,
  )
  const connect =
    typeof window !== 'undefined' &&
    window.location.protocol === 'https:' &&
    /\bAndroid\b/i.test(window.navigator.userAgent)
      ? `lantern://connect?server=${encodeURIComponent(window.location.origin)}`
      : null

  return (
    <section className="settings-section">
      <div className="settings-section-title">
        <h2>Get Lantern for Android</h2>
      </div>
      <div className="settings-card">
        <div className="setting-row">
          <div>
            <h3>Version {release.data.versionName}</h3>
            <p>Android phones, tablets and TVs · {size} MiB</p>
          </div>
          <a className="button secondary compact" href={release.data.apkPath} download>
            Download Android app
          </a>
        </div>
        {connect && (
          <div className="setting-row">
            <p>After installing, open Lantern to connect to this server.</p>
            <a className="button secondary compact" href={connect}>
              Open Lantern
            </a>
          </div>
        )}
      </div>
    </section>
  )
}
