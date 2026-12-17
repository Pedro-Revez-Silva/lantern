#!/usr/bin/env python3
import argparse
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
import fcntl
import hashlib
import json
import os
from pathlib import Path
import plistlib
import platform
import re
import shutil
import struct
import subprocess
import sys
import tarfile
import tempfile
from urllib.parse import urlsplit
import zipfile

ROOT = Path(__file__).resolve().parents[1]
BUNDLE_ID = "local.lantern.apple"
APP_NAME = "Lantern"
SCHEME = "Lantern-iOS"
MAX_IPA_BYTES = 268435456
MAX_MEMBER_BYTES = 128 * 1024 * 1024
MAX_TOTAL_UNCOMPRESSED = 512 * 1024 * 1024
WARNING_DAYS = 30
CPU_TYPE_ARM64 = 0x0100000C
MH_MAGIC_64 = 0xFEEDFACF
FAT_MAGIC = 0xCAFEBABE
FAT_MAGIC_64 = 0xCAFEBABF
LC_ENCRYPTION_INFO = 0x21
LC_ENCRYPTION_INFO_64 = 0x2C
VERSION_PATTERN = re.compile(r"^(?:0|[1-9][0-9]{0,3})\.(?:0|[1-9][0-9]{0,3})\.(?:0|[1-9][0-9]{0,3})$")
MIN_OS_PATTERN = re.compile(r"^(?:1[7-9]|[2-9][0-9])\.(?:0|[1-9][0-9]?)(?:\.(?:0|[1-9][0-9]?))?$")
SHA256_PATTERN = re.compile(r"^[0-9a-f]{64}$")
TEAM_PATTERN = re.compile(r"^[A-Z0-9]{10}$")
ALLOWED_ENTITLEMENTS = frozenset({
    "application-identifier",
    "com.apple.developer.team-identifier",
    "keychain-access-groups",
    "get-task-allow",
})
ALLOWED_USAGE_KEYS = frozenset({"NSLocalNetworkUsageDescription"})
ALLOWED_EXPORT_METHODS = {
    "adhoc": ("release-testing", "ad-hoc"),
    "enterprise": ("enterprise",),
}
DEFAULT_SCRATCH = Path.home() / ".cache/lantern-apple-release"


def home_server_origin(value):
    message = "Provide an HTTPS origin without credentials, a path, query or fragment."
    raw = value
    value = value.strip()
    if value != raw or not value.startswith("https://"):
        raise ValueError(message)
    try:
        url = urlsplit(value)
        port = url.port
    except ValueError:
        raise ValueError(message) from None
    if (url.scheme != "https" or not url.hostname or "@" in url.netloc or
            url.path != "" or "?" in value or "#" in value or
            port is not None and (port == 0 or port == 443) or
            any(character.isspace() or ord(character) <= 0x20 for character in value)):
        raise ValueError(message)
    host = url.hostname
    if host != host.lower():
        raise ValueError(message)
    expected_host = f"[{host}]" if ":" in host else host
    expected_netloc = expected_host if port is None else f"{expected_host}:{port}"
    if url.netloc != expected_netloc or value.endswith(":"):
        raise ValueError(message)
    return value


def version_name(value):
    if not isinstance(value, str) or not VERSION_PATTERN.fullmatch(value):
        raise ValueError("Use three canonical decimal version components such as 2026.12.9.")
    return value


def build_number(value):
    if isinstance(value, bool):
        raise ValueError("The Apple build number must be an integer from 1 to 9999.")
    if isinstance(value, str):
        if not re.fullmatch(r"[1-9][0-9]{0,3}", value):
            raise ValueError("The Apple build number must be a canonical decimal from 1 to 9999.")
        value = int(value)
    if not isinstance(value, int) or not 1 <= value <= 9999:
        raise ValueError("The Apple build number must be an integer from 1 to 9999.")
    return value


def validate_min_os(value):
    if not isinstance(value, str) or not MIN_OS_PATTERN.fullmatch(value):
        raise ValueError("The MinimumOSVersion plist value is not a supported iOS floor.")
    return value


def parse_rfc3339(value):
    if isinstance(value, datetime):
        result = value
    elif isinstance(value, str) and value.endswith("Z"):
        try:
            result = datetime.strptime(value, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
        except ValueError:
            raise ValueError("The date value is not a UTC RFC3339 timestamp.") from None
    else:
        raise ValueError("The date value is not a UTC RFC3339 timestamp.")
    if result.tzinfo is None:
        result = result.replace(tzinfo=timezone.utc)
    return result.astimezone(timezone.utc).replace(microsecond=0)


def rfc3339(value):
    if isinstance(value, str):
        value = parse_rfc3339(value)
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc).replace(microsecond=0).strftime("%Y-%m-%dT%H:%M:%SZ")


def version_tuple(value):
    return tuple(int(part) for part in value.split("."))


def pair_greater(candidate, previous):
    if previous is None:
        return True
    return (candidate["buildNumber"] > previous["buildNumber"] and
            version_tuple(candidate["versionName"]) > version_tuple(previous["versionName"]))


def require_external(path, label):
    resolved = Path(path).resolve()
    if resolved == ROOT or resolved.is_relative_to(ROOT):
        raise ValueError(f"Put the {label} outside the checkout.")
    return resolved


def resolve_state_dir(explicit, signing_dir=None):
    if explicit is not None:
        return require_external(explicit, "Apple version state directory")
    configured = os.environ.get("LANTERN_APPLE_STATE_DIR")
    if configured:
        return require_external(configured, "Apple version state directory")
    if signing_dir is not None:
        return require_external(signing_dir, "Apple version state directory")
    return require_external(Path.home() / ".cache/lantern-apple-release-state", "Apple version state directory")


def resolve_scratch():
    configured = os.environ.get("TMPDIR") or DEFAULT_SCRATCH
    scratch = Path(configured).resolve()
    scratch.mkdir(parents=True, exist_ok=True)
    return scratch


def fsync_path(path, directory=False):
    flags = os.O_RDONLY | (os.O_DIRECTORY if directory else 0)
    descriptor = os.open(path, flags)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def write_json_atomic(path, value):
    path = Path(path)
    directory = path.parent
    with tempfile.NamedTemporaryFile(mode="w", prefix=f".{path.name}-", dir=directory,
                                     delete=False, encoding="utf-8") as handle:
        pending = Path(handle.name)
        try:
            handle.write(json.dumps(value, indent=2) + "\n")
            handle.flush()
            os.fsync(handle.fileno())
            pending.replace(path)
            fsync_path(directory, directory=True)
        finally:
            pending.unlink(missing_ok=True)


