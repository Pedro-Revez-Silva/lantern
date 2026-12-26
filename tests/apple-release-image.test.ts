import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { access, chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'

const HOME_SERVER = 'https://lantern.example.net'
const TEAM = 'TEAMID1234'
const SCRIPT = resolve('scripts/build-apple-release.py')

function derLength(length: number) {
  if (length < 0x80) return Buffer.from([length])
  const bytes: number[] = []
  let remaining = length
  while (remaining > 0) {
    bytes.unshift(remaining & 0xff)
    remaining >>= 8
  }
  return Buffer.from([0x80 | bytes.length, ...bytes])
}

function der(tag: number, content: Buffer) {
  return Buffer.concat([Buffer.from([tag]), derLength(content.length), content])
}

function utcTime(date: Date) {
  const text = date.toISOString().slice(0, 19).replace(/[-:T]/g, '').slice(2, 14) + 'Z'
  return Buffer.from(text, 'ascii')
}

function makeCertificate(notAfter: Date, serial = 1) {
  const notBefore = new Date(Math.min(Date.now() - 86_400_000, notAfter.getTime() - 86_400_000))
  const serialContent = Buffer.from([serial & 0xff])
  const tbs = der(
    0x30,
    Buffer.concat([
      der(0x02, serialContent),
      der(0x30, Buffer.alloc(0)),
      der(0x30, Buffer.alloc(0)),
      der(0x30, Buffer.concat([der(0x17, utcTime(notBefore)), der(0x17, utcTime(notAfter))])),
    ]),
  )
  return der(0x30, Buffer.concat([tbs, der(0x30, Buffer.alloc(0)), der(0x03, Buffer.from([0]))]))
}

const CERT_BYTES = makeCertificate(new Date(Date.now() + 60 * 86_400_000), 1)
const CERT = CERT_BYTES.toString('latin1')
const CERT_SHA = createHash('sha256').update(CERT_BYTES).digest('hex')
const OTHER_CERT_BYTES = makeCertificate(new Date(Date.now() + 90 * 86_400_000), 2)
const OTHER_CERT = OTHER_CERT_BYTES.toString('latin1')
const OTHER_CERT_SHA = createHash('sha256').update(OTHER_CERT_BYTES).digest('hex')
const SHORT_CERT_EXPIRY = new Date(Date.now() + 10 * 86_400_000)
const SHORT_CERT_BYTES = makeCertificate(SHORT_CERT_EXPIRY, 3)
const SHORT_CERT = SHORT_CERT_BYTES.toString('latin1')
const SHORT_CERT_SHA = createHash('sha256').update(SHORT_CERT_BYTES).digest('hex')
const SHORT_CERT_RFC3339 = SHORT_CERT_EXPIRY.toISOString().slice(0, 19) + 'Z'
const UNREADABLE_CERT = 'fake-cert'
const UNREADABLE_CERT_SHA = createHash('sha256').update(UNREADABLE_CERT, 'latin1').digest('hex')

const ipaBuilder = `
import datetime, json, pathlib, plistlib, stat, struct, sys, zipfile
spec = json.load(sys.stdin)
path = pathlib.Path(sys.argv[1])

def convert(value):
    if isinstance(value, dict):
        if set(value.keys()) == {"__datetime__"}:
            return datetime.datetime.strptime(value["__datetime__"], "%Y-%m-%dT%H:%M:%SZ")
        if set(value.keys()) == {"__uid__"}:
            return plistlib.UID(value["__uid__"])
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

def macho(encrypted=False, cpu=0x0100000C, filetype=2, platform=2,
          platform_command="build_version", signed=False):
    commands = []
    if platform_command == "build_version" and platform is not None:
        commands.append(struct.pack("<IIIIII", 0x32, 24, platform, 0x000E0000, 0x000E0000, 0))
    elif platform_command == "min_iphoneos":
        commands.append(struct.pack("<IIII", 0x25, 16, 0x000E0000, 0x000E0000))
    if encrypted:
        commands.append(struct.pack("<IIIIII", 0x2C, 24, 0, 0, 1, 0))
    if signed:
        commands.append(struct.pack("<IIII", 0x1D, 16, 0, 0))
    body = b"".join(commands)
    header = struct.pack("<IIIIIIII", 0xFEEDFACF, cpu, 0, filetype, len(commands), len(body), 0, 0)
    return header + body

app_name = spec.get("appName", "Lantern")
prefix = "Payload/" + app_name + ".app/"
info = convert(spec["info"])
fmt = plistlib.FMT_BINARY if spec.get("binary") else plistlib.FMT_XML
files = {}
files[prefix + "Info.plist"] = plistlib.dumps(info, fmt=fmt)
executable = spec.get("executable") or {}
if not isinstance(executable, dict):
    executable = {}
files[prefix + "Lantern"] = macho(
    encrypted=executable.get("encrypted", False), cpu=executable.get("cpu", 0x0100000C),
    filetype=executable.get("filetype", 2), platform=executable.get("platform", 2),
    platform_command=executable.get("platformCommand", "build_version"),
    signed=executable.get("signed", False))
if not spec.get("missingFramework"):
    framework = spec.get("framework") or {}
    if not isinstance(framework, dict):
        framework = {}
    files[prefix + "Frameworks/LanternCore.framework/LanternCore"] = macho(
        encrypted=framework.get("encrypted", False), cpu=framework.get("cpu", 0x0100000C),
        filetype=framework.get("filetype", 6), platform=framework.get("platform", 2),
        platform_command=framework.get("platformCommand", "build_version"),
        signed=framework.get("signed", False))
    framework_info = spec.get("frameworkInfo") or {
        "CFBundleIdentifier": "local.lantern.core", "CFBundleExecutable": "LanternCore"}
    if not spec.get("missingFrameworkInfo"):
        files[prefix + "Frameworks/LanternCore.framework/Info.plist"] = plistlib.dumps(
            convert(framework_info), fmt=plistlib.FMT_XML)
if not spec.get("missingIcon"):
    files[prefix + "Assets.car"] = b"asset"
if spec.get("profile") is not None and not spec.get("missingProfile"):
    files[prefix + "embedded.mobileprovision"] = plistlib.dumps(convert(spec["profile"]), fmt=plistlib.FMT_XML)
for name, content in spec.get("extras", {}).items():
    files[prefix + name] = content.encode("utf-8") if isinstance(content, str) else bytes(content)
for entry in spec.get("code", []):
    options = entry.get("macho", {})
    files[prefix + entry["name"]] = macho(
        encrypted=options.get("encrypted", False), cpu=options.get("cpu", 0x0100000C),
        filetype=options.get("filetype", 2), platform=options.get("platform", 2),
        platform_command=options.get("platformCommand", "build_version"),
        signed=options.get("signed", False))
for entry in spec.get("plists", []):
    files[prefix + entry["name"]] = plistlib.dumps(convert(entry["value"]), fmt=plistlib.FMT_XML)

def write_raw(archive, entry):
    if entry.get("directory"):
        archive.writestr(zipfile.ZipInfo(entry["path"] + "/"), b"")
    else:
        archive.writestr(entry["path"], entry.get("text", "").encode("utf-8"))

with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as archive:
    for entry in spec.get("leading", []):
        write_raw(archive, entry)
    for name, content in files.items():
        archive.writestr(name, content)
    for entry in spec.get("trailing", []):
        write_raw(archive, entry)
    if spec.get("traversal"):
        archive.writestr("Payload/Lantern.app/../../evil.txt", b"evil")
    if spec.get("unixSymlink"):
        entry = zipfile.ZipInfo(prefix + "link")
        entry.create_system = 3
        entry.external_attr = 0o120777 << 16
        archive.writestr(entry, "/etc/passwd")
    if spec.get("unixFifo"):
        entry = zipfile.ZipInfo(prefix + "pipe")
        entry.create_system = 3
        entry.external_attr = 0o010644 << 16
        archive.writestr(entry, b"")
    if spec.get("caseCollision"):
        archive.writestr(prefix + "info.plist", b"lower")
    if spec.get("fileDirConflict"):
        archive.writestr(prefix + "conflict", b"file")
        archive.writestr(prefix + "conflict/child", b"child")
`

const codesignStub = `
import os, sys
args = sys.argv[1:]
last = args[-1]
is_framework = "Frameworks/LanternCore.framework" in " ".join(args)
if "--verify" in args:
    if os.environ.get("FAKE_CODESIGN_VERIFY_FAIL") == "1":
        print("invalid signature")
        sys.exit(1)
    print("valid on disk")
    print("satisfies its Designated Requirement")
    sys.exit(0)
if "-dv" in args:
    team = os.environ.get("FAKE_FRAMEWORK_TEAM" if is_framework else "FAKE_TEAM", "TEAMID1234")
    print("TeamIdentifier=" + team)
    print("Authority=Apple Distribution: Lantern (" + team + ")")
    for arg in args:
        if arg.startswith("--extract-certificates="):
            prefix = arg.split("=", 1)[1]
            cert_path = os.environ.get("FAKE_FRAMEWORK_CERT_FILE" if is_framework else "FAKE_CERT_FILE") or os.environ.get("FAKE_CERT_FILE")
            if cert_path:
                with open(cert_path, "rb") as source:
                    data = source.read()
                with open(prefix + "0", "wb") as target:
                    target.write(data)
    sys.exit(0)
if "-d" in args and "--entitlements" in args:
    env_name = "FAKE_FRAMEWORK_ENTITLEMENTS_FILE" if is_framework else "FAKE_ENTITLEMENTS_FILE"
    path = os.environ.get(env_name) or os.environ.get("FAKE_ENTITLEMENTS_FILE")
    if path:
        with open(path, "r") as handle:
            sys.stdout.write(handle.read())
    sys.exit(0)
sys.exit(2)
`

const plistWriter = `
import json, pathlib, plistlib, sys
value = json.loads(sys.argv[1])
pathlib.Path(sys.argv[2]).write_bytes(plistlib.dumps(value, fmt=plistlib.FMT_XML))
`

const xcodebuildStub = `
import json, os, pathlib, re, shutil, sys
args = sys.argv[1:]
if args == ["-version"]:
    print("Xcode 16.0")
    sys.exit(0)
if args == ["-help"]:
    print(os.environ.get("FAKE_XCODE_HELP", "Usage: xcodebuild -exportArchive -exportOptionsPlist path. Valid methods: release-testing, ad-hoc, enterprise, app-store"))
    sys.exit(0)
log = os.environ.get("FAKE_XCODE_LOG")
if log:
    with open(log, "a") as handle:
        handle.write(" ".join(args) + "\\n")
if "-showBuildSettings" in args:
    targets = {
        "Lantern iOS": {"PRODUCT_NAME": "Lantern", "PRODUCT_BUNDLE_IDENTIFIER": "local.lantern.apple"},
        "LanternCore-iOS": {"PRODUCT_NAME": "LanternCore", "PRODUCT_BUNDLE_IDENTIFIER": "local.lantern.core"},
    }
    target = args[args.index("-target") + 1]
    if target not in targets or "-json" not in args:
        sys.exit(2)
    project = dict(targets[target], TARGET_NAME=target, CODE_SIGN_STYLE="Automatic", CODE_SIGNING_REQUIRED="YES")
    overrides = {}
    for line in pathlib.Path(args[args.index("-xcconfig") + 1]).read_text().splitlines():
        key, separator, value = line.partition("=")
        if separator:
            overrides[key.strip()] = value.strip()
    reference = re.compile(r"\\$\\(([A-Za-z0-9_]+)\\)")
    def resolve(name, depth=0):
        if depth > 16:
            sys.exit(3)
        raw = overrides.get(name, project.get(name, ""))
        while reference.search(raw):
            raw = reference.sub(lambda match: resolve(match.group(1), depth + 1), raw)
        return raw
    settings = {name: resolve(name) for name in {*project, *overrides}}
    leak = os.environ.get("FAKE_XCODE_CORE_PROFILE")
    if leak and target == "LanternCore-iOS":
        settings["PROVISIONING_PROFILE_SPECIFIER"] = leak
    if os.environ.get("FAKE_XCODE_SETTINGS_FAIL") == target:
        sys.exit(65)
    print(json.dumps([{"action": "build", "target": target, "buildSettings": settings}]))
    sys.exit(0)
if "archive" in args:
    kept = os.environ.get("FAKE_XCODE_XCCONFIG_OUT")
    if kept:
        source = pathlib.Path(args[args.index("-xcconfig") + 1])
        shutil.copyfile(source, kept)
        pathlib.Path(kept + ".mode").write_text(oct(source.stat().st_mode & 0o777))
    archive = args[args.index("-archivePath") + 1]
    pathlib.Path(archive).mkdir(parents=True, exist_ok=True)
    sys.exit(0)
if "-exportArchive" in args:
    export = pathlib.Path(args[args.index("-exportPath") + 1])
    export.mkdir(parents=True, exist_ok=True)
    if os.environ.get("FAKE_XCODE_EXPORT_OPTIONS_OUT"):
        options = pathlib.Path(args[args.index("-exportOptionsPlist") + 1])
        shutil.copyfile(options, os.environ["FAKE_XCODE_EXPORT_OPTIONS_OUT"])
    shutil.copyfile(os.environ["FAKE_EXPORT_IPA"], export / "Lantern.ipa")
    sys.exit(0)
if "build" in args:
    if os.environ.get("FAKE_BUILD_APP_DIR"):
        derived = pathlib.Path(args[args.index("-derivedDataPath") + 1])
        destination = derived / "Build/Products/Release-iphoneos/Lantern.app"
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copytree(os.environ["FAKE_BUILD_APP_DIR"], destination, dirs_exist_ok=True)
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
    signingIdentity: `Apple Distribution: Lantern (${TEAM})`,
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

const gitStub = `
import sys
if sys.argv[1:] == ["rev-parse", "HEAD"]:
    print("a" * 40)
    sys.exit(0)
sys.exit(1)
`

async function installStubs(root: string) {
  const bin = join(root, 'bin')
  await mkdir(bin, { recursive: true })
  const shebang = `${String.fromCharCode(35)}!/usr/bin/env python3\n`
  for (const [name, body] of [
    ['codesign', codesignStub],
    ['git', gitStub],
    ['security', securityStub],
    ['xcodebuild', xcodebuildStub],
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
      FAKE_CERT_FILE: join(root, 'certificate.der'),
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
    frameworkInfo?: Record<string, unknown>
    missingFrameworkInfo?: boolean
    extras?: Record<string, unknown>
    unixSymlink?: boolean
    unixFifo?: boolean
    caseCollision?: boolean
    fileDirConflict?: boolean
    spec?: Record<string, unknown>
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
  await writeFile(join(root, 'certificate.der'), CERT_BYTES)
  await writeFile(join(root, 'other-certificate.der'), OTHER_CERT_BYTES)
  await writeFile(join(root, 'short-certificate.der'), SHORT_CERT_BYTES)
  await writeFile(join(root, 'unreadable-certificate.der'), Buffer.from(UNREADABLE_CERT, 'latin1'))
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
    frameworkInfo: options.frameworkInfo,
    missingFrameworkInfo: options.missingFrameworkInfo,
    extras: options.extras,
    ...options.spec,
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
    frameworkInfo?: Record<string, unknown>
    missingFrameworkInfo?: boolean
    profile?: Record<string, unknown> | null
    extras?: Record<string, unknown>
    unixSymlink?: boolean
    unixFifo?: boolean
    caseCollision?: boolean
    fileDirConflict?: boolean
    spec?: Record<string, unknown>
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
    frameworkInfo: options.frameworkInfo,
    missingFrameworkInfo: options.missingFrameworkInfo,
    profile: options.profile,
    extras: options.extras,
    unixSymlink: options.unixSymlink,
    unixFifo: options.unixFifo,
    caseCollision: options.caseCollision,
    fileDirConflict: options.fileDirConflict,
    ...options.spec,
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

test('a sideload build packages the real app bundle directory name through verify and publish', async (t) => {
  const f = await sideloadFixture(t)
  const extracted = join(f.root, 'extracted')
  const extract = spawnSync('python3', [
    '-B',
    '-c',
    'import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])',
    f.ipa,
    extracted,
  ], { encoding: 'utf8' })
  assert.equal(extract.status, 0, extract.stderr)
  const appDir = join(extracted, 'Payload', 'Lantern.app')
  await mkdir(join(f.root, 'source'), { recursive: true })
  const harness = `
import importlib.util, pathlib, sys, zipfile
spec = importlib.util.spec_from_file_location("release", sys.argv[1])
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)
source = pathlib.Path(sys.argv[2])
work = pathlib.Path(sys.argv[3])
work.mkdir(parents=True, exist_ok=True)
ipa, version = release.build_release(source, work, "sideload", "2026.12.9", 9, "https://lantern.example.net")
assert version == "Xcode 16.0"
with zipfile.ZipFile(ipa) as archive:
    names = archive.namelist()
    assert names and all(name.startswith("Payload/Lantern.app/") for name in names), names
    assert "Payload/Lantern.app/Info.plist" in names, names
