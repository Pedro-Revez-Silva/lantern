"""Task-owned Android emulator lab for Lantern's native client acceptance.

Isolation rules (docs/android.md):
- a private adb server on a free loopback port (`-L tcp:<port>`), never the
  user's default adb server; no global `adb kill-server`;
- an explicit `127.0.0.1:<console+1>` serial; USB discovery restricted to a
  nonexistent marker; mDNS auto-connect disabled;
- AVD, emulator and Java preference state under one owned scratch directory;
- only processes this module started are stopped, by process group.

No physical device, Play Store, account or real service is used.
"""
from __future__ import annotations

import fcntl
import json
import os
import re
import shutil
import signal
import socket
import subprocess
import tempfile
import time
import uuid
import xml.etree.ElementTree as ET
from pathlib import Path

SDK = Path(os.environ.get('ANDROID_HOME') or os.environ.get('ANDROID_SDK_ROOT') or Path.home() / '.cache/lantern/android-sdk')
SCRATCH = Path(os.environ.get('LANTERN_ANDROID_LAB_DIR') or Path.home() / '.cache/lantern/android-lab')
PORT_LOCK = Path.home() / '.cache/lantern/emulator-ports.lock'
ADB = SDK / 'platform-tools/adb'
AVDMANAGER = SDK / 'cmdline-tools/22.0/bin/avdmanager'
EMULATOR = SDK / 'emulator/emulator'
IMAGES = {
    'phone': ('system-images;android-36;default;x86_64', 'pixel_2', 'swiftshader'),
    'tv': ('system-images;android-36;android-tv;x86_64', 'tv_1080p', 'swangle'),
}
SECRET_LINE = re.compile(r'token|authorization|secret|password|LanternDevice|LanternPair', re.I)


def free_port() -> int:
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


def listening(port: int) -> bool:
    with socket.socket() as s:
        s.settimeout(0.2)
        return s.connect_ex(('127.0.0.1', port)) == 0


def redact(text: str) -> str:
    return '\n'.join('[redacted line]' if SECRET_LINE.search(line) else line for line in text.splitlines())


