export type IdentityProviderBootstrap = { name: string; origin: string }

export type IdentityProviderStart = { authorizationUrl: string }

export type IdentityProviderHouseholdAccount = {
  id: string
  name: string
  linked: boolean
  linkedAt: number | null
  lastSignInAt: number | null
  hasLocalPassword: boolean
  movedFromJellyfin: boolean
  proofExpiresAt: number | null
}

export type IdentityProviderHousehold = {
  provider: { name: string }
  account: IdentityProviderHouseholdAccount | null
}

export type IdentityProviderAccount = {
  id: string
  name: string
  username: string
  disabled: boolean
  linked: boolean
  linkedAt: number | null
  linkMethod: 'owner' | 'invitation' | 'created' | null
  lastSignInAt: number | null
  hasLocalPassword: boolean
  pendingMigration: boolean
  invitationExpiresAt: number | null
}

export type IdentityProviderInvitation = { url: string; expiresAt: number }

export type IdentityProviderOutcome =
  | 'linked'
  | 'password'
  | 'denied'
  | 'unavailable'
  | 'failed'
  | 'expired'
  | 'browser'
  | 'not-linked'
  | 'disabled'
  | 'conflict'
  | 'mismatch'

export function identityProviderMessage(outcome: string | null, provider: string) {
  switch (outcome) {
    case 'linked':
      return `This household now signs in with ${provider}.`
    case 'password':
      return `${provider} confirmed it is you. Choose a household password within five minutes.`
    case 'denied':
      return `${provider} sign-in was cancelled. Nothing changed.`
    case 'unavailable':
      return `${provider} is unavailable right now. You can still sign in with a password.`
    case 'failed':
      return `Lantern could not verify the ${provider} sign-in. Nothing changed. Try again.`
    case 'expired':
      return 'That sign-in attempt expired or was already used. Start again.'
    case 'browser':
      return 'Finish single sign-on in the same browser where you started it.'
    case 'not-linked':
      return `This ${provider} account is not connected to a Lantern household. Sign in with your password and link it from your household, or ask your administrator for an invitation.`
    case 'disabled':
      return 'This household is disabled. Ask your administrator.'
    case 'conflict':
      return `That ${provider} account is already connected to a different household, or this household already uses another one. Nothing changed.`
    case 'mismatch':
      return `Confirm with the same ${provider} account that is linked to this household.`
    default:
      return null
  }
}
