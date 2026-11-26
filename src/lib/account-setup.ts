export const ACCOUNT_SETUP_LIFETIME_MS = 24 * 3600000
export const ACCOUNT_SETUP_TOKEN = /^[a-f0-9]{64}$/
export const ACCOUNT_SETUP_FRAGMENT = 'setup'
export const ACCOUNT_SETUP_MANAGE_PATH = 'manage/account-setup'
export const ACCOUNT_SETUP_PATH = 'auth/setup'

export type AccountSetupInvitation = {
  accountId: string
  token: string
  expiresAt: number
}

export type AccountSetupResult = {
  username: string
}

export function accountSetupLink(origin: string, token: string) {
  return `${origin}/signin#${ACCOUNT_SETUP_FRAGMENT}=${token}`
}

export function accountSetupFragment(fragment: string): { token: string | null } | null {
  const value = new URLSearchParams(fragment.replace(/^#/, '')).get(ACCOUNT_SETUP_FRAGMENT)
  if (value === null) return null
  return { token: ACCOUNT_SETUP_TOKEN.test(value) ? value : null }
}
