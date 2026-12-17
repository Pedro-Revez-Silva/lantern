import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { access, chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'

const HOME_SERVER = 'https://lantern.example.net'
const TEAM = 'TEAMID1234'
const CERT = 'fake-cert'
const CERT_SHA = createHash('sha256').update(CERT, 'latin1').digest('hex')
const SCRIPT = resolve('scripts/build-apple-release.py')

const ipaBuilder = `
import datetime, json, pathlib, plistlib, struct, sys, zipfile
spec = json.load(sys.stdin)
path = pathlib.Path(sys.argv[1])

def convert(value):
    if isinstance(value, dict):
        if set(value.keys()) == {"__datetime__"}:
            return datetime.datetime.strptime(value["__datetime__"], "%Y-%m-%dT%H:%M:%SZ")
        result = {}
        for key, item in value.items():
            if key == "DeveloperCertificates" and isinstance(item, list):
                result[key] = [entry.encode("latin1") if isinstance(entry, str) else entry for entry in item]
            else:
                result[key] = convert(item)
        return result
    if isinstance(value, list):
        return [convert(item) for item in value]
    return value

def macho(encrypted=False, cpu=0x0100000C, filetype=2):
    ncmds = 1 if encrypted else 0
    size = 20 if encrypted else 0
    data = struct.pack("<IIIIIIII", 0xFEEDFACF, cpu, 0, filetype, ncmds, size, 0, 0)
    if encrypted:
        data += struct.pack("<IIIII", 0x2C, 20, 0, 0, 1)
    return data

app_name = spec.get("appName", "Lantern")
prefix = "Payload/" + app_name + ".app/"
info = convert(spec["info"])
fmt = plistlib.FMT_BINARY if spec.get("binary") else plistlib.FMT_XML
files = {}
files[prefix + "Info.plist"] = plistlib.dumps(info, fmt=fmt)
executable = spec.get("executable") or {}
if not isinstance(executable, dict):
    executable = {}
files[prefix + "Lantern"] = macho(encrypted=executable.get("encrypted", False), cpu=executable.get("cpu", 0x0100000C))
if not spec.get("missingFramework"):
    framework = spec.get("framework") or {}
    if not isinstance(framework, dict):
        framework = {}
    files[prefix + "Frameworks/LanternCore.framework/LanternCore"] = macho(
        encrypted=framework.get("encrypted", False), cpu=framework.get("cpu", 0x0100000C), filetype=6)
    files[prefix + "Frameworks/LanternCore.framework/Info.plist"] = plistlib.dumps(
        {"CFBundleIdentifier": "local.lantern.core", "CFBundleExecutable": "LanternCore"}, fmt=plistlib.FMT_XML)
if not spec.get("missingIcon"):
    files[prefix + "Assets.car"] = b"asset"
if spec.get("profile") is not None and not spec.get("missingProfile"):
    files[prefix + "embedded.mobileprovision"] = plistlib.dumps(convert(spec["profile"]), fmt=plistlib.FMT_XML)
for name, content in spec.get("extras", {}).items():
    files[prefix + name] = content.encode("utf-8") if isinstance(content, str) else bytes(content)
with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as archive:
    for name, content in files.items():
        archive.writestr(name, content)
    if spec.get("traversal"):
        archive.writestr("Payload/Lantern.app/../../evil.txt", b"evil")
`

const plistWriter = `
import json, pathlib, plistlib, sys
value = json.loads(sys.argv[1])
pathlib.Path(sys.argv[2]).write_bytes(plistlib.dumps(value, fmt=plistlib.FMT_XML))
`

const codesignStub = `
import os, sys
args = sys.argv[1:]
if "--verify" in args:
    if os.environ.get("FAKE_CODESIGN_VERIFY_FAIL") == "1":
        print("invalid signature")
        sys.exit(1)
    print("valid on disk")
    print("satisfies its Designated Requirement")
    sys.exit(0)
if "-dv" in args:
    team = os.environ.get("FAKE_TEAM", "TEAMID1234")
    print("TeamIdentifier=" + team)
    print("Authority=Apple Distribution: Lantern (" + team + ")")
    sys.exit(0)
if "-d" in args and "--entitlements" in args:
    path = os.environ.get("FAKE_ENTITLEMENTS_FILE")
    if path:
        with open(path, "r") as handle:
            sys.stdout.write(handle.read())
    sys.exit(0)
sys.exit(2)
`

const securityStub = `
import os, sys
args = sys.argv[1:]
if "cms" in args and "-D" in args:
    if os.environ.get("FAKE_SECURITY_FAIL") == "1":
        sys.exit(1)
    with open(args[-1], "r") as handle:
        sys.stdout.write(handle.read())
    sys.exit(0)
sys.exit(2)
`

function iso(daysFromNow: number) {
  return new Date(Date.now() + daysFromNow * 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z')
}

function baseInfo(kind: string, version: string, build: number, overrides: Record<string, unknown> = {}) {
  return {
    CFBundleDisplayName: 'Lantern',
    CFBundleExecutable: 'Lantern',
    CFBundleIdentifier: 'local.lantern.apple',
    CFBundleShortVersionString: version,
    CFBundleVersion: String(build),
    CFBundleSupportedPlatforms: ['iPhoneOS'],
    UIDeviceFamily: [1, 2],
    MinimumOSVersion: '17.0',
    LanternDistributionKind: kind,
    LanternHomeServer: HOME_SERVER,
    NSLocalNetworkUsageDescription:
      'Lantern connects to the Lantern server you enter when it is on your local network. It does not browse or scan your network.',
    CFBundleIcons: { CFBundlePrimaryIcon: { CFBundleIconName: 'AppIcon' } },
    ...overrides,
  }
}

function baseProfile(overrides: Record<string, unknown> = {}) {
  return {
    Name: 'Lantern AdHoc',
    TeamIdentifier: [TEAM],
    UUID: '11111111-2222-3333-4444-555555555555',
    ExpirationDate: { __datetime__: iso(60) },
    DeveloperCertificates: [CERT],
    ProvisionedDevices: ['00008030-001'],
    Entitlements: {
      'application-identifier': `${TEAM}.local.lantern.apple`,
      'com.apple.developer.team-identifier': TEAM,
      'get-task-allow': false,
    },
    ...overrides,
  }
}

function baseEntitlements(overrides: Record<string, unknown> = {}) {
  return {
    'application-identifier': `${TEAM}.local.lantern.apple`,
    'com.apple.developer.team-identifier': TEAM,
    'get-task-allow': false,
    ...overrides,
  }
}

function signingConfig(kind: string, overrides: Record<string, unknown> = {}) {
  return {
    teamId: TEAM,
    certificateSha256: CERT_SHA,
    method: kind === 'enterprise' ? 'enterprise' : 'release-testing',
    provisioningProfiles: { 'local.lantern.apple': 'profile-uuid' },
    ...overrides,
  }
}

async function makeRoot(t: { after(fn: () => Promise<void>): void }) {
  const root = await mkdtemp(join(tmpdir(), 'lantern-apple-release-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

function buildIpa(root: string, name: string, spec: Record<string, unknown>) {
  const path = join(root, name)
  const run = spawnSync('python3', ['-B', '-c', ipaBuilder, path], {
    encoding: 'utf8',
    input: JSON.stringify({ ...spec, path }),
  })
  assert.equal(run.status, 0, run.stderr)
  return path
}

function writePlistSync(path: string, value: Record<string, unknown>) {
  const run = spawnSync('python3', ['-B', '-c', plistWriter, JSON.stringify(value), path], {
    encoding: 'utf8',
  })
  assert.equal(run.status, 0, run.stderr)
}

async function installStubs(root: string) {
  const bin = join(root, 'bin')
  await mkdir(bin, { recursive: true })
  const shebang = `${String.fromCharCode(35)}!/usr/bin/env python3\n`
  for (const [name, body] of [
    ['codesign', codesignStub],
    ['security', securityStub],
  ] as const) {
    const path = join(bin, name)
    await writeFile(path, shebang + body.trimStart())
    await chmod(path, 0o755)
  }
  return bin
}

function runCli(root: string, bin: string, args: string[], env: Record<string, string> = {}) {
  return spawnSync('python3', ['-B', SCRIPT, ...args], {
    encoding: 'utf8',
    env: {
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      HOME: root,
      TMPDIR: root,
      LANTERN_APPLE_STATE_DIR: join(root, 'state'),
      FAKE_TEAM: TEAM,
      ...env,
    },
  })
}

async function signedFixture(
  t: { after(fn: () => Promise<void>): void },
  options: {
    kind?: string
    infoKind?: string
    version?: string
    build?: number
    infoOverrides?: Record<string, unknown>
    profile?: Record<string, unknown> | null
    profileOverrides?: Record<string, unknown>
    configOverrides?: Record<string, unknown>
    entitlementsOverrides?: Record<string, unknown>
    binary?: boolean
    missingFramework?: boolean
    missingIcon?: boolean
    traversal?: boolean
    executable?: Record<string, unknown>
    framework?: Record<string, unknown>
    extras?: Record<string, unknown>
  } = {},
) {
  const root = await makeRoot(t)
  const bin = await installStubs(root)
  const kind = options.kind ?? 'adhoc'
  const version = options.version ?? '2026.12.9'
  const build = options.build ?? 9
  const entitlementsPath = join(root, 'entitlements.xml')
  writePlistSync(entitlementsPath, baseEntitlements(options.entitlementsOverrides))
  const signingPath = join(root, 'signing.json')
  await writeFile(signingPath, JSON.stringify(signingConfig(kind, options.configOverrides), null, 2))
  const profile =
    options.profile === null ? null : options.profile ?? baseProfile(options.profileOverrides)
  const ipa = buildIpa(root, 'lantern.ipa', {
    info: baseInfo(options.infoKind ?? kind, version, build, options.infoOverrides),
    profile,
    binary: options.binary,
    missingFramework: options.missingFramework,
    missingIcon: options.missingIcon,
    traversal: options.traversal,
    executable: options.executable,
    framework: options.framework,
    extras: options.extras,
  })
  return {
    root,
    bin,
    ipa,
    version,
    build,
    kind,
    signingPath,
    entitlementsPath,
    stateDir: join(root, 'state'),
  }
}

async function sideloadFixture(
  t: { after(fn: () => Promise<void>): void },
  options: {
    version?: string
    build?: number
    infoOverrides?: Record<string, unknown>
    binary?: boolean
    missingFramework?: boolean
    missingIcon?: boolean
    traversal?: boolean
    executable?: Record<string, unknown>
    framework?: Record<string, unknown>
    profile?: Record<string, unknown> | null
    extras?: Record<string, unknown>
  } = {},
) {
  const root = await makeRoot(t)
  const bin = await installStubs(root)
  const version = options.version ?? '2026.12.9'
  const build = options.build ?? 9
  const ipa = buildIpa(root, 'lantern.ipa', {
    info: baseInfo('sideload', version, build, options.infoOverrides),
    binary: options.binary,
    missingFramework: options.missingFramework,
    missingIcon: options.missingIcon,
    traversal: options.traversal,
    executable: options.executable,
    framework: options.framework,
    profile: options.profile,
    extras: options.extras,
  })
  return { root, bin, ipa, version, build, stateDir: join(root, 'state') }
}

function commonArgs(kind: string, version: string, build: number) {
  return ['--kind', kind, '--version', version, '--build', String(build), '--home-server', HOME_SERVER]
}

test('a valid adhoc IPA verifies and publishes an exact release directory and receipt', async (t) => {
  const f = await signedFixture(t, { binary: true })
  const report = join(f.root, 'verify-report.json')
  const verify = runCli(
    f.root,
    f.bin,
    ['verify', ...commonArgs('adhoc', f.version, f.build), '--signing-config', f.signingPath, '--ipa', f.ipa, '--output', report],
    { FAKE_ENTITLEMENTS_FILE: f.entitlementsPath },
  )
  assert.equal(verify.status, 0, verify.stderr)
  const verified = JSON.parse(await readFile(report, 'utf8'))
  const original = await readFile(f.ipa)
  assert.equal(verified.bundleId, 'local.lantern.apple')
  assert.equal(verified.versionName, f.version)
  assert.equal(verified.buildNumber, f.build)
  assert.equal(verified.minOSVersion, '17.0')
  assert.equal(verified.distributionKind, 'adhoc')
  assert.equal(verified.homeServer, HOME_SERVER)
  assert.equal(verified.sizeBytes, original.byteLength)
  assert.equal(verified.sha256, createHash('sha256').update(original).digest('hex'))
  assert.match(verified.provisioningExpiresAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)
  assert.equal('appPermissions' in verified, false)

  const releaseDir = join(f.root, 'release')
  const publish = runCli(
    f.root,
    f.bin,
    ['publish', ...commonArgs('adhoc', f.version, f.build), '--signing-config', f.signingPath, '--ipa', f.ipa, '--output', releaseDir],
    { FAKE_ENTITLEMENTS_FILE: f.entitlementsPath },
  )
  assert.equal(publish.status, 0, publish.stderr)
  const document = JSON.parse(await readFile(join(releaseDir, 'release.json'), 'utf8'))
  assert.deepEqual(Object.keys(document).sort(), [
    'buildNumber',
    'bundleId',
    'distributionKind',
    'homeServer',
    'minOSVersion',
    'provisioningExpiresAt',
    'publishedAt',
    'schemaVersion',
    'sha256',
    'sizeBytes',
    'versionName',
  ])
  assert.equal(document.schemaVersion, 1)
  assert.equal(document.bundleId, 'local.lantern.apple')
  assert.equal(document.buildNumber, 9)
  assert.equal(document.versionName, '2026.12.9')
  assert.equal(document.sha256, verified.sha256)
  assert.equal(document.sizeBytes, original.byteLength)
  assert.equal(document.minOSVersion, '17.0')
  assert.equal(document.homeServer, HOME_SERVER)
  assert.equal(document.distributionKind, 'adhoc')
  assert.equal(document.provisioningExpiresAt, verified.provisioningExpiresAt)
  assert.match(document.publishedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)
  assert.equal('appPermissions' in document, false)
  assert.deepEqual((await readdir(releaseDir)).sort(), ['lantern.ipa', 'release.json'])
  assert.deepEqual(await readFile(join(releaseDir, 'lantern.ipa')), original)
  const receiptText = await readFile(join(f.root, 'release.receipt.json'), 'utf8')
  const receipt = JSON.parse(receiptText)
  assert.equal(receipt.sha256, document.sha256)
  assert.equal(receipt.sourceRevision.length, 40)
  assert.equal(receipt.toolVersions.python.length > 0, true)
  assert.equal(receiptText.includes('00008030'), false)
  assert.equal(receiptText.includes(CERT), false)
})

test('enterprise releases require explicit opt-in and publish without appPermissions', async (t) => {
  const f = await signedFixture(t, {
    kind: 'enterprise',
    profileOverrides: { ProvisionsAllDevices: true },
  })
  const deniedDir = join(f.root, 'denied')
  const denied = runCli(
    f.root,
    f.bin,
    ['publish', ...commonArgs('enterprise', f.version, f.build), '--signing-config', f.signingPath, '--ipa', f.ipa, '--output', deniedDir],
    { FAKE_ENTITLEMENTS_FILE: f.entitlementsPath },
  )
  assert.notEqual(denied.status, 0)
  assert.match(denied.stderr, /opt-in/i)
  await assert.rejects(access(deniedDir))

  const releaseDir = join(f.root, 'release')
  const published = runCli(
    f.root,
    f.bin,
    [
      'publish',
      ...commonArgs('enterprise', f.version, f.build),
      '--signing-config',
      f.signingPath,
      '--ipa',
      f.ipa,
      '--output',
      releaseDir,
      '--enterprise-opt-in',
    ],
    { FAKE_ENTITLEMENTS_FILE: f.entitlementsPath },
  )
  assert.equal(published.status, 0, published.stderr)
  const document = JSON.parse(await readFile(join(releaseDir, 'release.json'), 'utf8'))
  assert.equal(document.distributionKind, 'enterprise')
  assert.equal('appPermissions' in document, false)
})

test('a valid sideload IPA publishes appPermissions and a null provisioning expiry', async (t) => {
  const f = await sideloadFixture(t)
  const releaseDir = join(f.root, 'release')
  const published = runCli(
    f.root,
    f.bin,
    ['publish', ...commonArgs('sideload', f.version, f.build), '--ipa', f.ipa, '--output', releaseDir],
  )
  assert.equal(published.status, 0, published.stderr)
  const document = JSON.parse(await readFile(join(releaseDir, 'release.json'), 'utf8'))
  assert.equal(document.distributionKind, 'sideload')
  assert.equal(document.provisioningExpiresAt, null)
  assert.deepEqual(document.appPermissions, {
    entitlements: [],
    privacy: {
      NSLocalNetworkUsageDescription:
        'Lantern connects to the Lantern server you enter when it is on your local network. It does not browse or scan your network.',
    },
  })
  assert.deepEqual((await readdir(releaseDir)).sort(), ['lantern.ipa', 'release.json'])
})

test('sideload rejects embedded provisioning, debug material and encryption', async (t) => {
  const cases = [
    await sideloadFixture(t, { profile: baseProfile() }),
    await sideloadFixture(t, { infoOverrides: { 'get-task-allow': true } }),
    await sideloadFixture(t, { extras: { 'archived-expanded-entitlements.xcent': 'debug' } }),
    await sideloadFixture(t, { executable: { encrypted: true } }),
    await sideloadFixture(t, { framework: { encrypted: true } }),
  ]
  for (const f of cases) {
    const report = join(f.root, 'verify.json')
    const result = runCli(
      f.root,
      f.bin,
      ['verify', ...commonArgs('sideload', f.version, f.build), '--ipa', f.ipa, '--output', report],
    )
    assert.notEqual(result.status, 0)
    await assert.rejects(access(report))
  }
})

test('bad device family, versions, channel, platform, home and icons are rejected', async (t) => {
  const cases = [
    await sideloadFixture(t, { infoOverrides: { UIDeviceFamily: [1, 3] } }),
    await sideloadFixture(t, { infoOverrides: { UIDeviceFamily: [3] } }),
    await sideloadFixture(t, { infoOverrides: { CFBundleShortVersionString: '2026.12.10' } }),
    await sideloadFixture(t, { infoOverrides: { CFBundleVersion: '10' } }),
    await sideloadFixture(t, { infoOverrides: { LanternDistributionKind: 'adhoc' } }),
    await sideloadFixture(t, { infoOverrides: { CFBundleSupportedPlatforms: ['iPhoneSimulator'] } }),
    await sideloadFixture(t, { infoOverrides: { MinimumOSVersion: '16.0' } }),
    await sideloadFixture(t, { infoOverrides: { LanternHomeServer: 'https://other.example' } }),
    await sideloadFixture(t, { missingIcon: true }),
  ]
  for (const f of cases) {
    const result = runCli(
      f.root,
      f.bin,
      ['verify', ...commonArgs('sideload', f.version, f.build), '--ipa', f.ipa],
    )
    assert.notEqual(result.status, 0)
  }
  const valid = await sideloadFixture(t)
  for (const args of [
    ['verify', '--kind', 'sideload', '--version', '026.12.9', '--build', '9', '--home-server', HOME_SERVER, '--ipa', valid.ipa],
    ['verify', '--kind', 'sideload', '--version', '2026.12.9', '--build', '09', '--home-server', HOME_SERVER, '--ipa', valid.ipa],
    ['verify', '--kind', 'sideload', '--version', '2026.12.9', '--build', '9', '--home-server', 'http://lantern.example.net', '--ipa', valid.ipa],
  ]) {
    const result = runCli(valid.root, valid.bin, args)
    assert.notEqual(result.status, 0)
  }
})

test('signed verification rejects missing framework, bad signatures, expired or mismatched profiles', async (t) => {
  const missingFramework = await signedFixture(t, { missingFramework: true })
  let result = runCli(
    missingFramework.root,
    missingFramework.bin,
    ['verify', ...commonArgs('adhoc', missingFramework.version, missingFramework.build), '--signing-config', missingFramework.signingPath, '--ipa', missingFramework.ipa],
    { FAKE_ENTITLEMENTS_FILE: missingFramework.entitlementsPath },
  )
  assert.notEqual(result.status, 0)

  const badSignature = await signedFixture(t)
  result = runCli(
    badSignature.root,
    badSignature.bin,
    ['verify', ...commonArgs('adhoc', badSignature.version, badSignature.build), '--signing-config', badSignature.signingPath, '--ipa', badSignature.ipa],
    { FAKE_ENTITLEMENTS_FILE: badSignature.entitlementsPath, FAKE_CODESIGN_VERIFY_FAIL: '1' },
  )
  assert.notEqual(result.status, 0)

  const wrongCertificate = await signedFixture(t, { configOverrides: { certificateSha256: '0'.repeat(64) } })
  result = runCli(
    wrongCertificate.root,
    wrongCertificate.bin,
    ['verify', ...commonArgs('adhoc', wrongCertificate.version, wrongCertificate.build), '--signing-config', wrongCertificate.signingPath, '--ipa', wrongCertificate.ipa],
    { FAKE_ENTITLEMENTS_FILE: wrongCertificate.entitlementsPath },
  )
  assert.notEqual(result.status, 0)

  const debugEntitlements = await signedFixture(t, { entitlementsOverrides: { 'get-task-allow': true } })
  result = runCli(
    debugEntitlements.root,
    debugEntitlements.bin,
    ['verify', ...commonArgs('adhoc', debugEntitlements.version, debugEntitlements.build), '--signing-config', debugEntitlements.signingPath, '--ipa', debugEntitlements.ipa],
    { FAKE_ENTITLEMENTS_FILE: debugEntitlements.entitlementsPath },
  )
  assert.notEqual(result.status, 0)

  const expired = await signedFixture(t, {
    profileOverrides: { ExpirationDate: { __datetime__: iso(-1) } },
  })
  result = runCli(
    expired.root,
    expired.bin,
    ['verify', ...commonArgs('adhoc', expired.version, expired.build), '--signing-config', expired.signingPath, '--ipa', expired.ipa],
    { FAKE_ENTITLEMENTS_FILE: expired.entitlementsPath },
  )
  assert.notEqual(result.status, 0)

  const wrongProfileKind = await signedFixture(t, {
    profileOverrides: { ProvisionsAllDevices: true },
  })
  result = runCli(
    wrongProfileKind.root,
    wrongProfileKind.bin,
    ['verify', ...commonArgs('adhoc', wrongProfileKind.version, wrongProfileKind.build), '--signing-config', wrongProfileKind.signingPath, '--ipa', wrongProfileKind.ipa],
    { FAKE_ENTITLEMENTS_FILE: wrongProfileKind.entitlementsPath },
  )
  assert.notEqual(result.status, 0)

  const nearExpiry = await signedFixture(t, {
    profileOverrides: { ExpirationDate: { __datetime__: iso(10) } },
  })
  const report = join(nearExpiry.root, 'verify.json')
  result = runCli(
    nearExpiry.root,
    nearExpiry.bin,
    ['verify', ...commonArgs('adhoc', nearExpiry.version, nearExpiry.build), '--signing-config', nearExpiry.signingPath, '--ipa', nearExpiry.ipa, '--output', report],
    { FAKE_ENTITLEMENTS_FILE: nearExpiry.entitlementsPath },
  )
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stderr, /expires in \d+ days/)
  const verified = JSON.parse(await readFile(report, 'utf8'))
  assert.equal(verified.warnings.length > 0, true)
})

test('zip path traversal is rejected and no output is published', async (t) => {
  const f = await sideloadFixture(t, { traversal: true })
  const output = join(f.root, 'release')
  const result = runCli(
    f.root,
    f.bin,
    ['publish', ...commonArgs('sideload', f.version, f.build), '--ipa', f.ipa, '--output', output],
  )
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /unsafe member path/i)
  await assert.rejects(access(output))
})

test('interrupted packaging removes staging files and leaves no release directory', async (t) => {
  const f = await sideloadFixture(t)
  const output = join(f.root, 'release')
  const harness = `
import importlib.util, sys
spec = importlib.util.spec_from_file_location("release", sys.argv[1])
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)
calls = {"count": 0}
real = release.fsync_path
def broken(path, directory=False):
    calls["count"] += 1
    if calls["count"] == 1:
        raise RuntimeError("interrupted packaging")
    return real(path, directory=directory)
release.fsync_path = broken
try:
    release.publish_release(sys.argv[2], "sideload", "2026.12.9", 9, "https://lantern.example.net", sys.argv[3], state_dir=sys.argv[4])
    print("unexpected success")
    sys.exit(1)
except RuntimeError as error:
    print("failed " + str(error))
`
  const result = spawnSync(
    'python3',
    ['-B', '-c', harness, SCRIPT, f.ipa, output, f.stateDir],
    {
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', HOME: f.root, TMPDIR: f.root },
    },
  )
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /failed interrupted packaging/)
  await assert.rejects(access(output))
  const leftovers = (await readdir(f.root)).filter((name) => name.startsWith('.lantern-apple-stage-'))
  assert.deepEqual(leftovers, [])
  await assert.rejects(access(join(f.root, 'release.receipt.json')))
})

test('the version lock rejects reuse and decreasing versions', async (t) => {
  const f = await sideloadFixture(t)
  const next = await sideloadFixture(t, { version: '2026.12.10', build: 10 })
  const publish = async (version: string, build: number, ipa: string, name: string) =>
    runCli(
      f.root,
      f.bin,
      ['publish', ...commonArgs('sideload', version, build), '--ipa', ipa, '--output', join(f.root, name)],
    )
  let result = await publish('2026.12.9', 9, f.ipa, 'release-1')
  assert.equal(result.status, 0, result.stderr)
  result = await publish('2026.12.9', 9, f.ipa, 'release-2')
  assert.notEqual(result.status, 0)
  result = await publish('2026.12.8', 8, f.ipa, 'release-3')
  assert.notEqual(result.status, 0)
  result = await publish('2026.12.9', 10, f.ipa, 'release-4')
  assert.notEqual(result.status, 0)
  result = await publish('2026.12.10', 10, next.ipa, 'release-5')
  assert.equal(result.status, 0, result.stderr)
  for (const name of ['release-2', 'release-3', 'release-4']) await assert.rejects(access(join(f.root, name)))
})

test('archive stages reserve versions and reject simulator SDK and enterprise opt-in violations', async (t) => {
  const f = await sideloadFixture(t)
  const next = await sideloadFixture(t, { version: '2026.12.10', build: 10 })
  const simulator = runCli(
    f.root,
    f.bin,
    ['archive', ...commonArgs('sideload', f.version, f.build), '--output', join(f.root, 'simulator')],
    { SDKROOT: 'iphonesimulator17.0' },
  )
  assert.notEqual(simulator.status, 0)
  assert.match(simulator.stderr, /simulator SDK/i)
  await assert.rejects(access(join(f.root, 'state')))

  const nonHttps = runCli(f.root, f.bin, [
    'archive',
    '--kind',
    'sideload',
    '--version',
    f.version,
    '--build',
    String(f.build),
    '--home-server',
    'http://lantern.example.net',
    '--output',
    join(f.root, 'plain'),
  ])
  assert.notEqual(nonHttps.status, 0)

  const signingPath = join(f.root, 'enterprise-signing.json')
  await writeFile(signingPath, JSON.stringify(signingConfig('enterprise'), null, 2))
  const enterprise = runCli(f.root, f.bin, [
    'archive',
    ...commonArgs('enterprise', f.version, f.build),
    '--signing-config',
    signingPath,
    '--output',
    join(f.root, 'enterprise'),
  ])
  assert.notEqual(enterprise.status, 0)
  assert.match(enterprise.stderr, /opt-in/i)
  await assert.rejects(access(join(f.root, 'enterprise')))

  const harness = `
import importlib.util, pathlib, sys
spec = importlib.util.spec_from_file_location("release", sys.argv[1])
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)
release.archive_source = lambda revision, destination: destination.mkdir(parents=True, exist_ok=True)
release.check_project_generation = lambda source: None
release.git_revision = lambda: "a" * 40
ipa = pathlib.Path(sys.argv[2])
next_ipa = pathlib.Path(sys.argv[7])
release.build_release = lambda source, work, kind, version, build, home_server, signing=None: (ipa if version == "2026.12.9" else next_ipa, "Xcode 16.0")
state = sys.argv[3]
out1 = pathlib.Path(sys.argv[4])
out2 = pathlib.Path(sys.argv[5])
out3 = pathlib.Path(sys.argv[6])
release.archive_release("sideload", "2026.12.9", 9, "https://lantern.example.net", out1, state_dir=state)
try:
    release.archive_release("sideload", "2026.12.9", 9, "https://lantern.example.net", out2, state_dir=state)
    raise AssertionError("duplicate archive allowed")
except ValueError:
    pass
release.archive_release("sideload", "2026.12.10", 10, "https://lantern.example.net", out3, state_dir=state)
assert (out1 / "lantern.ipa").is_file()
assert not out2.exists()
assert (out3 / "lantern.ipa").is_file()
assert (out1.parent / (out1.name + ".receipt.json")).is_file()
print("ok")
`
  const result = spawnSync(
    'python3',
    [
      '-B',
      '-c',
      harness,
      SCRIPT,
      f.ipa,
      f.stateDir,
      join(f.root, 'archive-1'),
      join(f.root, 'archive-2'),
      join(f.root, 'archive-3'),
      next.ipa,
    ],
    {
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', HOME: f.root, TMPDIR: f.root },
    },
  )
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /ok/)
})
