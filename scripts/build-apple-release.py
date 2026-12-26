#!/usr/bin/env python3
import argparse
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
import errno
import fcntl
import hashlib
import ipaddress
import json
import math
import os
from pathlib import Path
import plistlib
import platform
import re
import shutil
import stat
import struct
import subprocess
import sys
import tarfile
import tempfile
from urllib.parse import urlsplit
from xml.parsers import expat
import zipfile

ROOT = Path(__file__).resolve().parents[1]
BUNDLE_ID = "local.lantern.apple"
APP_NAME = "Lantern"
SCHEME = "Lantern-iOS"
APP_TARGET = "Lantern iOS"
CORE_TARGET = "LanternCore-iOS"
MAX_IPA_BYTES = 268435456
MAX_MEMBERS = 16384
MAX_CENTRAL_DIR_BYTES = 8 * 1024 * 1024
MAX_MEMBER_PATH_LEN = 512
MAX_MEMBER_DEPTH = 32
MAX_PLIST_BYTES = 1024 * 1024
MAX_PLIST_DEPTH = 16
MAX_PLIST_OBJECTS = 16384
MAX_MEMBER_BYTES = 128 * 1024 * 1024
MAX_TOTAL_UNCOMPRESSED = 512 * 1024 * 1024
MAX_RELEASE_BYTES = 4096
WARNING_DAYS = 30
CPU_TYPE_ARM64 = 0x0100000C
MH_MAGIC = 0xFEEDFACE
MH_MAGIC_64 = 0xFEEDFACF
MH_EXECUTE = 2
MH_DYLIB = 6
NESTED_CODE_TYPES = {".framework": MH_DYLIB, ".appex": MH_EXECUTE, ".app": MH_EXECUTE, ".xpc": MH_EXECUTE}
FAT_MAGIC = 0xCAFEBABE
FAT_MAGIC_64 = 0xCAFEBABF
LC_ENCRYPTION_INFO = 0x21
LC_ENCRYPTION_INFO_64 = 0x2C
LC_CODE_SIGNATURE = 0x1D
LC_VERSION_MIN_MACOSX = 0x24
LC_VERSION_MIN_TVOS = 0x2F
LC_VERSION_MIN_WATCHOS = 0x30
LC_BUILD_VERSION = 0x32
PLATFORM_IOS = 2
PLATFORM_IOSSIMULATOR = 7
VERSION_PATTERN = re.compile(r"^(?:0|[1-9][0-9]{0,3})\.(?:0|[1-9][0-9]{0,3})\.(?:0|[1-9][0-9]{0,3})$")
MIN_OS_PATTERN = re.compile(r"^(?:1[7-9]|[2-9][0-9])\.(?:0|[1-9][0-9]?)(?:\.(?:0|[1-9][0-9]?))?$")
SHA256_PATTERN = re.compile(r"^[0-9a-f]{64}$")
TEAM_PATTERN = re.compile(r"^[A-Z0-9]{10}$")
SIGNED_ALLOWED_ENTITLEMENTS = frozenset({
    "application-identifier",
    "com.apple.developer.team-identifier",
    "keychain-access-groups",
    "get-task-allow",
})
SIDELOAD_ALLOWED_ENTITLEMENTS = frozenset()
SIDELOAD_ALLOWED_USAGE_KEYS = frozenset({"NSLocalNetworkUsageDescription"})
ALLOWED_USAGE_KEYS = SIDELOAD_ALLOWED_USAGE_KEYS
ALLOWED_ENTITLEMENTS = SIGNED_ALLOWED_ENTITLEMENTS
ALLOWED_EXPORT_METHODS = {
    "adhoc": ("release-testing", "ad-hoc"),
    "enterprise": ("enterprise",),
}
DEFAULT_SCRATCH = Path.home() / ".cache/lantern-apple-release"
STATE_NAME = "lantern-apple-release-state"


def strict_ipv4(value):
    parts = value.split(".")
    if len(parts) != 4:
        return False
    for part in parts:
        if not part or len(part) > 3 or len(part) > 1 and part.startswith("0"):
            return False
        if not all("0" <= character <= "9" for character in part):
            return False
        if int(part) > 255:
            return False
    return True


def canonical_ipv6(value):
    if (not value or len(value) > 45 or "%" in value or
            any(character not in "0123456789abcdefABCDEF:." for character in value)):
        return None
    try:
        address = ipaddress.IPv6Address(value)
    except ValueError:
        return None
    number = int(address)
    groups = [(number >> (16 * (7 - index))) & 0xFFFF for index in range(8)]
    start, length, current, run = -1, 0, -1, 0
    for index, group in enumerate(groups):
        if group == 0:
            if current < 0:
                current, run = index, 1
            else:
                run += 1
            if run > length and run >= 2:
                start, length = current, run
        else:
            current, run = -1, 0
    if start >= 0:
        before = ":".join(format(groups[index], "x") for index in range(start))
        after = ":".join(format(groups[index], "x") for index in range(start + length, 8))
        return before + "::" + after
    return ":".join(format(group, "x") for group in groups)


def valid_strict_host(host):
    if not host or len(host) > 253 or host.endswith(".") or host != host.lower():
        return False
    labels = host.split(".")
    for label in labels:
        if not label or len(label) > 63 or label.startswith("-") or label.endswith("-"):
            return False
        if not all("a" <= character <= "z" or "0" <= character <= "9" or character == "-" for character in label):
            return False
    last = labels[-1]
    numeric = last.startswith("0x") or re.fullmatch(r"[0-9]+", last) is not None
    if numeric:
        return strict_ipv4(host)
    return True


def home_server_origin(value):
    message = "Provide an HTTPS origin without credentials, a path, query or fragment."
    if not isinstance(value, str):
        raise ValueError(message)
    raw = value
    value = value.strip()
    if value != raw or not value.startswith("https://"):
        raise ValueError(message)
    rest = value[len("https://"):]
    if (not rest or any(ord(character) <= 0x20 or ord(character) >= 0x7F or character in "\\/?#@" for character in rest) or
            any(ord(character) > 0x7E for character in rest)):
        raise ValueError(message)
    if rest.startswith("["):
        close = rest.find("]")
        if close < 0:
            raise ValueError(message)
        host_text = rest[1:close]
        after = rest[close + 1:]
        if after and not after.startswith(":"):
            raise ValueError(message)
        port_text = after[1:] if after else None
        canonical = canonical_ipv6(host_text)
        if canonical is None or canonical != host_text:
            raise ValueError(message)
        host_part = f"[{canonical}]"
    else:
        parts = rest.split(":")
        if len(parts) > 2:
            raise ValueError(message)
        host_text = parts[0]
        port_text = parts[1] if len(parts) == 2 else None
        if not valid_strict_host(host_text):
            raise ValueError(message)
        host_part = host_text
    if port_text is not None:
        if not re.fullmatch(r"[1-9][0-9]{0,4}", port_text):
            raise ValueError(message)
        port = int(port_text)
        if port < 1 or port > 65535 or port == 443:
            raise ValueError(message)
        expected = f"https://{host_part}:{port_text}"
    else:
        expected = f"https://{host_part}"
    if expected != value:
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