def load_signing_config(path, required):
    if path is None:
        if required:
            raise ValueError("Provide a private signing configuration for signed Apple releases.")
        return None
    resolved = Path(path).resolve()
    if not resolved.is_file():
        raise ValueError("The private signing configuration is missing.")
    try:
        with resolved.open("r", encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, json.JSONDecodeError):
        raise ValueError("The private signing configuration could not be read.") from None
    if not isinstance(data, dict):
        raise ValueError("The private signing configuration is malformed.")
    if required or data:
        validate_signing_config(data, None)
    return data


def validate_signing_config(config, kind, archive=False):
    if not isinstance(config, dict):
        raise ValueError("The private signing configuration is malformed.")
    team = config.get("teamId")
    if not isinstance(team, str) or not TEAM_PATTERN.fullmatch(team):
        raise ValueError("The private signing configuration needs a valid teamId.")
    certificate = config.get("certificateSha256")
    if not isinstance(certificate, str) or not re.fullmatch(r"[0-9a-fA-F]{64}", certificate):
        raise ValueError("The private signing configuration needs a certificateSha256 fingerprint.")
    method = config.get("method")
    if kind is not None:
        allowed = ALLOWED_EXPORT_METHODS.get(kind, ())
        if method is None:
            method = allowed[0] if allowed else None
        elif method not in allowed:
            raise ValueError("The signing method does not match the requested distribution kind.")
    if "certificateExpiresAt" in config:
        parse_rfc3339(config["certificateExpiresAt"])
    if archive and kind in ("adhoc", "enterprise"):
        profiles = config.get("provisioningProfiles")
        if not isinstance(profiles, dict) or not isinstance(profiles.get(BUNDLE_ID), str) or not profiles[BUNDLE_ID].strip():
            raise ValueError("The signing configuration needs a provisioning profile for the iOS bundle.")
    return method


def enterprise_opt_in(flag=False, signing=None):
    if flag:
        return True
    if os.environ.get("LANTERN_APPLE_ENTERPRISE_ENABLED") == "true":
        return True
    if isinstance(signing, dict):
        return signing.get("enterpriseEnabled") is True or signing.get("enterpriseOptIn") is True
    return False


def ensure_enterprise(kind, signing, flag):
    if kind == "enterprise" and not enterprise_opt_in(flag, signing):
        raise ValueError("Enterprise distribution requires explicit operator opt-in.")


def empty_version_state():
    return {
        "schemaVersion": 1,
        "bundleId": BUNDLE_ID,
        "lastReserved": None,
        "lastPublished": None,
    }


def state_files(state_dir):
    state_dir = Path(state_dir)
    state_dir.mkdir(parents=True, exist_ok=True)
    os.chmod(state_dir, 0o700)
    safe_bundle = re.sub(r"[^a-zA-Z0-9._-]", "_", BUNDLE_ID)
    return (state_dir / f"versions-{safe_bundle}.json",
            state_dir / f"version-{safe_bundle}.lock")


def read_version_state(path):
    if not path.exists():
        return empty_version_state()
    try:
        if path.stat().st_size > 65536:
            raise ValueError
        with path.open("r", encoding="utf-8") as handle:
            state = json.load(handle)
    except (OSError, ValueError, json.JSONDecodeError):
        raise ValueError("The Apple version state file is malformed.") from None
    if (not isinstance(state, dict) or
            set(state.keys()) != {"schemaVersion", "bundleId", "lastReserved", "lastPublished"} or
            state.get("schemaVersion") != 1 or state.get("bundleId") != BUNDLE_ID):
        raise ValueError("The Apple version state file is malformed.")
    for key in ("lastReserved", "lastPublished"):
        pair = state[key]
        if pair is None:
            continue
        if (not isinstance(pair, dict) or set(pair.keys()) != {"buildNumber", "versionName"} or
                not isinstance(pair.get("buildNumber"), int) or isinstance(pair.get("buildNumber"), bool) or
                not 1 <= pair["buildNumber"] <= 9999 or
                not isinstance(pair.get("versionName"), str) or
                not VERSION_PATTERN.fullmatch(pair["versionName"])):
            raise ValueError("The Apple version state file is malformed.")
    return state


@contextmanager
def version_lock(state_dir):
    state_path, lock_path = state_files(state_dir)
    with lock_path.open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        try:
            yield state_path
        finally:
            fcntl.flock(lock, fcntl.LOCK_UN)


def apply_version_state(state, stage, build, version):
    pair = {"buildNumber": build, "versionName": version}
    reserved = state["lastReserved"]
    published = state["lastPublished"]
    if stage == "archive":
        if not pair_greater(pair, reserved) or not pair_greater(pair, published):
            raise ValueError("The Apple release version must increase both build number and marketing version.")
        state["lastReserved"] = pair
    elif stage == "publish":
        if not pair_greater(pair, published):
            raise ValueError("The Apple release version has already been published or is not newer.")
        if pair != reserved:
            if reserved is not None and not pair_greater(pair, reserved):
                raise ValueError("The Apple release version is older than the reserved version.")
            state["lastReserved"] = pair
        state["lastPublished"] = pair
    else:
        raise ValueError("Unknown version state stage.")
    return state


def reserve_archive_version(state_dir, build, version):
    with version_lock(state_dir) as state_path:
        state = read_version_state(state_path)
        apply_version_state(state, "archive", build, version)
        write_json_atomic(state_path, state)


