/**
 * Archive-wide exclusion between an online backup and reviewed byte removal.
 * Keep this module independent of Store/app imports: the offline operator CLI
 * takes the same lock as a server. Ordinary capture and playback do not take
 * this lock; their narrower durable media claims protect the actual assets.
 *
 * The immutable .owner inode is already present in every recording archive.
 * Never unlink it or unlock explicitly: an effect child may still share its
 * open-file-description after its parent has crashed.
 */
import { spawnSync } from 'node:child_process'
import { constants, openSync, closeSync, fstatSync, lstatSync, readSync } from 'node:fs'
import { resolve, join } from 'node:path'

export class RecordingArchiveLockError extends Error {
  readonly code: 'busy' | 'invalid' | 'unavailable'
  constructor(code: 'busy' | 'invalid' | 'unavailable') {
    super(
      code === 'busy'
        ? 'The recording archive is being backed up or maintained. Try again after it finishes.'
        : code === 'invalid'
          ? 'Recording archive ownership could not be verified.'
          : 'Recording archive locking is unavailable. Install the flock utility and retry.',
    )
    this.code = code
  }
}

export class RecordingArchiveLock {
  private fd: number | null = null
  private directory: number | null = null
  private root: string
  private identity: string

  constructor(root: string, identity: string, mode: 'backup' | 'removal') {
    this.root = resolve(root)
    this.identity = identity
    if (!/^[a-f0-9]{32}$/.test(identity) || !['backup', 'removal'].includes(mode))
      throw new RecordingArchiveLockError('invalid')
    try {
      this.directory = openSync(
        this.root,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      )
      // Resolve the marker against the held directory, not a possibly replaced
      // pathname. The subsequent checks also bind the operator's current path.
      this.fd = openSync(
        `/proc/self/fd/${this.directory}/.owner`,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      )
      this.check()
      const locked = spawnSync(
        'flock',
        [
          mode === 'backup' ? '--shared' : '--exclusive',
          '--nonblock',
          '--conflict-exit-code',
          '73',
          '3',
        ],
        { stdio: ['ignore', 'ignore', 'ignore', this.fd], timeout: 3000, windowsHide: true },
      )
      if (locked.status === 73) throw new RecordingArchiveLockError('busy')
      if (locked.error || locked.status !== 0) throw new RecordingArchiveLockError('unavailable')
      this.check()
    } catch (error) {
      this.close()
      throw error instanceof RecordingArchiveLockError
        ? error
        : new RecordingArchiveLockError('invalid')
    }
  }

  check = () => {
    try {
      if (this.fd === null || this.directory === null) throw new Error()
      const directory = fstatSync(this.directory, { bigint: true }),
        currentDirectory = lstatSync(this.root, { bigint: true }),
        held = fstatSync(this.fd, { bigint: true }),
        current = lstatSync(join(this.root, '.owner'), { bigint: true })
      if (
        !directory.isDirectory() ||
        !currentDirectory.isDirectory() ||
        currentDirectory.isSymbolicLink() ||
        directory.dev !== currentDirectory.dev ||
        directory.ino !== currentDirectory.ino ||
        !held.isFile() ||
        !current.isFile() ||
        current.isSymbolicLink() ||
        held.nlink !== 1n ||
        held.size < 1n ||
        held.size > 4096n ||
        held.dev !== current.dev ||
        held.ino !== current.ino
      )
        throw new Error()
      const bytes = Buffer.alloc(Number(held.size))
      if (readSync(this.fd, bytes, 0, bytes.length, 0) !== bytes.length) throw new Error()
      const marker = JSON.parse(bytes.toString('utf8'))
      if (
        !marker ||
        Object.keys(marker).length !== 2 ||
        marker.format !== 'lantern-recordings-v1' ||
        marker.id !== this.identity
      )
        throw new Error()
    } catch {
      throw new RecordingArchiveLockError('invalid')
    }
  }

  /** Only a reviewed filesystem helper may inherit this lifetime descriptor. */
  inheritedDescriptor() {
    this.check()
    const held = fstatSync(this.fd!, { bigint: true })
    return { fd: this.fd!, device: String(held.dev), inode: String(held.ino) }
  }

  close() {
    const fd = this.fd,
      directory = this.directory
    this.fd = this.directory = null
    try {
      if (fd !== null) closeSync(fd)
    } finally {
      if (directory !== null) closeSync(directory)
    }
  }
}