def resolve_state_dir(explicit):
    if explicit is not None:
        return require_external(explicit, "Apple version state directory")
    configured = os.environ.get("LANTERN_APPLE_STATE_DIR")
    if configured:
        return require_external(configured, "Apple version state directory")
    state_home = os.environ.get("XDG_STATE_HOME", "")
    base = Path(state_home) if os.path.isabs(state_home) else Path.home() / ".local/state"
    target = base / STATE_NAME
    legacy = Path.home() / ".cache" / STATE_NAME
    if legacy.resolve() != target.resolve() and has_version_ledger(legacy):
        if not has_version_ledger(target):
            raise ValueError(
                f"Move the Apple version state from {legacy} to {target} before releasing; "
                "the cache location is no longer used.")
        reconcile_legacy_ledger(legacy, target)
    return require_external(target, "Apple version state directory")


def pair_at_least(current, baseline):
    if baseline is None:
        return True
    if current is None:
        return False
    return (current["buildNumber"] >= baseline["buildNumber"] and
            version_tuple(current["versionName"]) >= version_tuple(baseline["versionName"]))


def reconcile_legacy_ledger(legacy, target):
    safe_bundle = re.sub(r"[^a-zA-Z0-9._-]", "_", BUNDLE_ID)
    legacy_file = legacy / f"versions-{safe_bundle}.json"
    if not legacy_file.exists():
        return
    target_file = target / f"versions-{safe_bundle}.json"
    if not target_file.exists():
        raise ValueError(
            f"Move the Apple version state from {legacy} to {target} before releasing; "
            "the cache location is no longer used.")
    legacy_state = read_version_state(legacy_file)
    target_state = read_version_state(target_file)
    if (not pair_at_least(target_state["lastReserved"], legacy_state["lastReserved"]) or
            not pair_at_least(target_state["lastPublished"], legacy_state["lastPublished"])):
        raise ValueError(
            f"The legacy Apple version state in {legacy} is ahead of or diverges from {target}; "
            "reconcile and remove the cache ledger before releasing.")


def has_version_ledger(directory):
    try:
        return any(entry.name.startswith("versions-") and entry.name.endswith(".json")
                   for entry in os.scandir(directory))
    except OSError:
        return False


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


def build_setting_text(value):
    return (isinstance(value, str) and value != "" and value == value.strip() and
            all(0x20 <= ord(character) <= 0x7E for character in value) and
            "$" not in value and "//" not in value)


def signing_identity(config):
    for key in ("signingIdentity", "identity", "certificateIdentity", "certificateName"):
        value = config.get(key)
        if value is not None:
            if not isinstance(value, str) or not build_setting_text(value.strip()):
                raise ValueError("The signing configuration identity is malformed.")
            return value.strip()
    return "Apple Distribution"


def validate_signing_config(config, kind, archive=False):
    if not isinstance(config, dict):
        raise ValueError("The private signing configuration is malformed.")
    team = config.get("teamId")
    if not isinstance(team, str) or not TEAM_PATTERN.fullmatch(team):
        raise ValueError("The private signing configuration needs a valid teamId.")
    certificate = config.get("certificateSha256")
    if not isinstance(certificate, str) or not re.fullmatch(r"[0-9a-fA-F]{64}", certificate):
        raise ValueError("The private signing configuration needs a certificateSha256 fingerprint.")
    signing_identity(config)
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
        if not isinstance(profiles, dict) or not build_setting_text(profiles.get(BUNDLE_ID)):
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
    created = not state_dir.exists()
    state_dir.mkdir(parents=True, exist_ok=True)
    if created:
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


def macho_prefix(prefix):
    if len(prefix) < 4:
        return False
    big = int.from_bytes(prefix[:4], "big")
    little = int.from_bytes(prefix[:4], "little")
    return (big in (MH_MAGIC, MH_MAGIC_64, FAT_MAGIC, FAT_MAGIC_64) or
            little in (MH_MAGIC, MH_MAGIC_64))


def parse_macho_slice(data, label):
    if len(data) < 32:
        raise ValueError(f"{label} is not an arm64 Mach-O binary.")
    little = struct.unpack_from("<I", data, 0)[0]
    big = struct.unpack_from(">I", data, 0)[0]
    if little == MH_MAGIC_64:
        endian = "<"
    elif big == MH_MAGIC_64:
        endian = ">"
    else:
        raise ValueError(f"{label} is not a 64-bit Mach-O binary.")
    cpu_type = struct.unpack_from(f"{endian}I", data, 4)[0]
    filetype = struct.unpack_from(f"{endian}I", data, 12)[0]
    ncmds = struct.unpack_from(f"{endian}I", data, 16)[0]
    sizeofcmds = struct.unpack_from(f"{endian}I", data, 20)[0]
    command_end = 32 + sizeofcmds
    if command_end > len(data):
        raise ValueError(f"{label} has a truncated Mach-O load command table.")
    offset = 32
    encrypted = False
    signed = False
    foreign = False
    platforms = []
    for _ in range(ncmds):
        if offset + 8 > command_end:
            raise ValueError(f"{label} has a truncated Mach-O load command.")
        command, command_size = struct.unpack_from(f"{endian}II", data, offset)
        if command_size < 8 or offset + command_size > command_end:
            raise ValueError(f"{label} has a malformed Mach-O load command.")
        if command in (LC_ENCRYPTION_INFO, LC_ENCRYPTION_INFO_64):
            if command_size < 20:
                raise ValueError(f"{label} has a malformed Mach-O encryption load command.")
            if struct.unpack_from(f"{endian}I", data, offset + 16)[0] != 0:
                encrypted = True
        elif command == LC_CODE_SIGNATURE:
            if command_size < 16:
                raise ValueError(f"{label} has a malformed Mach-O code signature load command.")
            signed = True
        elif command == LC_BUILD_VERSION:
            if command_size < 24:
                raise ValueError(f"{label} has a malformed Mach-O build version load command.")
            platforms.append(struct.unpack_from(f"{endian}I", data, offset + 8)[0])
        elif command in (LC_VERSION_MIN_MACOSX, LC_VERSION_MIN_TVOS, LC_VERSION_MIN_WATCHOS):
            foreign = True
        offset += command_size
    return {
        "cpu_type": cpu_type,
        "filetype": filetype,
        "platforms": platforms,
        "foreign": foreign,
        "encrypted": encrypted,
        "signed": signed,
    }


