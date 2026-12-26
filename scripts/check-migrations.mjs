import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const LEGACY_SQL = new Set([
  '001-node-boot.sql',
  '002-reviewed-media-administration.sql',
  '003-dvr-reviewed-scheduling.sql',
  '004-first-use.sql',
  '005-legacy-columns.sql',
])

const LEGACY_SHA = /^00[1-5]-[a-z0-9]+(?:-[a-z0-9]+)*\.sha256$/
const TIMESTAMP_SQL = /^(\d{14})-([a-z0-9]+(?:-[a-z0-9]+)*)\.sql$/
const TIMESTAMP_SHA = /^(\d{14})-([a-z0-9]+(?:-[a-z0-9]+)*)\.sha256$/
const EMBED_DIRECTIVE = /^\/\/go:embed[ \t]+(.+)$/

function validUtcTimestamp(digits) {
  const year = Number(digits.slice(0, 4))
  const month = Number(digits.slice(4, 6))
  const day = Number(digits.slice(6, 8))
  const hour = Number(digits.slice(8, 10))
  const minute = Number(digits.slice(10, 12))
  const second = Number(digits.slice(12, 14))
  if (year < 2026 || month < 1 || month > 12 || day < 1 || day > 31) return false
  if (hour > 23 || minute > 59 || second > 59) return false
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second))
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day &&
    date.getUTCHours() === hour &&
    date.getUTCMinutes() === minute &&
    date.getUTCSeconds() === second
  )
}

function globToRegex(pattern) {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
  return new RegExp(`^${escaped}$`)
}

export function extractEmbedPatterns(goSourceByFile) {
  const patterns = []
  for (const source of Object.values(goSourceByFile)) {
    for (const rawLine of source.split(/\r?\n/)) {
      const match = EMBED_DIRECTIVE.exec(rawLine.trimEnd())
      if (!match) continue
      const tokens = match[1].match(/"[^"]+"|`[^`]+`|\S+/g) || []
      for (const token of tokens) {
        const cleaned = token.replace(/^["`]|["`]$/g, '')
        if (cleaned) patterns.push(cleaned)
      }
    }
  }
  return patterns
}

function isEmbedded(name, embedPatterns) {
  const rel = `migrations/${name}`
  return embedPatterns.some((pattern) => {
    if (pattern === 'migrations' || pattern === 'migrations/') return true
    if (pattern === rel) return true
    if (pattern.includes('*') || pattern.includes('?')) {
      return globToRegex(pattern).test(rel)
    }
    return false
  })
}

export function validateMigrations(entries, goSourceByFile) {
  const errors = []
  const sqlPrefixes = new Map()
  const shaPrefixes = new Map()
  const embedPatterns = extractEmbedPatterns(goSourceByFile)

  const normalized = entries
    .map((entry) => (typeof entry === 'string' ? { name: entry, isDirectory: false } : entry))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))

  for (const entry of normalized) {
    const { name, isDirectory } = entry
    if (isDirectory) {
      errors.push(`unexpected subdirectory in internal/store/migrations: ${name}`)
      continue
    }
    if (name.endsWith('.sql')) {
      let prefix
      if (LEGACY_SQL.has(name)) {
        prefix = name.slice(0, 3)
      } else {
        const match = TIMESTAMP_SQL.exec(name)
        if (!match || !validUtcTimestamp(match[1])) {
          errors.push(
            `invalid migration filename ${name}: new SQL migrations after 005 must use a valid 14-digit UTC timestamp prefix YYYYMMDDHHMMSS-slug.sql`,
          )
          continue
        }
        prefix = match[1]
      }
      if (sqlPrefixes.has(prefix)) {
        errors.push(
          `duplicate SQL migration prefix ${prefix}: ${sqlPrefixes.get(prefix)} and ${name}`,
        )
      } else {
        sqlPrefixes.set(prefix, name)
      }
      if (!isEmbedded(name, embedPatterns)) {
        errors.push(
          `unreferenced SQL migration ${name}: expected //go:embed directive covering migrations/${name} in internal/store`,
        )
      }
      continue
    }

    if (name.endsWith('.sha256')) {
      let prefix
      if (LEGACY_SHA.test(name)) {
        prefix = name.slice(0, 3)
      } else {
        const match = TIMESTAMP_SHA.exec(name)
        if (!match || !validUtcTimestamp(match[1])) {
          errors.push(
            `invalid digest filename ${name}: new digest sidecars after 005 must use a valid 14-digit UTC timestamp prefix YYYYMMDDHHMMSS-slug.sha256`,
          )
          continue
        }
        prefix = match[1]
      }
      if (shaPrefixes.has(prefix)) {
        errors.push(
          `duplicate migration digest prefix ${prefix}: ${shaPrefixes.get(prefix)} and ${name}`,
        )
      } else {
        shaPrefixes.set(prefix, name)
      }
      continue
    }

    errors.push(`unexpected file in internal/store/migrations: ${name}`)
  }

  return errors
}

function main() {
  const storeDir = join(process.cwd(), 'internal', 'store')
  const migrationsDir = join(storeDir, 'migrations')
  const entries = readdirSync(migrationsDir, { withFileTypes: true }).map((entry) => ({
    name: entry.name,
    isDirectory: entry.isDirectory(),
  }))
  const goSources = {}
  for (const entry of readdirSync(storeDir)) {
    if (entry.endsWith('.go') && !entry.endsWith('_test.go')) {
      goSources[entry] = readFileSync(join(storeDir, entry), 'utf8')
    }
  }
  const errors = validateMigrations(entries, goSources)
  if (errors.length > 0) {
    for (const err of errors) process.stderr.write(`${err}\n`)
    process.exit(1)
  }
  process.stdout.write(`migrations ok (${entries.length} files)\n`)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main()
}