class Lab:
    def __init__(self, root: Path | None = None):
        base = Path(root or SCRATCH)
        base.mkdir(parents=True, exist_ok=True)
        self.work = Path(tempfile.mkdtemp(prefix='lantern-android-lab-', dir=base))
        os.chmod(self.work, 0o700)
        self.processes: list[subprocess.Popen] = []
        self.ports: list[int] = []
        env = {k: v for k, v in os.environ.items() if not k.startswith('LANTERN_') and k not in
               ['ADB_VENDOR_KEYS', 'ANDROID_VENDOR_KEYS', 'ANDROID_SERIAL', 'ADB_TRACE', 'ADB_SERVER_SOCKET', 'ANDROID_SDK_HOME']}
        env.update(
            ANDROID_HOME=str(SDK), ANDROID_SDK_ROOT=str(SDK), ANDROID_USER_HOME=str(self.work / 'user'),
            ANDROID_EMULATOR_HOME=str(self.work / 'emulator-home'), ANDROID_AVD_HOME=str(self.work / 'avds'),
            JAVA_TOOL_OPTIONS=f"-Djava.util.prefs.userRoot={self.work / 'java-prefs'} -Djava.util.prefs.systemRoot={self.work / 'java-system-prefs'} -Djava.io.tmpdir={self.work / 'tmp'}",
            ADB_MDNS_AUTO_CONNECT='0', ADB_MDNS_OPENSCREEN='0', ADB_LIBUSB='0', TMPDIR=str(self.work / 'tmp'),
        )
        for name in ['user', 'emulator-home', 'avds', 'java-prefs', 'java-system-prefs', 'tmp']:
            (self.work / name).mkdir()
        self.env = env
        self.server_port = 0
        self.serial = ''
        self.kind = ''

    # -------------------------------------------------------------- processes
    def command(self, args, timeout=60, check=True, input=None) -> str:
        p = subprocess.run([str(a) for a in args], cwd=self.work, env=self.env, input=input, text=True,
                           stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=timeout)
        if check and p.returncode:
            raise RuntimeError(f'command failed ({p.returncode}): {[str(a) for a in args[:4]]} {redact(p.stdout[-1500:])}')
        return p.stdout.strip()

    def start_adb(self):
        self.server_port = free_port()
        self.ports.append(self.server_port)
        self.env['ADB_SERVER_SOCKET'] = f'tcp:127.0.0.1:{self.server_port}'
        self.env['ANDROID_ADB_SERVER_PORT'] = str(self.server_port)
        log = (self.work / 'adb-server.raw').open('w')
        server = subprocess.Popen([str(ADB), '-L', f'tcp:{self.server_port}', '--one-device', 'lantern-virtual-only', 'server', 'nodaemon'],
                                  cwd=self.work, env=self.env, stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
        self.processes.append(server)
        deadline = time.monotonic() + 15
        while not listening(self.server_port):
            if server.poll() is not None or time.monotonic() > deadline:
                raise RuntimeError('private adb server did not start')
            time.sleep(0.2)

    def boot(self, kind: str, timeout=300):
        package, profile, renderer = IMAGES[kind]
        self.kind = kind
        name = f'lantern-{kind}-{uuid.uuid4().hex[:8]}'
        self.command([AVDMANAGER, 'create', 'avd', '--name', name, '--package', package, '--device', profile,
                      '--path', self.work / f'{kind}.avd'], timeout=120, input='no\n')
        PORT_LOCK.parent.mkdir(parents=True, exist_ok=True)
        with PORT_LOCK.open('w') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            for console in range(24000, 26000, 2):
                held = []
                try:
                    for port in [console, console + 1]:
                        s = socket.socket()
                        s.bind(('127.0.0.1', port))
                        held.append(s)
                    break
                except OSError:
                    continue
                finally:
                    for s in held:
                        s.close()
            else:
                raise RuntimeError('no free emulator port pair')
            self.ports += [console, console + 1]
            self.serial = f'127.0.0.1:{console + 1}'
            out = (self.work / f'{kind}.raw').open('w')
            emulator = subprocess.Popen([
                str(EMULATOR), '-avd', name, '-ports', f'{console},{console + 1}', '-no-window', '-no-audio', '-no-boot-anim',
                '-no-snapshot', '-no-metrics', '-gpu', renderer, '-feature', '-Vulkan', '-memory', '3072', '-cores', '3',
                '-no-direct-adb', '-adb-path', str(ADB), '-skip-adb-auth'],
                cwd=self.work, env=self.env, stdout=out, stderr=subprocess.STDOUT, start_new_session=True)
            self.processes.append(emulator)
            claimed = time.monotonic() + 60
            while emulator.poll() is None and not listening(console) and time.monotonic() < claimed:
                time.sleep(0.2)
        at = time.monotonic()
        while time.monotonic() - at < timeout:
            if emulator.poll() is not None:
                raise RuntimeError(f'{kind} emulator exited before boot')
            if listening(console + 1):
                try:
                    self.adb_host('connect', self.serial, timeout=10)
                    if self.shell('getprop', 'sys.boot_completed', timeout=10) == '1':
                        self.shell('settings', 'put', 'secure', 'immersive_mode_confirmations', 'confirmed', timeout=30)
                        self.boot_seconds = round(time.monotonic() - at, 2)
                        return
                except (RuntimeError, subprocess.TimeoutExpired):
                    pass
            time.sleep(2)
        raise RuntimeError(f'{kind} emulator did not boot')

    def adb_host(self, *args, timeout=60):
        return self.command([ADB, '-P', self.server_port, *args], timeout=timeout)

    def adb(self, *args, timeout=60, check=True):
        return self.command([ADB, '-P', self.server_port, '-s', self.serial, *args], timeout=timeout, check=check)

    def shell(self, *args, timeout=60, check=True):
        return self.adb('shell', *args, timeout=timeout, check=check)

    def facts(self) -> dict:
        features = self.shell('cmd', 'package', 'list', 'features').splitlines()
        return {
            'kind': self.kind,
            'api': int(self.shell('getprop', 'ro.build.version.sdk')),
            'release': self.shell('getprop', 'ro.build.version.release'),
            'fingerprint': self.shell('getprop', 'ro.build.fingerprint'),
            'leanback': 'feature:android.software.leanback' in features,
            'touchscreen': 'feature:android.hardware.touchscreen' in features,
            'physicalDevice': False,
            'emulator': self.shell('getprop', 'ro.kernel.qemu', check=False) == '1' or 'emu' in self.shell('getprop', 'ro.hardware'),
            'bootSeconds': getattr(self, 'boot_seconds', None),
        }

    # ------------------------------------------------------------------- UI
    def dump(self) -> ET.Element:
        for _ in range(4):
            self.shell('uiautomator', 'dump', '--compressed', '/data/local/tmp/lantern-ui.xml', check=False, timeout=60)
            raw = self.shell('cat', '/data/local/tmp/lantern-ui.xml', check=False)
            if raw.startswith('<?xml'):
                return ET.fromstring(raw)
            time.sleep(1)
        raise RuntimeError('uiautomator dump failed')

    @staticmethod
    def nodes(root: ET.Element):
        return root.iter('node')

    def texts(self) -> list[str]:
        return [n.get('text', '') for n in self.nodes(self.dump()) if n.get('text')]

    @staticmethod
    def attribute(desc=False, rid=False) -> str:
        return 'resource-id' if rid else 'content-desc' if desc else 'text'

    def find(self, pattern: str, root: ET.Element | None = None, desc=False, rid=False):
        rx = re.compile(pattern)
        name = self.attribute(desc, rid)
        for n in self.nodes(root if root is not None else self.dump()):
            value = n.get(name, '')
            if value and rx.search(value):
                return n
        return None

    def find_id(self, resource_id: str, root: ET.Element | None = None):
        return self.find(rf'(^|:id/){re.escape(resource_id)}$', root, rid=True)

    def wait(self, pattern: str, timeout=60, desc=False, rid=False):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            n = self.find(pattern, desc=desc, rid=rid)
            if n is not None:
                return n
            time.sleep(1)
        raise RuntimeError(f'timed out waiting for {pattern!r}; screen: {self.texts()[:25]}')

    def wait_id(self, resource_id: str, timeout=60):
        return self.wait(rf'(^|:id/){re.escape(resource_id)}$', timeout, rid=True)

    @staticmethod
    def center(n: ET.Element):
        x1, y1, x2, y2 = map(int, re.findall(r'\d+', n.get('bounds')))
        return (x1 + x2) // 2, (y1 + y2) // 2

    def tap(self, pattern: str, timeout=60, desc=False, rid=False):
        n = self.wait(pattern, timeout, desc=desc, rid=rid)
        x, y = self.center(n)
        self.shell('input', 'tap', str(x), str(y))
        return n

    def tap_id(self, resource_id: str, timeout=60):
        return self.tap(rf'(^|:id/){re.escape(resource_id)}$', timeout, rid=True)

    def focused_id(self) -> str | None:
        for n in self.nodes(self.dump()):
            if n.get('focused') == 'true':
                return n.get('resource-id') or ''
        return None

    def key(self, *names: str):
        for name in names:
            self.shell('input', 'keyevent', name)
            time.sleep(0.35)

    def type_text(self, value: str):
        # `input text` needs spaces escaped; values here are addresses/PINs only.
        self.shell('input', 'text', value.replace(' ', '%s'))

    def focused_text(self) -> str | None:
        for n in self.nodes(self.dump()):
            if n.get('focused') == 'true':
                text = n.get('text') or n.get('content-desc') or ''
                if not text:
                    child = next((c.get('text') for c in n.iter('node') if c.get('text')), '')
                    text = child
                return text
        return None

    def screenshot(self, target: Path):
        data = subprocess.run([str(ADB), '-P', str(self.server_port), '-s', self.serial, 'exec-out', 'screencap', '-p'],
                              env=self.env, stdout=subprocess.PIPE, timeout=60).stdout
        target.write_bytes(data)

    # -------------------------------------------------------------- cleanup
    def stop_process(self, proc: subprocess.Popen):
        if proc.poll() is None:
            try:
                os.killpg(proc.pid, signal.SIGTERM)
                proc.wait(timeout=20)
            except subprocess.TimeoutExpired:
                os.killpg(proc.pid, signal.SIGKILL)
                proc.wait(timeout=10)
            except ProcessLookupError:
                pass

    def close(self, keep_logs: Path | None = None) -> dict:
        for proc in reversed(self.processes):
            self.stop_process(proc)
        if keep_logs:
            for raw in self.work.glob('*.raw'):
                (keep_logs / (raw.stem + '.log')).write_text(redact(raw.read_text(errors='replace')) + '\n')
        result = {
            'ownedProcessesStopped': all(p.poll() is not None for p in self.processes),
            'ownedPortsClosed': all(not listening(p) for p in self.ports),
        }
        shutil.rmtree(self.work, ignore_errors=True)
        result['ownedScratchAbsent'] = not self.work.exists()
        result['globalAdbServerTouched'] = False
        return result


if __name__ == '__main__':
    # Interactive iteration: boot one owned emulator and keep it until SIGTERM.
    import sys
    kind = sys.argv[1] if len(sys.argv) > 1 else 'phone'
    state = Path(sys.argv[2]) if len(sys.argv) > 2 else SCRATCH / 'lab-state.json'
    lab = Lab()
    stopping = False

    def finish(*_):
        global stopping
        stopping = True

    signal.signal(signal.SIGTERM, finish)
    signal.signal(signal.SIGINT, finish)
    try:
        lab.start_adb()
        lab.boot(kind)
        state.write_text(json.dumps({'port': lab.server_port, 'serial': lab.serial, 'work': str(lab.work), 'env': {
            k: lab.env[k] for k in ['ANDROID_USER_HOME', 'ANDROID_EMULATOR_HOME', 'ANDROID_AVD_HOME', 'ADB_SERVER_SOCKET', 'ANDROID_ADB_SERVER_PORT', 'TMPDIR', 'JAVA_TOOL_OPTIONS']},
            'facts': lab.facts()}))
        print('ready', flush=True)
        while not stopping:
            time.sleep(1)
    finally:
        print(json.dumps(lab.close()), flush=True)
        state.unlink(missing_ok=True)
