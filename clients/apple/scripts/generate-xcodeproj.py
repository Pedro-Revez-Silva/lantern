#!/usr/bin/env python3
import hashlib
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PROJECT = os.path.join(ROOT, "Lantern.xcodeproj")
DEPLOYMENT = "17.0"


def uid(*parts):
    return hashlib.sha256("|".join(parts).encode()).hexdigest()[:24].upper()


def swift_files(rel):
    out = []
    for base, dirs, files in os.walk(os.path.join(ROOT, rel)):
        dirs.sort()
        for name in sorted(files):
            if name.endswith(".swift"):
                out.append(os.path.relpath(os.path.join(base, name), ROOT))
    return out


def q(value):
    if value and all(c.isalnum() or c in "._/$" for c in value) and not value.startswith("$("):
        return value
    return '"' + value.replace("\\", "\\\\").replace('"', '\\"') + '"'


objects = {}


def obj(key, isa, **fields):
    objects[key] = (isa, fields)
    return key


core_sources = swift_files("Core/Sources/LanternCore")
core_tests = swift_files("Core/Tests/LanternCoreTests")
app_sources = swift_files("App/Shared")
ui_sources = {"iOS": swift_files("UITests/iOS"), "tvOS": swift_files("UITests/tvOS")}

file_refs = {}
for path in core_sources + core_tests + app_sources + ui_sources["iOS"] + ui_sources["tvOS"]:
    file_refs[path] = obj(uid("file", path), "PBXFileReference", lastKnownFileType="sourcecode.swift",
                          path=path, sourceTree="SOURCE_ROOT", name=os.path.basename(path))
for path in ["App/iOS/Info.plist", "App/tvOS/Info.plist", "Package.swift"]:
    file_refs[path] = obj(uid("file", path), "PBXFileReference",
                          lastKnownFileType="text.plist.xml" if path.endswith(".plist") else "sourcecode.swift",
                          path=path, sourceTree="SOURCE_ROOT", name=os.path.basename(path))
fixtures = "Core/Tests/LanternCoreTests/Fixtures"
file_refs[fixtures] = obj(uid("file", fixtures), "PBXFileReference", lastKnownFileType="folder", path=fixtures,
                          sourceTree="SOURCE_ROOT", name="Fixtures")

shared_resource_paths = [
    "../android/app/src/main/res/font/manrope.ttf",
    "../android/app/src/main/res/font/dm_sans.ttf",
    "../../public/fonts/Manrope-OFL.txt",
    "../../public/fonts/DM-Sans-OFL.txt",
]
for path in shared_resource_paths:
    kind = "file" if path.endswith(".ttf") else "text"
    file_refs[path] = obj(uid("file", path), "PBXFileReference", lastKnownFileType=kind,
                          path=path, sourceTree="SOURCE_ROOT", name=os.path.basename(path))

PLATFORMS = {
    "iOS": dict(sdk="iphoneos", supported="iphoneos iphonesimulator", families="1,2", deploy="IPHONEOS_DEPLOYMENT_TARGET",
                bundle="local.lantern.apple", icon="AppIcon"),
    "tvOS": dict(sdk="appletvos", supported="appletvos appletvsimulator", families="3", deploy="TVOS_DEPLOYMENT_TARGET",
                 bundle="local.lantern.apple.tv", icon="App Icon & Top Shelf Image"),
}

asset_catalogs = {}
for platform in PLATFORMS:
    path = f"App/{platform}/Assets.xcassets"
    asset_catalogs[platform] = path
    file_refs[path] = obj(uid("file", path), "PBXFileReference", lastKnownFileType="folder.assetcatalog",
                          path=path, sourceTree="SOURCE_ROOT", name="Assets.xcassets")

products = {}
targets = []


def product(name, kind, filename):
    types = {"framework": "wrapper.framework", "app": "wrapper.application", "test": "wrapper.cfbundle"}
    key = obj(uid("product", name), "PBXFileReference", explicitFileType=types[kind], includeInIndex="0",
              path=filename, sourceTree="BUILT_PRODUCTS_DIR")
    products[name] = key
    return key


