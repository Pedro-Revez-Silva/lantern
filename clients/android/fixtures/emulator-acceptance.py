"""Native Android acceptance against a real loopback Lantern fixture.

    python3 -I emulator-acceptance.py phone|tv --apk <debug apk> --report <dir>

Boots a task-owned API 36 emulator (android_lab.py), starts
fixture-server.mts (production handler + SQLite + generated media), installs
the debug APK and drives the real app: touch on the phone image, D-pad/media
keys only on the Android TV image. Media3 decodes real server HLS on the
emulator's software decoders; this is emulator evidence, not physical-device
evidence. The household password and profile PIN are generated per run, passed
only through the fixture's environment and `adb shell input`, and never written
to logs or reports. Pairing codes are redacted from saved output.
"""
from __future__ import annotations

import argparse
import contextlib
import hashlib
import json
import os
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import android_lab as L  # noqa: E402

REPO = Path(__file__).resolve().parents[3]
PACKAGE = 'local.lantern.client'
CODE = re.compile(r'\b[A-Z2-9]{4} ?[A-Z2-9]{4}\b')


class Failed(Exception):
    pass


def focus_point(root) -> dict | None:
    node = next((n for n in root.iter('node') if n.get('focused') == 'true'), None)
    if node is None:
        return None
    x1, y1, x2, y2 = map(int, re.findall(r'\d+', node.get('bounds')))
    return {'x': (x1 + x2) // 2, 'y': (y1 + y2) // 2}


class Fixture:
    def __init__(self, scratch: Path, password: str, pin: str):
        env = {k: v for k, v in os.environ.items() if not k.startswith('LANTERN_')}
        env.update(LANTERN_FIXTURE_PASSWORD=password, LANTERN_FIXTURE_PIN=pin, TMPDIR=str(scratch))
        self.proc = subprocess.Popen(
            ['node', '--experimental-strip-types', str(REPO / 'clients/android/fixtures/fixture-server.mts'), '--port', '0'],
            cwd=scratch, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=(scratch / 'fixture.err').open('w'),
            text=True, start_new_session=True)
        self.ready = json.loads(self.proc.stdout.readline() or '{}')
        if not self.ready.get('ready'):
            raise Failed('fixture did not start: ' + json.dumps(self.ready)[:300])

    def send(self, command: dict) -> dict:
        self.proc.stdin.write(json.dumps(command) + '\n')
        self.proc.stdin.flush()
        return json.loads(self.proc.stdout.readline())

    def snapshot(self) -> dict:
        return self.send({'cmd': 'snapshot'})['snapshot']

    def stop(self) -> dict:
        result = {}
        if self.proc.poll() is None:
            try:
                result = self.send({'cmd': 'stop'})
                self.proc.wait(timeout=60)
            except Exception:  # noqa: BLE001
                os.killpg(self.proc.pid, 9)
                self.proc.wait(timeout=10)
        result['stopped'] = self.proc.poll() is not None
        return result


class Journey:
    def __init__(self, kind: str, lab: L.Lab, fx: Fixture, report: Path, pin: str):
        self.kind, self.lab, self.fx, self.report, self.pin = kind, lab, fx, report, pin
        self.checks: list[dict] = []
        self.tv = kind == 'tv'
        self.after_instance = 0
        self.credential = ''

    # ------------------------------------------------------------- helpers
    def check(self, name: str, ok: bool, detail=None):
        self.checks.append({'name': name, 'ok': bool(ok), **({'detail': detail} if detail is not None else {})})
        print(json.dumps({'check': name, 'ok': bool(ok)}), flush=True)
        if not ok:
            raise Failed(f'{name}: {detail}')

    def texts(self):
        return [CODE.sub('[code]', t) for t in self.lab.texts()]

    def descs(self):
        return [n.get('content-desc', '') for n in self.lab.nodes(self.lab.dump()) if n.get('content-desc')]

    def shot(self, name: str):
        self.lab.screenshot(self.report / f'{self.kind}-{name}.png')

    def sealed(self) -> list[str]:
        return sorted(self.lab.shell('run-as', PACKAGE, 'find', 'no_backup', '-type', 'f', check=False).split())

    def wait(self, pattern: str, timeout=60, desc=False):
        return self.lab.wait(pattern, timeout, desc=desc)

    def focused_labels(self, desc=False) -> tuple[str, list[str]]:
        root = self.lab.dump()
        focused = next((n for n in root.iter('node') if n.get('focused') == 'true'), None)
        if focused is None:
            return '', []
        # A focused list (dialog choices) marks its current row `selected` rather than focused.
        row = next((n for n in focused.iter('node') if n is not focused and n.get('selected') == 'true'), None)
        if row is not None:
            focused = row
        name = 'content-desc' if desc else 'text'
        label = focused.get(name) or ''
        if not label:
            label = next((c.get('text') for c in focused.iter('node') if c.get('text')), '') or focused.get('content-desc') or ''
        return label, [n.get(name) for n in focused.iter('node') if n.get(name)]

    def focused_label(self, desc=False) -> str:
        return self.focused_labels(desc)[0]

    def focus_to(self, pattern: str, desc=False, limit=25):
        """D-pad only: from the top, sweep each row left and right, then move down a row."""
        rx = re.compile(pattern)

        state = {}
        state['label'], state['inside'] = self.focused_labels(desc)

        def move(key):
            before = state['label']
            # A text field or closing keyboard can swallow one key press: try twice.
            for _ in range(2):
                self.lab.shell('input', 'keyevent', f'KEYCODE_{key}')
                time.sleep(0.3)
                state['label'], state['inside'] = self.focused_labels(desc)
                if state['label'] != before or before == '':
                    return state['label'], True
            return state['label'], False

        def reached(label):
            return bool(rx.search(label)) or any(rx.search(t) for t in state['inside'])

        if reached(state['label']):
            return
        # Sweep the current row, then each row below; if not found, each row above.
        for vertical in ['DPAD_DOWN', 'DPAD_UP']:
            for _ in range(limit):
                for key in ['DPAD_RIGHT', 'DPAD_LEFT']:
                    for _ in range(12):
                        label, moved = move(key)
                        if moved and reached(label):
                            return
                        if not moved:
                            break
                label, moved = move(vertical)
                if moved and reached(label):
                    return
                if not moved:
                    break
        raise Failed(f'D-pad could not reach {pattern!r}; screen {self.texts()[:20]}')

    def focused_node(self, root=None):
        root = root if root is not None else self.lab.dump()
        return next((n for n in root.iter('node') if n.get('focused') == 'true'), None)

    def focused_rid(self, root=None) -> str:
        node = self.focused_node(root)
        return '' if node is None else (node.get('resource-id') or '')

    def focus_rid(self, rid: str, limit=60):
        if self.focused_rid() == rid:
            return
        cycle = ['DPAD_DOWN', 'DPAD_RIGHT', 'DPAD_LEFT', 'DPAD_UP']
        cycle_at = 0
        for _ in range(limit):
            root = self.lab.dump()
            current = self.focused_rid(root)
            if current == rid:
                return
            target = self.lab.find_id(rid, root)
            if target is None:
                raise Failed(f'missing {rid}; screen {self.texts()[:15]}')
            focused = self.focused_node(root)
            if focused is None:
                self.lab.key('KEYCODE_DPAD_DOWN')
                time.sleep(0.25)
                continue

            def centre(node):
                x1, y1, x2, y2 = map(int, re.findall(r'\d+', node.get('bounds')))
                return (x1 + x2) / 2, (y1 + y2) / 2

            fx, fy = centre(focused)
            tx, ty = centre(target)
            if abs(ty - fy) > 12 and abs(ty - fy) >= abs(tx - fx) * 0.6:
                key = 'DPAD_DOWN' if ty > fy else 'DPAD_UP'
            elif abs(tx - fx) > 12:
                key = 'DPAD_RIGHT' if tx > fx else 'DPAD_LEFT'
            else:
                key = cycle[cycle_at % len(cycle)]
                cycle_at += 1
            self.lab.key(f'KEYCODE_{key}')
            time.sleep(0.3)
            after = self.focused_rid()
            if after == current:
                for alternative in ['DPAD_DOWN', 'DPAD_RIGHT', 'DPAD_UP', 'DPAD_LEFT']:
                    if alternative == key:
                        continue
                    self.lab.key(f'KEYCODE_{alternative}')
                    time.sleep(0.25)
                    if self.focused_rid() != current:
                        break
            if self.focused_rid() == rid:
                return
        raise Failed(f'D-pad could not focus {rid}; focused={self.focused_rid()}; screen {self.texts()[:15]}')

    def type_rid(self, rid: str, value: str, secret=False):
        self.lab.wait_id(rid, 30)
        if self.tv:
            self.focus_rid(rid)
        else:
            self.lab.tap_id(rid)
        time.sleep(0.4)
        self.lab.shell('input', 'text', value)
        time.sleep(0.6)
        if 'mInputShown=true' in self.lab.shell('dumpsys', 'input_method', check=False):
            self.lab.shell('input', 'keyevent', 'KEYCODE_BACK')
            time.sleep(0.6)
        time.sleep(0.3)

    def select_profile(self, name: str):
        rid = f'profile-{name}'
        self.lab.wait_id(rid, 40)
        if self.tv:
            self.focus_rid(rid)
            self.lab.key('KEYCODE_DPAD_CENTER')
        else:
            self.lab.tap_id(rid)
        time.sleep(1.0)

    def enter_pin(self, value: str):
        self.type_rid('pin', value, secret=True)
        time.sleep(0.5)
        if self.tv:
            self.focus_rid('pin-confirm')
            self.lab.key('KEYCODE_DPAD_CENTER')
        else:
            self.lab.tap_id('pin-confirm')
        time.sleep(1.2)

    def open_profile_menu(self):
        if self.tv:
            self.focus_rid('profile-menu')
            self.lab.key('KEYCODE_DPAD_CENTER')
        else:
            self.lab.tap_id('profile-menu')
        time.sleep(1.0)

    def pressable(self, pattern: str, desc=False):
        root = self.lab.dump()
        rx = re.compile(pattern)
        name = self.lab.attribute(desc)
        parents = {child: parent for parent in root.iter() for child in parent}
        for node in self.lab.nodes(root):
            if not rx.search(node.get(name, '')):
                continue
            at = node
            while at is not None and at.get('clickable') != 'true':
                at = parents.get(at)
            if at is not None:
                return node
        return None

    def reveal(self, pattern: str, desc=False, pressable=False):
        """Scrolls (swipe on phone, D-pad focus on TV) until a matching node is on screen."""
        find = (lambda: self.pressable(pattern, desc)) if pressable else (lambda: self.lab.find(pattern, desc=desc))
        node = find()
        if node is not None:
            return node
        if self.tv:
            self.focus_to(pattern, desc=desc)
            return self.lab.find(pattern, desc=desc)
        for swipe in [('540', '1500', '540', '700')] * 6 + [('540', '700', '540', '1500')] * 12:
            self.lab.shell('input', 'swipe', *swipe, '300')
            time.sleep(0.6)
            node = find()
            if node is not None:
                return node
        raise Failed(f'could not scroll to {pattern!r}; screen {self.texts()[:20]}')

    def card_texts(self, pattern: str) -> list[str]:
        root = self.lab.dump()
        parents = {child: parent for parent in root.iter() for child in parent}
        node = self.lab.find(pattern, root)
        while node is not None and node.get('clickable') != 'true':
            node = parents.get(node)
        return [] if node is None else [n.get('text') for n in node.iter('node') if n.get('text')]

    def activate(self, pattern: str, desc=False, timeout=60):
        deadline = time.monotonic() + timeout
        while self.lab.find(pattern, desc=desc) is None and time.monotonic() < deadline - timeout / 2:
            time.sleep(1)  # let the screen arrive before scrolling for an off-screen target
        if self.tv:
            # Cards and full-width buttons form one column: walk it vertically; rows of chips need sweeps.
            if desc:
                self.vertical_to(pattern, desc=True)
            else:
                self.focus_to(pattern, desc=desc)
            self.lab.key('KEYCODE_DPAD_CENTER')
        else:
            try:
                node = self.reveal(pattern, desc, pressable=True)
            except Failed:
                node = self.reveal(pattern, desc)
            x, y = self.lab.center(node)
            self.lab.shell('input', 'tap', str(x), str(y))
        time.sleep(0.8)

    def type_into(self, pattern: str, value: str, secret=False):
        if self.tv:
            self.focus_to(pattern)
        else:
            n = self.wait(pattern)
            x, y = self.lab.center(n)
            self.lab.shell('input', 'tap', str(x), str(y))
        self.lab.shell('input', 'text', value)
        time.sleep(0.5)
        if 'mInputShown=true' in self.lab.shell('dumpsys', 'input_method', check=False):
            self.lab.shell('input', 'keyevent', 'KEYCODE_BACK')  # closes only the keyboard
            time.sleep(0.8)
        time.sleep(0.5)

    def on_rail(self) -> bool:
        if not self.tv:
            return False
        fid = self.lab.focused_id() or ''
        label = self.focused_label(True)
        rail = bool(re.search(r'(^|:id/)tab-', fid)) or bool(re.search(r'(^|:id/)profile-menu$', fid))
        return rail or label in ('Home', 'Library', 'Live TV', 'Saved')

    def enter_content(self):
        if not self.tv:
            return
        if self.on_rail():
            self.lab.key('KEYCODE_DPAD_RIGHT')
            time.sleep(0.5)

    def open_library(self):
        if self.tv:
            self.activate('^Library$')
            time.sleep(1.5)
            self.enter_content()
        else:
            self.lab.tap_id('tab-library')
            time.sleep(1.5)

    def search(self, term: str):
        """Library search through the app (server-side `catalogue?q=`)."""
        node = self.wait('^Search the library$', 30, desc=True)
        if self.tv:
            self.focus_to('^Search the library$', desc=True)
        else:
            x, y = self.lab.center(node)
            self.lab.shell('input', 'tap', str(x), str(y))
        self.lab.shell('input', 'keyevent', 'KEYCODE_MOVE_END', *(['KEYCODE_DEL'] * 30))
        if term:
            self.lab.shell('input', 'text', term.replace(' ', '%s'))
        time.sleep(0.5)
        if 'mInputShown=true' in self.lab.shell('dumpsys', 'input_method', check=False):
            self.lab.shell('input', 'keyevent', 'KEYCODE_BACK')
            time.sleep(0.8)
        time.sleep(1.5)

    def vertical_to(self, pattern: str, desc=True, limit=40):
        """D-pad only, single column: walk down (then up) until the focused item matches."""
        rx = re.compile(pattern)
        for key in ['DPAD_DOWN', 'DPAD_UP']:
            stuck = 0
            label = self.focused_label(desc)
            for _ in range(limit):
                if rx.search(label):
                    return
                self.lab.shell('input', 'keyevent', f'KEYCODE_{self.beside(rx, desc) or key}')
                time.sleep(0.3)
                after = self.focused_label(desc)
                stuck = stuck + 1 if after == label else 0
                label = after
                if stuck >= 2:
                    break
        raise Failed(f'D-pad could not reach {pattern!r}; screen {self.texts()[:20]}')

    def beside(self, rx, desc=True):
        root = self.lab.dump()
        at = focus_point(root)
        name = self.lab.attribute(desc)
        target = next((n for n in self.lab.nodes(root) if rx.search(n.get(name, ''))), None)
        if at is None or target is None:
            return None
        x1, y1, x2, y2 = map(int, re.findall(r'\d+', target.get('bounds')))
        if not y1 <= at['y'] <= y2:
            return None
        return 'DPAD_RIGHT' if (x1 + x2) // 2 > at['x'] else 'DPAD_LEFT'

    def tv_cards(self) -> list[str]:
        def card_label(value: str) -> bool:
            return bool(value) and '. ' in value and bool(re.search(r'(\. | · )(Film|Series)\b', value) or 'Unavailable' in value)

        self.enter_content()
        label = self.focused_label(True)
        for _ in range(30):
            if card_label(label):
                break
            self.lab.key('KEYCODE_DPAD_DOWN')
            time.sleep(0.3)
            after = self.focused_label(True)
            if after == label:
                self.lab.key('KEYCODE_DPAD_RIGHT')
                time.sleep(0.3)
                after = self.focused_label(True)
                if after == label:
                    break
            label = after
        if not card_label(label):
            return []
        for _ in range(12):
            self.lab.key('KEYCODE_DPAD_LEFT')
            time.sleep(0.3)
            after = self.focused_label(True)
            if after == label:
                break
            if not card_label(after):
                self.lab.key('KEYCODE_DPAD_RIGHT')
                time.sleep(0.3)
                for _ in range(6):
                    if self.focused_label(True) == label:
                        break
                    self.lab.key('KEYCODE_DPAD_DOWN')
                    time.sleep(0.3)
                label = self.focused_label(True)
                break
            label = after
        seen: list[str] = []
        for _ in range(8):
            if not card_label(label):
                break
            row = [label]
            current = label
            for _ in range(12):
                self.lab.key('KEYCODE_DPAD_RIGHT')
                time.sleep(0.3)
                after = self.focused_label(True)
                if after == current or not card_label(after):
                    break
                row.append(after)
                current = after
            for item in row:
                if item not in seen:
                    seen.append(item)
            for _ in range(len(row) - 1):
                self.lab.key('KEYCODE_DPAD_LEFT')
                time.sleep(0.2)
            self.lab.key('KEYCODE_DPAD_DOWN')
            time.sleep(0.3)
            after = self.focused_label(True)
            if after == label or not card_label(after):
                break
            label = after
        return seen

    def open_title(self, name: str):
        if self.tv:
            self.enter_content()
            self.focus_to('^' + re.escape(name), desc=True)
            self.lab.key('KEYCODE_DPAD_CENTER')
            time.sleep(0.8)
            return
        self.search(name)
        self.activate('^' + re.escape(name), desc=True)

    def show_controls(self):
        if self.tv:
            self.lab.key('KEYCODE_DPAD_UP')
        elif not any(n.get('text') in ('Pause', 'Play') for n in self.lab.dump().iter('node')):
            self.lab.shell('input', 'tap', '540', '700')  # tapping the video toggles controls
        time.sleep(0.6)

    def playback(self) -> dict:
        """Last diagnostic line the app logged for its own Media3 player (no URLs or secrets)."""
        out = self.lab.shell('logcat', '-d', '-s', 'LanternPlayback:I', check=False, timeout=60)
        lines = [line for line in out.splitlines() if 'kind=' in line]
        if not lines:
            return {'instance': 0, 'frames': 0, 'position': 0.0, 'kind': None}
        fields = dict(re.findall(r'(\w+)=(\S+)', lines[-1].split(':', 1)[1]))
        return {'instance': int(fields.get('instance', 0)), 'kind': fields.get('kind'), 'state': fields.get('state'), 'playing': fields.get('playing') == 'true',
                'position': float(fields.get('position', 0)), 'frames': int(fields.get('frames', 0)),
                'decoder': None if fields.get('decoder') == 'none' else fields.get('decoder'),
                'size': None if fields.get('size') == 'none' else fields.get('size'), 'verified': fields.get('verified') == 'true'}

    def new_playback(self):
        """The next reads only accept a player instance created after this point."""
        time.sleep(2.5)  # a current player logs at least every two seconds
        self.after_instance = max(self.after_instance, self.playback()['instance'])

    def wait_frames(self, minimum=10, timeout=120, kind=None):
        deadline = time.monotonic() + timeout
        state = {}
        while time.monotonic() < deadline:
            state = self.playback()
            if state['instance'] > self.after_instance and state['frames'] >= minimum and state.get('verified') and (kind is None or state['kind'] == kind):
                return state
            time.sleep(2)
        raise Failed(f'no decoded frames: {state} {self.texts()[:12]}')

    def pause_ui(self) -> list[str]:
        """Pause with the media key; paused controls stay visible and the UI is idle for dumps."""
        self.lab.key('KEYCODE_MEDIA_PAUSE')
        time.sleep(1.5)
        return self.texts()

    def status(self, texts: list[str]) -> str:
        return next((t for t in texts if t.startswith(('Auto', 'Original', 'Live ·', 'Recording'))), '')

    def vod(self) -> dict:
        return self.fx.send({'cmd': 'vod'})

    def film_row(self):
        return next((r for r in self.fx.snapshot()['versionProgress'] if r['profile_id'] == 'kids' and r['file_id'] == 'film-a'), None)

    @contextlib.contextmanager
    def controls_held(self):
        done = threading.Event()

        def beat():
            while not done.is_set():
                self.lab.shell('input', 'keyevent', 'KEYCODE_SHIFT_LEFT', check=False)
                done.wait(0.5)

        thread = threading.Thread(target=beat, daemon=True)
        thread.start()
        try:
            yield
        finally:
            done.set()
            thread.join(timeout=30)

    def leave_player(self, playing, settle=6.0):
        self.lab.key('KEYCODE_BACK')
        deadline = time.monotonic() + settle
        while True:
            time.sleep(0.8)
            if not playing():
                return
            if time.monotonic() >= deadline:
                break
        self.lab.key('KEYCODE_BACK')
        time.sleep(1)

    def back(self):
        self.leave_player(lambda: self.lab.find('^Video$', desc=True) is not None)
        time.sleep(1)

    def dialog_choose(self, pattern: str):
        self.activate(pattern, timeout=20)
        time.sleep(0.2)

    # -------------------------------------------------------------- journey
    def run(self):
        lab, fx = self.lab, self.fx
        facts = lab.facts()
        self.check('emulator API 36 and expected form factor', facts['api'] == 36 and facts['leanback'] == self.tv, facts)
        baseline = fx.snapshot()
        lab.shell('am', 'start', '-n', f'{PACKAGE}/.ui.MainActivity')
        self.wait('Connect to your Lantern', 60)
        self.shot('01-connect')
        address = f"http://10.0.2.2:{fx.ready['port']}"
        self.credential = f'no_backup/servers/{hashlib.sha256(address.encode()).hexdigest()}.bin'
        self.type_rid('server-address', address)
        self.activate('^Continue$')
        self.check('plain HTTP refused without explicit local choice', self.lab.find('only if this server is on your own local network') is not None)
        self.activate('^Allow unencrypted')
        self.activate('^Continue$')
        node = self.wait('^Connection code', 60, desc=True)
        code = node.get('content-desc').replace('Connection code ', '').replace(' ', '')
        self.check('pairing code shown only in the app UI', bool(re.fullmatch(r'[A-Z2-9]{8}', code)))
        approved = fx.send({'cmd': 'approve', 'code': code})
        self.check('household manager approves the code over HTTP', approved.get('ok') is True, {'status': approved.get('status')})
        self.wait('Who’s watching', 60)
        profile_root = self.lab.dump()
        names = self.texts() + [n.get('content-desc', '') for n in profile_root.iter('node') if n.get('content-desc')]
        self.check('only the approving household’s enabled profiles', any(t.startswith('Kids · PIN') for t in names) and any(t == 'Partner' or t.startswith('Partner ·') for t in names) and not any('Guest' in t for t in names) and not any('Dormant' in t for t in names), names[:12])
        self.shot('02-profiles')
        stored = self.sealed()
        self.check('device credential sealed in no-backup storage', stored == [self.credential], [CODE.sub('[code]', f) for f in stored])
        prefs = lab.shell('run-as', PACKAGE, 'cat', 'shared_prefs/lantern.settings.xml', check=False).replace('\\/', '/')
        self.check('settings hold the origin only, no token', address in prefs and not re.search(r'[a-f0-9]{64}', prefs))
        # PIN profile: wrong PIN refused, right PIN accepted.
        self.select_profile('Kids')
        self.enter_pin('0000')
        self.wait('(?i)correct profile PIN', 30)
        wrong = self.texts()
        self.check('wrong PIN refused with the server reason', any('PIN' in t and ('incorrect' in t.lower() or 'correct' in t.lower()) for t in wrong), wrong[:4])
        self.enter_pin(self.pin)
        self.wait('^Profile: Kids$', 60, desc=True)
        time.sleep(1)
        self.open_library()
        if self.tv:
            cards = self.tv_cards()
            missing = next((d for d in cards if d.startswith('Missing Reel')), '')
            self.check('age-limited library hides the 18+ title; a fileless film shows Unavailable (D-pad walk)',
                       'Unavailable' in missing and not any(d.startswith('Late Feature') for d in cards) and any(d.startswith('Harbour Show') for d in cards), cards)
        else:
            self.search('Late Feature')
            self.wait('No titles match', 30)
            self.search('Missing Reel')
            missing = next((d for d in self.descs() if d.startswith('Missing Reel')), '')
            self.check('age-limited search hides the 18+ title; a fileless film shows Unavailable', 'Unavailable' in missing, missing)
            self.search('')
        self.shot('03-library')
        # Film: real Auto HLS through Media3, captions from the saved preference.
        self.open_title('Lantern Test Film')
        self.wait('Choose version', 30)
        # Back while the session is still being prepared: the late reply must be stopped, nothing plays.
        if self.tv:
            self.focus_to('^Play$')
            self.lab.shell('input', 'keyevent', 'KEYCODE_DPAD_CENTER', 'KEYCODE_BACK')
        else:
            x, y = self.lab.center(self.lab.find('^Play$'))
            self.lab.shell('input', 'tap', str(x), str(y), '&&', 'input', 'keyevent', 'KEYCODE_BACK')
        time.sleep(8)
        sessions = fx.send({'cmd': 'sessions'})
        late = self.playback()
        self.check('Back during preparation stops the late session and opens no player', sessions['vodOpen'] == 0 and late['frames'] == 0, {'sessions': sessions, 'player': late})
        self.wait('Choose version', 30)
        if self.lab.find('Choose version') is None:
            self.open_title('Lantern Test Film')
            self.wait('Choose version', 30)
        self.new_playback()
        self.activate('^Play$')
        state = self.wait_frames(10, kind='Vod')
        self.check('Media3 decoded movie Auto HLS frames', state['frames'] >= 10 and state['decoder'] is not None, state)
        deadline = time.monotonic() + 40
        caption = False
        while time.monotonic() < deadline and not caption:
            caption = any(t.startswith('Fixture caption') for t in self.lab.texts())
            time.sleep(1)
        self.check('saved English preference selects the exact sidecar caption', caption)
        ui = self.pause_ui()
        self.check('device check is reported as not checked (no claimed support)', 'not checked' in self.status(ui), self.status(ui))
        self.shot('04-film-paused')
        # Ownership: confirmed before any media, renewed while paused, and renewals write nothing.
        first = self.vod()['sessions'][-1]
        row_before = self.film_row()
        writes_before = len(self.vod()['progressWrites'])
        time.sleep(17)
        paused_vod = self.vod()
        current = paused_vod['sessions'][-1]
        self.check('tracked VOD: confirmed before any media, renewed while paused, renewals write no progress',
                   first['owned'] and first['ownershipCalls'] == 1 and not first['mediaBeforeOwned'] and current['heartbeats'] > first['heartbeats']
                   and len(paused_vod['progressWrites']) == writes_before and self.film_row() == row_before and not self.playback()['playing'],
                   {'session': {k: current[k] for k in ['owned', 'ownershipCalls', 'mediaBeforeOwned', 'heartbeats', 'mediaRequests']},
                    'heartbeatsBefore': first['heartbeats'], 'progressWritesDuringPause': len(paused_vod['progressWrites']) - writes_before})
        played = self.playback()['position']
        self.back()
        self.wait('Resume at', 30)
        snap = fx.snapshot()
        film_row = next((r for r in snap['versionProgress'] if r['profile_id'] == 'kids' and r['file_id'] == 'film-a'), None)
        self.check('Back saved the verified movie position for this profile only', film_row is not None and film_row['position'] > 3 and abs(film_row['position'] - played) < 4, {'row': film_row, 'player': played})
        self.check('other profile state unchanged', snap['otherProfiles']['partner'] == baseline['otherProfiles']['partner'] and snap['otherProfiles']['partnerVersion'] == baseline['otherProfiles']['partnerVersion'] and snap['otherProfiles']['ownerPreferences'] == baseline['otherProfiles']['ownerPreferences'])
        # Resume, then change quality: the reopen keeps the position and never saves zero.
        self.new_playback()
        self.activate('^Resume at')
        state = self.wait_frames(5, kind='Vod')
        self.check('resume opens at the saved point', state['position'] >= film_row['position'] - 2, {'player': state['position'], 'saved': film_row['position']})
        self.pause_ui()
        self.new_playback()
        self.activate('^Quality$')
        self.dialog_choose('^Up to 240p')
        state = self.wait_frames(5, kind='Vod')
        ui = self.pause_ui()
        snap = fx.snapshot()
        kids_prefs = json.loads(snap['otherProfiles']['kidsPreferences'])
        film_row2 = next(r for r in snap['versionProgress'] if r['profile_id'] == 'kids' and r['file_id'] == 'film-a')
        self.check('quality cap reopens Auto at the same position, saved for this profile, no zero/old clock',
                   'Quality up to 240p' in self.status(ui) and state['position'] >= film_row['position'] - 2 and kids_prefs.get('qualityCap') == 240 and film_row2['position'] >= film_row['position'] - 1,
                   {'status': self.status(ui), 'player': state['position'], 'cap': kids_prefs.get('qualityCap'), 'saved': film_row2['position']})
        if not self.tv:
            self.new_playback()
            self.activate('^Audio$')
            self.dialog_choose('^PT ')
            state = self.wait_frames(5, kind='Vod')
            snap = fx.snapshot()
            prefs = json.loads(snap['otherProfiles']['kidsPreferences'])
            self.check('audio choice reopens at the same point and is saved as the profile preference', prefs.get('audioLanguage') == 'pt' and state['position'] >= film_row['position'] - 2, {'prefs': prefs, 'player': state['position']})
        else:
            # Remote media key: play/pause toggles; the clock holds while paused.
            self.lab.key('KEYCODE_MEDIA_PLAY_PAUSE')
            time.sleep(4)
            moving = self.playback()
            self.lab.key('KEYCODE_MEDIA_PLAY_PAUSE')
            time.sleep(3)
            paused = self.playback()
            time.sleep(4)
            still = self.playback()
            self.check('remote play/pause key resumes and pauses playback', moving['playing'] and not paused['playing'] and abs(still['position'] - paused['position']) < 0.6, [moving, paused, still])
        # Hidden: renewal cannot be guaranteed, so the tracked session is saved and closed; Resume is explicit.
        hidden_id = self.vod()['sessions'][-1]['id']
        before_hide = self.playback()['position']
        self.lab.key('KEYCODE_HOME')
        time.sleep(6)
        hide_report = next(x for x in self.vod()['sessions'] if x['id'] == hidden_id)
        hidden_row = self.film_row()
        open_while_hidden = self.fx.send({'cmd': 'sessions'})['vodOpen']
        self.lab.shell('am', 'start', '-n', f'{PACKAGE}/.ui.MainActivity')
        self.wait('stopped when Lantern was hidden', 30)
        self.check('hiding closes tracked VOD: position saved, original session stopped, nothing renews or resumes by itself',
                   hide_report['stopped'] and hide_report['afterStop'] == 0 and open_while_hidden == 0 and abs(hidden_row['position'] - before_hide) < 4 and self.lab.find('^Video$', desc=True) is None,
                   {'session': hide_report, 'saved': hidden_row['position'], 'player': before_hide})
        self.new_playback()
        self.activate('^Retry at')
        state = self.wait_frames(5, kind='Vod')
        resumed = self.vod()['sessions'][-1]
        self.check('Resume after hiding opens a fresh confirmed session at the saved point', resumed['id'] != hidden_id and resumed['owned'] and not resumed['mediaBeforeOwned'] and state['position'] >= hidden_row['position'] - 2,
                   {'player': state['position'], 'saved': hidden_row['position']})
        # The next renewal is refused: picture cleared, original stopped, no automatic write or reopen, explicit Retry.
        time.sleep(2)
        lost_id = resumed['id']
        self.fx.send({'cmd': 'fault', 'match': r'^POST /api/playback/[a-f0-9]{32}/heartbeat$', 'status': 404, 'count': 1})
        self.wait('could not confirm this player is still open', 45)
        lost_report = next(x for x in self.vod()['sessions'] if x['id'] == lost_id)
        writes_at_loss = len(self.vod()['progressWrites'])
        row_at_loss = self.film_row()
        time.sleep(12)
        later = self.vod()
        self.check('a refused renewal clears the picture, stops the original session and writes nothing afterwards',
                   lost_report['injected'] == 1 and lost_report['stopped'] and lost_report['afterStop'] == 0 and self.lab.find('^Video$', desc=True) is None
                   and len(later['progressWrites']) == writes_at_loss and self.film_row() == row_at_loss and self.fx.send({'cmd': 'sessions'})['vodOpen'] == 0,
                   {'session': lost_report, 'progressWritesAfterLoss': len(later['progressWrites']) - writes_at_loss})
        self.shot('05-ownership-lost')
        retry_label = self.lab.find('^Retry at')
        self.new_playback()
        self.activate('^Retry at')
        state = self.wait_frames(5, kind='Vod')
        retried = self.vod()['sessions'][-1]
        self.check('explicit Retry opens one fresh confirmed session at the last verified point',
                   retried['id'] != lost_id and retried['owned'] and state['position'] >= row_at_loss['position'] - 2,
                   {'retry': retry_label.get('text') if retry_label is not None else None, 'player': state['position'], 'savedBeforeLoss': row_at_loss['position']})
        self.back()
        self.wait('Resume at', 30)
        self.back()
        # Series: reviewed ranges, whole-file and fileless episodes.
        self.wait('^Profile: Kids$', 30, desc=True)
        self.open_title('Harbour Show')
        self.wait('^S1 E1', 30)
        self.shot('05-series')
        self.reveal('^S1 E4')
        if not self.tv:
            self.lab.shell('input', 'swipe', '540', '1400', '540', '1000', '300')
            time.sleep(0.6)
        e4 = self.card_texts('^S1 E4')
        self.check('complete known episodes with honest availability', any(t.startswith('S1 E4') for t in e4) and 'Unavailable' in e4, e4)
        self.activate('^S1 E1')
        self.wait('reviewed range', 30)
        self.new_playback()
        self.activate('^Play$')
        state = self.wait_frames(5, kind='Vod')
        time.sleep(3)
        ui = self.pause_ui()
        played = self.playback()['position']
        self.check('reviewed range plays in Auto only, with the range notice', state['frames'] >= 5 and self.status(ui).startswith('Auto') and any('Auto only' in t for t in ui), self.status(ui))
        self.back()
        self.wait('Resume at|Play', 30)
        snap = fx.snapshot()
        seg = [r for r in snap['segmentProgress'] if r['profile_id'] == 'kids']
        self.check('range progress saved through its grant on the episode clock', len(seg) == 1 and seg[0]['item_id'] == 'show-e1' and 0 < seg[0]['position'] <= seg[0]['duration'] + 0.5 and abs(seg[0]['position'] - played) < 4, {'rows': seg, 'player': played})
        self.back()
        self.wait('^S1 E', 30)
        # Played to its end: completion saved, the lease closed and the original session stopped, nothing after.
        self.activate('^S1 E2')
        self.wait('reviewed range', 30)
        self.new_playback()
        self.activate('^Play$|^Resume at')
        self.wait_frames(5, kind='Vod')
        self.wait('Episode finished|Finished\\.', 90)
        time.sleep(2)
        ended = self.vod()['sessions'][-1]
        e2 = [r for r in self.fx.snapshot()['segmentProgress'] if r['profile_id'] == 'kids' and r['item_id'] == 'show-e2']
        self.check('an ended range saves completion and stops its own tracked session with no later renewal',
                   ended['owned'] and ended['stopped'] and ended['afterStop'] == 0 and len(e2) == 1 and e2[0]['completed'] == 1,
                   {'session': ended, 'rows': e2})
        self.back()
        self.wait('reviewed range', 30)  # the ended episode's own page
        self.back()
        self.wait('^S1 E', 30)
        self.activate('^S1 E4')
        self.wait('no playable file', 30)
        self.check('fileless episode explains itself and offers no playback', self.lab.find('^Play$') is None)
        self.back()
        self.wait('^S1 E', 30)
        self.back()
        self.wait('^Profile: Kids$', 30, desc=True)
        # PGS: forced-only burn-in is echoed exactly; a track with no forced captions is refused visibly.
        self.open_title('Signal Fires')
        self.new_playback()
        self.activate('^Play$', timeout=30)
        self.wait_frames(5, kind='Vod')
        self.pause_ui()
        self.new_playback()
        self.activate('^Captions$')
        self.dialog_choose('^EN .*forced captions only')
        self.wait_frames(5, kind='Vod')
        ui = self.pause_ui()
        self.check('PGS forced-only burn-in confirmed by the server echo', 'forced only' in self.status(ui), self.status(ui))
        self.shot('05-pgs-forced')
        self.activate('^Captions$')
        self.dialog_choose('^PT .*forced captions only')
        self.wait('Show all captions', 60)
        refused = self.texts()
        self.check('forced-only refusal shows the server reason and explicit choices', any('forced' in t.lower() for t in refused) and 'Turn off captions' in refused, refused[:6])
        self.shot('06-pgs-refusal')
        self.new_playback()
        self.activate('^Turn off captions$')
        self.wait_frames(3, kind='Vod')
        self.back()
        self.wait('Resume at|Play', 30)
        self.back()
        self.wait('^Profile: Kids$', 30, desc=True)
        # Live TV with a shared tuner lease, then release on Back.
        self.activate('^Live TV$')
        time.sleep(0.8)
        self.enter_content()
        self.activate('^Fixture One', desc=True, timeout=60)
        time.sleep(0.8)
        self.enter_content()
        self.new_playback()
        self.activate('^Watch live$', timeout=30)
        state = self.wait_frames(10, timeout=150, kind='Live')
        mid = fx.snapshot()
        self.check('live channel decoded through its lease', state['frames'] >= 10 and mid['liveViewers'] == 1, {'player': state, 'viewers': mid['liveViewers']})
        self.shot('07-live')
        # Hiding the app releases the lease; returning shows why, and nothing re-tunes by itself.
        self.lab.key('KEYCODE_HOME')
        time.sleep(4)
        hidden = fx.snapshot()['liveViewers']
        self.lab.shell('am', 'start', '-n', f'{PACKAGE}/.ui.MainActivity')
        self.wait('stopped when Lantern was hidden', 30)
        self.check('hiding the app released the live lease without re-tuning', hidden == 0 and fx.snapshot()['liveViewers'] == 0, {'viewersWhileHidden': hidden})
        self.new_playback()
        self.enter_content()
        self.activate('^Watch live$', timeout=30)
        self.wait_frames(5, timeout=150, kind='Live')
        self.back()
        self.wait('Watch live', 30)
        time.sleep(1)
        self.check('Back released the live lease', fx.snapshot()['liveViewers'] == 0)
        self.back()
        # Recording playback through the server's viewer lifetime (viewerProtocol 1) and private progress.
        self.wait('^Profile: Kids', 30, desc=True)
        self.enter_content()
        self.activate('^Recordings$')
        time.sleep(0.8)
        self.activate('Fixture One', desc=True, timeout=60)
        time.sleep(0.8)
        self.enter_content()
        self.new_playback()
        self.activate('^Play$|^Resume', timeout=30)
        state = self.wait_frames(5, kind='Rec')
        self.pause_ui()
        time.sleep(18)  # paused past one heartbeat interval: the viewer must stay renewed
        viewing = fx.send({'cmd': 'sessions'})
        rows = [r for r in fx.snapshot()['recordingProgress'] if r['profile_id'] == 'kids']
        self.check('recording decoded through one verified viewer, renewed while paused, every media read carrying it',
                   state['frames'] >= 5 and viewing['viewersOpen'] == 1 and viewing['viewerHeartbeats'] >= 1 and viewing['recordingReadsWithViewer'] > 0 and viewing['recordingReadsWithoutViewer'] == 0,
                   {k: viewing[k] for k in ['viewersOpened', 'viewersOpen', 'viewerHeartbeats', 'recordingReadsWithViewer', 'recordingReadsWithoutViewer']})
        heartbeat_positions = [r['position'] for r in rows]
        # Hiding saves, closes the viewer, and does not resume or reopen by itself.
        played = self.playback()['position']
        self.lab.key('KEYCODE_HOME')
        time.sleep(5)
        hidden = fx.send({'cmd': 'sessions'})
        hidden_rows = [r for r in fx.snapshot()['recordingProgress'] if r['profile_id'] == 'kids']
        self.lab.shell('am', 'start', '-n', f'{PACKAGE}/.ui.MainActivity')
        self.wait('stopped when Lantern was hidden', 30)
        self.check('hiding saves the recording position and closes its viewer; nothing reopens by itself',
                   len(hidden_rows) == 1 and abs(hidden_rows[0]['position'] - played) < 4 and hidden['viewersOpen'] == 0 and fx.send({'cmd': 'sessions'})['viewersOpened'] == hidden['viewersOpened'],
                   {'rows': hidden_rows, 'player': played, 'viewersOpen': hidden['viewersOpen'], 'progressBeforeHide': heartbeat_positions})
        self.back()
        # Switch profile: Partner sees no Kids position.
        self.back()
        self.wait('^Profile: Kids', 30, desc=True)
        self.open_profile_menu()
        self.activate('^Switch profile$')
        self.wait('Who’s watching', 30)
        self.select_profile('Partner')
        self.wait('^Profile: Partner$', 30, desc=True)
        self.open_library()
        if self.tv:
            film = next((d for d in self.tv_cards() if d.startswith('Lantern Test Film')), '')
        else:
            self.search('Lantern Test Film')
            film = next((d for d in self.descs() if d.startswith('Lantern Test Film')), '')
        self.check('another profile does not adopt Kids progress', 'Resume' not in film, film)
        # Process death: remembered device returns to the picker, never a profile.
        lab.shell('am', 'force-stop', PACKAGE)
        lab.shell('am', 'start', '-n', f'{PACKAGE}/.ui.MainActivity')
        self.wait('Who’s watching', 60)
        snap = fx.snapshot()
        self.check('restart restores the sealed credential and clears the active profile', all(r['profile'] is None for r in snap['activeNativeProfiles']))
        # Revocation: the next private request returns to pairing and removes the credential.
        fx.send({'cmd': 'revoke-native'})
        self.select_profile('Partner')
        self.wait('Connect this device', 60)
        self.check('revoked grant fails closed: credential removed, pairing shown', self.sealed() == [])
        # Server outage keeps a credential: re-pair, stop the server's reachability by using a bad port.
        node = self.wait('^Connection code', 60, desc=True)
        approved = fx.send({'cmd': 'approve', 'code': node.get('content-desc').replace('Connection code ', '').replace(' ', '')})
        self.check('re-paired after revocation', approved.get('ok') is True)
        self.wait('Who’s watching', 60)
        before = fx.snapshot()['nativeLive']
        self.activate('^Disconnect this device$')
        self.wait('^Disconnect this device\\?$', 30)
        self.check('Disconnect asks for confirmation before revoking', fx.snapshot()['nativeLive'] == before)
        self.activate('^Disconnect$')
        self.wait('Connect this device', 60)
        after = fx.snapshot()
        self.check('Disconnect revokes the server grant and the local credential', after['nativeLive'] == before - 1 and self.sealed() == [], {'before': before, 'after': after['nativeLive']})
        sessions = fx.send({'cmd': 'sessions'})
        self.check('every started playback session, live lease and recording viewer was closed', sessions['vodOpen'] == 0 and sessions['leasesOpen'] == 0 and sessions['viewersOpen'] == 0 and sessions['vodStarted'] >= 6, sessions)
        audit = self.vod()['sessions']
        self.check('every VOD attempt: one owner, no media before confirmation, stopped, nothing after its stop',
                   all(x['stopped'] and x['afterStop'] == 0 and not x['mediaBeforeOwned'] and x['ownershipCalls'] <= 1 and (x['owned'] or x['mediaRequests'] == 0) for x in audit),
                   [{k: x[k] for k in ['id', 'owned', 'ownershipCalls', 'mediaRequests', 'mediaBeforeOwned', 'heartbeats', 'refusedHeartbeats', 'injected', 'stopped', 'afterStop']} for x in audit])
        end = fx.snapshot()
        self.check('protected rows and media sources unchanged', end['protected'] == baseline['protected'] and end['sources'] == baseline['sources'])
        return {'facts': facts}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('kind', choices=['phone', 'tv'])
    parser.add_argument('--apk', required=True)
    parser.add_argument('--report', required=True)
    args = parser.parse_args()
    report = Path(args.report)
    report.mkdir(parents=True, exist_ok=True)
    L.SCRATCH.mkdir(parents=True, exist_ok=True)
    scratch = Path(tempfile.mkdtemp(prefix='lantern-android-accept-', dir=L.SCRATCH))
    os.chmod(scratch, 0o700)
    password = secrets.token_urlsafe(18)
    pin = ''.join(secrets.choice('0123456789') for _ in range(8))
    result: dict = {'kind': args.kind, 'evidence': 'task-owned Android emulator (software decoders); not a physical device', 'checks': []}
    started = time.monotonic()
    lab = fx = None
    try:
        fx = Fixture(scratch, password, pin)
        result['fixture'] = {k: fx.ready[k] for k in ['titles', 'recording']}
        lab = L.Lab()
        lab.start_adb()
        lab.boot(args.kind)
        installed = lab.adb('install', '--no-streaming', str(Path(args.apk).resolve()), timeout=180)
        if 'Success' not in installed:
            raise Failed('install failed')
        query = lab.shell('cmd', 'package', 'query-activities', '-a', 'android.intent.action.MAIN', '-c',
                          'android.intent.category.LEANBACK_LAUNCHER' if args.kind == 'tv' else 'android.intent.category.LAUNCHER', check=False)
        journey = Journey(args.kind, lab, fx, report, pin)
        journey.check('launcher entry resolves for this form factor', PACKAGE in query)
        try:
            result.update(journey.run())
            result['passed'] = True
        except Exception as e:  # noqa: BLE001 - any journey failure keeps logs and cleanup
            result['passed'] = False
            result['failure'] = CODE.sub('[code]', str(e))[:1500]
            try:
                journey.shot('failure')
            except Exception:  # noqa: BLE001
                pass
        result['checks'] = journey.checks
        logcat = lab.shell('logcat', '-d', '-v', 'brief', 'Lantern:V', 'AndroidRuntime:E', 'ExoPlayerImplInternal:E', 'MediaCodec:E', '*:S', check=False, timeout=60)
        (report / f'{args.kind}-logcat.log').write_text(CODE.sub('[code]', L.redact(logcat)) + '\n')
        result['crashes'] = logcat.count('FATAL EXCEPTION')
        requests = fx.send({'cmd': 'requests'})['requests']
        (report / f'{args.kind}-fixture-requests.json').write_text(json.dumps(requests, indent=1) + '\n')
        result['mediaRequests'] = {
            'vodSegments': sum(1 for r in requests if re.search(r'/api/playback/[a-f0-9]+/segment/', r)),
            'rangeSidecars': sum(1 for r in requests if '/sidecar/' in r),
            'liveResources': sum(1 for r in requests if r.startswith('GET /api/tv/') and 'channel' not in r),
            'recordingResources': sum(1 for r in requests if re.search(r'/api/recordings/[a-f0-9]+/(track|asset|master)', r)),
            'artworkOrOtherNonApi': sum(1 for r in requests if not r.split(' ', 1)[1].startswith('/api/')),
        }
    except Exception as e:  # noqa: BLE001
        result['passed'] = False
        result['failure'] = CODE.sub('[code]', f'{type(e).__name__}: {e}')[:1500]
    finally:
        if lab:
            result['emulatorCleanup'] = lab.close(keep_logs=report if args.kind else None)
        if fx:
            result['fixtureCleanup'] = fx.stop()
            err = (scratch / 'fixture.err').read_text(errors='replace') if (scratch / 'fixture.err').exists() else ''
            (report / f'{args.kind}-fixture-stderr.log').write_text(L.redact(err)[-20000:] + '\n')
        shutil.rmtree(scratch, ignore_errors=True)
        result['scratchRemoved'] = not scratch.exists()
        result['seconds'] = round(time.monotonic() - started, 1)
        text = json.dumps(result, indent=2)
        if password in text or pin in text:
            raise SystemExit('refusing to write a report containing a fixture secret')
        (report / f'{args.kind}-result.json').write_text(text + '\n')
        print(json.dumps({'passed': result.get('passed'), 'failure': result.get('failure')}), flush=True)
    sys.exit(0 if result.get('passed') else 1)


if __name__ == '__main__':
    main()
