import { realpathSync, statSync } from 'node:fs'
import { posix } from 'node:path'
import { z } from 'zod'
import type { ArrTargetProblem } from '../lib/arr.ts'
import { arrConfiguration, arrOptions } from './arr-config.ts'
import { resolveLibraries, type ResolvedLibrary } from './library-sources.ts'
import { digest, type Store } from './store.ts'

export type ArrPathMap = { target: string; arrRoot: string; libraryId: string; revision: string }
export type ArrPathMapping = { maps: ArrPathMap[]; problems: ArrTargetProblem[] }
export type MappedRoot = { arrRoot: string; libraryId: string; revision: string }

const MAX_MAPS = 32

const entrySchema = z
  .object({
    target: z.string().regex(/^[a-z0-9-]{1,32}$/),
    arrRoot: z.string().min(2).max(4096),
    library: z.string().min(1).max(100),
  })
  .strict()

export function normalRemoteRoot(value: string) {
  return (
    value.startsWith('/') &&
    !value.includes('\0') &&
    value !== '/' &&
    !value.endsWith('/') &&
    posix.normalize(value) === value
  )
}

export const remoteKey = (path: string) => (path.length > 1 ? path.replace(/\/+$/, '') : path)

export const remoteInside = (root: string, path: string) =>
  path.length > root.length + 1 && path.startsWith(`${root}/`)

export type ArrMedia = 'movies' | 'series'

export function usableLibrary(
  store: Store,
  libraryId: string,
  media: ArrMedia = 'movies',
): ResolvedLibrary | null {
  const library = resolveLibraries(store).libraries.find((l) => l.id === libraryId)
  if (!library || library.legacy || library.problem || !library.online || !library.physical)
    return null
  return library.kind === media || library.kind === 'mixed' ? library : null
}

export function libraryIdentity(library: ResolvedLibrary) {
  try {
    const info = statSync(realpathSync(library.physical!), { bigint: true })
    return { device: String(info.dev), inode: String(info.ino) }
  } catch {
    return null
  }
}

export function arrPathMaps(store: Store): ArrPathMapping {
  const raw = arrOptions(store)?.pathMaps
  if (!raw) return { maps: [], problems: [] }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { maps: [], problems: [{ id: '', problem: 'LANTERN_ARR_PATH_MAPS is not valid JSON.' }] }
  }
  if (!Array.isArray(parsed) || parsed.length > MAX_MAPS)
    return {
      maps: [],
      problems: [
        { id: '', problem: `LANTERN_ARR_PATH_MAPS must list at most ${MAX_MAPS} mappings.` },
      ],
    }
  const targets = new Set(arrConfiguration(store).targets.map((t) => t.id))
  const candidates: ArrPathMap[] = []
  const problems = new Map<string, string>()
  const refuse = (target: string, problem: string) => {
    if (!problems.has(target)) problems.set(target, problem)
  }
  parsed.forEach((entry, index) => {
    const result = entrySchema.safeParse(entry)
    if (!result.success)
      return refuse(
        '',
        `Path mapping #${index + 1} needs a target id, an absolute Radarr root folder (arrRoot) and a Lantern library id.`,
      )
    const { target, arrRoot, library } = result.data
    if (!targets.has(target))
      return refuse('', 'A path mapping names an acquisition target that is not configured.')
    if (!normalRemoteRoot(arrRoot))
      return refuse(
        target,
        'A Radarr root folder in LANTERN_ARR_PATH_MAPS must be absolute and normalised, without a trailing slash.',
      )
    if (!resolveLibraries(store).libraries.some((l) => l.id === library))
      return refuse(
        target,
        `Path mapping library “${library}” is not a configured Lantern library.`,
      )
    candidates.push({
      target,
      arrRoot,
      libraryId: library,
      revision: digest(JSON.stringify(['lantern-arr-path-map', target, arrRoot, library])).slice(
        0,
        32,
      ),
    })
  })
  for (const [i, a] of candidates.entries())
    for (const b of candidates.slice(i + 1)) {
      if (a.target !== b.target) continue
      if (a.arrRoot === b.arrRoot)
        refuse(a.target, `Radarr root folder ${a.arrRoot} is mapped more than once.`)
      else if (remoteInside(a.arrRoot, b.arrRoot) || remoteInside(b.arrRoot, a.arrRoot))
        refuse(
          a.target,
          'Two mapped Radarr root folders overlap; map each root folder exactly once.',
        )
      else if (a.libraryId === b.libraryId)
        refuse(a.target, `Two Radarr root folders are mapped to the same Lantern library.`)
    }
  return {
    maps: candidates.filter((m) => !problems.has(m.target) && !problems.has('')),
    problems: [...problems].map(([id, problem]) => ({ id, problem })),
  }
}

export function currentMapping(store: Store, target: string, arrRoot: string) {
  const mapping = arrPathMaps(store)
  const problem = mapping.problems.find((p) => p.id === target || p.id === '')
  if (problem) return { problem: problem.problem }
  const map = mapping.maps.find((m) => m.target === target && m.arrRoot === arrRoot)
  return map ? { map } : {}
}

export function sameMapping(a: MappedRoot | undefined, b: MappedRoot | undefined) {
  return (a?.revision ?? null) === (b?.revision ?? null)
}