verification = release.verify_ipa(ipa, "sideload", "2026.12.9", 9, "https://lantern.example.net")
document = release.publish_release(ipa, "sideload", "2026.12.9", 9, "https://lantern.example.net", sys.argv[4], state_dir=sys.argv[5])
assert document["sha256"] == verification["sha256"]
assert (pathlib.Path(sys.argv[4]) / "lantern.ipa").is_file()
print("ok")
`
  const output = join(f.root, 'release')
  const result = spawnSync(
    'python3',
    ['-B', '-c', harness, SCRIPT, join(f.root, 'source'), join(f.root, 'work'), output, f.stateDir],
    {
      encoding: 'utf8',
      env: {
        PATH: `${f.bin}:${process.env.PATH ?? ''}`,
        HOME: f.root,
        TMPDIR: f.root,
        FAKE_BUILD_APP_DIR: appDir,
      },
    },
  )
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /ok/)
  assert.deepEqual((await readdir(output)).sort(), ['lantern.ipa', 'release.json'])
})

test('one durable default version state root is shared across channels and signing directories', async (t) => {
  const adhoc = await signedFixture(t, { version: '2026.12.9', build: 9 })
  const sideload = await sideloadFixture(t, { version: '2026.12.9', build: 9 })
  const next = await signedFixture(t, { version: '2026.12.10', build: 10 })
  const shared = await makeRoot(t)
  const signingOne = join(shared, 'signing-one')
  const signingTwo = join(shared, 'signing-two')
  await mkdir(signingOne, { recursive: true })
  await mkdir(signingTwo, { recursive: true })
  const signingOnePath = join(signingOne, 'release.json')
  const signingTwoPath = join(signingTwo, 'release.json')
  await writeFile(signingOnePath, await readFile(adhoc.signingPath))
  await writeFile(signingTwoPath, await readFile(next.signingPath))
  const baseEnv = {
    LANTERN_APPLE_STATE_DIR: '',
    FAKE_ENTITLEMENTS_FILE: adhoc.entitlementsPath,
    FAKE_CERT_FILE: join(adhoc.root, 'certificate.der'),
  }
  const first = runCli(
    shared,
    adhoc.bin,
    ['publish', ...commonArgs('adhoc', adhoc.version, adhoc.build), '--signing-config', signingOnePath, '--ipa', adhoc.ipa, '--output', join(shared, 'release-1')],
    baseEnv,
  )
  assert.equal(first.status, 0, first.stderr)
  const stateRoot = join(shared, '.local', 'state', 'lantern-apple-release-state')
  await assert.rejects(access(join(shared, '.cache', 'lantern-apple-release-state')))
  const stateFile = join(stateRoot, 'versions-local.lantern.apple.json')
  const firstState = JSON.parse(await readFile(stateFile, 'utf8'))
  assert.equal(firstState.lastPublished.buildNumber, 9)
  const duplicateAcrossChannel = runCli(
    shared,
    adhoc.bin,
    ['publish', ...commonArgs('sideload', sideload.version, sideload.build), '--ipa', sideload.ipa, '--output', join(shared, 'release-2')],
    baseEnv,
  )
  assert.notEqual(duplicateAcrossChannel.status, 0)
  await assert.rejects(access(join(shared, 'release-2')))
  const nextRelease = runCli(
    shared,
    adhoc.bin,
    ['publish', ...commonArgs('adhoc', next.version, next.build), '--signing-config', signingTwoPath, '--ipa', next.ipa, '--output', join(shared, 'release-3')],
    { ...baseEnv, FAKE_ENTITLEMENTS_FILE: next.entitlementsPath, FAKE_CERT_FILE: join(next.root, 'certificate.der') },
  )
  assert.equal(nextRelease.status, 0, nextRelease.stderr)
  const secondState = JSON.parse(await readFile(stateFile, 'utf8'))
  assert.equal(secondState.lastPublished.buildNumber, 10)
  await assert.rejects(access(join(signingOne, 'versions-local.lantern.apple.json')))
  await assert.rejects(access(join(signingTwo, 'versions-local.lantern.apple.json')))
})

test('packager enforces strict origins and serialized release bounds before publishing', { timeout: 120_000 }, async (t) => {
  const f = await sideloadFixture(t)
  for (const server of [
    'https://lantern.example.net.',
    'https://lantern.example.net.:8443',
    'https://lantern.example.net:443',
    'https://lantern.example.net:08443',
    'https://lantern.example.net:65536',
    'https://lantern_app.example.net',
    'https://lantern_app.example.net:8443',
    'https://-lantern.example.net',
    'https://[2001:0db8::1]',
    'https://[2001:0db8::1]:8443',
  ]) {
    const result = runCli(f.root, f.bin, [
      'verify',
      '--kind',
      'sideload',
      '--version',
      f.version,
      '--build',
      String(f.build),
      '--home-server',
      server,
      '--ipa',
      f.ipa,
    ])
    assert.notEqual(result.status, 0, server)
  }
  for (const [index, server] of ['https://lantern.example.net:8443', 'https://[2001:db8::1]:8443'].entries()) {
    const ported = await sideloadFixture(t, { infoOverrides: { LanternHomeServer: server } })
    const args = ['--kind', 'sideload', '--version', ported.version, '--build', String(ported.build), '--home-server', server, '--ipa', ported.ipa]
    const verified = runCli(ported.root, ported.bin, ['verify', ...args])
    assert.equal(verified.status, 0, `${server} ${verified.stderr}`)
    assert.equal(JSON.parse(verified.stdout).homeServer, server)
    const release = join(ported.root, `release-${index}`)
    const publication = runCli(ported.root, ported.bin, ['publish', ...args, '--output', release])
    assert.equal(publication.status, 0, `${server} ${publication.stderr}`)
    assert.equal(JSON.parse(await readFile(join(release, 'release.json'), 'utf8')).homeServer, server)
    const mismatched = runCli(ported.root, ported.bin, ['verify', ...args.map((value) => (value === server ? HOME_SERVER : value))])
    assert.notEqual(mismatched.status, 0, server)
  }
  const oversized = await sideloadFixture(t, {
    infoOverrides: { NSLocalNetworkUsageDescription: 'Réseau local '.repeat(400) },
  })
  const output = join(oversized.root, 'release')
  const published = runCli(
    oversized.root,
    oversized.bin,
    ['publish', ...commonArgs('sideload', oversized.version, oversized.build), '--ipa', oversized.ipa, '--output', output],
  )
  assert.notEqual(published.status, 0)
  assert.match(published.stderr, /4096|release description/i)
  await assert.rejects(access(output))
  await assert.rejects(access(oversized.stateDir))
  const harness = `
