# Single sign-on (OpenID Connect) and Jellyfin app approval

Lantern can let households sign in through one operator-chosen OpenID Connect provider, such as
Authentik, Authelia or Keycloak. It is off by default. Native usernames, passwords, profiles, PINs,
device sign-ins and the local recovery command keep working unchanged, with or without it.

The same slice adds **Connect a Jellyfin app**: a native screen that approves a Jellyfin app's Quick
Connect code for the profile that is signed in and unlocked in the browser.

Code: `src/server/identity-provider.ts` (flows, routes, storage), `identity-provider-oidc.ts`
(protocol), `identity-provider-config.ts` (configuration); `src/lib/identity-provider.ts`;
`src/components/identity-provider.tsx`, `src/components/jellyfin-quick-connect.tsx`. Quick Connect
helpers live in `src/server/jellyfin-compat/auth.ts` and `router.ts`. Tests:
`tests/identity-provider.test.ts`, `tests/jellyfin-quick-connect.test.ts`, helpers
`tests/helpers/identity-provider*.ts`.

## Protocol

Standard OpenID Connect authorization code flow with PKCE (S256), implemented with
[`oauth4webapi`](https://github.com/panva/oauth4webapi) 3.8.8 (exact pin, no dependencies,
OpenID-certified relying-party library). Nothing in Lantern is specific to one provider, and Lantern
never sees or handles a provider password.

- **Discovery**: `<issuer>/.well-known/openid-configuration`. The reported `issuer` must equal
  `LANTERN_OIDC_ISSUER` exactly; the metadata must offer `code` and S256. Metadata is cached for one
  hour per running server.
- **Discovered endpoints** (authorization, token, JWKS) must be https, or loopback http only when
  the configured issuer and callback are loopback http; endpoints with credentials, fragments or any
  other scheme (`javascript:`, `data:`, …) make discovery fail (`502`), so a provider can never hand
  the browser an executable or downgraded address. The sign-in page also navigates only to http(s).
- **Every attempt** gets fresh `state`, `nonce` and PKCE verifier. The state is stored only as a
  SHA-256 digest; the verifier and nonce are deleted when the callback consumes the attempt. Attempts
  last 10 minutes and are capped at 200 pending.
- **Browser binding**: starting an attempt sets an `HttpOnly`, `SameSite=Lax` cookie
  `lantern_oidc_browser` scoped to `/api/auth/oidc` (Secure when the callback is https). The callback
  must present the same cookie, so a callback link sent to someone else cannot sign them in to the
  sender's account and vice versa.
- **Callback**: the attempt is deleted atomically before anything else (a replayed or concurrent
  callback finds nothing). Lantern then checks the authorization response (`state`, `iss`), redeems
  the code at the token endpoint, and validates the ID token: signature against the issuer's JWKS
  (`validateApplicationLevelSignature`, required in addition to the claims checks), `iss`, `aud`
  (`azp` when several audiences), `exp`/`iat`, `nonce`, and `auth_time` when fresh proof was asked
  for. Unsigned and HMAC tokens are refused.
- **Transport bounds**: every provider request has a 5-second timeout, a 256 KiB response limit,
  and never follows redirects (so the client secret is never forwarded). Plain http is accepted only
  when both the issuer and the callback are loopback addresses.
- **Keys**: the JWKS is cached for at most 5 minutes. A token signed with an unknown `kid` makes
  `oauth4webapi` download the JWKS again only if the cached copy is at least 60 seconds old; after a
  refused token Lantern also drops its cached provider, so the next attempt downloads keys afresh. A
  key the provider removes can therefore still verify tokens for up to 5 minutes.
- **Never kept**: authorization codes, access, refresh and ID tokens are discarded after the
  callback and never logged. Only the issuer and subject identify the person. Provider tokens never
  become Lantern credentials: a successful callback creates an ordinary native device sign-in.

## Configuration

