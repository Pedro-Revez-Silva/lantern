from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
import os
import re
import secrets
import shutil
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import android_lab as L

USAGE = """Compose host acceptance on a task-owned API 36 emulator.

    python3 -I design-gallery-acceptance.py phone|tv --apk <apk> --report <dir> [--journey]

Opens the design gallery (debug and releaseLike builds only) and proves that
uiautomator reads Compose text, focus, selection and test tags as resource
ids, that lazy rows and grids can be walked, that typed text reaches a Compose
field and that Back closes a sheet before it leaves the screen. With --journey
it also pairs with the loopback fixture, unlocks a PIN profile and decodes a
film, which is the smoke check for a minified build.
"""
PACKAGE = 'local.lantern.client'
ACTIVITY = f'{PACKAGE}/.ui.MainActivity'
GALLERY = f'{PACKAGE}.DESIGN_GALLERY'
SPEC = importlib.util.spec_from_file_location('emulator_acceptance', Path(__file__).with_name('emulator-acceptance.py'))
ACCEPTANCE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(ACCEPTANCE)
Failed = ACCEPTANCE.Failed


class Gallery:
    def __init__(self, kind: str, lab: L.Lab, report: Path):
        self.kind, self.lab, self.report = kind, lab, report
        self.tv = kind == 'tv'
        self.checks: list[dict] = []
        self.dumps: list[float] = []

    def check(self, name: str, ok: bool, detail=None):
        self.checks.append({'name': name, 'ok': bool(ok), **({'detail': detail} if detail is not None else {})})
        print(json.dumps({'check': name, 'ok': bool(ok)}), flush=True)
        if not ok:
            raise Failed(f'{name}: {detail}')

    def dump(self):
        started = time.monotonic()
        root = self.lab.dump()
        self.dumps.append(round(time.monotonic() - started, 2))
        return root

    def node(self, resource_id: str, root=None):
        return self.lab.find_id(resource_id, root if root is not None else self.dump())

    def focused(self):
        return next((n for n in self.dump().iter('node') if n.get('focused') == 'true'), None)

    def focused_tag(self) -> str:
        node = self.focused()
        return '' if node is None else node.get('resource-id') or ''

    def focused_label(self) -> str:
        node = self.focused()
        if node is None:
            return ''
        return node.get('content-desc') or node.get('text') or next((c.get('text') for c in node.iter('node') if c.get('text')), '')

    def press(self, *keys: str):
        for key in keys:
            self.lab.shell('input', 'keyevent', f'KEYCODE_{key}')
            time.sleep(0.4)

    def walk(self, key: str, wanted, limit=30) -> list[str]:
        seen = []
        for _ in range(limit):
            label = self.focused_tag() or self.focused_label()
            seen.append(label)
            if wanted(label):
                return seen
            self.press(key)
        raise Failed(f'{key} never reached the target; visited {seen}')

    def swipe(self, x1: int, y1: int, x2: int, y2: int):
        self.lab.shell('input', 'swipe', str(x1), str(y1), str(x2), str(y2), '300')
        time.sleep(0.7)

    def reveal(self, finder, limit=14):
        for _ in range(limit):
            node = finder(self.dump())
            if node is not None:
                x1, y1, x2, y2 = map(int, re.findall(r'\d+', node.get('bounds')))
                if y2 - y1 > 40 and y1 > 250 and y2 < 1750:
                    return node
            self.swipe(540, 1400, 540, 900)
        raise Failed('could not scroll the gallery to its target')

    def shot(self, name: str):
        self.lab.screenshot(self.report / f'{self.kind}-gallery-{name}.png')

    def text(self, resource_id: str) -> str:
        node = self.node(resource_id)
        return '' if node is None else node.get('text', '')

    def keyboard(self) -> bool:
        return 'mInputShown=true' in self.lab.shell('dumpsys', 'input_method', check=False)

    def close_keyboard(self):
        if self.keyboard():
            self.press('BACK')
            time.sleep(0.6)

    def resumed(self) -> bool:
        activities = self.lab.shell('dumpsys', 'activity', 'activities', check=False)
        return any(PACKAGE in line for line in activities.splitlines() if 'ResumedActivity' in line)

    def run(self):
        lab = self.lab
        lab.shell('am', 'start', '-n', ACTIVITY, '-a', GALLERY)
        lab.wait_id('gallery', 60)
        time.sleep(1.5)
        root = self.dump()
        texts = [n.get('text', '') for n in root.iter('node')]
        self.check('Compose text is readable in a uiautomator dump', all(t in texts for t in ['Lantern components', 'Resume', 'Details', 'DESIGN GALLERY']), texts[:12])
        tags = ['gallery', 'gallery-primary', 'gallery-secondary', 'gallery-bookmark', 'gallery-presses', 'gallery-chip-films', 'gallery-field']
        missing = [tag for tag in tags if self.node(tag, root) is None]
        self.check('test tags are exposed as resource ids', not missing, missing)
        self.check('an icon button speaks its description', lab.find('^Watch later$', root, desc=True) is not None)
        self.check('the wordmark is one spoken node', lab.find('^Lantern$', root, desc=True) is not None)
        self.shot('01-top')
        if self.tv:
            self.tv_journey()
        else:
            self.phone_journey()
        self.check('dumps stay idle while a draw-phase animation runs', len(self.dumps) >= 10 and max(self.dumps) < 20, {'dumps': len(self.dumps), 'slowestSeconds': max(self.dumps)})
        self.sheet()
        self.press('BACK')
        time.sleep(2)
        self.check('Back on the gallery leaves the activity through its page callback', not self.resumed())

    def tv_journey(self):
        lab = self.lab
        self.check('initial focus lands on the requested control', self.focused_tag() == 'gallery-primary', self.focused_tag())
        self.press('DPAD_CENTER')
        self.check('D-pad Center clicks the focused Compose control', self.text('gallery-presses') == 'Resume pressed 1 times', self.text('gallery-presses'))
        self.press('DPAD_RIGHT')
        second = self.focused_tag()
        self.press('DPAD_RIGHT')
        third = self.focused_tag()
        self.check('D-pad moves focus between Compose controls', [second, third] == ['gallery-secondary', 'gallery-bookmark'], [second, third])
        self.shot('02-focus-ring')
        self.press('DPAD_CENTER')
        self.check('a toggled control updates its description', lab.find('^Remove from Watch later$', self.dump(), desc=True) is not None)
        self.walk('DPAD_DOWN', lambda label: label.startswith('gallery-chip-'))
        self.walk('DPAD_RIGHT', lambda label: label == 'gallery-chip-films', 4)
        self.press('DPAD_CENTER')
        chip = self.node('gallery-chip-films')
        self.check('selection is exposed on the chosen chip', chip.get('selected') == 'true' and self.node('gallery-chip-all').get('selected') == 'false')
        self.walk('DPAD_DOWN', lambda label: label == 'gallery-field')
        self.check('D-pad focus alone does not open the keyboard', not self.keyboard())
        lab.shell('input', 'text', 'harbour')
        time.sleep(0.8)
        self.close_keyboard()
        self.check('typed text reaches a Compose field', self.text('gallery-typed') == 'Typed: harbour', self.text('gallery-typed'))
        self.press('DPAD_CENTER')
        time.sleep(1)
        self.check('D-pad Center opens the keyboard for the focused field', self.keyboard())
        self.press('BACK')
        time.sleep(1)
        self.check('Back closes the keyboard and keeps the field focused', not self.keyboard() and self.resumed() and self.focused_tag() == 'gallery-field', self.focused_tag())
        row = self.walk('DPAD_DOWN', lambda label: label.startswith('Episode 1.'))
        self.check('D-pad Down leaves a Compose field', 'gallery-field' in row and row[-1].startswith('Episode 1.'), row)
        episodes = self.walk('DPAD_RIGHT', lambda label: label.startswith('Episode 6.'), 10)
        self.check('a lazy row is walked to its last card', [e.split('.')[0] for e in episodes] == [f'Episode {n}' for n in range(1, 7)], episodes)
        self.shot('03-row-end')
        self.press('DPAD_RIGHT')
        self.check('focus stays on the last card at the row end', self.focused_label().startswith('Episode 6.'), self.focused_label())
        self.walk('DPAD_DOWN', lambda label: label.startswith('Poster '), 4)
        posters = self.walk('DPAD_RIGHT', lambda label: label.startswith('Poster 12.'), 16)
        self.check('a longer lazy row composes cards as focus moves', posters[-1] == 'Poster 12. 2026 · Film' and len(posters) <= 12, posters)
        grid = self.walk('DPAD_DOWN', lambda label: label.startswith('Grid title'), 6)
        column = self.walk('DPAD_DOWN', lambda label: False if not label.startswith('Grid title') else self.last_grid_row(label), 12)
        self.check('a lazy grid is walked down to its last row', column[-1].startswith('Grid title') and len(set(column)) >= 2, grid + column)
        self.shot('04-grid')
        sideways = [self.focused_label()]
        for key in ['DPAD_LEFT', 'DPAD_LEFT', 'DPAD_RIGHT']:
            self.press(key)
            sideways.append(self.focused_label())
        self.check('sideways focus stays inside the grid', all(label.startswith('Grid title') for label in sideways) and len(set(sideways)) >= 2, sideways)
        top = self.walk('DPAD_UP', lambda label: label in ('gallery-primary', 'gallery-secondary', 'gallery-bookmark'), 40)
        self.check('D-pad Up returns to the first row', top[-1].startswith('gallery-'), top[-6:])
        self.walk('DPAD_LEFT', lambda label: label == 'gallery-primary', 4)
        self.press('DPAD_RIGHT')
        self.check('focus is on Details before the sheet opens', self.focused_tag() == 'gallery-secondary', self.focused_tag())

    def last_grid_row(self, label: str) -> bool:
        before = label
        self.press('DPAD_DOWN')
        after = self.focused_label()
        if after == before:
            return True
        self.press('DPAD_UP')
        return False

    def phone_journey(self):
        lab = self.lab
        lab.tap_id('gallery-primary')
        time.sleep(0.6)
        self.check('a tap clicks a Compose control', self.text('gallery-presses') == 'Resume pressed 1 times', self.text('gallery-presses'))
        lab.tap_id('gallery-bookmark')
        time.sleep(0.6)
        self.check('a toggled control updates its description', lab.find('^Remove from Watch later$', self.dump(), desc=True) is not None)
        lab.tap_id('gallery-chip-films')
        time.sleep(0.6)
        self.check('selection is exposed on the chosen chip', self.node('gallery-chip-films').get('selected') == 'true' and self.node('gallery-chip-all').get('selected') == 'false')
        lab.tap_id('gallery-field')
        time.sleep(0.8)
        lab.shell('input', 'text', 'harbour')
        time.sleep(0.8)
        self.check('typed text reaches a Compose field', self.text('gallery-typed') == 'Typed: harbour', self.text('gallery-typed'))
        self.check('the focused field reports focus', self.focused_tag() == 'gallery-field', self.focused_tag())
        self.close_keyboard()
        self.shot('02-field')
        self.press('TAB')
        moved = self.focused_tag() or self.focused_label()
        self.check('a hardware key moves focus out of the field', moved != 'gallery-field' and moved != '', moved)
        shelf = self.reveal(lambda root: self.node('gallery-shelf', root))
        x1, y1, x2, y2 = map(int, re.findall(r'\d+', shelf.get('bounds')))
        middle = (y1 + y2) // 2
        seen = set()
        for _ in range(12):
            seen |= {n.get('content-desc') for n in self.dump().iter('node') if (n.get('content-desc') or '').startswith('Poster ')}
            if 'Poster 12. 2026 · Film' in seen:
                break
            self.swipe(900, middle, 250, middle)
        self.check('a lazy row scrolls to its last card', 'Poster 12. 2026 · Film' in seen and 'Poster 1. 2026 · Film' in seen, sorted(seen))
        self.shot('03-shelf')
        seen = set()
        for _ in range(14):
            seen |= {n.get('content-desc') for n in self.dump().iter('node') if (n.get('content-desc') or '').startswith('Grid title')}
            if 'Grid title 18. 2026 · Film' in seen:
                break
            self.swipe(540, 1500, 540, 800)
        self.check('a lazy grid scrolls to its last cell with badges in the label',
                   'Grid title 18. 2026 · Film' in seen and 'Grid title 3. 2026 · Film · Unavailable' in seen, sorted(seen))
        self.shot('04-grid')
        lab.tap('^Grid title 18\\.', desc=True)
        time.sleep(0.6)
        for _ in range(8):
            if self.node('gallery-secondary') is not None:
                break
            self.swipe(540, 600, 540, 1500)
        self.check('the page notice from a card is shown at the top', self.text('gallery-notice') == 'Opened Grid title 18', self.text('gallery-notice'))

    def sheet(self):
        lab = self.lab
        for attempt in ['back', 'button']:
            if self.tv:
                self.press('DPAD_CENTER')
            else:
                lab.tap_id('gallery-secondary')
            lab.wait_id('gallery-sheet-close', 20)
            time.sleep(1)
            self.shot(f'05-sheet-{attempt}')
            self.check(f'a sheet opens with its tagged content ({attempt})', lab.find('^Close sheet$') is not None and self.node('lantern-sheet') is not None)
            if attempt == 'back':
                self.press('BACK')
            elif self.tv:
                self.walk('DPAD_DOWN', lambda label: label == 'gallery-sheet-close', 4)
                self.press('DPAD_CENTER')
            else:
                lab.tap_id('gallery-sheet-close')
            time.sleep(1.5)
            self.check(f'the sheet closes and the gallery stays ({attempt})', self.node('gallery-sheet-close') is None and self.node('gallery') is not None and self.resumed())
            if self.tv:
                self.check(f'focus returns to the control that opened the sheet ({attempt})', self.focused_tag() == 'gallery-secondary', self.focused_tag())


