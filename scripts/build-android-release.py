#!/usr/bin/env python3
import argparse
from datetime import datetime, timezone
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tarfile
import tempfile
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]
PACKAGE = "local.lantern.client"


def home_server_origin(value):
    value = value.strip()
    message = "Provide an HTTPS origin without credentials, a path, query or fragment."
    try:
        url = urlsplit(value)
        port = url.port
    except ValueError:
        raise argparse.ArgumentTypeError(message) from None
    if (url.scheme != "https" or not url.hostname or "@" in url.netloc or
            url.path not in ("", "/") or "?" in value or "#" in value or
            port == 0 or any(character.isspace() or ord(character) < 0x20 for character in value)):
        raise argparse.ArgumentTypeError(message)
    return value


def reserve_code(directory):
    sequence = directory / "version-code"
    previous = int(sequence.read_text().strip())
    if not 1 <= previous < 2_100_000_000:
        raise ValueError("The Android version-code file is outside the supported range.")
    code = previous + 1
    with tempfile.NamedTemporaryFile(mode="w", prefix=".version-", dir=directory, delete=False) as counter:
        pending = Path(counter.name)
        try:
            counter.write(f"{code}\n")
            counter.flush()
            os.fsync(counter.fileno())
            pending.replace(sequence)
            descriptor = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(descriptor)
            finally:
                os.close(descriptor)
        finally:
            pending.unlink(missing_ok=True)
    return code


def archive_source(revision, destination):
    with subprocess.Popen(["git", "archive", revision], cwd=ROOT, stdout=subprocess.PIPE) as git:
        with tarfile.open(fileobj=git.stdout, mode="r|") as archive:
            archive.extractall(destination, filter="data")
        if git.wait():
            raise ValueError("Git could not archive the release commit.")


def manifest(apk, tools, code, name, signer):
    signature = subprocess.check_output(
        [tools / "apksigner", "verify", "--verbose", "--print-certs", apk], text=True
    )
    fingerprints = re.findall(r"^Signer #[0-9]+ certificate SHA-256 digest: ([a-f0-9]{64})$", signature, re.M)
    if fingerprints != [signer] or not re.search(r"^Verified using v[23] scheme .*: true$", signature, re.M):
        raise ValueError("The APK does not have Lantern's registered release signature.")

    badging = subprocess.check_output([tools / "aapt2", "dump", "badging", apk], text=True)
    expected = f"package: name='{PACKAGE}' versionCode='{code}' versionName='{name}'"
    min_sdk = re.search(r"^minSdkVersion:'([0-9]+)'$", badging, re.M)
    size = apk.stat().st_size
    if not badging.startswith(expected + " ") or not min_sdk or int(min_sdk[1]) < 26 or not 1 <= size <= 256 * 1024 * 1024:
        raise ValueError("The APK metadata does not match this Lantern release.")
    with apk.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    return dict(schemaVersion=1, packageName=PACKAGE, versionCode=code, versionName=name,
                sizeBytes=size, sha256=digest, minSdk=int(min_sdk[1]))


