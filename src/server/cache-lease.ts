import { spawnSync } from 'node:child_process'
import {
  constants,
  openSync,
  closeSync,
  fstatSync,
  lstatSync,
  readFileSync,
  ftruncateSync,
  fsyncSync,
} from 'node:fs'
import { fail } from './store.ts'

/**
 * A Linux flock belongs to the open file description, not a PID. The short
 * flock helper locks inherited fd 3; this process retains that same open file
 * description until close/crash. No helper remains running, and no PID or
 * namespace inference can release another owner's lease.
 */
export class CacheLease {
  private fd: number | null = null
  private path: string
  constructor(path: string) {
    this.path = path
    let fd: number
    try {
      fd = openSync(
        path,
        constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        0o600,
      )
    } catch {
      fail(503, 'Live cache ownership could not be verified.')
    }
    this.fd = fd!
    try {
      this.sameFile()
      const acquired = spawnSync(
        'flock',
        ['--exclusive', '--nonblock', '--conflict-exit-code', '73', '3'],
        {
          // fd 3 shares the parent's open file description, including its lock.
          stdio: ['ignore', 'ignore', 'ignore', fd!],
          timeout: 3000,
          windowsHide: true,
        },
      )
      if (acquired.status === 73)
        fail(503, 'Another server owns this live cache. Use a separate directory.')
      if (acquired.error || acquired.status !== 0)
        fail(503, 'Live cache locking is unavailable. Install the flock utility and retry.')
      this.sameFile()
      const prior = readFileSync(fd!, 'utf8')
      if (prior) {
        // The earlier v2 writer held this same flock but could leave a torn
        // JSON suffix when replacing a longer PID. Recognise only its exact
        // record shape (and possible old nonce tail), preserving unknown data.
        const v2 = /^(\{"version":2,"pid":[1-9][0-9]*,"nonce":"[a-f0-9]{32}"\})[a-f0-9"}]*$/.exec(
          prior,
        )
        if (!v2 || !Number.isSafeInteger(JSON.parse(v2[1]).pid)) {
          let record: { pid?: unknown; nonce?: unknown; version?: unknown } | null = null
          try {
            record = JSON.parse(prior)
          } catch {}
          if (
            record &&
            record.version === undefined &&
            Number.isSafeInteger(record.pid) &&
            (record.pid as number) > 0 &&
            typeof record.nonce === 'string' &&
            /^[a-f0-9]{32}$/.test(record.nonce)
          )
            fail(
              503,
              'Legacy live cache ownership is uncertain. Stop all older servers and use a new empty cache directory.',
            )
          fail(503, 'The live cache lock is invalid.')
        }
        ftruncateSync(fd!, 0)
        fsyncSync(fd!)
      }
      // New guards stay empty. No mutable metadata means no rewrite can tear,
      // and older PID-only servers refuse the empty guard instead of taking it.
      this.sameFile()
    } catch (error) {
      this.close()
      throw error
    }
  }
  /** Refuse a replaced, linked, malformed or no-longer-owned lock inode. */
  private sameFile() {
    if (this.fd == null) fail(503, 'Live cache ownership could not be verified.')
    try {
      const held = fstatSync(this.fd!),
        current = lstatSync(this.path)
      if (
        !held.isFile() ||
        !current.isFile() ||
        current.isSymbolicLink() ||
        held.nlink !== 1 ||
        current.dev !== held.dev ||
        current.ino !== held.ino ||
        held.size > 4096
      )
        fail(503, 'The live cache lock is invalid.')
    } catch {
      fail(503, 'Live cache ownership could not be verified.')
    }
  }
  assertHeld() {
    this.sameFile()
  }
  /**
   * Explicitly inherit this open-file-description into a bounded media effect.
   * The recipient must close only, never LOCK_UN. Ordinary FFmpeg/cache children
   * still inherit nothing; this is used only by reviewed filesystem helpers.
   */
  inheritedDescriptor() {
    this.sameFile()
    const held = fstatSync(this.fd!, { bigint: true })
    return { fd: this.fd!, device: String(held.dev), inode: String(held.ino) }
  }
  close() {
    if (this.fd == null) return
    const fd = this.fd
    this.fd = null
    closeSync(fd)
    // Keep the inode: unlinking a lock can split concurrent owners across two
    // different inodes. Future owners reuse this empty inode while locked.
  }
}