def smoke(kind: str, lab: L.Lab, fx, report: Path, pin: str) -> list[dict]:
    journey = ACCEPTANCE.Journey(kind, lab, fx, report, pin)
    lab.shell('am', 'start', '-n', ACTIVITY)
    journey.wait('Connect to Lantern', 60)
    journey.type_into('lantern.example.net', f"http://10.0.2.2:{fx.ready['port']}")
    journey.activate('^Allow unencrypted')
    journey.activate('^Continue$')
    node = journey.wait('^Connection code', 60, desc=True)
    code = node.get('content-desc').replace('Connection code ', '').replace(' ', '')
    approved = fx.send({'cmd': 'approve', 'code': code})
    journey.check('minified build pairs with the fixture', approved.get('ok') is True, {'status': approved.get('status')})
    journey.wait('Who’s watching', 60)
    journey.activate('^Kids · PIN')
    journey.type_into('Profile PIN', pin, secret=True)
    journey.activate('^Unlock profile')
    journey.wait('^Profile: Kids$', 60, desc=True)
    journey.open_library()
    journey.shot('smoke-01-library')
    time.sleep(2)
    journey.open_title('Lantern Test Film')
    journey.wait('Choose version', 30)
    journey.new_playback()
    journey.activate('^Play$')
    state = journey.wait_frames(10, kind='Vod')
    journey.check('minified build decodes Auto HLS through Media3', state['frames'] >= 10 and state['decoder'] is not None, state)
    deadline = time.monotonic() + 60
    while journey.playback()['position'] < 5 and time.monotonic() < deadline:
        time.sleep(1)
    journey.pause_ui()
    journey.shot('smoke-02-film-paused')
    owned = journey.vod()['sessions'][-1]
    journey.check('minified build confirms ownership before media', owned['owned'] and not owned['mediaBeforeOwned'], {k: owned[k] for k in ['owned', 'ownershipCalls', 'mediaBeforeOwned']})
    journey.back()
    journey.wait('Resume at', 30)
    sessions = fx.send({'cmd': 'sessions'})
    journey.check('Back saves and closes the session in the minified build', sessions['vodOpen'] == 0 and journey.film_row() is not None, sessions)
    journey.back()
    journey.wait('^Profile: Kids$', 30, desc=True)
    return journey.checks


