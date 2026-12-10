import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { demoEnabled, signupAllowed } from '../src/server/demo-mode.ts'

const config = pathToFileURL(resolve('vite.config.ts')).href

async function project(t: { after(fn: () => Promise<void>): void }, dotenv?: string) {
  const root = await mkdtemp(join(tmpdir(), 'lantern-dev-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const bin = join(root, 'bin')
  await mkdir(bin)
  const vite = join(bin, 'vite')
  await writeFile(
    vite,
    `#!${process.execPath}
import(${JSON.stringify(config)}).then(({ default: configure }) => {
  const [command, isPreview] = (process.env.VITE_RUN ?? 'serve').split(' ')
  configure({ command, isPreview: Boolean(isPreview), mode: 'development' })
  const { LANTERN_DEMO, LANTERN_ALLOW_SIGNUP } = process.env
  console.log(JSON.stringify({ LANTERN_DEMO, LANTERN_ALLOW_SIGNUP }))
})
`,
  )
  await chmod(vite, 0o755)
  if (dotenv !== undefined) await writeFile(join(root, '.env'), dotenv)
  return (script: string, env: Record<string, string> = {}) => {
    const run = spawnSync(script, {
      cwd: root,
      shell: true,
      encoding: 'utf8',
      env: {
        PATH: `${bin}${delimiter}${process.env.PATH}`,
        NODE_OPTIONS: '--experimental-strip-types --no-warnings',
        ...env,
      },
    })
    assert.equal(run.status, 0, run.stderr)
    return JSON.parse(run.stdout) as NodeJS.ProcessEnv
  }
}

test(
  'bun run dev opens the demo only while LANTERN_DEMO is unset',
  { timeout: 120_000 },
  async (t) => {
    const { dev } = JSON.parse(await readFile('package.json', 'utf8')).scripts
    const cases: [string | undefined, string | undefined, boolean][] = [
      [undefined, undefined, true],
      [undefined, 'LANTERN_HOST_PORT=4317\n', true],
      ['false', undefined, false],
      [undefined, 'LANTERN_DEMO=false\n', false],
      ['', undefined, false],
      [undefined, 'LANTERN_DEMO=\n', false],
      ['true', 'LANTERN_DEMO=false\n', true],
      ['false', 'LANTERN_DEMO=true\n', false],
      [undefined, 'LANTERN_DEMO=true\n', true],
    ]
    for (const [value, dotenv, enabled] of cases) {
      const start = await project(t, dotenv)
      const env = start(dev, value === undefined ? {} : { LANTERN_DEMO: value })
      const message = `environment ${value}, .env ${dotenv}`
      assert.equal(demoEnabled(env), enabled, message)
      assert.equal(signupAllowed(env), enabled, message)
    }
  },
)

test('builds and previews leave demo mode off', { timeout: 60_000 }, async (t) => {
  const start = await project(t)
  for (const run of ['build', 'serve preview'])
    assert.equal(start('vite', { VITE_RUN: run }).LANTERN_DEMO, undefined, run)
})