import importlib.util, sys
spec = importlib.util.spec_from_file_location("release", sys.argv[1])
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)
document = {
    "schemaVersion": 1,
    "bundleId": "local.lantern.apple",
    "buildNumber": 9,
    "versionName": "2026.12.9",
    "sha256": "a" * 64,
    "sizeBytes": 1,
    "minOSVersion": "17.0",
    "homeServer": "https://lantern.example.net",
    "distributionKind": "adhoc",
    "publishedAt": "2030-01-01T00:00:00Z",
    "provisioningExpiresAt": "2030-01-01T00:00:00Z",
}
try:
    release.validate_release_document(document)
    raise AssertionError("equal publication and expiry accepted")
except ValueError:
    pass
document["publishedAt"] = "2029-01-01T00:00:00Z"
document["provisioningExpiresAt"] = "2030-01-01T00:00:00Z"
release.validate_release_document(document)
print("ok")
`
  const check = spawnSync('python3', ['-B', '-c', harness, SCRIPT], { encoding: 'utf8' })
  assert.equal(check.status, 0, check.stderr)
  assert.match(check.stdout, /ok/)
})

test('signed verification binds actual leaf certificates, expiry and profile authorization', async (t) => {
  const multiple = await signedFixture(t, {
    profileOverrides: { DeveloperCertificates: [OTHER_CERT, CERT] },
  })
  const report = join(multiple.root, 'report.json')
  let result = runCli(
    multiple.root,
    multiple.bin,
    ['verify', ...commonArgs('adhoc', multiple.version, multiple.build), '--signing-config', multiple.signingPath, '--ipa', multiple.ipa, '--output', report],
    { FAKE_ENTITLEMENTS_FILE: multiple.entitlementsPath },
  )
  assert.equal(result.status, 0, result.stderr)

  const leafMismatch = await signedFixture(t)
  result = runCli(
    leafMismatch.root,
    leafMismatch.bin,
    ['verify', ...commonArgs('adhoc', leafMismatch.version, leafMismatch.build), '--signing-config', leafMismatch.signingPath, '--ipa', leafMismatch.ipa],
    { FAKE_ENTITLEMENTS_FILE: leafMismatch.entitlementsPath, FAKE_CERT_FILE: join(leafMismatch.root, 'other-certificate.der') },
  )
  assert.notEqual(result.status, 0)

  const authorizedMismatch = await signedFixture(t, {
    profileOverrides: { DeveloperCertificates: [CERT, OTHER_CERT] },
  })
  result = runCli(
    authorizedMismatch.root,
    authorizedMismatch.bin,
    ['verify', ...commonArgs('adhoc', authorizedMismatch.version, authorizedMismatch.build), '--signing-config', authorizedMismatch.signingPath, '--ipa', authorizedMismatch.ipa],
    { FAKE_ENTITLEMENTS_FILE: authorizedMismatch.entitlementsPath, FAKE_CERT_FILE: join(authorizedMismatch.root, 'other-certificate.der') },
  )
  assert.notEqual(result.status, 0)

  const frameworkMismatch = await signedFixture(t)
  result = runCli(
    frameworkMismatch.root,
    frameworkMismatch.bin,
    ['verify', ...commonArgs('adhoc', frameworkMismatch.version, frameworkMismatch.build), '--signing-config', frameworkMismatch.signingPath, '--ipa', frameworkMismatch.ipa],
    { FAKE_ENTITLEMENTS_FILE: frameworkMismatch.entitlementsPath, FAKE_FRAMEWORK_CERT_FILE: join(frameworkMismatch.root, 'other-certificate.der') },
  )
  assert.notEqual(result.status, 0)

  const unreadable = await signedFixture(t, {
    profileOverrides: { DeveloperCertificates: [UNREADABLE_CERT] },
    configOverrides: { certificateSha256: UNREADABLE_CERT_SHA, certificateExpiresAt: iso(60) },
  })
  result = runCli(
    unreadable.root,
    unreadable.bin,
    ['verify', ...commonArgs('adhoc', unreadable.version, unreadable.build), '--signing-config', unreadable.signingPath, '--ipa', unreadable.ipa],
    { FAKE_ENTITLEMENTS_FILE: unreadable.entitlementsPath, FAKE_CERT_FILE: join(unreadable.root, 'unreadable-certificate.der') },
  )
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /certificate validity could not be read/i)

  const earlierLeaf = await signedFixture(t, {
    profileOverrides: { DeveloperCertificates: [SHORT_CERT] },
    configOverrides: { certificateSha256: SHORT_CERT_SHA },
  })
  const earlierReport = join(earlierLeaf.root, 'report.json')
  result = runCli(
    earlierLeaf.root,
    earlierLeaf.bin,
    ['verify', ...commonArgs('adhoc', earlierLeaf.version, earlierLeaf.build), '--signing-config', earlierLeaf.signingPath, '--ipa', earlierLeaf.ipa, '--output', earlierReport],
    { FAKE_ENTITLEMENTS_FILE: earlierLeaf.entitlementsPath, FAKE_CERT_FILE: join(earlierLeaf.root, 'short-certificate.der') },
  )
  assert.equal(result.status, 0, result.stderr)
  const verified = JSON.parse(await readFile(earlierReport, 'utf8'))
  assert.equal(verified.provisioningExpiresAt, SHORT_CERT_RFC3339)
  assert.equal(verified.warnings.length > 0, true)

  const badEntitlement = await signedFixture(t, {
    entitlementsOverrides: { 'com.apple.developer.arbitrary': true },
  })
  result = runCli(
    badEntitlement.root,
    badEntitlement.bin,
    ['verify', ...commonArgs('adhoc', badEntitlement.version, badEntitlement.build), '--signing-config', badEntitlement.signingPath, '--ipa', badEntitlement.ipa],
    { FAKE_ENTITLEMENTS_FILE: badEntitlement.entitlementsPath },
  )
  assert.notEqual(result.status, 0)

  const incompatible = await signedFixture(t, {
    entitlementsOverrides: { 'keychain-access-groups': [`${TEAM}.signed`] },
    profileOverrides: {
      Entitlements: {
        'application-identifier': `${TEAM}.local.lantern.apple`,
        'com.apple.developer.team-identifier': TEAM,
        'get-task-allow': false,
        'keychain-access-groups': [`${TEAM}.profile`],
      },
    },
  })
  result = runCli(
    incompatible.root,
    incompatible.bin,
    ['verify', ...commonArgs('adhoc', incompatible.version, incompatible.build), '--signing-config', incompatible.signingPath, '--ipa', incompatible.ipa],
    { FAKE_ENTITLEMENTS_FILE: incompatible.entitlementsPath },
  )
  assert.notEqual(result.status, 0)
})

test('archive scopes the signing identity and profile to the app target and checks the export method', { timeout: 120_000 }, async (t) => {
  const f = await signedFixture(t)
  await mkdir(join(f.root, 'source'), { recursive: true })
  const log = join(f.root, 'xcode.log')
  const optionsOut = join(f.root, 'export-options.plist')
  const xcconfigOut = join(f.root, 'signing.xcconfig')
  const harness = `