def main():
    parser = argparse.ArgumentParser(description=USAGE, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('kind', choices=['phone', 'tv'])
    parser.add_argument('--apk', required=True)
    parser.add_argument('--report', required=True)
    parser.add_argument('--journey', action='store_true')
    args = parser.parse_args()
    report = Path(args.report)
    report.mkdir(parents=True, exist_ok=True)
    L.SCRATCH.mkdir(parents=True, exist_ok=True)
    scratch = Path(tempfile.mkdtemp(prefix='lantern-android-gallery-', dir=L.SCRATCH))
    os.chmod(scratch, 0o700)
    apk = Path(args.apk).resolve()
    password = secrets.token_urlsafe(18)
    pin = ''.join(secrets.choice('0123456789') for _ in range(8))
    result: dict = {'kind': args.kind, 'evidence': 'task-owned Android emulator; not a physical device', 'checks': [],
                    'apk': {'bytes': apk.stat().st_size, 'sha256': hashlib.sha256(apk.read_bytes()).hexdigest()}}
    started = time.monotonic()
    lab = fx = None
    try:
        if args.journey:
            fx = ACCEPTANCE.Fixture(scratch, password, pin)
        lab = L.Lab()
        lab.start_adb()
        lab.boot(args.kind)
        if 'Success' not in lab.adb('install', '--no-streaming', str(apk), timeout=180):
            raise Failed('install failed')
        package = lab.shell('dumpsys', 'package', PACKAGE, check=False)
        result['build'] = {
            'debuggable': bool(re.search(r'(pkgFlags|flags)=\[[^\]]*DEBUGGABLE', package)),
            'versionName': (re.search(r'versionName=(\S+)', package) or [None, None])[1],
            'api': int(lab.shell('getprop', 'ro.build.version.sdk')),
        }
        gallery = Gallery(args.kind, lab, report)
        try:
            gallery.run()
            result['dumpSeconds'] = {'count': len(gallery.dumps), 'slowest': max(gallery.dumps)}
            result['checks'] = gallery.checks
            if fx:
                result['checks'] = gallery.checks + smoke(args.kind, lab, fx, report, pin)
            result['passed'] = True
        except Exception as e:
            result['passed'] = False
            result['failure'] = ACCEPTANCE.CODE.sub('[code]', f'{type(e).__name__}: {e}')[:1500]
            result['checks'] = result['checks'] or gallery.checks
            gallery.shot('failure')
        logcat = lab.shell('logcat', '-d', '-v', 'brief', 'Lantern:V', 'AndroidRuntime:E', 'ExoPlayerImplInternal:E', 'MediaCodec:E', '*:S', check=False, timeout=60)
        (report / f'{args.kind}-gallery-logcat.log').write_text(ACCEPTANCE.CODE.sub('[code]', L.redact(logcat)) + '\n')
        result['crashes'] = logcat.count('FATAL EXCEPTION')
        if result['crashes']:
            result['passed'] = False
    except Exception as e:
        result['passed'] = False
        result['failure'] = ACCEPTANCE.CODE.sub('[code]', f'{type(e).__name__}: {e}')[:1500]
    finally:
        if lab:
            result['emulatorCleanup'] = lab.close(keep_logs=report)
        if fx:
            result['fixtureCleanup'] = fx.stop()
        shutil.rmtree(scratch, ignore_errors=True)
        result['scratchRemoved'] = not scratch.exists()
        result['seconds'] = round(time.monotonic() - started, 1)
        text = json.dumps(result, indent=2)
        if password in text or pin in text:
            raise SystemExit('refusing to write a report containing a fixture secret')
        (report / f'{args.kind}-gallery-result.json').write_text(text + '\n')
        print(json.dumps({'passed': result.get('passed'), 'failure': result.get('failure')}), flush=True)
    sys.exit(0 if result.get('passed') else 1)


if __name__ == '__main__':
    main()
