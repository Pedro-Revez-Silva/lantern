# Legacy Jellyfin first sign-in

When `JELLYFIN_URL` is set, a username that Lantern does not know can sign in once with its Jellyfin password. Lantern checks the password with Jellyfin, ends that short-lived Jellyfin session, and creates a Lantern household with the same password. Later sign-ins use Lantern only. Without `JELLYFIN_URL`, an unknown username is refused and Jellyfin is never contacted.

## People a Jellyfin move already handled

A reviewed **Move from Jellyfin** links each person to a Lantern profile, or gives them a household waiting for its first sign-in. Such a person must sign in with their Lantern username, or use a setup link. They never get a second household by typing a different username:

- After Jellyfin accepts the password, Lantern takes the Jellyfin server id and user id from Jellyfin's answer. The server id comes from the top-level `ServerId`, or else `User.ServerId`; if both are present and differ, the answer is not trusted.
- If that server and user are linked to a Lantern profile, or have a migration household in any state (waiting, claimed or stopped, including after a password reset), sign-in is refused with "This Jellyfin account already moved to Lantern. Sign in with your Lantern username, or ask your Lantern administrator for a setup link." Nothing is created or changed, the linked profile is not signed in, and the message names no username.
- If Lantern already holds moved Jellyfin people but this answer has no trustworthy server id, sign-in is refused with "Lantern cannot confirm which Jellyfin server this account belongs to. Ask your Lantern administrator."
- The same check runs again inside the transaction that creates the household, so a link made by a move, or a second sign-in at the same moment, still refuses it.
- When the answer has a trustworthy server and user id, the new household's owner profile is linked to it in that same transaction. A later move or sign-in then recognises the person.

The same user id on a different Jellyfin server is a different person. Households created before this check keep their existing marker and are still refused a second time as before. If no move has ever run, the original behaviour is unchanged.
