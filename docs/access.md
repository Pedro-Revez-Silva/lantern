# Household access and recovery

Lantern authenticates households and keeps watching state on individual profiles. Several households can share a device. Each household has an independently expiring sign-in with its own public management ID and device label. Cookie credentials and their hashes stay outside management responses.

From **Library and settings → Manage household**, the household owner can edit names, colours, content limits, request permissions and PINs; disable or restore profiles; name or sign out devices; and change the household password. These changes require the household password. Up to twelve enabled profiles are supported. The owner profile stays enabled, and every profile remains bounded by the household’s age/request permissions. Disabled profiles keep requests, favourites, progress and history. Automatic acquisition requires an enabled, permitted interested profile.

Setting a PIN or changing profile permissions returns that profile to the picker on its devices. The picker offers **Reset PIN with household password** for a forgotten PIN. A fresh app visit selects a sole unlocked profile automatically. Multiple profiles and protected profiles show the picker. An access change during an existing visit returns to authentication/profile selection, rather than silently adopting another person’s profile.

Each household sign-in expires after at most thirty days. Login and password changes rotate the device cookie; the previous cookie stops authenticating. Reauthentication renews that household’s expiry while other attached households retain their expiry and device labels. Signing out a household on a shared TV preserves the other households. A password change keeps the current device and signs that household out elsewhere. Request handlers check current attachment, account/profile status, permissions and expiry. Client queries are cleared when the active identity changes. Transfers already in progress and buffered media may continue; new authenticated requests require a valid sign-in.

Native administrators open **Manage households** to create accounts, set age/request ceilings, rolling household quotas and approval policy, grant administrator access, disable/restore accounts and reset another household’s password. Administrator mutations require the administrator’s own household password. Password resets and disabling an account revoke that household’s sign-ins. Re-enabling an account requires a fresh login. At least one enabled native administrator must remain. Public demo credentials cannot use server administration; their explicitly simulated request controls remain available. The testing-only administration bypass is never loaded from environment configuration.

The first directly registered native household is the initial administrator. Enable registration for initial setup, create that household, then use native administration for subsequent accounts when registration is disabled. Jellyfin first-login migration creates native credentials without importing administrator authority. Existing deployments should keep their native administrator identity when enabling migration.

For a forgotten household password, another native administrator can use **Reset password**. A local operator with access to Lantern’s database can run this from the project directory:

```sh
bun run account:reset --username your-username
```

The command loads the project’s environment configuration and uses `LANTERN_DB` or `.data/lantern.sqlite`. It requires an existing database. Enter and confirm the new password at the hidden prompts. Password input uses standard input; passwords are not accepted as command arguments or environment variables. The recovery command revokes all of that household’s sign-ins and records an operator recovery event. Account status, roles, profile IDs, requests and viewing history remain as configured. The HTTP API has no equivalent password-proof bypass.

Account, profile, device and recovery changes have an identity audit trail. Passwords, PINs, password hashes and cookie credentials are excluded from event details. The household page shows recent access events; full audit pagination/export remains future work.

Existing SQLite sign-ins migrate with their original expiry. Older creation/activity times remain unknown. Real Jellyfin migration requires validating each household’s native permissions and existing user/history mappings before switching users. Deployment-level security review and real-device acceptance remain separate parity criteria. This increment was verified with native fixtures and Chromium, not a real household migration or Samsung firmware.