| Variable                     | Meaning                                                                                                                  |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `LANTERN_OIDC`               | `on` to enable. Unset or `off`: no routes, no tables, no provider requests.                                              |
| `LANTERN_OIDC_ISSUER`        | Exact issuer identifier, e.g. `https://auth.example/application/o/lantern/` (trailing slash as the provider reports it). |
| `LANTERN_OIDC_CLIENT_ID`     | Client ID registered at the provider.                                                                                    |
| `LANTERN_OIDC_CLIENT_SECRET` | Secret of a confidential client (recommended). Leave empty for a public client.                                          |
| `LANTERN_OIDC_CLIENT_AUTH`   | `client_secret_basic` (default with a secret), `client_secret_post`, or `none` (default without a secret).               |
| `LANTERN_OIDC_REDIRECT_URI`  | Exact public callback, `https://<lantern>/api/auth/oidc/callback`. Its origin is the only origin used for sign-in.       |
| `LANTERN_OIDC_NAME`          | Button label, e.g. `Authentik`. Default `single sign-on`.                                                                |
| `LANTERN_OIDC_SCOPES`        | Space-separated; must include `openid`. Default `openid profile`.                                                        |
| `LANTERN_OIDC_CREATE_GROUP`  | Optional. Unknown people whose ID token lists this exact group get a new, unprivileged household. Unset: never create.   |
| `LANTERN_OIDC_GROUPS_CLAIM`  | ID-token claim holding groups (default `groups`).                                                                        |
| `LANTERN_OIDC_SESSION_HOURS` | Lifetime of a sign-in made through the provider, 1-720 hours (default 720, the native 30 days).                          |

Invalid values never break Lantern: the sign-in button is hidden, `/api/auth/oidc/*` answers `503`,
and password sign-in continues. The callback origin is taken only from `LANTERN_OIDC_REDIRECT_URI`;
`Host`, `X-Forwarded-Host` and `X-Forwarded-Proto` are ignored. Starting sign-in from another origin
returns `409` with `code: "identity-provider-origin"`, and the page moves to the configured origin.

Provider set-up, in each case a standard OIDC client with authorization code + PKCE and the exact
redirect URI above:

- **Authentik**: OAuth2/OpenID provider, client type confidential, signing key set (RS256 or ES256).
  The issuer is `https://<authentik>/application/o/<slug>/`. Groups are in the `profile` scope.
- **Authelia**: `identity_providers.oidc.clients` entry with `authorization_policy`, `require_pkce:
true`, `pkce_challenge_method: S256`, `token_endpoint_auth_method: client_secret_basic`. Add the
  `groups` scope if group creation is used.
- **Keycloak**: confidential OpenID Connect client, standard flow, PKCE S256. The issuer is
  `https://<keycloak>/realms/<realm>`. Add a "Group Membership" mapper (full path off) to the ID token
  if group creation is used.

Lantern does not use the userinfo endpoint, email addresses, LDAP, SAML or SCIM.

## Who an identity belongs to

An identity is the pair (issuer, subject). It is bound to exactly one native household and a
household has at most one identity per issuer (`identity_provider_links`, primary key issuer+subject,
unique account+issuer). Nothing is ever linked by a matching username, display name or email. Bindings
are made only in these ways:

1. **The owner links it.** The household owner, signed in with the household password on an
   unlocked owner profile, chooses Link and re-enters the password. The provider is asked to show its
   login (`prompt=login`). The callback must arrive on the same browser device, for the same owner
   profile, with the household password unchanged.
2. **An administrator invites it.** A native administrator (household password required) creates a
   one-time invitation for a household; the link `…/signin?sso-invitation=<token>` is valid for
   24 hours, stored only as a digest, and replaced by a newer invitation. The first provider account
   that completes it is linked. This is the way to give single sign-on to households without a usable
   password, including accounts moved from Jellyfin that are still waiting for their first sign-in.
3. **The creation policy creates it** (only when `LANTERN_OIDC_CREATE_GROUP` is set). A person whose
   ID token lists the group and who has no binding gets a new household: never an administrator,
   requests and recording off, no Lantern password, username from `preferred_username` when it is free
   and well-formed, otherwise `sso-<random>`. An existing username is never reused. If a household
   created this way still exists but was unlinked, nothing new is created.

Refusals change nothing: an identity already bound elsewhere, a household that already has one, a
disabled household (checked again inside the final transaction, so a household disabled while the
provider answers is refused), an expired or reused attempt, or an unknown person
(`/signin?sso=not-linked`). Provider groups and claims never grant native administration or
permissions; those stay in Lantern's Access settings.

A changed `LANTERN_OIDC_ISSUER` is a different provider: existing bindings do not apply to it, even
when a subject happens to be the same.

Returning from the provider is a full page load. When the household has several profiles, Lantern's
existing privacy rule shows the profile picker again and then opens Home, so the `?sso=` notice on
**Your household** is not seen after a link or confirmation; the outcome itself is stored and shown on
the household card (linked state, or the password form while a fresh proof is valid).

## Native sessions, revocation and provider logout

A successful sign-in through the provider creates the same native device sign-in a password creates:
profile choice, profile PINs, age limits, device list, Sign out, Sign out other devices and expiry all
apply. Its lifetime is the shorter of the native 30 days and `LANTERN_OIDC_SESSION_HOURS`.

- **Native revocation is immediate**: signing a device out, unlinking, an administrator disabling the
  household, or an operator password reset ends access on the next request.