def macho_slices(data, label):
    if len(data) < 8:
        raise ValueError(f"{label} is not a Mach-O binary.")
    big = struct.unpack_from(">I", data, 0)[0]
    if big in (FAT_MAGIC, FAT_MAGIC_64):
        count = struct.unpack_from(">I", data, 4)[0]
        if count == 0 or count > 16:
            raise ValueError(f"{label} has a malformed universal Mach-O header.")
        entry_size = 32 if big == FAT_MAGIC_64 else 20
        if 8 + count * entry_size > len(data):
            raise ValueError(f"{label} has a truncated universal Mach-O header.")
        slices = []
        ranges = []
        for index in range(count):
            offset = 8 + index * entry_size
            if big == FAT_MAGIC_64:
                slice_offset, slice_size = struct.unpack_from(">QQ", data, offset + 8)
            else:
                slice_offset, slice_size = struct.unpack_from(">II", data, offset + 8)
            if slice_size == 0 or slice_offset + slice_size > len(data):
                raise ValueError(f"{label} has a universal Mach-O slice out of bounds.")
            for start, end in ranges:
                if slice_offset < end and start < slice_offset + slice_size:
                    raise ValueError(f"{label} has overlapping universal Mach-O slices.")
            ranges.append((slice_offset, slice_offset + slice_size))
            slices.append(parse_macho_slice(data[slice_offset:slice_offset + slice_size], label))
        return slices
    return [parse_macho_slice(data, label)]


def require_macho_info(data, label, expected_filetype, reject_encryption=False, reject_signed=False):
    slices = macho_slices(data, label)
    encrypted = False
    signed = False
    for item in slices:
        if item["cpu_type"] != CPU_TYPE_ARM64:
            raise ValueError(f"{label} is not an arm64 Mach-O binary.")
        if item["filetype"] != expected_filetype:
            raise ValueError(f"{label} has an unexpected Mach-O file type.")
        if item["foreign"]:
            raise ValueError(f"{label} is not built for iOS devices.")
        for value in item["platforms"]:
            if value == PLATFORM_IOSSIMULATOR:
                raise ValueError(f"{label} was built for the simulator, not an iOS device.")
            if value != PLATFORM_IOS:
                raise ValueError(f"{label} is not built for iOS devices.")
        if not item["platforms"]:
            raise ValueError(f"{label} does not declare an iOS device build version.")
        encrypted = encrypted or item["encrypted"]
        signed = signed or item["signed"]
    if reject_encryption and encrypted:
        raise ValueError(f"{label} is encrypted and cannot be distributed.")
    if reject_signed and signed:
        raise ValueError(f"{label} is signed and cannot be used for sideloading.")
    return {"encrypted": encrypted, "signed": signed}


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


def inspect_zip_budget(ipa_path):
    with Path(ipa_path).open("rb") as handle:
        handle.seek(0, os.SEEK_END)
        size = handle.tell()
        if size < 22 or size > MAX_IPA_BYTES:
            raise ValueError("The IPA is not a valid zip archive.")
        tail_size = min(size, 22 + 65535 + 20)
        handle.seek(size - tail_size)
        tail = handle.read(tail_size)
        eocd_pos = tail.rfind(b"PK\x05\x06")
        if eocd_pos < 0 or eocd_pos + 22 > len(tail):
            raise ValueError("The IPA has an invalid ZIP end record.")
        disk, cd_disk, disk_entries, total_entries, cd_size, cd_offset, comment_len = struct.unpack_from(
            "<HHHHIIH", tail, eocd_pos + 4
        )
        if eocd_pos + 22 + comment_len != len(tail):
            raise ValueError("The IPA has an invalid ZIP end record.")
        eocd_abs = size - tail_size + eocd_pos
        end_record_start = eocd_abs
        has_locator = eocd_pos >= 20 and tail[eocd_pos - 20:eocd_pos - 16] == b"PK\x06\x07"
        needs_zip64 = (disk == 0xFFFF or cd_disk == 0xFFFF or disk_entries == 0xFFFF or
                       total_entries == 0xFFFF or cd_size == 0xFFFFFFFF or cd_offset == 0xFFFFFFFF)
        if has_locator or needs_zip64:
            if not has_locator:
                raise ValueError("The IPA is not a valid zip archive.")
            locator_disk, z64_offset, total_disks = struct.unpack_from("<IQI", tail, eocd_pos - 16)
            locator_abs = eocd_abs - 20
            if locator_disk != 0 or total_disks != 1 or z64_offset > locator_abs or locator_abs - z64_offset != 56:
                raise ValueError("The IPA is not a valid zip archive.")
            handle.seek(z64_offset)
            header = handle.read(56)
            if len(header) != 56 or header[:4] != b"PK\x06\x06" or struct.unpack_from("<Q", header, 4)[0] != 44:
                raise ValueError("The IPA is not a valid zip archive.")
            z_disk, z_cd_disk, z_disk_entries, z_total_entries, z_cd_size, z_cd_offset = struct.unpack_from(
                "<IIQQQQ", header, 16
            )
            if ((disk != 0xFFFF and disk != z_disk) or
                    (cd_disk != 0xFFFF and cd_disk != z_cd_disk) or
                    (disk_entries != 0xFFFF and disk_entries != z_disk_entries) or
                    (total_entries != 0xFFFF and total_entries != z_total_entries) or
                    (cd_size != 0xFFFFFFFF and cd_size != z_cd_size) or
                    (cd_offset != 0xFFFFFFFF and cd_offset != z_cd_offset)):
                raise ValueError("The IPA is not a valid zip archive.")
            disk, cd_disk, disk_entries, total_entries, cd_size, cd_offset = (
                z_disk, z_cd_disk, z_disk_entries, z_total_entries, z_cd_size, z_cd_offset
            )
            end_record_start = z64_offset
        if disk != 0 or cd_disk != 0:
            raise ValueError("The IPA is not a valid zip archive.")
        if total_entries == 0 or total_entries > MAX_MEMBERS or disk_entries != total_entries:
            raise ValueError("The IPA contains too many members.")
        if cd_size == 0 or cd_size > MAX_CENTRAL_DIR_BYTES or cd_offset > end_record_start or end_record_start - cd_offset != cd_size:
            raise ValueError("The IPA central directory exceeds supported limits.")
        handle.seek(cd_offset)
        directory = handle.read(cd_size)
        if len(directory) != cd_size:
            raise ValueError("The IPA is not a valid zip archive.")
        pos = 0
        actual = 0
        while pos < cd_size:
            if cd_size - pos < 46 or directory[pos:pos + 4] != b"PK\x01\x02":
                raise ValueError("The IPA central directory exceeds supported limits.")
            name_len, extra_len, comment_len = struct.unpack_from("<HHH", directory, pos + 28)
            record_len = 46 + name_len + extra_len + comment_len
            if record_len > cd_size - pos:
                raise ValueError("The IPA central directory exceeds supported limits.")
            pos += record_len
            actual += 1
            if actual > MAX_MEMBERS:
                raise ValueError("The IPA contains too many members.")
        if actual != total_entries:
            raise ValueError("The IPA central directory exceeds supported limits.")


class PlistDict(dict):
    def __setitem__(self, key, value):
        if key in self:
            raise ValueError("Duplicate property list key.")
        super().__setitem__(key, value)


