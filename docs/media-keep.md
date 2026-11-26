# Permanent media protection foundation

The backend registry in `src/server/media-keep.ts` records explicit keep
protections for a native title, episode, catalogue file or DVR recording. This
is a foundation for G7 lifecycle work. It has no HTTP route, product control,
automatic retention worker or filesystem deletion consumer yet. The actual
restore path still needs its pending-review cleanup hook. Nothing currently
removes media because of this registry.

A positive keep is an explicit action with an expected revision and an exact
retry identifier. Removing it requires a ten-minute review, acknowledgment and
a confirmation tied to the target, current protection and actor. Confirmation
rechecks administrator authority inside the write transaction. Replaying an
earlier action returns the current protection and identifies a superseded
receipt. The append-only change record is preserved. Disabling or demoting the
administrator who set a keep does not remove that protection.

Native administrators can manage only targets visible under their current age
limit; demo administration is refused. Public status contains catalogue names
and reviewed version labels, never filesystem paths, physical identities or
another profile's history. Reviews use those private facts only in a server-side
digest. Protecting an offline catalogue record remains possible.

The read-only guards create no tables and grant no serving or deletion rights:

- A title protects its currently associated files and episodes. An episode
  protects its files; keeping one reviewed range protects the whole combined
  physical source.
- A file keep follows its catalogue identifier and recorded device/inode
  aliases. Current title/episode protections on recorded aliases also prevent
  cleanup. A byte-identical copy with a different inode is not inferred to be
  the same source. Conservative inode reuse can overprotect a file.
- A recording keep protects that recording. Native title/episode protection
  reaches a recording only through its explicit reviewed native-episode
  snapshot, never through a matching guide title.

Removing one flag leaves all other applicable protections in force. These
guards only refuse cleanup. A future consumer must independently establish
ownership, current source identity, playback/capture inactivity and a fresh
review; an unprotected result never establishes permission to delete. Unknown
viewing history never proves inactivity.

`clearRestoredKeepReviews` and `MEDIA_KEEP_RESTORE_SQL` specify that a restore
retains keeps, audit and confirmed receipts, but discards unconfirmed release
reviews. The reference helper is tested against a SQLite backup; integration
with the production restore procedure remains pending.

`tests/media-keep.test.ts` covers direct and inherited protection, recorded
aliases, reviewed range sources, explicitly linked versus manual DVR captures,
stale/expired reviews, competing authority changes, replay, audit immutability,
DDL rollback and the backup/reference-restore rule. It uses synthetic media and
isolated databases. These checks do not establish a complete lifecycle flow or
physical-device acceptance.
