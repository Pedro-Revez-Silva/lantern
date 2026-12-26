import { execFileSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const DOCS_ONLY = [
  /^docs\//,
  /\.md$/,
  /^LICENSE$/,
  /^\.github\/ISSUE_TEMPLATE\//,
  /^\.github\/dependabot\.yml$/,
]

const ANDROID_ONLY = [/^clients\/android\//]
const APPLE_ONLY = [/^clients\/apple\//]

const GO_PATHS = [
  /^(cmd|internal)\//,
  /^go\.(mod|sum)$/,
  /^scripts\/(lantern-deploy-check|ci-go-shard)\//,
  /^scripts\/(ci-changes|ci-shard|check-migrations|serve|internal-proxy|container-entrypoint)\.mjs$/,
  /^src\/(server|native)\//,
  /^tests\/fixtures\//,
  /^\.github\/workflows\/ci\.yml$/,
]

const WEB_PATHS = [
  /^(src|tests|public|scripts|clients\/tizen)\//,
  /^(package\.json|bun\.lock|tsconfig\.json|index\.html|Dockerfile)$/,
  /^vite\.config\./,
  /^internal\/routes\/testdata\//,
  /^clients\/android\/app\/src\/test\/resources\/contract\//,
  /^clients\/apple\/scripts\/check\.sh$/,
  /^docs\/attribution\.md$/,
  /^\.github\/workflows\/ci\.yml$/,
]

const DOCKER_PATHS = [
  /^Dockerfile/,
  /^compose.*\.ya?ml$/,
  /^\.dockerignore$/,
  /^\.env\.example$/,
  /^deploy\//,
  /^(cmd|internal|src|public|scripts)\//,
  /^(go\.mod|go\.sum|package\.json|bun\.lock|tsconfig\.json|index\.html)$/,
  /^vite\.config\./,
  /^tests\/container-rate-limits\.mjs$/,
  /^\.github\/workflows\/ci\.yml$/,
]

function matchesAny(file, patterns) {
  return patterns.some((pattern) => pattern.test(file))
}

export function classifyChanges(paths) {
  const cleaned = paths.map((p) => p.trim()).filter(Boolean)
  if (cleaned.length === 0) {
    return { go: true, web: true, docker: true }
  }
  let go = false
  let web = false
  let docker = false
  for (const file of cleaned) {
    const isGo = matchesAny(file, GO_PATHS)
    const isWeb = matchesAny(file, WEB_PATHS)
    const isDocker = matchesAny(file, DOCKER_PATHS)
    const isKnownSkipped =
      matchesAny(file, DOCS_ONLY) || matchesAny(file, ANDROID_ONLY) || matchesAny(file, APPLE_ONLY)
    if (!isGo && !isWeb && !isDocker && !isKnownSkipped) {
      return { go: true, web: true, docker: true }
    }
    if (isGo) go = true
    if (isWeb) web = true
    if (isDocker) docker = true
  }
  return { go, web, docker }
}

function readChangedFiles(base, head) {
  try {
    const out = execFileSync('git', ['diff', '--name-only', '--no-renames', `${base}...${head}`], {
      encoding: 'utf8',
    })
    return out.split(/\r?\n/).filter(Boolean)
  } catch {
    return []
  }
}

function parseArgs(argv) {
  const opts = { all: false, base: '', head: 'HEAD', dryRun: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--all') opts.all = true
    else if (arg === '--dry-run') opts.dryRun = true
    else if (arg === '--base' && i + 1 < argv.length) opts.base = argv[++i]
    else if (arg === '--head' && i + 1 < argv.length) opts.head = argv[++i]
    else throw new Error(`Unknown argument: ${arg}`)
  }
  return opts
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  const result =
    opts.all || !opts.base
      ? { go: true, web: true, docker: true }
      : classifyChanges(readChangedFiles(opts.base, opts.head))
  const lines =
    [`go=${result.go}`, `web=${result.web}`, `docker=${result.docker}`].join('\n') + '\n'
  if (opts.dryRun || !process.env.GITHUB_OUTPUT) {
    process.stdout.write(lines)
  } else {
    appendFileSync(process.env.GITHUB_OUTPUT, lines, 'utf8')
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main()
}
