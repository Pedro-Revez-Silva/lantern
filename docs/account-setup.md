# Setup links for moved households

A household that **Move from Jellyfin** created has no Lantern password yet. Its owner can sign in the first time with their Jellyfin password while Jellyfin is still running. A **setup link** lets them choose a Lantern password instead, with or without Jellyfin, so Jellyfin can be switched off without leaving anyone unable to sign in.

## Who gets one

A household can get a setup link only while all of these are true:

- it has a Jellyfin migration activation in state `pending` or `needs-password`;
- its stored password is still exactly the placeholder recorded for that activation (nobody has claimed it with Jellyfin, reset it, recovered it or set one through single sign-on);
- it is enabled and is not the demo household;
- its owner profile is still linked to the same Jellyfin user.

The same rule, without the enabled and link checks, decides who is listed as **waiting for a first sign-in** in Settings → Move from Jellyfin and in the migration report. An administrator reset (`POST /api/manage/accounts/:id/password`), the operator recovery command (`bun run account:reset`) or a completed setup link therefore removes a person from those lists. The stored activation state is not changed.

Jellyfin's `HasPassword` is not trusted: recent Jellyfin versions always report it as true. Every waiting household can get a link whatever it says, and an empty Jellyfin password still never claims an account.

## Creating and cancelling

Settings → Move from Jellyfin → **Waiting for a first sign-in** shows **Create setup link** (or **New setup link**) and **Cancel setup link** for each waiting household. Both ask for your own household password.

| Request                                                                  | Who                                                                         | Result                                                                                                  |
| ------------------------------------------------------------------------ | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `POST /api/manage/account-setup/:accountId/invitation {password}`        | unrestricted native administrator (manager profile, no age limit), not demo | `201 {accountId, token, expiresAt}`; `409` if the household is not eligible; `403` for a wrong password |
| `POST /api/manage/account-setup/:accountId/invitation/cancel {password}` | same                                                                        | `200 {accountId}`; `404` if no working link exists                                                      |

The token is 64 hexadecimal characters from 32 random bytes. Lantern stores only its SHA-256 digest, together with the household, the Jellyfin server and user of its activation, a digest of the placeholder password and the issuing profile. The raw token is in the `201` reply only; it is never stored, logged or shown again. A household has at most one link: creating a new one replaces the old one, which stops working. A link lasts exactly 24 hours.

The page builds the link as `https://<this Lantern>/signin#setup=<token>`. The token is in the fragment, so browsers do not send it to the server, to proxies or in a `Referer`. Send it to the person privately; Lantern does not send e-mail.

## Using a link

Opening the link shows **Choose your password.** on the sign-in page. The page reads the fragment once, removes it from the address bar and keeps the token in memory. The person types a new password twice and the page sends `POST /api/auth/setup {token, password}`.

The endpoint needs no session. It is rate limited to 60 attempts a minute in total and 5 a minute per token, replies `Cache-Control: private, no-store` and answers every unusable link with the same `404`, so it reveals nothing about accounts. A password must be 8 to 256 characters, the same rule as other native passwords.

In one transaction Lantern then checks again that the link exists, has not expired, still matches the household's activation, placeholder and Jellyfin link, that the household was not disabled after the link was made (even if it was enabled again) and that the issuer is still an unrestricted administrator. It replaces the placeholder with a scrypt hash only if the placeholder is still there, deletes the link, signs the household out of every device and records `account-setup-completed`. The reply is `{username}`; the page then shows the normal sign-in form with that username filled in. Nothing signs the person in automatically. Administrator rights, profiles, PINs, preferences, library access and request permissions do not change.

A link stops working when it is used, replaced, cancelled or expires, or when the household is claimed with Jellyfin, reset, recovered, disabled, its activation is stopped, or its owner profile is linked to another Jellyfin user. While its issuer is no longer an unrestricted administrator it is refused.

## Records

`account_setup_invitations` is created on the first link. Identity events: `account-setup-invitation-created` (detail `expiresAt`), `account-setup-invitation-cancelled`, `account-setup-completed`. None of them contains the token or a password.
