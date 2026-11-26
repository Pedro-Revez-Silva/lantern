/** Exercise the real Mac runner with process spies; no Swift/Xcode or app is built. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

type SpyCall = { tool: string; args: string[]; fixturePresent: boolean; fixture?: string }
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'"
async function fixture(t: import('node:test').TestContext) {
  const preferred = process.env.LANTERN_TEST_TMP ?? process.env.TMPDIR
  const ram =
    preferred && ['/tmp', '/dev/shm'].some((p) => preferred === p || preferred.startsWith(p + '/'))
  const base = resolve(preferred && !ram ? preferred : '.data/test-tmp')
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, "apple runner's "))
  t.after(() => rm(root, { recursive: true, force: true }))
  const app = join(root, 'apple'),
    bin = join(root, 'bin'),
    out = join(root, 'output'),
    log = join(root, 'calls.jsonl')
  await mkdir(join(app, 'scripts'), { recursive: true })
  await mkdir(bin)
  await copyFile(resolve('clients/apple/scripts/check.sh'), join(app, 'scripts/check.sh'))
  const spy = join(root, 'spy.mjs')
  await writeFile(
    spy,
    `
import {appendFileSync} from 'node:fs'; import {basename} from 'node:path';
const tool=basename(process.argv[2]),args=process.argv.slice(3);
appendFileSync(process.env.RUNNER_CALL_LOG,JSON.stringify({tool,args,cwd:process.cwd(),fixturePresent:Object.hasOwn(process.env,'TEST_RUNNER_LANTERN_FIXTURE_ORIGIN'),fixture:process.env.TEST_RUNNER_LANTERN_FIXTURE_ORIGIN})+'\\n');
if(tool==='xcrun'&&args.includes(process.env.FAKE_FAIL_SDK)){console.error('injected missing SDK');process.exit(31)}
if(tool==='xcodebuild'&&args.includes(process.env.FAKE_FAIL_ACTION)){console.error('injected failed step');process.exit(32)}
console.log('process spy only: '+tool);
`,
  )
  for (const tool of ['swift', 'xcodebuild', 'xcrun', 'sw_vers'])
    await writeFile(
      join(bin, tool),
      `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(spy)} "$0" "$@"\n`,
      { mode: 0o755 },
    )
  const run = (args: string[], extra: Record<string, string | undefined> = {}) =>
    new Promise<{ code: number | null; stdout: string; stderr: string }>((accept, reject) => {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        PATH: bin + ':' + process.env.PATH,
        LANTERN_APPLE_OUT: out,
        RUNNER_CALL_LOG: log,
        ...extra,
      }
      delete env.FAKE_FAIL_SDK
      delete env.FAKE_FAIL_ACTION
      delete env.LANTERN_FIXTURE_ORIGIN
      delete env.TEST_RUNNER_LANTERN_FIXTURE_ORIGIN
      Object.assign(env, extra)
      const child = spawn('/bin/sh', [join(app, 'scripts/check.sh'), ...args], {
        cwd: root,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let stdout = '',
        stderr = ''
      const timer = setTimeout(() => child.kill('SIGKILL'), 15000)
      child.stdout.on('data', (b) => {
        stdout += b
      })
      child.stderr.on('data', (b) => {
        stderr += b
      })
      child.once('error', (e) => {
        clearTimeout(timer)
        reject(e)
      })
      child.once('close', (code) => {
        clearTimeout(timer)
        accept({ code, stdout, stderr })
      })
    })
  const calls = async (): Promise<SpyCall[]> => {
    try {
      return (await readFile(log, 'utf8'))
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw e
    }
  }
  const artifacts = async () => {
    const names = await readdir(out)
    return names.filter((n) => n.startsWith('run.')).map((n) => join(out, n))
  }
  return { root, app, out, run, calls, artifacts }
}
const work = (calls: SpyCall[]) =>
  calls.filter(
    (c) =>
      (c.tool === 'swift' && c.args[0] === 'test') ||
      (c.tool === 'xcodebuild' && c.args.includes('-project')),
  )
const label = (call: SpyCall) =>
  call.tool === 'swift'
    ? 'core'
    : call.args[call.args.indexOf('-scheme') + 1] +
      ':' +
      (call.args.includes('build') ? 'build' : call.args[call.args.indexOf('-destination') + 1])
for (const [mode, expected] of Object.entries({
  core: ['core'],
  ios: [
    'Lantern-iOS:build',
    'Lantern-iOS:platform=iOS Simulator,name=iPhone 16',
    'Lantern-iOS:platform=iOS Simulator,name=iPad (A16)',
  ],
  tvos: ['Lantern-tvOS:build', 'Lantern-tvOS:platform=tvOS Simulator,name=Apple TV'],
  all: [
    'core',
    'Lantern-iOS:build',
    'Lantern-iOS:platform=iOS Simulator,name=iPhone 16',
    'Lantern-iOS:platform=iOS Simulator,name=iPad (A16)',
    'Lantern-tvOS:build',
    'Lantern-tvOS:platform=tvOS Simulator,name=Apple TV',
  ],
}))
  test(`Mac runner ${mode} selects every intended suite`, async (t) => {
    const f = await fixture(t),
      result = await f.run([mode], {
        FAKE_FAIL_SDK:
          mode === 'tvos' ? 'iphonesimulator' : mode === 'all' ? undefined : 'appletvsimulator',
      })
    assert.equal(result.code, 0, result.stderr + result.stdout)
    assert.deepEqual(work(await f.calls()).map(label), expected)
  })
for (const args of [['not-a-suite'], ['core', 'unexpected']])
  test(`Mac runner rejects invalid arguments: ${args.join(' ')}`, async (t) => {
    const f = await fixture(t),
      result = await f.run(args)
    assert.equal(result.code, 2, 'bad arguments cannot report successful validation')
    assert.deepEqual(await f.calls(), [], 'reject before touching toolchains')
  })
test('absent fixture is not exported as an empty or inherited test-runner value', async (t) => {
  const f = await fixture(t),
    result = await f.run(['ios'], { TEST_RUNNER_LANTERN_FIXTURE_ORIGIN: 'http://stale.invalid' })
  assert.equal(result.code, 0, result.stderr)
  assert.ok(
    work(await f.calls()).every((c) => !c.fixturePresent),
    'XCTest nil-based fixture guards must see absence',
  )
})
test('explicit isolated fixture reaches the test processes unchanged', async (t) => {
  const f = await fixture(t),
    value = 'http://127.0.0.1:9',
    result = await f.run(['ios'], { LANTERN_FIXTURE_ORIGIN: value })
  assert.equal(result.code, 0, result.stderr)
  assert.ok(work(await f.calls()).every((c) => c.fixturePresent && c.fixture === value))
})
test('an unavailable required SDK stops before any build or test', async (t) => {
  const f = await fixture(t),
    result = await f.run(['all'], { FAKE_FAIL_SDK: 'appletvsimulator' })
  assert.notEqual(result.code, 0)
  assert.deepEqual(work(await f.calls()), [])
})
test('a failed build stops subsequent simulator tests', async (t) => {
  const f = await fixture(t),
    result = await f.run(['ios'], { FAKE_FAIL_ACTION: 'build' })
  assert.notEqual(result.code, 0)
  assert.deepEqual(work(await f.calls()).map(label), ['Lantern-iOS:build'])
})
test('all simulator invocations disable signing', async (t) => {
  const f = await fixture(t),
    result = await f.run(['all'])
  assert.equal(result.code, 0, result.stderr)
  assert.ok(
    work(await f.calls())
      .filter((c) => c.tool === 'xcodebuild')
      .every((c) => c.args.includes('CODE_SIGNING_ALLOWED=NO')),
  )
})
test('repeated checks preserve separate evidence and record their scope', async (t) => {
  const f = await fixture(t)
  assert.equal((await f.run(['core'])).code, 0)
  const first = await f.artifacts()
  assert.equal(first.length, 1)
  const original = await readFile(join(first[0], 'toolchain.txt'))
  assert.equal((await f.run(['core'])).code, 0)
  const both = await f.artifacts()
  assert.equal(both.length, 2)
  assert.deepEqual(await readFile(join(first[0], 'toolchain.txt')), original)
  for (const dir of both) {
    assert.equal((await readFile(join(dir, 'status.txt'), 'utf8')).trim(), 'passed')
    assert.equal((await readFile(join(dir, 'mode.txt'), 'utf8')).trim(), 'core')
    assert.match(await readFile(join(dir, 'fixture-scope.txt'), 'utf8'), /absent/)
  }
})

test('failed checks preserve diagnostics and a retry cannot overwrite them', async (t) => {
  const f = await fixture(t)
  const failed = await f.run(['ios'], { FAKE_FAIL_ACTION: 'build' })
  assert.notEqual(failed.code, 0)
  const first = await f.artifacts()
  assert.equal(first.length, 1)
  assert.equal((await readFile(join(first[0], 'status.txt'), 'utf8')).trim(), 'failed')
  assert.match(await readFile(join(first[0], 'checks.txt'), 'utf8'), /ios-build\tfailed/)
  const log = await readFile(join(first[0], 'ios-build.log'), 'utf8')
  assert.match(log, /injected failed step/)
  assert.equal((await f.run(['core'])).code, 0)
  assert.equal((await f.artifacts()).length, 2)
  assert.equal(await readFile(join(first[0], 'ios-build.log'), 'utf8'), log)
  assert.equal((await readFile(join(first[0], 'status.txt'), 'utf8')).trim(), 'failed')
})