def build_phase(kind, target, files, settings=None):
    build_files = []
    for path in files:
        ref = file_refs.get(path) or path
        fields = {"fileRef": ref}
        if settings:
            fields["settings"] = settings
        build_files.append(obj(uid("buildfile", target, kind, path), "PBXBuildFile", **fields))
    isa = {"sources": "PBXSourcesBuildPhase", "resources": "PBXResourcesBuildPhase", "frameworks": "PBXFrameworksBuildPhase"}[kind]
    return obj(uid("phase", target, kind), isa, buildActionMask="2147483647", files=build_files,
               runOnlyForDeploymentPostprocessing="0")


def configs(target, settings):
    debug = dict(settings)
    debug["SWIFT_ACTIVE_COMPILATION_CONDITIONS"] = "DEBUG"
    debug["SWIFT_OPTIMIZATION_LEVEL"] = "-Onone"
    debug["ENABLE_TESTABILITY"] = "YES"
    release = dict(settings)
    release["SWIFT_OPTIMIZATION_LEVEL"] = "-O"
    release["SWIFT_COMPILATION_MODE"] = "wholemodule"
    d = obj(uid("config", target, "Debug"), "XCBuildConfiguration", name="Debug", buildSettings=debug)
    r = obj(uid("config", target, "Release"), "XCBuildConfiguration", name="Release", buildSettings=release)
    return obj(uid("configlist", target), "XCConfigurationList", buildConfigurations=[d, r],
               defaultConfigurationIsVisible="0", defaultConfigurationName="Release")


def dependency(target, on):
    proxy = obj(uid("proxy", target, on), "PBXContainerItemProxy", containerPortal=uid("project"), proxyType="1",
                remoteGlobalIDString=uid("target", on), remoteInfo=on)
    return obj(uid("dependency", target, on), "PBXTargetDependency", target=uid("target", on), targetProxy=proxy)


def native_target(name, kind, phases, settings, deps=(), product_name=None):
    filename = (product_name or name) + {"framework": ".framework", "app": ".app", "test": ".xctest"}[kind[0]]
    prod = product(name, kind[0], filename)
    key = obj(uid("target", name), "PBXNativeTarget", buildConfigurationList=configs(name, settings), buildPhases=phases,
              buildRules=[], dependencies=[dependency(name, d) for d in deps], name=name, productName=product_name or name,
              productReference=prod, productType=kind[1])
    targets.append(key)
    return key


common = {
    "SWIFT_VERSION": "5.0",
    "CODE_SIGN_STYLE": "Automatic",
    "CURRENT_PROJECT_VERSION": "1",
    "MARKETING_VERSION": "0.1.0",
}

for platform, p in PLATFORMS.items():
    base = dict(common, SDKROOT=p["sdk"], SUPPORTED_PLATFORMS=p["supported"], TARGETED_DEVICE_FAMILY=p["families"])
    base[p["deploy"]] = DEPLOYMENT
    core = f"LanternCore-{platform}"
    native_target(core, ("framework", "com.apple.product-type.framework"),
                  [build_phase("sources", core, core_sources), build_phase("frameworks", core, [])],
                  dict(base, PRODUCT_NAME="LanternCore", PRODUCT_MODULE_NAME="LanternCore", DEFINES_MODULE="YES",
                       GENERATE_INFOPLIST_FILE="YES", PRODUCT_BUNDLE_IDENTIFIER="local.lantern.core", SKIP_INSTALL="YES",
                       DYLIB_INSTALL_NAME_BASE="@rpath", INSTALL_PATH="$(LOCAL_LIBRARY_DIR)/Frameworks",
                       LD_RUNPATH_SEARCH_PATHS="$(inherited) @executable_path/Frameworks @loader_path/Frameworks",
                       APPLICATION_EXTENSION_API_ONLY="NO"),
                  product_name="LanternCore")

    app = f"Lantern {platform}"
    embed_file = obj(uid("buildfile", app, "embed"), "PBXBuildFile", fileRef=products[core],
                     settings={"ATTRIBUTES": ["CodeSignOnCopy", "RemoveHeadersOnCopy"]})
    embed = obj(uid("phase", app, "embed"), "PBXCopyFilesBuildPhase", buildActionMask="2147483647", dstPath='""',
                dstSubfolderSpec="10", files=[embed_file], name="Embed Frameworks", runOnlyForDeploymentPostprocessing="0")
    resources = shared_resource_paths + [asset_catalogs[platform]]
    native_target(app, ("app", "com.apple.product-type.application"),
                  [build_phase("sources", app, app_sources), build_phase("frameworks", app, [products[core]]),
                   build_phase("resources", app, resources), embed],
                  dict(base, PRODUCT_NAME="Lantern", PRODUCT_BUNDLE_IDENTIFIER=p["bundle"], GENERATE_INFOPLIST_FILE="NO",
                       INFOPLIST_FILE=f"App/{platform}/Info.plist", LD_RUNPATH_SEARCH_PATHS="$(inherited) @executable_path/Frameworks",
                       ASSETCATALOG_COMPILER_APPICON_NAME=p["icon"], ENABLE_PREVIEWS="NO",
                       LANTERN_HOME_SERVER="", LANTERN_DISTRIBUTION_KIND="development"),
                  deps=[core], product_name="Lantern")

    tests = f"LanternCoreTests-{platform}"
    native_target(tests, ("test", "com.apple.product-type.bundle.unit-test"),
                  [build_phase("sources", tests, core_tests), build_phase("frameworks", tests, [products[core]]),
                   build_phase("resources", tests, [fixtures])],
                  dict(base, PRODUCT_NAME=tests, PRODUCT_BUNDLE_IDENTIFIER=f"local.lantern.core.tests.{platform.lower()}",
                       GENERATE_INFOPLIST_FILE="YES",
                       LD_RUNPATH_SEARCH_PATHS="$(inherited) @executable_path/Frameworks @loader_path/Frameworks"),
                  deps=[core])

    ui = f"LanternUITests-{platform}"
    native_target(ui, ("test", "com.apple.product-type.bundle.ui-testing"),
                  [build_phase("sources", ui, ui_sources[platform]), build_phase("frameworks", ui, [])],
                  dict(base, PRODUCT_NAME=ui, PRODUCT_BUNDLE_IDENTIFIER=f"local.lantern.uitests.{platform.lower()}",
                       GENERATE_INFOPLIST_FILE="YES", TEST_TARGET_NAME=app),
                  deps=[app])


