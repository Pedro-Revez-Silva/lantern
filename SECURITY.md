# Security policy

## Supported versions

Lantern is at an early stage and has no versioned releases yet. Security fixes go to the latest commit on `main` only.

| Version        | Supported |
| -------------- | --------- |
| Latest `main`  | Yes       |
| Anything older | No        |

## Report a vulnerability

Please do not open a public issue, discussion or pull request for a security problem.

Report it privately with [GitHub private vulnerability reporting](https://github.com/Pedro-Revez-Silva/lantern/security/advisories/new). Include:

- what an attacker can do, and what access they need first
- steps to reproduce it, against a test instance
- the commit you tested and how you run Lantern

Please remove passwords, API keys, playlist addresses and household names from anything you send. Test only on your own instance.

One person maintains Lantern in their spare time, so there is no guaranteed response time. You will be credited in the fix unless you ask not to be.

## Do not expose Lantern directly to the Internet

> [!WARNING]
> Never forward a router port straight to Lantern. Keep it on your home network or a VPN such as WireGuard or Tailscale. If you must reach it from outside, put an HTTPS reverse proxy in front and add request-rate limits there.

Two protections are still missing:

- **Rate limits by client address.** Sign-in attempts are limited for each username, not for each address. Someone can try many usernames, or lock a known user out for a while.
- **Browser hardening headers.** The web app does not yet send a Content Security Policy or anti-framing headers.

Lantern has not had an independent security audit. The [deployment guide](docs/deployment.md#https-reverse-proxy) shows a working proxy setup.

## Security model

Lantern is built for one household, run by someone who trusts the people they give accounts to.

**What Lantern protects**

- Every API and media request checks the signed-in household and the selected profile.
- Age limits and library access apply to media, captions and live streams, not only to what the menus show.
- Passwords and PINs are hashed with scrypt. Session and device tokens are random and stored only as hashes.
- Service credentials stay on the server. They are kept out of API replies and logs.
- FFmpeg runs without a shell, with a reduced environment and limited protocols.
- The container runs as an unprivileged user, with a read-only root filesystem and no Linux capabilities.

**What you are trusted to do**

- **Server operator:** anyone with access to the host, the container, its environment or the database has full control.
- **Administrator accounts:** they can change libraries, download settings and, when enabled, remove media.
- **Profile PINs:** these separate people inside a household. They are not a substitute for a password.
- **Configured services:** Lantern connects to the addresses you give it, including private ones.

**Settings that need care**

- `LANTERN_DEMO=true` turns on an account with a public password. Never use it with real media.
- `LANTERN_ALLOW_SIGNUP=true` makes the first person to register an administrator. Use `lanternd create-admin` instead.
- `LANTERN_JELLYFIN_COMPAT=on` accepts access tokens in web addresses, as Jellyfin apps expect. They can end up in proxy logs.
- `LANTERN_TRUSTED_PROXIES` should list only your proxy's exact address.
- Keep `deploy/runtime.env` private and out of backups you share.

## In scope

Anything that lets someone sign in without permission, see another profile's or household's data, get past an age limit, read or delete files outside the configured folders, or run commands on the server.

Please report problems in Jellyfin, FFmpeg, Radarr, Sonarr and other services to their own projects.