def main():
    parser = argparse.ArgumentParser(description="Build a signed Lantern APK and its standalone image from HEAD.")
    parser.add_argument("output", type=Path, help="new directory for the signed APK and release description")
    parser.add_argument("--apk-only", action="store_true", help="build the signed bundle without a container image")
    parser.add_argument("--gradle-offline", action="store_true", help="use only cached Gradle and Android dependencies")
    parser.add_argument("--home-server", type=home_server_origin, help="HTTPS origin to open on first launch")
    parser.add_argument("--vaapi-packages", metavar="PACKAGES", default=os.environ.get("LANTERN_VAAPI_PACKAGES", ""),
                        help="space-separated VAAPI driver packages to install in the image")
    parser.add_argument("--vaapi-nonfree", action="store_true", default=os.environ.get("LANTERN_VAAPI_NONFREE") == "true",
                        help="enable Debian's non-free component for the VAAPI driver packages")
    args = parser.parse_args()
    home_server = args.home_server or ""
    output = args.output.resolve()
    signing = Path(os.environ["LANTERN_ANDROID_SIGNING_FILE"]).resolve(strict=True)
    tools = Path(os.environ["ANDROID_HOME"]).resolve() / "build-tools/36.0.0"
    if signing.is_relative_to(ROOT) or output.is_relative_to(ROOT):
        raise ValueError("Put the signing file and release output outside the checkout.")
    signer = (signing.parent / "signer-sha256").read_text().strip()
    if not re.fullmatch(r"[a-f0-9]{64}", signer):
        raise ValueError("The Android release signer fingerprint is missing or invalid.")
    if not all((tools / tool).is_file() for tool in ("apksigner", "aapt2")):
        raise ValueError("Install the pinned Android SDK build tools 36.0.0.")
    revision = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()
    scratch = Path(os.environ.get("TMPDIR") or (Path.home() / ".cache/lantern-android-build"))
    scratch.mkdir(parents=True, exist_ok=True)
    output.parent.mkdir(parents=True, exist_ok=True)
    os.umask(0o077)

    with (signing.parent / "version.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if output.exists():
            raise ValueError("Choose a new release output directory.")
        code = reserve_code(signing.parent)
        today = datetime.now(timezone.utc)
        name = f"{today.year}.{today.month}.{code}"
        print(f"Building Lantern {name} (code {code}) from {revision}.", flush=True)

        with tempfile.TemporaryDirectory(prefix="lantern-release-", dir=scratch) as staged, \
                tempfile.TemporaryDirectory(prefix=".lantern-bundle-", dir=output.parent) as artifacts:
            source = Path(staged) / "source"
            source.mkdir()
            archive_source(revision, source)
            android = source / "clients/android"
            command = [android / "gradlew", "--no-daemon", "--no-configuration-cache",
                       f"-PlanternTmpDir={staged}", f"-PlanternVersionCode={code}", f"-PlanternVersionName={name}",
                       f"-PlanternHomeServer={home_server}"]
            if args.gradle_offline:
                command.append("--offline")
            command.append(":app:assembleRelease")
            try:
                subprocess.run(command, cwd=android, env=dict(os.environ, LANTERN_ANDROID_SIGNING_FILE=str(signing)), check=True)
            except subprocess.CalledProcessError:
                raise ValueError("Gradle could not build the signed Lantern APK.") from None

            bundle = Path(artifacts) / "release"
            bundle.mkdir()
            apk = bundle / "lantern.apk"
            shutil.copyfile(android / "app/build/outputs/apk/release/app-release.apk", apk)
            description = manifest(apk, tools, code, name, signer)
            if home_server:
                description["homeServer"] = home_server
            (bundle / "release.json").write_text(json.dumps(description, indent=2) + "\n")

            if not args.apk_only:
                tag = "lantern:standalone-tryout-" + revision[:8]
                subprocess.run([
                    "docker", "buildx", "build", "--load", "--target", "standalone-android",
                    "--build-context", f"lantern-android-release={bundle}",
                    "--build-arg", f"LANTERN_RELEASE_REVISION={revision}",
                    "--build-arg", f"LANTERN_VAAPI_PACKAGES={args.vaapi_packages}",
                    "--build-arg", f"LANTERN_VAAPI_NONFREE={str(args.vaapi_nonfree).lower()}",
                    "--tag", tag, source,
                ], check=True)
                print(f"Image {tag}")

            bundle.rename(output)
        print(f"APK {output / 'lantern.apk'}")
        print(f"SHA-256 {description['sha256']}")


if __name__ == "__main__":
    try:
        main()
    except KeyError as error:
        raise SystemExit(f"Set {error.args[0]} before building a release.") from None
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        raise SystemExit(str(error)) from None