def validate_xml_plist(raw):
    if not raw.startswith(b"<?xml"):
        raise ValueError("Expected a BOM-free XML declaration.")
    declared = False
    stack = []
    number = []

    def declaration(version, encoding, standalone):
        nonlocal declared
        if version != "1.0" or not encoding or encoding.lower() != "utf-8":
            raise ValueError("Expected UTF-8 XML.")
        declared = True

    def start(tag, attrs):
        if len(stack) > MAX_PLIST_DEPTH + 1:
            raise ValueError("The property list exceeds nesting depth limits.")
        if not stack:
            if not declared or tag != "plist":
                raise ValueError("Expected a property list.")
        else:
            parent, count = stack[-1]
            if parent not in ("dict", "array", "plist") or (parent == "plist" and count):
                raise ValueError("Unexpected property list element.")
            if parent == "dict" and count % 2 == 0:
                if tag != "key":
                    raise ValueError("Expected a property list key.")
            elif tag not in ("dict", "array", "string", "integer", "real", "true", "false", "date", "data"):
                raise ValueError("Unexpected property list value.")
            stack[-1] = (parent, count + 1)
        stack.append((tag, 0))

    def text(data):
        tag = stack[-1][0]
        if tag in ("integer", "real"):
            number.append(data)
        elif tag in ("true", "false") or (tag in ("dict", "array", "plist") and data.strip()):
            raise ValueError("Unexpected property list text.")

    def end(tag):
        _, count = stack.pop()
        if tag == "dict" and count % 2:
            raise ValueError("Missing property list value.")
        if tag in ("integer", "real"):
            value = "".join(number).strip()
            number.clear()
            if tag == "integer":
                if not re.fullmatch(r"[+-]?[0-9]+", value) or not -(1 << 63) <= int(value) < (1 << 63):
                    raise ValueError("Invalid property list integer.")
            elif value.lower() not in ("nan", "inf", "+inf", "-inf", "infinity", "+infinity", "-infinity"):
                if not value.isascii() or not math.isfinite(float(value)):
                    raise ValueError("Invalid property list real.")

    def instruction(target, data):
        if not stack or stack[-1][0] not in ("dict", "array", "plist"):
            raise ValueError("Unexpected processing instruction.")

    def reject_entity(*args):
        raise ValueError("Unexpected entity declaration.")

    parser = expat.ParserCreate()
    parser.XmlDeclHandler = declaration
    parser.StartElementHandler = start
    parser.EndElementHandler = end
    parser.CharacterDataHandler = text
    parser.ProcessingInstructionHandler = instruction
    parser.EntityDeclHandler = reject_entity
    parser.Parse(raw, True)


def validate_plist_limits(value, raw=b""):
    binary = raw.startswith(b"bplist00")
    if binary:
        if len(raw) < 40:
            raise ValueError("The property list is malformed.")
        object_count = struct.unpack_from(">Q", raw, len(raw) - 24)[0]
        if object_count == 0 or object_count > MAX_PLIST_OBJECTS:
            raise ValueError("The property list exceeds object limits.")
    count = 0

    def walk(node, depth):
        nonlocal count
        if depth > MAX_PLIST_DEPTH:
            raise ValueError("The property list exceeds nesting depth limits.")
        count += 1
        if count > MAX_PLIST_OBJECTS:
            raise ValueError("The property list exceeds object limits.")
        if isinstance(node, dict):
            for key, item in node.items():
                if not isinstance(key, str) or (binary and "\ufffd" in key):
                    raise ValueError("The property list is malformed.")
                count += 1
                if count > MAX_PLIST_OBJECTS:
                    raise ValueError("The property list exceeds object limits.")
                walk(item, depth + 1)
        elif isinstance(node, list):
            for item in node:
                walk(item, depth + 1)
        elif node is None or isinstance(node, plistlib.UID) or (binary and isinstance(node, str) and "\ufffd" in node):
            raise ValueError("Unsupported property list value.")

    walk(value, 0)


def read_bounded_plist(zf, member, error_message):
    info = zf.getinfo(member)
    if info.file_size <= 0 or info.file_size > MAX_PLIST_BYTES:
        raise ValueError("A property list member exceeds the 1 MiB size limit.")
    with zf.open(info, "r") as stream:
        raw = stream.read(MAX_PLIST_BYTES + 1)
    if not raw or len(raw) > MAX_PLIST_BYTES:
        raise ValueError("A property list member exceeds the 1 MiB size limit.")
    try:
        if not raw.startswith(b"bplist00"):
            validate_xml_plist(raw)
        parsed = plistlib.loads(raw, dict_type=PlistDict)
        validate_plist_limits(parsed, raw)
    except ValueError as error:
        if "limits" in str(error):
            raise
        raise ValueError(error_message) from None
    except Exception:
        raise ValueError(error_message) from None
    if not isinstance(parsed, dict):
        raise ValueError(error_message)
    return parsed


def inspect_zip_members(zf):
    infos = zf.infolist()
    if not infos:
        raise ValueError("The IPA archive is empty.")
    if len(infos) > MAX_MEMBERS:
        raise ValueError("The IPA contains too many members.")
    names = []
    seen = {}
    apps = set()
    total = 0

    def claim(exact, directory, explicit):
        key = exact.lower()
        previous = seen.get(key)
        if previous is None:
            seen[key] = [exact, directory, explicit]
            return
        if previous[1] != directory:
            raise ValueError("The IPA uses one path as both a file and a directory.")
        if previous[0] != exact:
            raise ValueError("The IPA contains member paths that differ only by case.")
        if not directory or (explicit and previous[2]):
            raise ValueError("The IPA contains duplicate member paths.")
        if explicit:
            previous[2] = True

    for info in infos:
        name = info.filename
        if (not name or len(name) > MAX_MEMBER_PATH_LEN or info.orig_filename != name or
                name.startswith("/") or "\\" in name or
                any(not 0x20 <= ord(character) <= 0x7E for character in name)):
            raise ValueError("The IPA contains an unsafe member path.")
        is_directory = name.endswith("/")
        trimmed = name[:-1] if is_directory else name
        parts = trimmed.split("/")
        if len(parts) > MAX_MEMBER_DEPTH or any(part in ("", ".", "..") for part in parts):
            raise ValueError("The IPA contains an unsafe member path.")
        mode = (info.external_attr >> 16) & 0xFFFF
        file_type = mode & 0o170000
        if is_directory:
            if file_type not in (0, stat.S_IFDIR) or info.file_size != 0:
                raise ValueError("The IPA contains an unsupported member type.")
        elif file_type not in (0, stat.S_IFREG):
            raise ValueError("The IPA contains an unsupported member type.")
        if info.flag_bits & 0x1:
            raise ValueError("The IPA contains encrypted zip entries.")
        if info.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED):
            raise ValueError("The IPA uses an unsupported compression method.")
        if parts[0] != "Payload" or (len(parts) == 1 and not is_directory):
            raise ValueError("The IPA must contain a single Payload app bundle.")
        if len(parts) >= 2:
            if not parts[1].endswith(".app") or parts[1] == ".app" or (len(parts) == 2 and not is_directory):
                raise ValueError("The IPA must contain a single Payload app bundle.")
            apps.add(parts[1])
        for depth in range(1, len(parts)):
            claim("/".join(parts[:depth]), True, False)
        claim(trimmed, is_directory, True)
        if is_directory:
            continue
        if info.file_size < 0 or info.file_size > MAX_MEMBER_BYTES:
            raise ValueError("An IPA member is too large.")
        total += info.file_size
        if total > MAX_TOTAL_UNCOMPRESSED:
            raise ValueError("The IPA expands beyond the supported size limit.")
        names.append(name)
    if len(apps) != 1 or not names:
        raise ValueError("The IPA must contain exactly one Payload app bundle.")
    if zf.testzip() is not None:
        raise ValueError("The IPA archive failed its integrity check.")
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