import importlib.util, pathlib, plistlib, sys
spec = importlib.util.spec_from_file_location("release", sys.argv[1])
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)
release.archive_source = lambda revision, destination: destination.mkdir(parents=True, exist_ok=True)
release.check_project_generation = lambda source: None
release.git_revision = lambda: "a" * 40
release.archive_release("adhoc", "2026.12.9", 9, "https://lantern.example.net", sys.argv[2], signing_path=sys.argv[3], state_dir=sys.argv[4])
options = plistlib.loads(pathlib.Path(sys.argv[5]).read_bytes())
assert options["signingCertificate"] == "Apple Distribution: Lantern (TEAMID1234)"
assert options["provisioningProfiles"]["local.lantern.apple"] == "profile-uuid"
print("ok")
`
  const result = spawnSync(
    'python3',
    ['-B', '-c', harness, SCRIPT, join(f.root, 'release'), f.signingPath, f.stateDir, optionsOut],
    {
      encoding: 'utf8',
      env: {
        PATH: `${f.bin}:${process.env.PATH ?? ''}`,
        HOME: f.root,
        TMPDIR: f.root,
        FAKE_TEAM: TEAM,
        FAKE_CERT_FILE: join(f.root, 'certificate.der'),
        FAKE_ENTITLEMENTS_FILE: f.entitlementsPath,
        FAKE_EXPORT_IPA: f.ipa,
        FAKE_XCODE_LOG: log,
        FAKE_XCODE_EXPORT_OPTIONS_OUT: optionsOut,
        FAKE_XCODE_XCCONFIG_OUT: xcconfigOut,
      },
    },
  )
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /ok/)
  const commands = (await readFile(log, 'utf8')).split('\n')
  const archiveIndex = commands.findIndex((line) => line.includes(' -archivePath') && !line.includes('-exportArchive'))
  const archiveCommand = commands[archiveIndex] ?? ''
  assert.match(archiveCommand, / -xcconfig \S+LanternReleaseSigning\.xcconfig archive$/)
  for (const setting of ['CODE_SIGN_IDENTITY=', 'PROVISIONING_PROFILE_SPECIFIER=', 'PROVISIONING_PROFILE=', 'CODE_SIGN_STYLE=', 'DEVELOPMENT_TEAM=']) {
    assert.equal(commands.some((line) => line.includes(setting)), false, setting)
  }
  const inspected = commands.slice(0, archiveIndex).filter((line) => line.includes('-showBuildSettings'))
  assert.deepEqual(
    inspected.map((line) => /-target (.+) -configuration Release -sdk iphoneos -xcconfig /.exec(line)?.[1]),
    ['Lantern iOS', 'LanternCore-iOS'],
  )
  assert.deepEqual((await readFile(xcconfigOut, 'utf8')).split('\n'), [
    'DEVELOPMENT_TEAM = TEAMID1234',
    'CODE_SIGN_STYLE = Manual',
    'LANTERN_RELEASE_IDENTITY_Lantern = Apple Distribution: Lantern (TEAMID1234)',
    'LANTERN_RELEASE_PROFILE_Lantern = profile-uuid',
    'LANTERN_RELEASE_SIGNING_Lantern = YES',
    'CODE_SIGN_IDENTITY = $(LANTERN_RELEASE_IDENTITY_$(PRODUCT_NAME))',
    'PROVISIONING_PROFILE_SPECIFIER = $(LANTERN_RELEASE_PROFILE_$(PRODUCT_NAME))',
    'PROVISIONING_PROFILE = ',
    'CODE_SIGNING_REQUIRED = $(LANTERN_RELEASE_SIGNING_$(PRODUCT_NAME))',
    '',
  ])
  assert.equal(await readFile(`${xcconfigOut}.mode`, 'utf8'), '0o600')
  const project = await readFile(resolve('clients/apple/Lantern.xcodeproj/project.pbxproj'), 'utf8')
  for (const [target, product] of [['Lantern iOS', 'Lantern'], ['LanternCore-iOS', 'LanternCore']]) {
    assert.match(project, new RegExp(`name = "?${target}"?;\\s+productName = ${product};`), target)
  }

  const scoped = `
import importlib.util, json, pathlib, sys, tempfile
spec = importlib.util.spec_from_file_location("release", sys.argv[1])
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)
source = pathlib.Path(sys.argv[2])
calls = pathlib.Path(sys.argv[4])
outcomes = {}
for index, overrides in enumerate(json.loads(sys.argv[5])):
    signing = json.loads(pathlib.Path(sys.argv[3]).read_text())
    signing.update(overrides)
    calls.write_text("")
    try:
        work = pathlib.Path(tempfile.mkdtemp(dir=source.parent)) / "work"
        release.build_release(source, work, "adhoc", "2026.12.9", 9, "https://lantern.example.net", signing)
        assert sorted(entry.name for entry in work.iterdir() if entry.suffix == ".xcconfig") == ["LanternReleaseSigning.xcconfig"]
        outcomes[index] = "built"
    except ValueError as error:
        outcomes[index] = str(error)
    assert " -archivePath" not in calls.read_text() or outcomes[index] == "built", outcomes
