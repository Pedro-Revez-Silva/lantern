import { serverOrigin } from './avplay.ts'

export type KeyManager = {
  getData(alias: { name: string }, password?: string | null): string
  removeData(alias: { name: string }): void
  saveData(
    name: string,
    data: string,
    password: string | null,
    success: () => void,
    failure: (error: unknown) => void,
  ): void
}
type Credential = { version: 1; origin: string; token: string; expiresAt: number }
const alias = { name: 'lantern.tv.device.v1' }

/** Only our application's own alias is accessed. No browser storage or plaintext-file fallback. */
export class DeviceCredentials {
  private api?: KeyManager
  private origin: string
  private pending: Promise<unknown> = Promise.resolve()
  constructor(origin: string, api?: KeyManager) {
    this.origin = serverOrigin(origin)
    this.api = api
  }
  get available() {
    try {
      return (
        !!this.api &&
        ['getData', 'removeData', 'saveData'].every(
          (method) => typeof this.api![method as keyof KeyManager] === 'function',
        )
      )
    } catch {
      return false
    }
  }
  private serialize<T>(action: () => T | Promise<T>): Promise<T> {
    const result = this.pending.then(action)
    this.pending = result.catch(() => {})
    return result
  }
  private remove() {
    if (!this.available) return false
    try {
      this.api!.removeData(alias)
      return true
    } catch (e) {
      return (e as { name?: string }).name === 'NotFoundError'
    }
  }
  read() {
    return this.serialize<Credential | null>(() => {
      if (!this.available) return null
      let raw: string
      try {
        raw = this.api!.getData(alias, null)
      } catch {
        return null
      }
      try {
        const value = JSON.parse(raw) as Credential
        if (
          value.version === 1 &&
          value.origin === this.origin &&
          /^[a-f0-9]{64}$/.test(value.token) &&
          Number.isFinite(value.expiresAt) &&
          value.expiresAt > Date.now()
        )
          return value
      } catch {
        /* Malformed records are never used for authentication. */
      }
      this.remove()
      return null
    })
  }
  remember(token: string, expiresAt: number) {
    return this.serialize(async () => {
      if (
        !this.available ||
        !/^[a-f0-9]{64}$/.test(token) ||
        !Number.isFinite(expiresAt) ||
        expiresAt <= Date.now()
      )
        return false
      if (!this.remove()) return false
      const record: Credential = { version: 1, origin: this.origin, token, expiresAt }
      try {
        await new Promise<void>((resolve, reject) =>
          this.api!.saveData(alias.name, JSON.stringify(record), null, resolve, reject),
        )
        return true
      } catch {
        this.remove()
        return false
      }
    })
  }
  forget() {
    return this.serialize(() => this.remove())
  }
}