def team_scoped_identifier(value, team_id):
    prefix = f"{team_id}."
    return (isinstance(value, str) and value.startswith(prefix) and len(value) > len(prefix) and
            "*" not in value)


def profile_grants(granted, value, team_id):
    if not team_scoped_identifier(value, team_id):
        return False
    return granted == value or granted == f"{team_id}.*"


def validate_entitlements(entitlements, team_id, source, profile=False):
    if not isinstance(entitlements, dict):
        raise ValueError(f"The {source} entitlements are malformed.")
    unknown = set(entitlements.keys()) - SIGNED_ALLOWED_ENTITLEMENTS
    if unknown:
        raise ValueError(f"The {source} entitlements include an unapproved key.")
    if "get-task-allow" in entitlements and entitlements["get-task-allow"] is not False:
        raise ValueError(f"The {source} entitlements enable debugging.")
    wildcard = f"{team_id}.*"
    identifier = entitlements.get("application-identifier")
    if identifier is not None and identifier != f"{team_id}.{BUNDLE_ID}" and not (profile and identifier == wildcard):
        raise ValueError(f"The {source} application identifier does not match.")
    team_value = entitlements.get("com.apple.developer.team-identifier")
    if team_value is not None and team_value != team_id:
        raise ValueError(f"The {source} team identifier does not match.")
    groups = entitlements.get("keychain-access-groups")
    if groups is not None:
        if not isinstance(groups, list) or any(
                not team_scoped_identifier(group, team_id) and not (profile and group == wildcard)
                for group in groups):
            raise ValueError(f"The {source} keychain access groups do not match.")
    return entitlements


def compatible_entitlements(signed, profile, source, team_id):
    for key, value in signed.items():
        if key not in profile:
            raise ValueError(f"The {source} entitlements exceed the provisioning profile.")
        expected = profile[key]
        if key == "application-identifier":
            if not profile_grants(expected, value, team_id):
                raise ValueError(f"The {source} entitlements do not match the provisioning profile.")
        elif key == "keychain-access-groups":
            if (not isinstance(value, list) or not isinstance(expected, list) or
                    any(not any(profile_grants(granted, item, team_id) for granted in expected) for item in value)):
                raise ValueError(f"The {source} entitlements exceed the provisioning profile.")
        elif isinstance(value, list):
            if not isinstance(expected, list) or any(item not in expected for item in value):
                raise ValueError(f"The {source} entitlements exceed the provisioning profile.")
        elif value != expected:
            raise ValueError(f"The {source} entitlements do not match the provisioning profile.")


def read_codesign_entitlements(codesign_runner, executable_path, label, application):
    try:
        result = codesign_runner(["codesign", "-d", "--entitlements", ":-", str(executable_path)])
    except FileNotFoundError:
        raise ValueError("The codesign tool is unavailable.") from None
    code, stdout, stderr = result_parts(result)
    if code != 0:
        raise ValueError(f"{label} entitlements could not be read.")
    if not stdout.strip():
        if application:
            raise ValueError("The app entitlements could not be read.")
        return {}
    try:
        entitlements = plistlib.loads(stdout.encode("utf-8"))
    except Exception:
        raise ValueError(f"{label} entitlements are malformed.") from None
    if not isinstance(entitlements, dict):
        raise ValueError(f"{label} entitlements are malformed.")
    return entitlements


def extract_signing_leaf(codesign_runner, target, label, team_id, certificate, now, scratch, index):
    prefix = Path(scratch) / f"certificate-{index}"
    command = [
        "codesign", "-dv", "--verbose=4",
        f"--extract-certificates={prefix}", str(target),
    ]
    try:
        result = codesign_runner(command)
    except FileNotFoundError:
        raise ValueError("The codesign tool is unavailable.") from None
    code, stdout, stderr = result_parts(result)
    detail_text = f"{stdout}\n{stderr}"
    if code != 0:
        raise ValueError(f"{label} signature details could not be read.")
    team_lines = re.findall(r"^TeamIdentifier=(.+)$", detail_text, re.M)
    if team_lines != [team_id]:
        raise ValueError(f"{label} signature team does not match the signing configuration.")
    leaf_path = Path(f"{prefix}0")
    if not leaf_path.is_file() or leaf_path.is_symlink():
        raise ValueError(f"{label} signing certificate could not be extracted.")
    try:
        leaf_bytes = leaf_path.read_bytes()
    except OSError:
        raise ValueError(f"{label} signing certificate could not be read.") from None
    if not leaf_bytes:
        raise ValueError(f"{label} signing certificate is missing.")
    digest = hashlib.sha256(leaf_bytes).hexdigest()
    if digest != certificate:
        raise ValueError(f"{label} signing certificate does not match the signing configuration.")
    expiry = certificate_expiry(leaf_bytes)
    if expiry <= now:
        raise ValueError(f"{label} signing certificate has expired.")
    return digest, expiry