print(json.dumps(outcomes))
`
  const scopedRun = (env: Record<string, string>, overrides: Record<string, unknown>[]) => {
    const run = spawnSync(
      'python3',
      ['-B', '-c', scoped, SCRIPT, join(f.root, 'source'), f.signingPath, log, JSON.stringify(overrides)],
      {
        encoding: 'utf8',
        env: { PATH: `${f.bin}:${process.env.PATH ?? ''}`, HOME: f.root, TMPDIR: f.root, FAKE_XCODE_LOG: log, FAKE_EXPORT_IPA: f.ipa, ...env },
      },
    )
    assert.equal(run.status, 0, run.stderr)
    return JSON.parse(run.stdout) as Record<string, string>
  }
  assert.deepEqual(scopedRun({}, [{}]), { 0: 'built' })
  assert.match(scopedRun({ FAKE_XCODE_CORE_PROFILE: 'profile-uuid' }, [{}])[0], /LanternCore target resolved the app-only PROVISIONING_PROFILE_SPECIFIER/)
  assert.match(scopedRun({ FAKE_XCODE_SETTINGS_FAIL: 'LanternCore-iOS' }, [{}])[0], /could not resolve the signing settings of LanternCore-iOS/)
  assert.match(scopedRun({ FAKE_XCODE_SETTINGS_FAIL: 'Lantern iOS' }, [{}])[0], /could not resolve the signing settings of Lantern iOS/)
  const malformed = scopedRun({}, [
    { signingIdentity: 'Apple Distribution: $(HOME)' },
    { signingIdentity: 'Apple Distribution // Lantern' },
    { provisioningProfiles: { 'local.lantern.apple': 'profile $(HOME)' } },
    { provisioningProfiles: { 'local.lantern.apple': 'profile\nCODE_SIGNING_ALLOWED = NO' } },
    { provisioningProfiles: { 'local.lantern.apple': ' profile-uuid' } },
  ])
  assert.match(malformed[0], /identity is malformed/)
  assert.match(malformed[1], /identity is malformed/)
  for (const index of [2, 3, 4]) assert.match(malformed[index], /provisioning profile for the iOS bundle/)

  const unsupported = `
import importlib.util, pathlib, sys
spec = importlib.util.spec_from_file_location("release", sys.argv[1])
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)
signing = release.load_signing_config(pathlib.Path(sys.argv[2]), required=True)
try:
    release.build_release(pathlib.Path(sys.argv[3]), pathlib.Path(sys.argv[4]), "adhoc", "2026.12.9", 9, "https://lantern.example.net", signing)
    raise AssertionError("unsupported method accepted")
except ValueError as error:
    assert "export method" in str(error), error
print("ok")
`
  const rejected = spawnSync(
    'python3',
    ['-B', '-c', unsupported, SCRIPT, f.signingPath, join(f.root, 'source'), join(f.root, 'work')],
    {
      encoding: 'utf8',
      env: {
        PATH: `${f.bin}:${process.env.PATH ?? ''}`,
        HOME: f.root,
        TMPDIR: f.root,
        FAKE_XCODE_HELP: 'Usage: xcodebuild -exportArchive -exportOptionsPlist options. Valid methods: enterprise',
      },
    },
  )
  assert.equal(rejected.status, 0, rejected.stderr)
  assert.match(rejected.stdout, /ok/)
})

test('sideload and signed artifact verification reject machine, role and permission violations', async (t) => {
  const sideloadCases = [
    await sideloadFixture(t, { executable: { platform: 7 } }),
    await sideloadFixture(t, { framework: { platform: 7 } }),
    await sideloadFixture(t, { executable: { platform: null, platformCommand: 'none' } }),
    await sideloadFixture(t, { executable: { filetype: 6 } }),
    await sideloadFixture(t, { framework: { filetype: 2 } }),
    await sideloadFixture(t, { executable: { signed: true } }),
    await sideloadFixture(t, { framework: { signed: true } }),
    await sideloadFixture(t, { infoOverrides: { NSCameraUsageDescription: 'Camera' } }),
    await sideloadFixture(t, {
      frameworkInfo: {
        CFBundleIdentifier: 'local.lantern.core',
        CFBundleExecutable: 'LanternCore',
        NSCameraUsageDescription: 'Camera',
      },
    }),
    await sideloadFixture(t, { missingFrameworkInfo: true }),
  ]
  for (const f of sideloadCases) {
    const result = runCli(f.root, f.bin, ['verify', ...commonArgs('sideload', f.version, f.build), '--ipa', f.ipa])
    assert.notEqual(result.status, 0)
  }
})

test('snapshot verification rejects unsafe inputs, member types, collisions and binds publication to one snapshot', async (t) => {
  const symlinkInput = await sideloadFixture(t)
  const link = join(symlinkInput.root, 'link.ipa')
  await symlink(symlinkInput.ipa, link)
  let result = runCli(symlinkInput.root, symlinkInput.bin, ['verify', ...commonArgs('sideload', symlinkInput.version, symlinkInput.build), '--ipa', link])
  assert.notEqual(result.status, 0)

  for (const f of [
    await sideloadFixture(t, { unixSymlink: true }),
    await sideloadFixture(t, { unixFifo: true }),
    await sideloadFixture(t, { caseCollision: true }),
    await sideloadFixture(t, { fileDirConflict: true }),
  ]) {
    result = runCli(f.root, f.bin, ['verify', ...commonArgs('sideload', f.version, f.build), '--ipa', f.ipa])
    assert.notEqual(result.status, 0)
  }

  const mutation = await sideloadFixture(t)
  const original = await readFile(mutation.ipa)
  const harness = `
import hashlib, importlib.util, pathlib, sys
spec = importlib.util.spec_from_file_location("release", sys.argv[1])
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)
input_path = pathlib.Path(sys.argv[2])
original = input_path.read_bytes()
real = release.verify_ipa_snapshot
def mutate_after_staging(snapshot, *args, **kwargs):
    input_path.write_bytes(b"mutated external input")
    return real(snapshot, *args, **kwargs)