def macho_details(data):
    if len(data) < 32:
        return False, False
    little = struct.unpack_from("<I", data, 0)[0]
    big = struct.unpack_from(">I", data, 0)[0]
    if little == MH_MAGIC_64 or big == MH_MAGIC_64:
        endian = "<" if little == MH_MAGIC_64 else ">"
        cpu_type = struct.unpack_from(f"{endian}I", data, 4)[0]
        if len(data) < 32:
            return False, False
        ncmds = struct.unpack_from(f"{endian}I", data, 16)[0]
        offset = 32
        encrypted = False
        for _ in range(ncmds):
            if offset + 8 > len(data):
                raise ValueError("A Mach-O load command is truncated.")
            command, command_size = struct.unpack_from(f"{endian}II", data, offset)
            if command_size < 8 or offset + command_size > len(data):
                raise ValueError("A Mach-O load command is malformed.")
            if command in (LC_ENCRYPTION_INFO, LC_ENCRYPTION_INFO_64):
                if command_size < 20:
                    raise ValueError("A Mach-O encryption load command is malformed.")
                cryptid = struct.unpack_from(f"{endian}I", data, offset + 16)[0]
                if cryptid != 0:
                    encrypted = True
            offset += command_size
        return cpu_type == CPU_TYPE_ARM64, encrypted
    if big in (FAT_MAGIC, FAT_MAGIC_64):
        if len(data) < 8:
            return False, False
        count = struct.unpack_from(">I", data, 4)[0]
        if count == 0 or count > 16:
            raise ValueError("A universal Mach-O header is malformed.")
        entry_size = 32 if big == FAT_MAGIC_64 else 20
        arm64 = False
        encrypted = False
        for index in range(count):
            offset = 8 + index * entry_size
            if offset + entry_size > len(data):
                raise ValueError("A universal Mach-O header is truncated.")
            cpu_type = struct.unpack_from(">I", data, offset)[0]
            if big == FAT_MAGIC_64:
                slice_offset, slice_size = struct.unpack_from(">QQ", data, offset + 8)
            else:
                slice_offset, slice_size = struct.unpack_from(">II", data, offset + 8)
            if slice_offset + slice_size > len(data):
                raise ValueError("A universal Mach-O slice is out of bounds.")
            slice_arm64, slice_encrypted = macho_details(data[slice_offset:slice_offset + slice_size])
            if slice_arm64:
                arm64 = True
                encrypted = encrypted or slice_encrypted
        return arm64, encrypted
    return False, False


def require_macho(data, label, reject_encryption=False):
    arm64, encrypted = macho_details(data)
    if not arm64:
        raise ValueError(f"{label} is not an arm64 Mach-O binary.")
    if reject_encryption and encrypted:
        raise ValueError(f"{label} is encrypted and cannot be used for sideloading.")
    return encrypted


def der_read_tlv(data, offset):
    if offset >= len(data):
        raise ValueError
    tag = data[offset]
    offset += 1
    if offset >= len(data):
        raise ValueError
    length = data[offset]
    offset += 1
    if length & 0x80:
        count = length & 0x7F
        if count == 0 or count > 4 or offset + count > len(data):
            raise ValueError
        length = int.from_bytes(data[offset:offset + count], "big")
        offset += count
    if offset + length > len(data):
        raise ValueError
    return tag, offset, offset + length


def parse_der_time(tag, value):
    text = value.decode("ascii")
    if tag == 0x17 and re.fullmatch(r"[0-9]{12}Z", text):
        year = int(text[0:2])
        year += 2000 if year < 50 else 1900
        rest = text[2:]
    elif tag == 0x18 and re.fullmatch(r"[0-9]{14}Z", text):
        year = int(text[0:4])
        rest = text[4:]
    else:
        raise ValueError
    month = int(rest[0:2])
    day = int(rest[2:4])
    hour = int(rest[4:6])
    minute = int(rest[6:8])
    second = int(rest[8:10])
    return datetime(year, month, day, hour, minute, second, tzinfo=timezone.utc)


def certificate_expiry(der):
    try:
        tag, start, end = der_read_tlv(der, 0)
        if tag != 0x30:
            raise ValueError
        tag, tbs_start, tbs_end = der_read_tlv(der, start)
        if tag != 0x30:
            raise ValueError
        offset = tbs_start
        tag, start2, end2 = der_read_tlv(der, offset)
        if tag == 0xA0:
            offset = end2
            tag, start2, end2 = der_read_tlv(der, offset)
        if tag != 0x02:
            raise ValueError
        offset = end2
        for _ in range(2):
            tag, start2, end2 = der_read_tlv(der, offset)
            if tag != 0x30:
                raise ValueError
            offset = end2
        tag, validity_start, validity_end = der_read_tlv(der, offset)
        if tag != 0x30:
            raise ValueError
        tag1, start1, end1 = der_read_tlv(der, validity_start)
        tag2, start2b, end2b = der_read_tlv(der, end1)
        if end2b > validity_end:
            raise ValueError
        return parse_der_time(tag2, der[start2b:end2b])
    except (ValueError, IndexError, struct.error, UnicodeDecodeError):
        raise ValueError("The signing certificate validity could not be read.") from None


def run_command(command, cwd=None):
    return subprocess.run(command, cwd=cwd, capture_output=True, text=True, check=False)


def result_parts(result):
    if isinstance(result, tuple):
        code = result[0]
        stdout = result[1] if len(result) > 1 else ""
        stderr = result[2] if len(result) > 2 else ""
    else:
        code = getattr(result, "returncode", 0)
        stdout = getattr(result, "stdout", "")
        stderr = getattr(result, "stderr", "")
    if isinstance(stdout, bytes):
        stdout = stdout.decode("utf-8", "replace")
    if isinstance(stderr, bytes):
        stderr = stderr.decode("utf-8", "replace")
    return code, stdout or "", stderr or ""


def inspect_zip_members(zf):
    infos = zf.infolist()
    if not infos:
        raise ValueError("The IPA archive is empty.")
    names = []
    seen = set()
    total = 0
    for info in infos:
        name = info.filename
        if (not name or name.startswith("/") or "\\" in name or "\x00" in name or
                any(ord(character) < 0x20 for character in name)):
            raise ValueError("The IPA contains an unsafe member path.")
        is_directory = name.endswith("/")
        trimmed = name[:-1] if is_directory else name
        parts = trimmed.split("/")
        if any(part in ("", ".", "..") for part in parts):
            raise ValueError("The IPA contains an unsafe member path.")
        if name in seen:
            raise ValueError("The IPA contains duplicate member paths.")
        seen.add(name)
        if info.flag_bits & 0x1:
            raise ValueError("The IPA contains encrypted zip entries.")
        if info.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED):
            raise ValueError("The IPA uses an unsupported compression method.")
        if is_directory:
            continue
        if info.file_size < 0 or info.file_size > MAX_MEMBER_BYTES:
            raise ValueError("An IPA member is too large.")
        total += info.file_size
        if total > MAX_TOTAL_UNCOMPRESSED:
            raise ValueError("The IPA expands beyond the supported size limit.")
        names.append(name)
    if zf.testzip() is not None:
        raise ValueError("The IPA archive failed its integrity check.")
    apps = set()
    for name in names:
        if not name.startswith("Payload/"):
            raise ValueError("The IPA must contain a single Payload app bundle.")
        rest = name[len("Payload/"):]
        if "/" not in rest:
            raise ValueError("The IPA must contain a single Payload app bundle.")
        app_name = rest.split("/", 1)[0]
        if not app_name.endswith(".app"):
            raise ValueError("The IPA must contain a single Payload app bundle.")
        apps.add(app_name)
    if len(apps) != 1:
        raise ValueError("The IPA must contain exactly one Payload app bundle.")
    return names, f"Payload/{next(iter(apps))}/"


