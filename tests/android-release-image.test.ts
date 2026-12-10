import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'

const dryRun = `
import importlib.util, json, pathlib, subprocess, sys
spec = importlib.util.spec_from_file_location("release", sys.argv.pop(1))
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)
commands = []
subprocess.run = lambda command, **options: commands.append([str(word) for word in command])
subprocess.check_output = lambda *command, **options: "0" * 40
release.archive_source = lambda revision, destination: None
release.manifest = lambda *arguments: {"sha256": ""}
release.shutil.copyfile = lambda source, target: pathlib.Path(target).touch()
release.main()
print(json.dumps(commands[-1]))
`

async function imageCommand(
  t: { after(fn: () => Promise<void>): void },
  flags: string[],
  env: Record<string, string> = {},
) {
  const root = await mkdtemp(join(tmpdir(), 'lantern-release-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const tools = join(root, 'sdk/build-tools/36.0.0')
  const signing = join(root, 'signing')
  await mkdir(tools, { recursive: true })
  await mkdir(signing)
  for (const tool of ['apksigner', 'aapt2']) await writeFile(join(tools, tool), '')
  await writeFile(join(signing, 'release.properties'), '')
  await writeFile(join(signing, 'signer-sha256'), '0'.repeat(64))
  await writeFile(join(signing, 'version-code'), '1')
  const script = resolve('scripts/build-android-release.py')
  const run = spawnSync('python3', ['-B', '-c', dryRun, script, ...flags, join(root, 'output')], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      HOME: root,
      TMPDIR: root,
      ANDROID_HOME: join(root, 'sdk'),
      LANTERN_ANDROID_SIGNING_FILE: join(signing, 'release.properties'),
      ...env,
    },
  })
  assert.equal(run.status, 0, run.stderr)
  const command: string[] = JSON.parse(run.stdout.trimEnd().split('\n').at(-1)!)
  assert.deepEqual(command.slice(0, 3), ['docker', 'buildx', 'build'])
  return command.filter((word) => word.startsWith('LANTERN_VAAPI_'))
}

const drivers = 'mesa-va-drivers intel-media-va-driver-non-free'
const software = ['LANTERN_VAAPI_PACKAGES=', 'LANTERN_VAAPI_NONFREE=false']
const hardware = [`LANTERN_VAAPI_PACKAGES=${drivers}`, 'LANTERN_VAAPI_NONFREE=true']

test('the Android release image installs VAAPI drivers only when asked', async (t) => {
  assert.deepEqual(await imageCommand(t, []), software)
  assert.deepEqual(
    await imageCommand(t, ['--vaapi-packages', drivers, '--vaapi-nonfree']),
    hardware,
  )
  assert.deepEqual(await imageCommand(t, ['--vaapi-packages', 'mesa-va-drivers']), [
    'LANTERN_VAAPI_PACKAGES=mesa-va-drivers',
    'LANTERN_VAAPI_NONFREE=false',
  ])
})

test('the Android release image keeps VAAPI settings from the environment', async (t) => {
  const env = { LANTERN_VAAPI_PACKAGES: drivers, LANTERN_VAAPI_NONFREE: 'true' }
  assert.deepEqual(await imageCommand(t, [], env), hardware)
  assert.deepEqual(await imageCommand(t, [], { ...env, LANTERN_VAAPI_NONFREE: 'false' }), [
    hardware[0],
    software[1],
  ])
  assert.deepEqual(await imageCommand(t, ['--vaapi-packages', 'mesa-va-drivers'], env), [
    'LANTERN_VAAPI_PACKAGES=mesa-va-drivers',
    'LANTERN_VAAPI_NONFREE=true',
  ])
})