release.verify_ipa_snapshot = mutate_after_staging
document = release.publish_release(input_path, "sideload", "2026.12.9", 9, "https://lantern.example.net", sys.argv[3], state_dir=sys.argv[4])
assert pathlib.Path(sys.argv[3], "lantern.ipa").read_bytes() == original
assert document["sha256"] == hashlib.sha256(original).hexdigest()
print("ok")
`
  const output = join(mutation.root, 'release')
  const published = spawnSync(
    'python3',
    ['-B', '-c', harness, SCRIPT, mutation.ipa, output, mutation.stateDir],
    {
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', HOME: mutation.root, TMPDIR: mutation.root },
    },
  )
  assert.equal(published.status, 0, published.stderr)
  assert.match(published.stdout, /ok/)
  assert.equal((await readFile(mutation.ipa)).equals(Buffer.from('mutated external input')), true)
  assert.equal((await readFile(join(output, 'lantern.ipa'))).equals(original), true)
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

test('the default version ledger lives in persistent state and never silently abandons a cache ledger', { timeout: 120_000 }, async (t) => {
  const f = await sideloadFixture(t)
  const next = await sideloadFixture(t, { version: '2026.12.10', build: 10 })
  const publish = (home: string, fixture: typeof f, output: string, env: Record<string, string> = {}) =>
    runCli(
      home,
      fixture.bin,
      ['publish', ...commonArgs('sideload', fixture.version, fixture.build), '--ipa', fixture.ipa, '--output', output],
      { LANTERN_APPLE_STATE_DIR: '', ...env },
    )
  const ledger = 'versions-local.lantern.apple.json'

  const xdg = await makeRoot(t)
  const stateHome = join(xdg, 'operator-state')
  let result = publish(xdg, f, join(xdg, 'release'), { XDG_STATE_HOME: stateHome })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(JSON.parse(await readFile(join(stateHome, 'lantern-apple-release-state', ledger), 'utf8')).lastPublished.buildNumber, 9)
  await assert.rejects(access(join(xdg, '.local')))
  await assert.rejects(access(join(xdg, '.cache', 'lantern-apple-release-state')))
  result = publish(xdg, f, join(xdg, 'release-again'), { XDG_STATE_HOME: stateHome })
  assert.notEqual(result.status, 0)
  await assert.rejects(access(join(xdg, 'release-again')))

  const relative = await makeRoot(t)
  result = publish(relative, f, join(relative, 'release'), { XDG_STATE_HOME: 'operator-state' })
  assert.equal(result.status, 0, result.stderr)
  await access(join(relative, '.local', 'state', 'lantern-apple-release-state', ledger))

  const legacy = await makeRoot(t)
  const cache = join(legacy, '.cache', 'lantern-apple-release-state')
  await mkdir(cache, { recursive: true })
  const history = JSON.stringify({
    schemaVersion: 1,
    bundleId: 'local.lantern.apple',
    lastReserved: { buildNumber: 9, versionName: '2026.12.9' },
    lastPublished: { buildNumber: 9, versionName: '2026.12.9' },
  })
  await writeFile(join(cache, ledger), history)
  result = publish(legacy, f, join(legacy, 'release'))
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /Move the Apple version state from .*\.cache.* to .*\.local\/state/)
  await assert.rejects(access(join(legacy, 'release')))
  await assert.rejects(access(join(legacy, '.local')))
  assert.equal(await readFile(join(cache, ledger), 'utf8'), history)
  const moved = join(legacy, '.local', 'state', 'lantern-apple-release-state')
  await mkdir(moved, { recursive: true })
  await writeFile(join(moved, ledger), history)
  result = publish(legacy, f, join(legacy, 'release'))
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /already been published|not newer/)
  result = publish(legacy, next, join(legacy, 'release-next'))
  assert.equal(result.status, 0, result.stderr)

  const stale = await makeRoot(t)
  const staleCache = join(stale, '.cache', 'lantern-apple-release-state')
  const staleState = join(stale, '.local', 'state', 'lantern-apple-release-state')
  await mkdir(staleCache, { recursive: true })
  await mkdir(staleState, { recursive: true })
  await writeFile(join(staleCache, ledger), history)
  await writeFile(
    join(staleState, ledger),
    JSON.stringify({
      schemaVersion: 1,
      bundleId: 'local.lantern.apple',
      lastReserved: { buildNumber: 8, versionName: '2026.12.8' },
      lastPublished: { buildNumber: 8, versionName: '2026.12.8' },
    }),
  )
  result = publish(stale, f, join(stale, 'release-stale'))
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /ahead of or diverges/)
  await assert.rejects(access(join(stale, 'release-stale')))
  assert.equal(JSON.parse(await readFile(join(moved, ledger), 'utf8')).lastPublished.buildNumber, 10)
  assert.equal(await readFile(join(cache, ledger), 'utf8'), history)
})

test('profile team wildcards authorize concrete same-team identifiers and nothing wider', { timeout: 120_000 }, async (t) => {
  const wildcard = {
    'application-identifier': `${TEAM}.*`,
    'com.apple.developer.team-identifier': TEAM,
    'get-task-allow': false,
    'keychain-access-groups': [`${TEAM}.*`],
  }
  const verify = async (options: Parameters<typeof signedFixture>[1]) => {
    const f = await signedFixture(t, options)
    return runCli(
      f.root,
      f.bin,
      ['verify', ...commonArgs('adhoc', f.version, f.build), '--signing-config', f.signingPath, '--ipa', f.ipa],
      { FAKE_ENTITLEMENTS_FILE: f.entitlementsPath },
    )
  }
  const group = `${TEAM}.local.lantern.apple`
  for (const options of [
    { profileOverrides: { Entitlements: wildcard }, entitlementsOverrides: { 'keychain-access-groups': [group] } },
    { profileOverrides: { Entitlements: wildcard }, entitlementsOverrides: { 'keychain-access-groups': [group, `${TEAM}.shared`] } },
    { profileOverrides: { Entitlements: wildcard } },
    {
      profileOverrides: { Entitlements: { ...wildcard, 'application-identifier': group, 'keychain-access-groups': [`${TEAM}.*`, group] } },
      entitlementsOverrides: { 'keychain-access-groups': [group] },
    },
    {
      profileOverrides: { Entitlements: { ...wildcard, 'keychain-access-groups': [group] } },
      entitlementsOverrides: { 'keychain-access-groups': [group] },
    },
  ]) {
    const result = await verify(options)
    assert.equal(result.status, 0, `${JSON.stringify(options)} ${result.stderr}`)
  }
  const other = 'OTHERTEAM1'
  for (const [options, reason] of [
    [{ profileOverrides: { Entitlements: wildcard }, entitlementsOverrides: { 'keychain-access-groups': [`${other}.local.lantern.apple`] } }, /keychain access groups do not match/],
    [{ profileOverrides: { Entitlements: wildcard }, entitlementsOverrides: { 'keychain-access-groups': [`${TEAM}.*`] } }, /keychain access groups do not match/],
    [{ profileOverrides: { Entitlements: wildcard }, entitlementsOverrides: { 'keychain-access-groups': [`${TEAM}.`] } }, /keychain access groups do not match/],
    [{ profileOverrides: { Entitlements: wildcard }, entitlementsOverrides: { 'keychain-access-groups': [`${TEAM}x.shared`] } }, /keychain access groups do not match/],
    [{ profileOverrides: { Entitlements: wildcard }, entitlementsOverrides: { 'keychain-access-groups': group } }, /keychain access groups do not match/],
    [{ profileOverrides: { Entitlements: wildcard }, entitlementsOverrides: { 'application-identifier': `${TEAM}.*` } }, /application identifier does not match/],
    [{ profileOverrides: { Entitlements: wildcard }, entitlementsOverrides: { 'application-identifier': `${TEAM}.local.lantern.other` } }, /application identifier does not match/],
    [{ profileOverrides: { Entitlements: wildcard }, entitlementsOverrides: { 'com.apple.developer.arbitrary': true } }, /unapproved key/],
    [{ profileOverrides: { Entitlements: { ...wildcard, 'com.apple.developer.arbitrary': true } } }, /unapproved key/],
    [{ profileOverrides: { Entitlements: { ...wildcard, 'application-identifier': '*' } } }, /application identifier does not match/],
    [{ profileOverrides: { Entitlements: { ...wildcard, 'application-identifier': `${other}.*` } } }, /application identifier does not match/],
    [{ profileOverrides: { Entitlements: { ...wildcard, 'application-identifier': `${TEAM}.local.*` } } }, /application identifier does not match/],
    [{ profileOverrides: { Entitlements: { ...wildcard, 'keychain-access-groups': [`${other}.*`] } }, entitlementsOverrides: { 'keychain-access-groups': [group] } }, /keychain access groups do not match/],
    [{ profileOverrides: { Entitlements: { ...wildcard, 'keychain-access-groups': ['*'] } }, entitlementsOverrides: { 'keychain-access-groups': [group] } }, /keychain access groups do not match/],
    [{ profileOverrides: { Entitlements: { ...wildcard, 'keychain-access-groups': [`${TEAM}.local.*`] } }, entitlementsOverrides: { 'keychain-access-groups': [group] } }, /keychain access groups do not match/],
    [{ profileOverrides: { Entitlements: { ...wildcard, 'keychain-access-groups': [`${TEAM}.shared`] } }, entitlementsOverrides: { 'keychain-access-groups': [group] } }, /exceed the provisioning profile/],
    [{ profileOverrides: { Entitlements: { ...wildcard, 'keychain-access-groups': undefined } }, entitlementsOverrides: { 'keychain-access-groups': [group] } }, /exceed the provisioning profile/],
  ] as const) {
    const result = await verify(options)
    assert.notEqual(result.status, 0, JSON.stringify(options))
    assert.match(result.stderr, reason, JSON.stringify(options))
  }
})

test('every declared nested executable and every Mach-O must prove an iOS device build', { timeout: 120_000 }, async (t) => {
  const share = { name: 'PlugIns/Share.appex/Info.plist', value: { CFBundleIdentifier: 'local.lantern.apple.share', CFBundleExecutable: 'Share' } }
  const verifySideload = async (spec: Record<string, unknown>, options: Parameters<typeof sideloadFixture>[1] = {}) => {
    const f = await sideloadFixture(t, { ...options, spec })
    return runCli(f.root, f.bin, ['verify', ...commonArgs('sideload', f.version, f.build), '--ipa', f.ipa])
  }
  for (const spec of [
    { plists: [share], code: [{ name: 'PlugIns/Share.appex/Share' }] },
    { code: [{ name: 'Frameworks/libswiftCore.dylib', macho: { filetype: 6 } }] },
    {
      plists: [{ name: 'Frameworks/Other.framework/Info.plist', value: { CFBundleExecutable: 'OtherBinary' } }],
      code: [{ name: 'Frameworks/Other.framework/OtherBinary', macho: { filetype: 6 } }],
    },
    { plists: [{ name: 'Resources/Strings.bundle/Info.plist', value: { CFBundleIdentifier: 'local.lantern.apple.strings' } }] },
  ]) {
    const result = await verifySideload(spec)
    assert.equal(result.status, 0, `${JSON.stringify(spec)} ${result.stderr}`)
  }
  const oldMagic = [0xce, 0xfa, 0xed, 0xfe, 12, 0, 0, 1, ...Array.from({ length: 24 }, () => 0)]
  for (const [spec, options, reason] of [
    [{}, { executable: { platformCommand: 'min_iphoneos' } }, /app executable does not declare an iOS device build version/],
    [{}, { framework: { platformCommand: 'min_iphoneos' } }, /LanternCore framework does not declare an iOS device build version/],
    [{}, { executable: { platform: null, platformCommand: 'none' } }, /does not declare an iOS device build version/],
    [{}, { executable: { platform: 1 } }, /not built for iOS devices/],
    [{ plists: [share] }, {}, /nested bundle executable in PlugIns\/Share\.appex is missing/],
    [{ plists: [share] }, { extras: { 'PlugIns/Share.appex/Share': 'not code' } }, /PlugIns\/Share\.appex is not an arm64 Mach-O binary/],
    [{ plists: [share], code: [{ name: 'PlugIns/Share.appex/Share', macho: { filetype: 6 } }] }, {}, /unexpected Mach-O file type/],
    [{ plists: [share], code: [{ name: 'PlugIns/Share.appex/Share', macho: { platform: 7 } }] }, {}, /simulator/],
    [{ plists: [share], code: [{ name: 'PlugIns/Share.appex/Share', macho: { platformCommand: 'min_iphoneos' } }] }, {}, /does not declare an iOS device build version/],
    [{ plists: [share], code: [{ name: 'PlugIns/Share.appex/Share', macho: { signed: true } }] }, {}, /signed and cannot be used for sideloading/],
    [{ plists: [share], code: [{ name: 'PlugIns/Share.appex/Share' }, { name: 'PlugIns/Share.appex/Helper' }] }, {}, /Unexpected Mach-O binary in the app bundle: PlugIns\/Share\.appex\/Helper/],
    [{ plists: [{ ...share, value: { CFBundleExecutable: '../Lantern' } }] }, {}, /invalid executable name/],
    [{ plists: [{ ...share, value: { CFBundleExecutable: 7 } }] }, {}, /invalid executable name/],
    [{ plists: [{ ...share, value: { CFBundleIdentifier: 'local.lantern.apple.share' } }] }, { extras: { 'PlugIns/Share.appex/Share': 'not code' } }, /nested bundle PlugIns\/Share\.appex does not declare its executable/],
    [{ code: [{ name: 'Frameworks/Other.framework/Other', macho: { filetype: 6 } }] }, {}, /nested bundle Frameworks\/Other\.framework does not declare its executable/],
    [{}, { extras: { 'Extensions/Widget.appex/Assets.car': 'asset' } }, /nested bundle Extensions\/Widget\.appex does not declare its executable/],
    [{}, { extras: { 'Watch/Companion.app/Assets.car': 'asset' } }, /nested bundle Watch\/Companion\.app does not declare its executable/],
    [
      { plists: [{ name: 'Resources/Tools.bundle/Info.plist', value: { CFBundleExecutable: 'Tools' } }], code: [{ name: 'Resources/Tools.bundle/Tools' }] },
      {},
      /declares code in an unrecognized nested bundle/,
    ],
    [{ code: [{ name: 'Resources/helper' }] }, {}, /Unexpected Mach-O binary in the app bundle: Resources\/helper/],
    [{}, { extras: { 'Resources/old': oldMagic } }, /Unexpected Mach-O binary in the app bundle: Resources\/old/],
    [{}, { extras: { 'Frameworks/libold.dylib': oldMagic } }, /not a 64-bit Mach-O binary/],
    [{ code: [{ name: 'Frameworks/libswiftCore.dylib', macho: { filetype: 6, platform: 7 } }] }, {}, /simulator/],
    [{ code: [{ name: 'Frameworks/libswiftCore.dylib', macho: { filetype: 2 } }] }, {}, /unexpected Mach-O file type/],
  ] as const) {
    const result = await verifySideload(spec, options)
    assert.notEqual(result.status, 0, JSON.stringify([spec, options]))
    assert.match(result.stderr, reason, JSON.stringify([spec, options]))
  }

  const nested = await signedFixture(t, { spec: { plists: [share], code: [{ name: 'PlugIns/Share.appex/Share' }] } })
  const signedArgs = ['verify', ...commonArgs('adhoc', nested.version, nested.build), '--signing-config', nested.signingPath, '--ipa', nested.ipa]
  let result = runCli(nested.root, nested.bin, signedArgs, { FAKE_ENTITLEMENTS_FILE: nested.entitlementsPath })
  assert.equal(result.status, 0, result.stderr)
  for (const options of [
    { executable: { encrypted: true } },
    { executable: { platformCommand: 'min_iphoneos' } },
    { spec: { plists: [share] } },
  ]) {
    const f = await signedFixture(t, options)
    result = runCli(
      f.root,
      f.bin,
      ['verify', ...commonArgs('adhoc', f.version, f.build), '--signing-config', f.signingPath, '--ipa', f.ipa],
      { FAKE_ENTITLEMENTS_FILE: f.entitlementsPath },
    )
    assert.notEqual(result.status, 0, JSON.stringify(options))
  }
})

test('one case-insensitive namespace covers files and explicit or implied directories in either order', { timeout: 120_000 }, async (t) => {
  const app = 'Payload/Lantern.app'
  const file = (path: string) => ({ path: `${app}/${path}`, text: 'x' })
  const directory = (path: string) => ({ path: path === '' ? 'Payload' : path === '.' ? app : `${app}/${path}`, directory: true })
  const verify = async (spec: Record<string, unknown>, publish = false) => {
    const f = await sideloadFixture(t, { spec })
    const output = join(f.root, 'release')
    const args = [...commonArgs('sideload', f.version, f.build), '--ipa', f.ipa]
    return {
      verified: runCli(f.root, f.bin, ['verify', ...args]),
      published: publish ? runCli(f.root, f.bin, ['publish', ...args, '--output', output]) : null,
      output,
      state: f.stateDir,
    }
  }
  const both = /one path as both a file and a directory/
  const cased = /differ only by case/
  const duplicate = /duplicate member paths/
  for (const [entries, reason] of [
    [[file('Resources'), file('resources/welcome.txt')], both],
    [[file('resources/welcome.txt'), file('Resources')], both],
    [[file('Resources'), file('Resources/welcome.txt')], both],
    [[file('Resources/welcome.txt'), file('Resources')], both],
    [[file('Resources'), directory('resources')], both],
    [[directory('resources'), file('Resources')], both],
    [[file('Resources'), directory('Resources')], both],
    [[directory('Resources'), file('Resources')], both],
    [[file('A/Nested'), file('A/nested/deeper/leaf.txt')], both],
    [[file('A/nested/deeper/leaf.txt'), file('A/Nested')], both],
    [[file('Frameworks/lanterncore.framework')], both],
    [[file('INFO.PLIST/child')], both],
    [[file('Resources/a.txt'), file('resources/b.txt')], cased],
    [[directory('Resources'), file('resources/b.txt')], cased],
    [[file('resources/b.txt'), directory('Resources')], cased],
    [[directory('Resources'), directory('resources')], cased],
    [[file('Welcome.txt'), file('welcome.TXT')], cased],
    [[file('frameworks/extra.txt')], cased],
    [[directory('Resources'), directory('Resources')], duplicate],
    [[file('Welcome.txt'), file('Welcome.txt')], duplicate],
  ] as const) {
    for (const position of entries.length === 1 ? ['leading', 'trailing'] : ['trailing']) {
      const run = await verify({ [position]: entries }, reason === both)
      const label = `${position} ${JSON.stringify(entries)}`
      assert.notEqual(run.verified.status, 0, label)
      assert.match(run.verified.stderr, reason, label)
      if (run.published) {
        assert.notEqual(run.published.status, 0, label)
        assert.match(run.published.stderr, reason, label)
      }
      await assert.rejects(access(run.output))
      await assert.rejects(access(run.state))
    }
  }
  const explicit = await verify(
    {
      leading: [directory(''), directory('.'), directory('Frameworks'), directory('Frameworks/LanternCore.framework')],
      trailing: [directory('Resources'), file('Resources/welcome.txt'), directory('Empty')],
    },
    true,
  )
  assert.equal(explicit.verified.status, 0, explicit.verified.stderr)
  assert.equal(explicit.published?.status, 0, explicit.published?.stderr ?? 'not published')
  for (const entries of [
    [{ path: 'Payload/Other.app', directory: true }],
    [{ path: 'Payload/Other.app/Info.plist', text: 'x' }],
    [{ path: 'Payload/stray.txt', text: 'x' }],
    [{ path: 'Symbols/Lantern.symbols', text: 'x' }],
    [{ path: 'Symbols', directory: true }],
    [{ path: `${app}/Résumé.txt`, text: 'x' }],
  ]) {
    const run = await verify({ trailing: entries })
    assert.notEqual(run.verified.status, 0, JSON.stringify(entries))
  }
})

test('packager accepts a canonical IPv4 home server and refuses malformed ones as arguments', { timeout: 120_000 }, async (t) => {
  const f = await sideloadFixture(t)
  for (const server of [
    'https://127.1',
    'https://192.0.2',
    'https://192.0.2.256',
    'https://192.0.02.1',
    'https://192.0.2.1000',
    'https://192.0.2.1.5',
  ]) {
    const result = runCli(f.root, f.bin, [
      'verify',
      '--kind',
      'sideload',
      '--version',
      f.version,
      '--build',
      String(f.build),
      '--home-server',
      server,
      '--ipa',
      f.ipa,
    ])
    assert.equal(result.status, 2, `${server} ${result.stderr}`)
    assert.match(result.stderr, /argument --home-server/, server)
  }
  const server = 'https://192.0.2.255'
  const numbered = await sideloadFixture(t, { infoOverrides: { LanternHomeServer: server } })
  const verified = runCli(numbered.root, numbered.bin, [
    'verify',
    '--kind',
    'sideload',
    '--version',
    numbered.version,
    '--build',
    String(numbered.build),
    '--home-server',
    server,
    '--ipa',
    numbered.ipa,
  ])
  assert.equal(verified.status, 0, verified.stderr)
  assert.equal(JSON.parse(verified.stdout).homeServer, server)
})

test('publish leaves the build available when Info.plist cannot be loaded by Lantern', async (t) => {
  const f = await sideloadFixture(t)
  const output = join(f.root, 'release')
  const ledger = join(f.stateDir, 'versions-local.lantern.apple.json')
  const publish = (ipa: string) => runCli(f.root, f.bin, [
    'publish', ...commonArgs('sideload', f.version, f.build), '--ipa', ipa, '--output', output,
  ])
  const info = baseInfo('sideload', f.version, f.build)
  const path = join(f.root, 'Info.plist')
  writePlistSync(path, info)
  const xml = await readFile(path, 'utf8')
  const utf16 = Buffer.from('\uFEFF' + xml.replace('UTF-8', 'UTF-16'), 'utf16le')
  const extra = (value: string) => xml.replace('<dict>', '<dict><key>Extra</key>' + value)
  const variants: Record<string, string | Buffer> = {
    'UTF-16LE': utf16,
    'UTF-16BE': Buffer.from(utf16).swap16(),
    'UTF-8 BOM': '\uFEFF' + xml,
    'Latin-1 declaration': xml.replace('UTF-8', 'ISO-8859-1'),
    'ASCII declaration': xml.replace('UTF-8', 'US-ASCII'),
    'duplicate key': xml.replace('<dict>', '<dict><key>CFBundleVersion</key><string>9</string>'),
    'nested duplicate key': extra('<dict><key>a</key><true/><key>a</key><false/></dict>'),
    'hex integer': extra('<integer>0x10</integer>'),
    'non-decimal integer in CDATA': extra('<integer><![CDATA[0x10]]></integer>'),
    'integer overflow': extra('<integer>9223372036854775808</integer>'),
    'real overflow': extra('<real>1e400</real>'),
    'trailing instruction': xml + '<?after root?>',
  }
  const reject = async (label: string, spec: Record<string, unknown>) => {
    const ipa = buildIpa(f.root, 'invalid.ipa', spec)
    const result = publish(ipa)
    assert.notEqual(result.status, 0, label)
    assert.match(result.stderr, /Info\.plist is malformed/, label)
    await assert.rejects(access(output), { code: 'ENOENT' })
    await assert.rejects(access(ledger), { code: 'ENOENT' })
  }
  for (const [label, raw] of Object.entries(variants)) {
    await reject(label, { info, extras: { 'Info.plist': typeof raw === 'string' ? raw : [...raw] } })
  }
  for (const value of [{ __uid__: 1 }, '\uFFFD']) {
    await reject('binary ' + JSON.stringify(value), { info: { ...info, Extra: value }, binary: true })
  }
  const result = publish(f.ipa)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(JSON.parse(await readFile(ledger, 'utf8')).lastPublished.buildNumber, f.build)
})

test('packager enforces 1 MiB plist bounds and pre-reader ZIP limits before publishing', { timeout: 120_000 }, async (t) => {
  const probe = await sideloadFixture(t, { infoOverrides: { Padding: '' } })
  const sizeProbe = spawnSync(
    'python3',
    ['-c', 'import sys, zipfile; print(zipfile.ZipFile(sys.argv[1]).getinfo("Payload/Lantern.app/Info.plist").file_size)', probe.ipa],
    { encoding: 'utf8' },
  )
  assert.equal(sizeProbe.status, 0, sizeProbe.stderr)
  const baseBytes = Number(sizeProbe.stdout.trim())
  const padExact = 1024 * 1024 - baseBytes
  const atLimit = await sideloadFixture(t, { infoOverrides: { Padding: 'a'.repeat(padExact) } })
  const stateExact = join(atLimit.root, 'state-exact')
  const outExact = join(atLimit.root, 'out-exact')
  let result = runCli(atLimit.root, atLimit.bin, [
    'publish',
    ...commonArgs('sideload', atLimit.version, atLimit.build),
    '--ipa',
    atLimit.ipa,
    '--output',
    outExact,
    '--state-dir',
    stateExact,
  ])
  assert.equal(result.status, 0, result.stderr)

  const overLimit = await sideloadFixture(t, { infoOverrides: { Padding: 'a'.repeat(padExact + 1) } })
  const stateOver = join(overLimit.root, 'state-over')
  const outOver = join(overLimit.root, 'out-over')
  result = runCli(overLimit.root, overLimit.bin, [
    'publish',
    ...commonArgs('sideload', overLimit.version, overLimit.build),
    '--ipa',
    overLimit.ipa,
    '--output',
    outOver,
    '--state-dir',
    stateOver,
  ])
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /1 MiB/)
  await assert.rejects(access(outOver))
  await assert.rejects(access(join(stateOver, 'versions-local.lantern.apple.json')))

  const eocdRoot = await makeRoot(t)
  const fakeTooMany = join(eocdRoot, 'too-many.ipa')
  const buf = Buffer.alloc(22)
  buf.writeUInt32LE(0x06054b50, 0)
  buf.writeUInt16LE(16385, 8)
  buf.writeUInt16LE(16385, 10)
  buf.writeUInt32LE(100, 12)
  buf.writeUInt32LE(0, 16)
  await writeFile(fakeTooMany, buf)
  result = runCli(eocdRoot, overLimit.bin, [
    'verify',
    ...commonArgs('sideload', '2026.12.9', 9),
    '--ipa',
    fakeTooMany,
  ])
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /too many members/)

  const cdHeader = Buffer.alloc(46)
  cdHeader.writeUInt32LE(0x02014b50, 0)
  const liedEocd = Buffer.alloc(22)
  liedEocd.writeUInt32LE(0x06054b50, 0)
  liedEocd.writeUInt16LE(1, 8)
  liedEocd.writeUInt16LE(1, 10)
  liedEocd.writeUInt32LE(cdHeader.length * 2, 12)
  liedEocd.writeUInt32LE(0, 16)
  const fakeLied = join(eocdRoot, 'lied-cd.ipa')
  await writeFile(fakeLied, Buffer.concat([cdHeader, cdHeader, liedEocd]))
  result = runCli(eocdRoot, overLimit.bin, [
    'verify',
    ...commonArgs('sideload', '2026.12.9', 9),
    '--ipa',
    fakeLied,
  ])
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /central directory/)

  const gappedEocd = Buffer.alloc(22)
  gappedEocd.writeUInt32LE(0x06054b50, 0)
  gappedEocd.writeUInt16LE(1, 8)
  gappedEocd.writeUInt16LE(1, 10)
  gappedEocd.writeUInt32LE(cdHeader.length, 12)
  gappedEocd.writeUInt32LE(0, 16)
  const fakeGapped = join(eocdRoot, 'gapped-cd.ipa')
  await writeFile(fakeGapped, Buffer.concat([cdHeader, cdHeader, gappedEocd]))
  result = runCli(eocdRoot, overLimit.bin, [
    'verify',
    ...commonArgs('sideload', '2026.12.9', 9),
    '--ipa',
    fakeGapped,
  ])
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /central directory/)

  const decoy = Buffer.from(gappedEocd)
  const hidden = Buffer.concat([await readFile(probe.ipa), Buffer.from('x')])
  decoy.writeUInt16LE(hidden.length, 20)
  const ambiguous = join(eocdRoot, 'decoy.ipa')
  await writeFile(ambiguous, Buffer.concat([cdHeader, decoy, hidden]))
  result = runCli(eocdRoot, probe.bin, [
    'verify', ...commonArgs('sideload', probe.version, probe.build), '--ipa', ambiguous,
  ])
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /invalid ZIP end record/)
})