def validate_icon_declaration(info, names, app_root):
    icons = info.get("CFBundleIcons")
    primary = icons.get("CFBundlePrimaryIcon") if isinstance(icons, dict) else None
    icon_name = None
    icon_files = []
    if isinstance(primary, dict):
        if isinstance(primary.get("CFBundleIconName"), str) and primary["CFBundleIconName"].strip():
            icon_name = primary["CFBundleIconName"].strip()
        files = primary.get("CFBundleIconFiles")
        if isinstance(files, list) and files and all(isinstance(item, str) and item.strip() for item in files):
            icon_files = [item.strip() for item in files]
    if isinstance(info.get("CFBundleIconName"), str) and info["CFBundleIconName"].strip():
        icon_name = info["CFBundleIconName"].strip()
    files = info.get("CFBundleIconFiles")
    if isinstance(files, list) and files and all(isinstance(item, str) and item.strip() for item in files):
        icon_files = [item.strip() for item in files]
    if not icon_name and not icon_files:
        raise ValueError("The app bundle does not declare an app icon.")
    if f"{app_root}Assets.car" in names:
        return
    candidates = set(icon_files)
    if icon_name:
        candidates.add(icon_name)
    root_pngs = [name[len(app_root):] for name in names
                 if name.startswith(app_root) and "/" not in name[len(app_root):] and
                 name.lower().endswith(".png")]
    for relative in root_pngs:
        for candidate in candidates:
            if relative.startswith(f"{candidate}.") or relative.startswith(f"{candidate}@"):
                return
    raise ValueError("The app bundle does not contain its declared app icon.")


def validate_usage_descriptions(info, all_infos, app_root):
    privacy = {}
    main_usage = {}
    for key, value in info.items():
        if key.endswith("UsageDescription"):
            if key not in ALLOWED_USAGE_KEYS or not isinstance(value, str) or not value.strip():
                raise ValueError("The app Info.plist has an unapproved usage description.")
            main_usage[key] = value
    if "NSLocalNetworkUsageDescription" not in main_usage:
        raise ValueError("The app Info.plist is missing the local network usage description.")
    privacy.update(main_usage)
    for path, plist in all_infos.items():
        if path == f"{app_root}Info.plist":
            continue
        for key, value in plist.items():
            if key.endswith("UsageDescription"):
                if key not in ALLOWED_USAGE_KEYS or not isinstance(value, str) or not value.strip():
                    raise ValueError("A nested Info.plist has an unapproved usage description.")
                privacy.setdefault(key, value)
    return privacy


def validate_entitlements(entitlements, team_id, source):
    if not isinstance(entitlements, dict):
        raise ValueError(f"The {source} entitlements are malformed.")
    unknown = set(entitlements.keys()) - ALLOWED_ENTITLEMENTS
    if unknown:
        raise ValueError(f"The {source} entitlements include an unapproved key.")
    if "get-task-allow" in entitlements and entitlements["get-task-allow"] is not False:
        raise ValueError(f"The {source} entitlements enable debugging.")
    identifier = entitlements.get("application-identifier")
    if identifier is not None and identifier != f"{team_id}.{BUNDLE_ID}":
        raise ValueError(f"The {source} application identifier does not match.")
    team_value = entitlements.get("com.apple.developer.team-identifier")
    if team_value is not None and team_value != team_id:
        raise ValueError(f"The {source} team identifier does not match.")
    groups = entitlements.get("keychain-access-groups")
    if groups is not None:
        if not isinstance(groups, list) or any(
                not isinstance(group, str) or not group.startswith(f"{team_id}.") for group in groups):
            raise ValueError(f"The {source} keychain access groups do not match.")
    return entitlements


