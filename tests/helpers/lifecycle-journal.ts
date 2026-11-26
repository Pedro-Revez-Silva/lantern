import type { TestContext } from 'node:test'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import {
  EMPTY_LIFECYCLE_JOURNAL,
  MediaLifecycleJournal,
  lifecycleIdentity,
  type LifecycleJournalOptions,
  type QuarantineIntent,
} from '../../src/server/media-lifecycle-journal.ts'

export const check = () => {}
export const sha = async (path: string) =>
  createHash('sha256')
    .update(await readFile(path))
    .digest('hex')
export async function journalFixture(t: TestContext) {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'lifecycle-journal-'))
  const source = join(root, 'library'),
    quarantine = join(root, 'quarantine')
  await mkdir(source, { mode: 0o700 })
  await mkdir(quarantine, { mode: 0o700 })
  const path = join(source, 'episode.mkv')
  await writeFile(path, Buffer.from('generated journal fixture; not codec media\n'.repeat(100)), {
    mode: 0o600,
  })
  const options: LifecycleJournalOptions = {
    root: quarantine,
    sourceRoot: source,
    instance: 'a'.repeat(32),
    library: 'fixture',
    protectedRoots: [source],
    witness: EMPTY_LIFECYCLE_JOURNAL,
  }
  const plan: QuarantineIntent = {
    operationId: 'b'.repeat(32),
    itemId: 'c'.repeat(32),
    epoch: 1,
    action: 'quarantine',
    entries: [
      {
        slot: 'main',
        fileId: 'native-file',
        sourceRelative: 'episode.mkv',
        identity: lifecycleIdentity(await stat(path, { bigint: true })),
      },
    ],
  }
  const journals = new Set<MediaLifecycleJournal>()
  t.after(async () => {
    for (const journal of journals) await journal.close()
    await rm(root, { recursive: true, force: true })
  })
  const openJournal = async (extra: Partial<LifecycleJournalOptions> = {}) => {
    const journal = await MediaLifecycleJournal.open({ ...options, ...extra }, check)
    journals.add(journal)
    return journal
  }
  return {
    root,
    source,
    quarantine,
    path,
    options,
    plan,
    open: openJournal,
    log: join(quarantine, 'journal-v1.jsonl'),
    destination: join(quarantine, 'items', plan.operationId, plan.itemId, 'main'),
  }
}