def group(name, children, path=None):
    fields = {"children": children, "name": name, "sourceTree": "<group>"}
    return obj(uid("group", name), "PBXGroup", **fields)


core_group = group("LanternCore", [file_refs[f] for f in core_sources])
tests_group = group("LanternCoreTests", [file_refs[f] for f in core_tests] + [file_refs[fixtures]])
resource_refs = [file_refs[f] for f in shared_resource_paths] + [file_refs[asset_catalogs[p]] for p in PLATFORMS]
resources_group = group("Resources", resource_refs)
app_group = group("App", [file_refs[f] for f in app_sources] + [file_refs["App/iOS/Info.plist"], file_refs["App/tvOS/Info.plist"],
                        resources_group])
ui_group = group("UITests", [file_refs[f] for f in ui_sources["iOS"] + ui_sources["tvOS"]])
products_group = group("Products", list(products.values()))
main_group = group("Lantern", [file_refs["Package.swift"], core_group, tests_group, app_group, ui_group, products_group])

project_config = configs("project", {
    "ALWAYS_SEARCH_USER_PATHS": "NO",
    "CLANG_ENABLE_MODULES": "YES",
    "ENABLE_STRICT_OBJC_MSGSEND": "YES",
    "SWIFT_VERSION": "5.0",
    "IPHONEOS_DEPLOYMENT_TARGET": DEPLOYMENT,
    "TVOS_DEPLOYMENT_TARGET": DEPLOYMENT,
})

obj(uid("project"), "PBXProject", attributes={"BuildIndependentTargetsInParallel": "1", "LastSwiftUpdateCheck": "1500",
                                             "LastUpgradeCheck": "1500"},
    buildConfigurationList=project_config, compatibilityVersion="Xcode 14.0", developmentRegion="en", hasScannedForEncodings="0",
    knownRegions=["en", "Base"], mainGroup=main_group, productRefGroup=products_group, projectDirPath='""', projectRoot='""',
    targets=targets)


def render(value, indent):
    pad = "\t" * indent
    if isinstance(value, list):
        if not value:
            return "(\n" + pad + ")"
        return "(\n" + "".join(pad + "\t" + render(v, indent + 1) + ",\n" for v in value) + pad + ")"
    if isinstance(value, dict):
        body = "".join(pad + "\t" + q(k) + " = " + render(v, indent + 1) + ";\n" for k, v in sorted(value.items()))
        return "{\n" + body + pad + "}"
    if value == '""':
        return '""'
    return q(str(value))