- **Unlinking** (owner with household password, or administrator) removes the binding and signs out
  the household's other devices; the device doing it stays signed in.
- **Provider logout or disabling the person at the provider is not propagated.** It prevents new
  sign-ins through the provider; devices already signed in stay signed in until they are signed out in
  Lantern or their sign-in expires (at most `LANTERN_OIDC_SESSION_HOURS`). Lantern implements no
  back-channel or front-channel logout and does not poll the provider.

## Fresh proof for households without a password

Signing in through the provider is not the household password. Actions that need the household
password (profile and device management, TV pairing, password change, administration) keep needing
it. A household created by the provider, or linked by invitation without a password, sets one first:

1. On **Your household**, the owner chooses **Confirm with <provider>**. Lantern starts a flow with
   `prompt=login` and `max_age=0`.
2. The ID token must carry an `auth_time` no older than the start of that attempt (30-second clock
   tolerance) and the **same** issuer and subject that are bound to the household. Another person's
   account is refused (`mismatch`).
3. Lantern records a proof for that browser device, household and owner profile, valid five minutes
   and usable once. Within that time the owner sets a household password (8-256 characters). This
   rotates the device cookie and records `identity-provider-password-set`.

Afterwards the normal native password actions apply, unchanged. A household that already has a
password uses Change password instead. Accounts still waiting for their Jellyfin activation
(`jellyfin-migration-pending:` sentinel) cannot set a password this way; an administrator finishes
them with the existing Access reset.

**Local recovery** stays available without the provider: `bun run account:reset --username <username>` (the
existing operator CLI; the password is read from stdin) sets a password for any native household, including households that only
signed in through the provider, and signs out all of its devices.

## Connect a Jellyfin app (Quick Connect approval)

When the Jellyfin-compatible API and its Quick Connect are on (`LANTERN_JELLYFIN_COMPAT=on`,
`LANTERN_JELLYFIN_COMPAT_QUICK_CONNECT` not `off`), **Library and settings** shows **Connect a
Jellyfin app** for any signed-in, unlocked profile. It uses the existing Quick Connect protocol of the
compatible API (`docs/jellyfin-compatibility.md`); there is no second pairing mechanism.

1. The Jellyfin app shows a six-digit code (`QuickConnect/Initiate`).
2. The person enters it. Lantern looks it up and shows the app name and version, the device name,
   when it asked and when the code expires, and the profile that will be approved. Nothing is approved
   by the lookup.
3. **Approve for <profile>** approves exactly that pending request for exactly that profile. The
   app then completes sign-in (`Users/AuthenticateWithQuickConnect`), appears under household devices
   as `Jellyfin · <app> · <device>`, and can be signed out there.

Rules, enforced by the server:

- Native browser requests need the device cookie, `X-Lantern-Request: 1`, a same-origin `Origin`, and
  `X-Lantern-Profile` equal to the profile currently active on the device. If the profile changed in
  another tab after the lookup, the approval is refused (`409`) and the page returns to the picker; it
  never approves whichever profile is active meanwhile.
- The lookup returns a binding for the pending request. Approval must present it
  (`X-Lantern-Quick-Connect`); if the code expired and was reissued to a different app, approval is
  refused (`409`).
- PIN profiles must have been unlocked on that browser first. Disabled profiles, expired codes (10
  minutes) and already-approved codes are refused. Lookups and approvals share a limit of 10 per
  minute per profile (`429`).
- No compatibility token is created for, or visible to, the browser. Official clients that approve
  with their own token keep the plain Jellyfin form (no native headers); the lookup is only for
  native browser sessions (`405` with a token).
- The bootstrap flag `jellyfinQuickConnect` only reports whether this works. Computing it never fails
  the bootstrap and never stores compatibility settings when the adapter or Quick Connect is off or
  misconfigured.

Jellyfin apps that only offer a username and password use the household's Lantern username and
password. A household that only signs in through the provider first sets a household password (see
above) or uses Quick Connect. The provider itself is never asked to accept a password. Existing
sessions of a real Jellyfin server are not portable to Lantern.

## Contracts, before and after

Default off, every existing contract is unchanged. All additions are additive.

**API** (all under the native API; mutating calls need `X-Lantern-Request: 1` and same origin):