def verify_signed(app_dir, app_root, zip_bytes, signing, kind, now, codesign_runner, security_runner,
                  code_objects=None):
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
    if not code_objects:
        framework_binary = app_dir / "Frameworks/LanternCore.framework/LanternCore"
        code_objects = [
            {"label": "The app", "target": app_dir, "executable": app_dir / zip_bytes["executable"], "application": True},
            {"label": "The embedded LanternCore framework", "target": app_dir / "Frameworks/LanternCore.framework",
             "executable": framework_binary, "application": False},
        ]
    for item in code_objects:
        verify_command = ["codesign", "--verify", "--strict", "--verbose=2", str(item["target"])]
        if item["application"]:
            verify_command.insert(2, "--deep")
        try:
            result = codesign_runner(verify_command)
        except FileNotFoundError:
            raise ValueError("The codesign tool is unavailable.") from None
        code, stdout, stderr = result_parts(result)
        if code != 0 or "invalid" in f"{stdout}\n{stderr}".lower():
            raise ValueError(f"{item['label']} signature did not verify.")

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
    validate_entitlements(profile_entitlements, team_id, "provisioning profile", profile=True)
    if not profile_grants(profile_entitlements.get("application-identifier"), f"{team_id}.{BUNDLE_ID}", team_id):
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
    authorized = {hashlib.sha256(der).hexdigest() for der in certificates}
    if certificate not in authorized:
        raise ValueError("The provisioning profile does not authorize the signing certificate.")

    leaf_expiries = []
    scratch = resolve_scratch()
    with tempfile.TemporaryDirectory(prefix="lantern-apple-certificates-", dir=scratch) as cert_work:
        for index, item in enumerate(code_objects):
            digest, leaf_expiry = extract_signing_leaf(
                codesign_runner, item["target"], item["label"], team_id, certificate, now, cert_work, index)
            if digest not in authorized:
                raise ValueError(f"{item['label']} signing certificate is not authorized by the provisioning profile.")
            leaf_expiries.append(leaf_expiry)
            entitlements = read_codesign_entitlements(
                codesign_runner, item["executable"], item["label"], item["application"])
            validate_entitlements(entitlements, team_id, f"{item['label']} signed build")
            if item["application"]:
                if entitlements.get("application-identifier") != f"{team_id}.{BUNDLE_ID}":
                    raise ValueError("The signed build application identifier does not match.")
            compatible_entitlements(entitlements, profile_entitlements, item["label"], team_id)
    effective_expiry = min([expiration, *leaf_expiries])
    warnings = []
    horizon = now + timedelta(days=WARNING_DAYS)
    if effective_expiry <= horizon:
        days = max(0, int((effective_expiry - now).total_seconds() // 86400))
        warnings.append(f"The Apple signing material expires in {days} days.")
    return effective_expiry, warnings, method


@contextmanager
def stage_ipa_snapshot(ipa_path):
    raw_path = Path(ipa_path)
    try:
        initial = os.lstat(raw_path)
    except OSError:
        raise ValueError("The IPA file is missing.") from None
    if not stat.S_ISREG(initial.st_mode) or stat.S_ISLNK(initial.st_mode):
        raise ValueError("The IPA file is missing.")
    try:
        fd = os.open(raw_path, os.O_RDONLY | os.O_NOFOLLOW | getattr(os, "O_CLOEXEC", 0))
    except OSError as error:
        if error.errno in (errno.ELOOP, errno.ENOENT, errno.ENOTDIR):
            raise ValueError("The IPA file is missing.") from None
        raise
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            raise ValueError("The IPA file is missing.")
        if info.st_dev != initial.st_dev or info.st_ino != initial.st_ino:
            raise ValueError("The IPA changed while opening.")
        if not 1 <= info.st_size <= MAX_IPA_BYTES:
            raise ValueError("The IPA size is outside the supported limit.")
        scratch = resolve_scratch()
        with tempfile.TemporaryDirectory(prefix="lantern-apple-snapshot-", dir=scratch) as directory:
            os.chmod(directory, 0o700)
            staged = Path(directory) / "lantern.ipa"
            destination_fd = os.open(
                staged, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | getattr(os, "O_CLOEXEC", 0), 0o600)
            digest = hashlib.sha256()
            total = 0
            try:
                with os.fdopen(fd, "rb", closefd=True) as source, os.fdopen(destination_fd, "wb", closefd=True) as destination:
                    fd = -1
                    while True:
                        chunk = source.read(1024 * 1024)
                        if not chunk:
                            break
                        total += len(chunk)
                        if total > MAX_IPA_BYTES:
                            raise ValueError("The IPA size is outside the supported limit.")
                        digest.update(chunk)
                        destination.write(chunk)
                    destination.flush()
                    os.fsync(destination.fileno())
            finally:
                if fd >= 0:
                    os.close(fd)
            if total != info.st_size or total < 1:
                raise ValueError("The IPA changed during packaging.")
            staged_info = os.lstat(staged)
            if not stat.S_ISREG(staged_info.st_mode) or stat.S_ISLNK(staged_info.st_mode):
                raise ValueError("The IPA snapshot is not a regular file.")
            yield {"path": staged, "size": total, "digest": digest.hexdigest()}
    finally:
        if fd >= 0:
            os.close(fd)


def bundle_executable_name(plist):
    name = plist.get("CFBundleExecutable")
    if not isinstance(name, str) or not name or "/" in name or name in (".", ".."):
        raise ValueError("An Info.plist in the app bundle has an invalid executable name.")
    return name


def code_bundle_type(directory):
    return NESTED_CODE_TYPES.get(os.path.splitext(directory.rsplit("/", 1)[-1])[1])


def declared_code(names, app_root, executable_member, all_infos):
    declared = {executable_member: (MH_EXECUTE, "The app executable")}
    bundles = set()
    for member, plist in all_infos.items():
        directory = member.rsplit("/", 1)[0]
        if f"{directory}/" == app_root or "CFBundleExecutable" not in plist:
            continue
        expected = code_bundle_type(directory)
        if expected is None:
            raise ValueError("The app bundle declares code in an unrecognized nested bundle.")
        relative = directory[len(app_root):]
        declared[f"{directory}/{bundle_executable_name(plist)}"] = (
            expected, f"The nested bundle executable in {relative}")
        bundles.add(directory)
    for member in names:
        parts = member[len(app_root):].split("/")
        for depth in range(1, len(parts)):
            directory = app_root + "/".join(parts[:depth])
            if code_bundle_type(directory) is not None and directory not in bundles:
                raise ValueError(
                    f"The nested bundle {directory[len(app_root):]} does not declare its executable.")
    return declared


def verify_ipa_snapshot(snapshot, kind, version, build, home_server, signing=None, *, now=None,
                        codesign_runner=None, security_runner=None, enterprise_flag=False):
    ipa_path = Path(snapshot["path"])
    size = snapshot["size"]
    digest = snapshot["digest"]
    now = now or datetime.now(timezone.utc)
    if now.tzinfo is None:
        now = now.replace(tzinfo=timezone.utc)
    now = now.astimezone(timezone.utc)

    inspect_zip_budget(ipa_path)
    try:
        zf = zipfile.ZipFile(ipa_path)
    except zipfile.BadZipFile:
        raise ValueError("The IPA is not a valid zip archive.") from None
    with zf:
        names, app_root = inspect_zip_members(zf)
        info_path = f"{app_root}Info.plist"
        if info_path not in names:
            raise ValueError("The app bundle is missing its Info.plist.")
        info = read_bounded_plist(zf, info_path, "The app Info.plist is malformed.")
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
        try:
            executable_name = bundle_executable_name(info)
        except ValueError:
            raise ValueError("The app Info.plist has an invalid executable name.") from None
        executable_member = f"{app_root}{executable_name}"
        if executable_member not in names:
            raise ValueError("The app executable is missing.")
        all_infos = {info_path: info}
        for member in names:
            if member.rsplit("/", 1)[-1] == "Info.plist" and member not in all_infos:
                all_infos[member] = read_bounded_plist(zf, member, "A nested Info.plist is malformed.")
        privacy = validate_usage_descriptions(info, all_infos, app_root)
        validate_icon_declaration(info, names, app_root)
        framework_member = f"{app_root}Frameworks/LanternCore.framework/LanternCore"
        framework_info_path = f"{app_root}Frameworks/LanternCore.framework/Info.plist"
        if framework_member not in names:
            raise ValueError("The embedded LanternCore framework is missing.")
        framework_info = all_infos.get(framework_info_path)
        if (not isinstance(framework_info, dict) or framework_info.get("CFBundleIdentifier") != "local.lantern.core" or
                framework_info.get("CFBundleExecutable") != "LanternCore"):
            raise ValueError("The embedded LanternCore framework identity does not match.")
        declared = declared_code(names, app_root, executable_member, all_infos)
        macho_members = set()
        for member in names:
            with zf.open(member) as member_stream:
                recognized = macho_prefix(member_stream.read(4))
            relative = member[len(app_root):]
            if member in declared:
                expected, label = declared[member]
                if member == framework_member:
                    label = "The embedded LanternCore framework"
                if not recognized:
                    raise ValueError(f"{label} is not an arm64 Mach-O binary.")
            elif not recognized:
                continue
            elif member.endswith(".dylib"):
                expected, label = MH_DYLIB, f"The nested Mach-O binary {relative}"
            else:
                raise ValueError(f"Unexpected Mach-O binary in the app bundle: {relative}")
            require_macho_info(
                zf.read(member), label, expected,
                reject_encryption=True, reject_signed=kind == "sideload")
            macho_members.add(member)
        for member, (expected, label) in declared.items():
            if member not in macho_members:
                raise ValueError(f"{label} is missing.")
        if kind == "sideload":
            for member in names:
                if not member.startswith(app_root):
                    continue
                base = member.rsplit("/", 1)[-1]
                if (base in ("embedded.mobileprovision", "embedded.provisionprofile", "archived-expanded-entitlements.xcent") or
                        member.endswith((".mobileprovision", ".provisionprofile", ".entitlements", ".xcent")) or
                        "_CodeSignature" in member[len(app_root):].split("/")):
                    raise ValueError("The sideload IPA contains embedded signing or debug material.")
            for plist in all_infos.values():
                if "get-task-allow" in plist and plist["get-task-allow"] is not False:
                    raise ValueError("The sideload IPA enables debugging entitlements.")
                for key in plist:
                    if key in SIGNED_ALLOWED_ENTITLEMENTS or key.startswith("com.apple.developer."):
                        if key not in SIDELOAD_ALLOWED_ENTITLEMENTS:
                            raise ValueError("The sideload IPA declares an unapproved entitlement.")
            provisioning_expires = None
            warnings = []
            app_permissions = {
                "entitlements": sorted(SIDELOAD_ALLOWED_ENTITLEMENTS),
                "privacy": dict(sorted(privacy.items())),
            }
        else:
            scratch = resolve_scratch()
            with tempfile.TemporaryDirectory(prefix="lantern-apple-verify-", dir=scratch) as extracted:
                extracted_root = Path(extracted)
                app_dir = extracted_root / app_root.rstrip("/")
                app_dir.mkdir(parents=True, exist_ok=True)
                for member in names:
                    if not member.startswith(app_root):
                        continue
                    target = extracted_root / member
                    if not target.resolve().is_relative_to(extracted_root.resolve()):
                        raise ValueError("The IPA contains an unsafe member path.")
                    target.parent.mkdir(parents=True, exist_ok=True)
                    with zf.open(member) as source, target.open("wb") as destination:
                        shutil.copyfileobj(source, destination)
                    if member in macho_members:
                        os.chmod(target, 0o755)
                framework_root = app_dir / "Frameworks/LanternCore.framework"
                code_objects = [
                    {"label": "The app", "target": app_dir, "executable": app_dir / executable_name, "application": True},
                    {"label": "The embedded LanternCore framework", "target": framework_root,
                     "executable": framework_root / "LanternCore", "application": False},
                ]
                for member in sorted(macho_members):
                    if member in (executable_member, framework_member):
                        continue
                    relative = member[len(app_root):]
                    executable = app_dir / relative
                    parts = relative.split("/")
                    target = executable
                    enclosing = [index for index, part in enumerate(parts[:-1])
                                 if code_bundle_type(part) is not None]
                    if enclosing:
                        target = app_dir / "/".join(parts[:enclosing[-1] + 1])
                    code_objects.append({
                        "label": f"The nested code object {relative}",
                        "target": target,
                        "executable": executable,
                        "application": False,
                    })
                effective_expiry, warnings, method = verify_signed(
                    app_dir, app_root, {"executable": executable_name}, signing, kind, now,
                    codesign_runner, security_runner, code_objects=code_objects)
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
    with stage_ipa_snapshot(ipa_path) as snapshot:
        return verify_ipa_snapshot(
            snapshot, kind, version, build, home_server, signing=signing, now=now,
            codesign_runner=codesign_runner, security_runner=security_runner,
            enterprise_flag=enterprise_flag)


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


def validate_release_document(document):
    if not isinstance(document, dict):
        raise ValueError("The Apple release description is malformed.")
    published = parse_rfc3339(document.get("publishedAt"))
    kind = document.get("distributionKind")
    expiry_value = document.get("provisioningExpiresAt")
    if kind == "sideload":
        if expiry_value is not None:
            raise ValueError("A sideload release cannot have a provisioning expiry.")
    else:
        if not isinstance(expiry_value, str):
            raise ValueError("A signed release requires a provisioning expiry.")
        expiry = parse_rfc3339(expiry_value)
        if not published < expiry:
            raise ValueError("The Apple publication date must precede the provisioning expiry.")
    serialized = json.dumps(document, indent=2) + "\n"
    encoded = serialized.encode("utf-8")
    if not 1 <= len(encoded) <= MAX_RELEASE_BYTES:
        raise ValueError("The Apple release description must be between 1 and 4096 UTF-8 bytes.")
    return serialized


def write_release_json(path, document, serialized=None):
    if serialized is None:
        serialized = validate_release_document(document)
    with Path(path).open("w", encoding="utf-8") as handle:
        handle.write(serialized)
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
    state_root = resolve_state_dir(state_dir)
    with stage_ipa_snapshot(ipa_path) as snapshot:
        verification = verify_ipa_snapshot(
            snapshot, kind, version, build, home_server, signing=signing, now=now,
            codesign_runner=codesign_runner, security_runner=security_runner,
            enterprise_flag=enterprise_flag)
        now_dt = now or datetime.now(timezone.utc)
        if now_dt.tzinfo is None:
            now_dt = now_dt.replace(tzinfo=timezone.utc)
        now_dt = now_dt.astimezone(timezone.utc)
        document = disk_release_document(verification, now_dt)
        serialized = validate_release_document(document)
        output.parent.mkdir(parents=True, exist_ok=True)
        os.umask(0o077)
        with version_lock(state_root) as state_path:
            state = read_version_state(state_path)
            apply_version_state(state, "publish", build, version)
            staging = Path(tempfile.mkdtemp(prefix=".lantern-apple-stage-", dir=output.parent))
            try:
                copy_ipa_verified(snapshot["path"], staging / "lantern.ipa", verification["sha256"], verification["sizeBytes"])
                write_release_json(staging / "release.json", document, serialized=serialized)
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
    app_dir = Path(app_dir)
    if not app_dir.is_dir():
        raise ValueError("The unsigned sideload app bundle was not built.")
    if not app_dir.name.endswith(".app") or app_dir.name == ".app":
        raise ValueError("The unsigned sideload app bundle is not an .app directory.")
    with zipfile.ZipFile(ipa_path, "w", zipfile.ZIP_DEFLATED) as archive:
        for path in sorted(app_dir.rglob("*")):
            if path.is_file() and not path.is_symlink():
                relative = Path("Payload") / app_dir.name / path.relative_to(app_dir)
                archive.write(path, relative.as_posix())


def reject_simulator_sdk(signing=None):
    sdk = os.environ.get("SDKROOT", "")
    platform_name = os.environ.get("PLATFORM_NAME", "")
    if "simulator" in sdk.lower() or "simulator" in platform_name.lower():
        raise ValueError("Build against the device iOS SDK, not a simulator SDK.")
    for configured in ((signing or {}).get("sdk"), (signing or {}).get("platformName")):
        if isinstance(configured, str) and "simulator" in configured.lower():
            raise ValueError("Build against the device iOS SDK, not a simulator SDK.")


def xcode_supports_export_method(help_text, method):
    pattern = r"(?<![A-Za-z0-9_-])" + re.escape(method) + r"(?![A-Za-z0-9_-])"
    return re.search(pattern, help_text) is not None


def signing_xcconfig(team_id, identity, profile):
    lines = [
        f"DEVELOPMENT_TEAM = {team_id}",
        "CODE_SIGN_STYLE = Manual",
        f"LANTERN_RELEASE_IDENTITY_{APP_NAME} = {identity}",
        f"LANTERN_RELEASE_PROFILE_{APP_NAME} = {profile}",
        f"LANTERN_RELEASE_SIGNING_{APP_NAME} = YES",
        "CODE_SIGN_IDENTITY = $(LANTERN_RELEASE_IDENTITY_$(PRODUCT_NAME))",
        "PROVISIONING_PROFILE_SPECIFIER = $(LANTERN_RELEASE_PROFILE_$(PRODUCT_NAME))",
        "PROVISIONING_PROFILE = ",
        "CODE_SIGNING_REQUIRED = $(LANTERN_RELEASE_SIGNING_$(PRODUCT_NAME))",
    ]
    return "\n".join(lines) + "\n"


def write_private(path, content):
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(descriptor, "wb") as handle:
        handle.write(content)
        handle.flush()
        os.fsync(handle.fileno())


def resolved_target_settings(project, xcconfig, target):
    result = run_command([
        "xcodebuild",
        "-project", str(project),
        "-target", target,
        "-configuration", "Release",
        "-sdk", "iphoneos",
        "-xcconfig", str(xcconfig),
        "-showBuildSettings",
        "-json",
    ])
    code, stdout, stderr = result_parts(result)
    if code != 0:
        raise ValueError(f"Xcode could not resolve the signing settings of {target}.")
    try:
        entries = json.loads(stdout)
    except json.JSONDecodeError:
        raise ValueError(f"Xcode could not resolve the signing settings of {target}.") from None
    matches = [entry for entry in entries if isinstance(entry, dict) and entry.get("target") == target] if isinstance(entries, list) else []
    if len(matches) != 1 or not isinstance(matches[0].get("buildSettings"), dict):
        raise ValueError(f"Xcode could not resolve the signing settings of {target}.")
    return matches[0]["buildSettings"]


def require_scoped_signing(project, xcconfig, team_id, identity, profile):
    app = resolved_target_settings(project, xcconfig, APP_TARGET)
    expected = {
        "PRODUCT_BUNDLE_IDENTIFIER": BUNDLE_ID,
        "DEVELOPMENT_TEAM": team_id,
        "CODE_SIGN_STYLE": "Manual",
        "CODE_SIGN_IDENTITY": identity,
        "PROVISIONING_PROFILE_SPECIFIER": profile,
        "CODE_SIGNING_REQUIRED": "YES",
    }
    for key, value in expected.items():
        if app.get(key) != value:
            raise ValueError(f"The app target did not resolve the release {key} setting.")
    if app.get("PROVISIONING_PROFILE", "") != "":
        raise ValueError("The app target resolved an unexpected provisioning profile.")
    core = resolved_target_settings(project, xcconfig, CORE_TARGET)
    for key in ("CODE_SIGN_IDENTITY", "PROVISIONING_PROFILE_SPECIFIER", "PROVISIONING_PROFILE"):
        if core.get(key, "") != "":
            raise ValueError(f"The LanternCore target resolved the app-only {key} setting.")
    if (core.get("CODE_SIGN_STYLE") != "Manual" or core.get("CODE_SIGNING_REQUIRED", "") not in ("", "NO") or
            core.get("PRODUCT_BUNDLE_IDENTIFIER") == BUNDLE_ID):
        raise ValueError("The LanternCore target did not resolve its own signing settings.")


def build_release(source, work, kind, version, build, home_server, signing=None):
    apple = source / "clients/apple"
    project = apple / "Lantern.xcodeproj"
    derived = work / "derived"
    xcode_version = "unknown"
    help_text = ""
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
        if command[-1] == "-help":
            help_text = stdout + stderr
            if "-exportArchive" not in help_text or "-exportOptionsPlist" not in help_text:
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
        if not xcode_supports_export_method(help_text, method):
            raise ValueError("This Xcode does not support the selected export method.")
        identity = signing_identity(signing)
        profile = signing["provisioningProfiles"][BUNDLE_ID]
        archive_path = work / "Lantern.xcarchive"
        export_dir = work / "export"
        export_dir.mkdir(parents=True, exist_ok=True)
        xcconfig_path = work / "LanternReleaseSigning.xcconfig"
        write_private(xcconfig_path, signing_xcconfig(team_id, identity, profile).encode("ascii"))
        require_scoped_signing(project, xcconfig_path, team_id, identity, profile)
        command = common + [
            "-archivePath", str(archive_path),
            "-xcconfig", str(xcconfig_path),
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
            "signingCertificate": identity,
            "provisioningProfiles": {BUNDLE_ID: profile},
            "destination": "export",
            "manageAppVersionAndBuildNumber": False,
            "thinning": "<none>",
            "compileBitcode": False,
            "uploadSymbols": False,
        }
        options_path = work / "ExportOptions.plist"
        write_private(options_path, plistlib.dumps(export_options))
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
    state_root = resolve_state_dir(state_dir)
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
        with stage_ipa_snapshot(ipa_path) as snapshot:
            verification = verify_ipa_snapshot(
                snapshot, kind, version, build, home_server, signing=signing, now=now,
                codesign_runner=codesign_runner, security_runner=security_runner,
                enterprise_flag=enterprise_flag)
            os.umask(0o077)
            staging = Path(tempfile.mkdtemp(prefix=".lantern-apple-archive-stage-", dir=output.parent))
            try:
                copy_ipa_verified(snapshot["path"], staging / "lantern.ipa", verification["sha256"], verification["sizeBytes"])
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