lines = ["/" + "/ !$*UTF8*$!", "{", "\tarchiveVersion = 1;", "\tclasses = {", "\t};", "\tobjectVersion = 56;", "\tobjects = {"]
by_isa = {}
for key, (isa, fields) in objects.items():
    by_isa.setdefault(isa, []).append((key, fields))
for isa in sorted(by_isa):
    lines.append("")
    lines.append(f"/{chr(42)} Begin {isa} section {chr(42)}/")
    for key, fields in sorted(by_isa[isa]):
        entry = dict(fields, isa=isa)
        lines.append("\t\t" + key + " = " + render(entry, 2) + ";")
    lines.append(f"/{chr(42)} End {isa} section {chr(42)}/")
lines += ["\t};", f"\trootObject = {uid('project')};", "}", ""]

os.makedirs(PROJECT, exist_ok=True)
with open(os.path.join(PROJECT, "project.pbxproj"), "w") as f:
    f.write("\n".join(lines))


def ref(name):
    return (f'<BuildableReference BuildableIdentifier = "primary" BlueprintIdentifier = "{uid("target", name)}" '
            f'BuildableName = "{os.path.basename(objects[products[name]][1]["path"])}" BlueprintName = "{name}" '
            f'ReferencedContainer = "container:Lantern.xcodeproj"></BuildableReference>')


def scheme(platform):
    app, core = f"Lantern {platform}", f"LanternCore-{platform}"
    tests, ui = f"LanternCoreTests-{platform}", f"LanternUITests-{platform}"
    entries = "".join(
        f'<BuildActionEntry buildForTesting = "YES" buildForRunning = "{"YES" if t in (app, core) else "NO"}" '
        f'buildForProfiling = "NO" buildForArchiving = "{"YES" if t in (app, core) else "NO"}" buildForAnalyzing = "YES">{ref(t)}</BuildActionEntry>\n'
        for t in (core, app, tests, ui))
    testables = "".join(f'<TestableReference skipped = "NO">{ref(t)}</TestableReference>\n' for t in (tests, ui))
    return f"""<?xml version="1.0" encoding="UTF-8"?>
<Scheme LastUpgradeVersion = "1500" version = "1.7">
<BuildAction parallelizeBuildables = "YES" buildImplicitDependencies = "YES">
<BuildActionEntries>
{entries}</BuildActionEntries>
</BuildAction>
<TestAction buildConfiguration = "Debug" selectedDebuggerIdentifier = "Xcode.DebuggerFoundation.Debugger.LLDB" selectedLauncherIdentifier = "Xcode.DebuggerFoundation.Launcher.LLDB" shouldUseLaunchSchemeArgsEnv = "YES">
<Testables>
{testables}</Testables>
</TestAction>
<LaunchAction buildConfiguration = "Debug" selectedDebuggerIdentifier = "Xcode.DebuggerFoundation.Debugger.LLDB" selectedLauncherIdentifier = "Xcode.DebuggerFoundation.Launcher.LLDB" launchStyle = "0" useCustomWorkingDirectory = "NO" ignoresPersistentStateOnLaunch = "NO" debugDocumentVersioning = "YES" debugServiceExtension = "internal" allowLocationSimulation = "NO">
<BuildableProductRunnable runnableDebuggingMode = "0">
{ref(app)}
</BuildableProductRunnable>
</LaunchAction>
<ProfileAction buildConfiguration = "Release" shouldUseLaunchSchemeArgsEnv = "YES" savedToolIdentifier = "" useCustomWorkingDirectory = "NO" debugDocumentVersioning = "YES">
</ProfileAction>
<AnalyzeAction buildConfiguration = "Debug">
</AnalyzeAction>
<ArchiveAction buildConfiguration = "Release" revealArchiveInOrganizer = "YES">
</ArchiveAction>
</Scheme>
"""


schemes = os.path.join(PROJECT, "xcshareddata", "xcschemes")
os.makedirs(schemes, exist_ok=True)
for platform in PLATFORMS:
    with open(os.path.join(schemes, f"Lantern-{platform}.xcscheme"), "w") as f:
        f.write(scheme(platform))

print(f"wrote {os.path.relpath(PROJECT, os.getcwd())}: {len(objects)} objects, {len(targets)} targets, "
      f"{len(core_sources)} core / {len(app_sources)} app / {len(core_tests)} test files", file=sys.stderr)