| Route                                          | Who                                                                     | Result                                                           |
| ---------------------------------------------- | ----------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `POST /api/auth/oidc/start`                    | anyone (`sign-in`, `invitation`); owner (`link` + password, `password`) | `{ authorizationUrl }` + browser-binding cookie                  |
| `GET /api/auth/oidc/callback`                  | the provider redirect                                                   | `303` to `/`, `/profiles`, `/household?sso=…` or `/signin?sso=…` |
| `GET /api/auth/oidc/household`                 | active profile                                                          | `{ provider, account }` (account only for an owner)              |
| `POST /api/auth/oidc/password`                 | owner with a fresh proof                                                | bootstrap + rotated device cookie                                |
| `POST /api/auth/oidc/unlink`                   | owner + household password                                              | bootstrap                                                        |
| `GET /api/auth/oidc/manage`                    | native administrator                                                    | `{ accounts: [...] }`                                            |
| `POST /api/auth/oidc/manage/invitation`        | administrator + password                                                | `201 { url, expiresAt }`                                         |
| `POST /api/auth/oidc/manage/invitation/cancel` | administrator + password                                                | `{ accounts }`                                                   |
| `POST /api/auth/oidc/manage/unlink`            | administrator + password                                                | `{ accounts }`                                                   |

Before: these paths returned `404 Unknown endpoint` (POST) or `401` (GET). After, with the provider
off: `404`; misconfigured: `503`. Callback outcomes in `?sso=`: `linked`, `password`, `denied`,
`unavailable`, `failed`, `expired`, `browser`, `not-linked`, `disabled`, `conflict`, `mismatch`.

`GET /api/bootstrap` gains `identityProvider: { name, origin } | null` and `jellyfinQuickConnect:
boolean`.

Jellyfin-compatible additions (Lantern extensions, native browser sessions only):
`GET /jellyfin/QuickConnect/Authorize?code=` returns `{ Code, AppName, AppVersion, DeviceName,
DateAdded, ExpiresAt, Binding, ProfileId, ProfileName }`. `POST …/QuickConnect/Authorize` with the
native cookie now also requires `X-Lantern-Profile` and `X-Lantern-Quick-Connect`; before, the cookie
form approved the active profile without either. The token form is unchanged.

**Stored** (created on the first `/api/auth/oidc` request while enabled):

```sql
identity_provider_links (issuer, subject, account_id → accounts, method 'owner'|'invitation'|'created',
  created_by, created_at, last_sign_in_at; PK(issuer,subject), UNIQUE(account_id,issuer))
identity_provider_attempts (state_hash PK, purpose, browser_hash, verifier, nonce, issuer, client_id,
  redirect_uri, device_token, account_id, profile_id, credential_hash, invitation_hash, created_at, expires_at)
identity_provider_invitations (token_hash PK, account_id UNIQUE → accounts, created_by, created_at, expires_at)
identity_provider_proofs (device_token, account_id → accounts, profile_id, issuer, subject, verified_at,
  expires_at; PK(device_token,account_id))
```

Created households store `password = 'identity-provider:no-local-password:<random>'` (never a valid
hash) and `external_id = 'identity-provider:<sha256(issuer, subject)>'`. Identity events:
`identity-provider-signed-in`, `-linked`, `-unlinked`, `-invitation-created`, `-invitation-cancelled`,
`-invitation-claimed`, `-account-created`, `-reauthenticated`, `-password-set`, `-sign-in-refused`
(detail: provider name only). A restore from backup deletes pending attempts, proofs and invitations;
bindings stay.

## Moved Jellyfin accounts

An invitation can bind a household that is still waiting for its first Jellyfin-verified sign-in.
That household can then sign in through the provider without Jellyfin; its pending activation is not
marked claimed and no password is invented.

The migration status (`activations[].signInProvider`) and final report (`signsInWithProvider`) count
such a household as able to sign in without Jellyfin only while single sign-on is currently on and
valid, its binding is for the **currently configured** issuer, and the household is enabled
(`identityProviderSignInRoutes(store)`). A saved binding alone is not enough: with the provider off,
misconfigured or pointed at another issuer, or after unlinking or disabling, the household is listed
again under "still need Jellyfin" or "need a Lantern password". The report adds a limit noting that
this independence lasts only while the same provider stays enabled.

## Verification

Tests use the real native request handler, an on-disk SQLite database, and a controlled local OpenID
provider with real RS256/ES256 keys and JWKS (`tests/helpers/identity-provider-issuer.ts`): linking,
two households, matching names that must not link, issuer change, replay, concurrent callbacks,
browser binding, code injection (PKCE), wrong nonce, audience, issuer, signature, key, algorithm and
expiry, key rotation, provider outage and timeout, disabled households before and during the callback,
device revocation, invitations, group creation, fresh proof, local recovery and unlinking; Quick
Connect preview/approval, stale profile, reused code, expiry, attempt limit, PIN, disabled profile,
revocation, the official token form, and approval from a browser signed in through the provider.
No real provider, Jellyfin server or credentials were used.