def verify_signed(app_dir, app_root, zip_bytes, signing, kind, now, codesign_runner, security_runner):
    if not isinstance(signing, dict):
        raise ValueError("Provide a private signing configuration for signed Apple releases.")
    team_id = signing.get("teamId")
    if not isinstance(team_id, str) or not TEAM_PATTERN.fullmatch(team_id):
        raise ValueError("The private signing configuration needs a valid teamId.")
    certificate = signing.get("certificateSha256")
    if not isinstance(certificate, str) or not re.fullmatch(r"[0-9a-fA-F]{64}", certificate):
        raise ValueError("The private signing configuration needs a certificateSha256 fingerprint.")
    certificate = certificate.lower()
    method = validate_signing_config(signing, kind)
    profile_path = app_dir / "embedded.mobileprovision"
    if not profile_path.is_file():
        raise ValueError("The signed app bundle is missing its embedded provisioning profile.")
    codesign_runner = codesign_runner or run_command
    security_runner = security_runner or run_command

    for command in (
        ["codesign", "--verify", "--deep", "--strict", "--verbose=2", str(app_dir)],
        ["codesign", "--verify", "--strict", "--verbose=2",
         str(app_dir / "Frameworks/LanternCore.framework")],
    ):
        try:
            result = codesign_runner(command)
        except FileNotFoundError:
            raise ValueError("The codesign tool is unavailable.") from None
        code, stdout, stderr = result_parts(result)
        if code != 0 or "invalid" in f"{stdout}\n{stderr}".lower():
            raise ValueError("The app signature did not verify.")

    try:
        detail = codesign_runner(["codesign", "-dv", "--verbose=4", str(app_dir)])
    except FileNotFoundError:
        raise ValueError("The codesign tool is unavailable.") from None
    code, stdout, stderr = result_parts(detail)
    if code != 0:
        raise ValueError("The app signature details could not be read.")
    detail_text = f"{stdout}\n{stderr}"
    team_lines = re.findall(r"^TeamIdentifier=(.+)$", detail_text, re.M)
    if team_lines != [team_id]:
        raise ValueError("The app signature team does not match the signing configuration.")

    executable_path = app_dir / zip_bytes["executable"]
    try:
        entitlement_result = codesign_runner(
            ["codesign", "-d", "--entitlements", ":-", str(executable_path)])
    except FileNotFoundError:
        raise ValueError("The codesign tool is unavailable.") from None
    code, stdout, stderr = result_parts(entitlement_result)
    if code != 0:
        raise ValueError("The app entitlements could not be read.")
    try:
        entitlements = plistlib.loads(stdout.encode("utf-8"))
    except Exception:
        raise ValueError("The app entitlements are malformed.") from None
    validate_entitlements(entitlements, team_id, "signed build")
    if entitlements.get("application-identifier") != f"{team_id}.{BUNDLE_ID}":
        raise ValueError("The signed build application identifier does not match.")

    try:
        profile_result = security_runner(["security", "cms", "-D", "-i", str(profile_path)])
    except FileNotFoundError:
        raise ValueError("The security tool is unavailable.") from None
    code, stdout, stderr = result_parts(profile_result)
    if code != 0:
        raise ValueError("The embedded provisioning profile could not be decoded.")
    try:
        profile = plistlib.loads(stdout.encode("utf-8"))
    except Exception:
        raise ValueError("The embedded provisioning profile is malformed.") from None
    if not isinstance(profile, dict):
        raise ValueError("The embedded provisioning profile is malformed.")
    profile_teams = profile.get("TeamIdentifier")
    if not isinstance(profile_teams, list) or profile_teams != [team_id]:
        raise ValueError("The provisioning profile team does not match.")
    profile_entitlements = profile.get("Entitlements")
    if not isinstance(profile_entitlements, dict):
        raise ValueError("The provisioning profile entitlements are malformed.")
    validate_entitlements(profile_entitlements, team_id, "provisioning profile")
    if profile_entitlements.get("application-identifier") != f"{team_id}.{BUNDLE_ID}":
        raise ValueError("The provisioning profile application identifier does not match.")
    provisions_all = profile.get("ProvisionsAllDevices") is True
    devices = profile.get("ProvisionedDevices")
    if kind == "adhoc":
        if provisions_all:
            raise ValueError("An Ad Hoc provisioning profile cannot provision all devices.")
        if not isinstance(devices, list) or not devices or not all(isinstance(item, str) and item for item in devices):
            raise ValueError("The Ad Hoc provisioning profile has no device allowlist.")
    else:
        if not provisions_all:
            raise ValueError("An enterprise provisioning profile must provision all devices.")
        if devices is not None and not isinstance(devices, list):
            raise ValueError("The provisioning profile device list is malformed.")

    expiration = profile.get("ExpirationDate")
    if not isinstance(expiration, datetime):
        raise ValueError("The provisioning profile has no expiration date.")
    if expiration.tzinfo is None:
        expiration = expiration.replace(tzinfo=timezone.utc)
    expiration = expiration.astimezone(timezone.utc)
    if expiration <= now:
        raise ValueError("The provisioning profile has expired.")
    certificates = profile.get("DeveloperCertificates")
    if (not isinstance(certificates, list) or not certificates or
            not all(isinstance(item, bytes) for item in certificates)):
        raise ValueError("The provisioning profile has no signing certificate.")
    matched_certificate = None
    for der in certificates:
        if hashlib.sha256(der).hexdigest() == certificate:
            matched_certificate = der
            break
    if matched_certificate is None:
        raise ValueError("The provisioning profile certificate does not match the signing configuration.")
    try:
        cert_expiration = certificate_expiry(matched_certificate)
    except ValueError:
        configured = signing.get("certificateExpiresAt")
        if configured is None:
            cert_expiration = expiration
        else:
            cert_expiration = parse_rfc3339(configured)
    if cert_expiration <= now:
        raise ValueError("The signing certificate has expired.")
    effective_expiry = min(expiration, cert_expiration)
    warnings = []
    horizon = now + timedelta(days=WARNING_DAYS)
    if effective_expiry <= horizon:
        days = max(0, int((effective_expiry - now).total_seconds() // 86400))
        warnings.append(f"The Apple signing material expires in {days} days.")
    return effective_expiry, warnings, method


def verify_ipa(ipa_path, kind, version, build, home_server, signing=None, *, now=None,
               codesign_runner=None, security_runner=None, enterprise_flag=False):
    if kind not in ("adhoc", "enterprise", "sideload"):
        raise ValueError("Choose a supported Apple distribution kind.")
    version = version_name(version)
    build = build_number(build)
    home_server = home_server_origin(home_server)
    if signing is not None and not isinstance(signing, dict):
        signing = load_signing_config(signing, required=kind != "sideload")
    ensure_enterprise(kind, signing, enterprise_flag)
    if kind != "sideload":
        validate_signing_config(signing, kind)
    ipa_path = Path(ipa_path).resolve()
    if not ipa_path.is_file() or ipa_path.is_symlink():
        raise ValueError("The IPA file is missing.")
    size = ipa_path.stat().st_size
    if not 1 <= size <= MAX_IPA_BYTES:
        raise ValueError("The IPA size is outside the supported limit.")
    with ipa_path.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    now = now or datetime.now(timezone.utc)
    if now.tzinfo is None:
        now = now.replace(tzinfo=timezone.utc)
    now = now.astimezone(timezone.utc)

    try:
        zf = zipfile.ZipFile(ipa_path)
    except zipfile.BadZipFile:
        raise ValueError("The IPA is not a valid zip archive.") from None
    with zf:
        names, app_root = inspect_zip_members(zf)
        info_path = f"{app_root}Info.plist"
        if info_path not in names:
            raise ValueError("The app bundle is missing its Info.plist.")
        try:
            info = plistlib.loads(zf.read(info_path))
        except Exception:
            raise ValueError("The app Info.plist is malformed.") from None
        if not isinstance(info, dict):
            raise ValueError("The app Info.plist is malformed.")
        platforms = info.get("CFBundleSupportedPlatforms")
        if not isinstance(platforms, list) or platforms != ["iPhoneOS"]:
            raise ValueError("The IPA is not built for the iPhoneOS device platform.")
        device_family = info.get("UIDeviceFamily")
        if (not isinstance(device_family, list) or len(device_family) != 2 or
                any(isinstance(item, bool) or not isinstance(item, int) for item in device_family) or
                device_family != [1, 2]):
            raise ValueError("The app device family must support iPhone and iPad.")
        if info.get("CFBundleIdentifier") != BUNDLE_ID:
            raise ValueError("The app bundle identifier does not match.")
        if info.get("CFBundleShortVersionString") != version:
            raise ValueError("The app marketing version does not match.")
        if info.get("CFBundleVersion") != str(build):
            raise ValueError("The app build number does not match.")
        min_os = validate_min_os(info.get("MinimumOSVersion"))
        if info.get("LanternDistributionKind") != kind:
            raise ValueError("The app distribution kind does not match.")
        if info.get("LanternHomeServer") != home_server:
            raise ValueError("The app home server does not match.")
        if str(info.get("DTPlatformName", "")).lower().endswith("simulator") or "simulator" in str(info.get("DTSDKName", "")).lower():
            raise ValueError("The IPA was built against a simulator SDK.")
        if isinstance(info.get("NSAppTransportSecurity"), dict) and info["NSAppTransportSecurity"].get("NSAllowsArbitraryLoads") is True:
            raise ValueError("The app allows arbitrary insecure network loads.")
        executable_name = info.get("CFBundleExecutable")
        if not isinstance(executable_name, str) or not executable_name or "/" in executable_name or executable_name in (".", ".."):
            raise ValueError("The app Info.plist has an invalid executable name.")
        executable_member = f"{app_root}{executable_name}"
        if executable_member not in names:
            raise ValueError("The app executable is missing.")
        all_infos = {info_path: info}
        for member in names:
            if member.endswith("Info.plist") and member.startswith(app_root) and member not in all_infos:
                try:
                    plist_data = plistlib.loads(zf.read(member))
                except Exception:
                    raise ValueError("A nested Info.plist is malformed.") from None
                if not isinstance(plist_data, dict):
                    raise ValueError("A nested Info.plist is malformed.")
                all_infos[member] = plist_data
        privacy = validate_usage_descriptions(info, all_infos, app_root)
        validate_icon_declaration(info, names, app_root)
        framework_member = f"{app_root}Frameworks/LanternCore.framework/LanternCore"
        if framework_member not in names:
            raise ValueError("The embedded LanternCore framework is missing.")
        executable_bytes = zf.read(executable_member)
        require_macho(executable_bytes, "The app executable", reject_encryption=kind == "sideload")
        framework_bytes = zf.read(framework_member)
        require_macho(framework_bytes, "The embedded LanternCore framework", reject_encryption=kind == "sideload")
        if kind == "sideload":
            for member in names:
                if not member.startswith(app_root):
                    continue
                base = member.rsplit("/", 1)[-1]
                if (base in ("embedded.mobileprovision", "embedded.provisionprofile", "archived-expanded-entitlements.xcent") or
                        member.endswith((".mobileprovision", ".provisionprofile", ".entitlements", ".xcent"))):
                    raise ValueError("The sideload IPA contains embedded signing or debug material.")
            if "get-task-allow" in info and info["get-task-allow"] is not False:
                raise ValueError("The sideload IPA enables debugging entitlements.")
            for member in names:
                if not member.startswith(app_root):
                    continue
                with zf.open(member) as member_stream:
                    prefix = member_stream.read(4)
                if len(prefix) == 4 and (
                        prefix in (b"\xcf\xfa\xed\xfe", b"\xfe\xed\xfa\xcf") or
                        int.from_bytes(prefix, "big") in (FAT_MAGIC, FAT_MAGIC_64)):
                    data = zf.read(member)
                    require_macho(data, "A sideload Mach-O binary", reject_encryption=True)
            provisioning_expires = None
            warnings = []
            app_permissions = {"entitlements": [], "privacy": dict(sorted(privacy.items()))}
        else:
            scratch = resolve_scratch()
            with tempfile.TemporaryDirectory(prefix="lantern-apple-verify-", dir=scratch) as extracted:
                app_dir = Path(extracted) / app_root.rstrip("/")
                app_dir.mkdir(parents=True, exist_ok=True)
                for member in names:
                    if not member.startswith(app_root):
                        continue
                    target = Path(extracted) / member
                    target.parent.mkdir(parents=True, exist_ok=True)
                    with zf.open(member) as source, target.open("wb") as destination:
                        shutil.copyfileobj(source, destination)
                    if member in (executable_member, framework_member):
                        os.chmod(target, 0o755)
                effective_expiry, warnings, method = verify_signed(
                    app_dir, app_root, {"executable": executable_name}, signing, kind, now,
                    codesign_runner, security_runner)
            provisioning_expires = rfc3339(effective_expiry)
            app_permissions = None
    result = {
        "bundleId": BUNDLE_ID,
        "versionName": version,
        "buildNumber": build,
        "minOSVersion": min_os,
        "homeServer": home_server,
        "distributionKind": kind,
        "sizeBytes": size,
        "sha256": digest,
        "provisioningExpiresAt": provisioning_expires,
        "warnings": warnings,
    }
    if kind == "sideload":
        result["appPermissions"] = app_permissions
    return result


def disk_release_document(verification, published_at):
    document = {
        "schemaVersion": 1,
        "bundleId": BUNDLE_ID,
        "buildNumber": verification["buildNumber"],
        "versionName": verification["versionName"],
        "sha256": verification["sha256"],
        "sizeBytes": verification["sizeBytes"],
        "minOSVersion": verification["minOSVersion"],
        "homeServer": verification["homeServer"],
        "distributionKind": verification["distributionKind"],
        "publishedAt": rfc3339(published_at),
        "provisioningExpiresAt": verification["provisioningExpiresAt"],
    }
    if verification["distributionKind"] == "sideload":
        document["appPermissions"] = verification["appPermissions"]
    return document


def git_revision():
    try:
        return subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()
    except (OSError, subprocess.CalledProcessError):
        return None


def operator_receipt(verification, revision, extra=None, tools=None):
    tool_versions = {"python": platform.python_version()}
    if tools:
        tool_versions.update(tools)
    receipt = {
        "schemaVersion": 1,
        "bundleId": BUNDLE_ID,
        "distributionKind": verification["distributionKind"],
        "versionName": verification["versionName"],
        "buildNumber": verification["buildNumber"],
        "sha256": verification["sha256"],
        "sizeBytes": verification["sizeBytes"],
        "minOSVersion": verification["minOSVersion"],
        "sourceRevision": revision,
        "toolVersions": tool_versions,
        "warnings": list(verification.get("warnings", [])),
    }
    if extra:
        receipt.update(extra)
    return receipt


def copy_ipa_verified(source, target, expected_sha256, expected_size):
    with Path(source).open("rb") as src, Path(target).open("wb") as dst:
        shutil.copyfileobj(src, dst, length=1024 * 1024)
        dst.flush()
        os.fsync(dst.fileno())
    size = Path(target).stat().st_size
    with Path(target).open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    if size != expected_size or digest != expected_sha256:
        raise ValueError("The IPA changed during packaging.")
    return digest, size


def write_release_json(path, document):
    with Path(path).open("w", encoding="utf-8") as handle:
        handle.write(json.dumps(document, indent=2) + "\n")
        handle.flush()
        os.fsync(handle.fileno())


def publish_release(ipa_path, kind, version, build, home_server, output, signing_path=None,
                    state_dir=None, enterprise_flag=False, now=None, codesign_runner=None,
                    security_runner=None):
    version = version_name(version)
    build = build_number(build)
    home_server = home_server_origin(home_server)
    signing_path_resolved = Path(signing_path).resolve() if signing_path is not None else None
    if signing_path_resolved is not None:
        require_external(signing_path_resolved, "private signing configuration")
    signing = load_signing_config(signing_path_resolved, required=kind != "sideload")
    ensure_enterprise(kind, signing, enterprise_flag)
    if kind != "sideload":
        validate_signing_config(signing, kind)
    output = require_external(output, "Apple release output")
    if output.exists():
        raise ValueError("Choose a new release output directory.")
    state_root = resolve_state_dir(state_dir, signing_path_resolved.parent if signing_path_resolved else None)
    verification = verify_ipa(ipa_path, kind, version, build, home_server, signing=signing, now=now,
                              codesign_runner=codesign_runner, security_runner=security_runner,
                              enterprise_flag=enterprise_flag)
    now_dt = now or datetime.now(timezone.utc)
    if now_dt.tzinfo is None:
        now_dt = now_dt.replace(tzinfo=timezone.utc)
    now_dt = now_dt.astimezone(timezone.utc)
    document = disk_release_document(verification, now_dt)
    output.parent.mkdir(parents=True, exist_ok=True)
    os.umask(0o077)
    with version_lock(state_root) as state_path:
        state = read_version_state(state_path)
        apply_version_state(state, "publish", build, version)
        staging = Path(tempfile.mkdtemp(prefix=".lantern-apple-stage-", dir=output.parent))
        try:
            copy_ipa_verified(ipa_path, staging / "lantern.ipa", verification["sha256"], verification["sizeBytes"])
            write_release_json(staging / "release.json", document)
            fsync_path(staging / "lantern.ipa")
            fsync_path(staging / "release.json")
            fsync_path(staging, directory=True)
            write_json_atomic(state_path, state)
            if output.exists():
                raise ValueError("Choose a new release output directory.")
            staging.rename(output)
            fsync_path(output.parent, directory=True)
        except BaseException:
            shutil.rmtree(staging, ignore_errors=True)
            raise
    receipt_path = output.parent / f"{output.name}.receipt.json"
    write_json_atomic(receipt_path, operator_receipt(
        verification, git_revision(), {"publishedAt": document["publishedAt"]}))
    return document


def archive_source(revision, destination):
    with subprocess.Popen(["git", "archive", revision], cwd=ROOT, stdout=subprocess.PIPE) as git:
        with tarfile.open(fileobj=git.stdout, mode="r|") as archive:
            archive.extractall(destination, filter="data")
        if git.wait():
            raise ValueError("Git could not archive the release commit.")


def read_tree_hashes(directory):
    return {str(path.relative_to(directory)): hashlib.sha256(path.read_bytes()).hexdigest()
            for path in sorted(directory.rglob("*")) if path.is_file()}


def check_project_generation(source):
    apple = source / "clients/apple"
    project = apple / "Lantern.xcodeproj"
    before = read_tree_hashes(project)
    result = subprocess.run([sys.executable, str(apple / "scripts/generate-xcodeproj.py")],
                            cwd=source, capture_output=True, text=True, check=False)
    if result.returncode != 0:
        raise ValueError("The Xcode project generator failed on the release snapshot.")
    if read_tree_hashes(project) != before:
        raise ValueError("The committed Xcode project is out of date; regenerate and commit it.")


def package_sideload_app(app_dir, ipa_path):
    if not app_dir.is_dir():
        raise ValueError("The unsigned sideload app bundle was not built.")
    with zipfile.ZipFile(ipa_path, "w", zipfile.ZIP_DEFLATED) as archive:
        for path in sorted(app_dir.rglob("*")):
            if path.is_file() and not path.is_symlink():
                relative = Path("Payload") / APP_NAME / path.relative_to(app_dir)
                archive.write(path, relative.as_posix())


def reject_simulator_sdk(signing=None):
    sdk = os.environ.get("SDKROOT", "")
    platform_name = os.environ.get("PLATFORM_NAME", "")
    if "simulator" in sdk.lower() or "simulator" in platform_name.lower():
        raise ValueError("Build against the device iOS SDK, not a simulator SDK.")
    for configured in ((signing or {}).get("sdk"), (signing or {}).get("platformName")):
        if isinstance(configured, str) and "simulator" in configured.lower():
            raise ValueError("Build against the device iOS SDK, not a simulator SDK.")


def build_release(source, work, kind, version, build, home_server, signing=None):
    apple = source / "clients/apple"
    project = apple / "Lantern.xcodeproj"
    derived = work / "derived"
    xcode_version = "unknown"
    for command in (["xcodebuild", "-version"], ["xcodebuild", "-help"]):
        try:
            result = run_command(command)
        except FileNotFoundError:
            raise ValueError("Install Xcode on the trusted release Mac.") from None
        code, stdout, stderr = result_parts(result)
        if code != 0:
            raise ValueError("Xcode is not ready for an Apple release.")
        if command[-1] == "-version":
            xcode_version = next((line.strip() for line in stdout.splitlines() if line.strip()), "unknown")
        if command[-1] == "-help" and "-exportArchive" not in stdout + stderr:
            raise ValueError("This Xcode does not support local archive export.")
    reject_simulator_sdk(signing)
    common = [
        "xcodebuild",
        "-project", str(project),
        "-scheme", SCHEME,
        "-configuration", "Release",
        "-sdk", "iphoneos",
        "-destination", "generic/platform=iOS",
        "-derivedDataPath", str(derived),
        f"MARKETING_VERSION={version}",
        f"CURRENT_PROJECT_VERSION={build}",
        f"LANTERN_HOME_SERVER={home_server}",
        f"LANTERN_DISTRIBUTION_KIND={kind}",
        "ARCHS=arm64",
        "ONLY_ACTIVE_ARCH=NO",
    ]
    work.mkdir(parents=True, exist_ok=True)
    ipa_path = work / "lantern.ipa"
    if kind == "sideload":
        command = common + [
            "CODE_SIGNING_ALLOWED=NO",
            "CODE_SIGNING_REQUIRED=NO",
            'CODE_SIGN_IDENTITY=',
            "CODE_SIGN_ENTITLEMENTS=",
            "build",
        ]
        result = run_command(command)
        code, stdout, stderr = result_parts(result)
        if code != 0:
            raise ValueError("Xcode could not build the unsigned sideload app.")
        app_dir = derived / "Build/Products/Release-iphoneos" / f"{APP_NAME}.app"
        package_sideload_app(app_dir, ipa_path)
    else:
        team_id = signing["teamId"]
        method = validate_signing_config(signing, kind, archive=True)
        archive_path = work / "Lantern.xcarchive"
        export_dir = work / "export"
        export_dir.mkdir(parents=True, exist_ok=True)
        command = common + [
            "-archivePath", str(archive_path),
            f"DEVELOPMENT_TEAM={team_id}",
            "CODE_SIGN_STYLE=Manual",
            "archive",
        ]
        result = run_command(command)
        code, stdout, stderr = result_parts(result)
        if code != 0:
            raise ValueError("Xcode could not archive the signed app.")
        export_options = {
            "method": method,
            "teamID": team_id,
            "signingStyle": "Manual",
            "provisioningProfiles": {BUNDLE_ID: signing["provisioningProfiles"][BUNDLE_ID]},
            "destination": "export",
            "manageAppVersionAndBuildNumber": False,
            "thinning": "<none>",
            "compileBitcode": False,
            "uploadSymbols": False,
        }
        options_path = work / "ExportOptions.plist"
        with options_path.open("wb") as handle:
            os.chmod(options_path, 0o600)
            plistlib.dump(export_options, handle)
            handle.flush()
            os.fsync(handle.fileno())
        result = run_command([
            "xcodebuild",
            "-exportArchive",
            "-archivePath", str(archive_path),
            "-exportPath", str(export_dir),
            "-exportOptionsPlist", str(options_path),
        ])
        code, stdout, stderr = result_parts(result)
        if code != 0:
            raise ValueError("Xcode could not export the signed IPA.")
        candidates = sorted(export_dir.glob("*.ipa"))
        if len(candidates) != 1:
            raise ValueError("Xcode did not export exactly one IPA.")
        shutil.copyfile(candidates[0], ipa_path)
    return ipa_path, xcode_version


def archive_release(kind, version, build, home_server, output, signing_path=None, state_dir=None,
                    enterprise_flag=False, now=None, codesign_runner=None, security_runner=None):
    version = version_name(version)
    build = build_number(build)
    home_server = home_server_origin(home_server)
    signing_path_resolved = Path(signing_path).resolve() if signing_path is not None else None
    if signing_path_resolved is not None:
        require_external(signing_path_resolved, "private signing configuration")
    signing = load_signing_config(signing_path_resolved, required=kind != "sideload")
    ensure_enterprise(kind, signing, enterprise_flag)
    if kind != "sideload":
        validate_signing_config(signing, kind, archive=True)
    output = require_external(output, "Apple archive output")
    if output.exists():
        raise ValueError("Choose a new archive output directory.")
    state_root = resolve_state_dir(state_dir, signing_path_resolved.parent if signing_path_resolved else None)
    reject_simulator_sdk(signing)
    reserve_archive_version(state_root, build, version)
    revision = git_revision()
    if not revision:
        raise ValueError("A committed source tree is required.")
    scratch = resolve_scratch()
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="lantern-apple-archive-", dir=scratch) as work:
        workspace = Path(work)
        source = workspace / "source"
        source.mkdir()
        archive_source(revision, source)
        check_project_generation(source)
        ipa_path, xcode_version = build_release(
            source, workspace / "build", kind, version, build, home_server, signing)
        verification = verify_ipa(ipa_path, kind, version, build, home_server, signing=signing, now=now,
                                  codesign_runner=codesign_runner, security_runner=security_runner,
                                  enterprise_flag=enterprise_flag)
        os.umask(0o077)
        staging = Path(tempfile.mkdtemp(prefix=".lantern-apple-archive-stage-", dir=output.parent))
        try:
            copy_ipa_verified(ipa_path, staging / "lantern.ipa", verification["sha256"], verification["sizeBytes"])
            fsync_path(staging / "lantern.ipa")
            fsync_path(staging, directory=True)
            if output.exists():
                raise ValueError("Choose a new archive output directory.")
            staging.rename(output)
            fsync_path(output.parent, directory=True)
        except BaseException:
            shutil.rmtree(staging, ignore_errors=True)
            raise
    receipt_path = output.parent / f"{output.name}.receipt.json"
    write_json_atomic(receipt_path, operator_receipt(
        verification, revision, tools={"xcode": xcode_version}))
    return verification


def write_verify_report(path, verification):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    write_json_atomic(path, dict(verification))


def build_parser():
    parser = argparse.ArgumentParser(description="Build, verify and publish a Lantern Apple release.")
    subparsers = parser.add_subparsers(dest="stage", required=True)
    for stage in ("archive", "verify", "publish"):
        sub = subparsers.add_parser(stage)
        sub.add_argument("--kind", choices=("adhoc", "enterprise", "sideload"), required=True)
        sub.add_argument("--version", type=version_name, required=True)
        sub.add_argument("--build", type=build_number, required=True)
        sub.add_argument("--home-server", type=home_server_origin, required=True)
        configured_signing = os.environ.get("LANTERN_APPLE_SIGNING_CONFIG")
        sub.add_argument("--signing-config", type=Path, default=Path(configured_signing) if configured_signing else None)
        sub.add_argument("--enterprise-opt-in", action="store_true")
        if stage in ("archive", "publish"):
            sub.add_argument("--output", type=Path, required=True)
            sub.add_argument("--state-dir", type=Path)
        if stage in ("verify", "publish"):
            sub.add_argument("--ipa", type=Path, required=True)
        if stage == "verify":
            sub.add_argument("--output", type=Path)
    return parser


def main(argv=None):
    args = build_parser().parse_args(argv)
    if args.stage == "verify":
        signing = load_signing_config(args.signing_config, required=args.kind != "sideload")
        ensure_enterprise(args.kind, signing, args.enterprise_opt_in)
        verification = verify_ipa(args.ipa, args.kind, args.version, args.build, args.home_server,
                                  signing=signing, enterprise_flag=args.enterprise_opt_in)
        for warning in verification.get("warnings", []):
            print(warning, file=sys.stderr)
        if args.output is not None:
            write_verify_report(args.output, verification)
        print(json.dumps(verification, sort_keys=True))
        return
    if args.stage == "archive":
        verification = archive_release(
            args.kind, args.version, args.build, args.home_server, args.output,
            signing_path=args.signing_config, state_dir=args.state_dir,
            enterprise_flag=args.enterprise_opt_in)
        for warning in verification.get("warnings", []):
            print(warning, file=sys.stderr)
        print(f"IPA {args.output.resolve() / 'lantern.ipa'}")
        print(f"SHA-256 {verification['sha256']}")
        return
    document = publish_release(
        args.ipa, args.kind, args.version, args.build, args.home_server, args.output,
        signing_path=args.signing_config, state_dir=args.state_dir,
        enterprise_flag=args.enterprise_opt_in)
    print(f"Release {args.output.resolve()}")
    print(f"SHA-256 {document['sha256']}")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, subprocess.CalledProcessError, zipfile.BadZipFile,
            plistlib.InvalidFileException) as error:
        raise SystemExit(str(error)) from None
