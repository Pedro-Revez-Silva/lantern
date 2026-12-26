"""Android provider catch-up acceptance against a real loopback Lantern.

    python3 -I catchup-acceptance.py phone|tv --apk <debug apk> --report <dir> [--media <dir>]

Boots a task-owned API 36 emulator (android_lab.py, private adb, explicit
serial), starts catchup-fixture.mts (production handler, SQLite, a rolling
live provider and a finite archive over generated frame-numbered media) and
drives the real app: touch on the phone image, D-pad and media keys only on
the Android TV image. Media3 decodes on the emulator's software decoders.

Evidence is software-decoder emulator evidence only: not a physical device,
hardware decoder, real provider or firmware. The household password is
generated per run and never logged; pairing codes are redacted.
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import os
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import android_lab as L  # noqa: E402

spec = importlib.util.spec_from_file_location('timeshift_acceptance', HERE / 'timeshift-acceptance.py')
TS = importlib.util.module_from_spec(spec)
spec.loader.exec_module(TS)  # type: ignore[union-attr]
EA = TS.EA
CODE = EA.CODE
PACKAGE = 'local.lantern.client'
PAIR = re.compile(r'(\w+)=(\S*)')
SCRATCH_ROOT = L.SCRATCH / 'catchup'


class Fixture(TS.Fixture):
    def __init__(self, scratch: Path, password: str, media: Path):  # noqa: D401 - same protocol, another server
        env = {k: v for k, v in os.environ.items() if not k.startswith('LANTERN_')}
        env.update(LANTERN_FIXTURE_PASSWORD=password, LANTERN_FIXTURE_MEDIA=str(media), TMPDIR=str(scratch),
                   NODE_OPTIONS='--max-old-space-size=2048')
        self.proc = subprocess.Popen(['node', '--experimental-strip-types', str(HERE / 'catchup-fixture.mts'), '--port', '0'], cwd=scratch,
                                     env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=(scratch / 'fixture.err').open('w'),
                                     text=True, start_new_session=True)
        self.ready = json.loads(self.proc.stdout.readline() or '{}')
        if not self.ready.get('ready'):
            raise EA.Failed('fixture did not start: ' + json.dumps(self.ready)[:300])
        self.capture = Path(self.ready['capture'])


class Journey(TS.Journey):
    def playback(self) -> dict:
        out = self.lab.shell('logcat', '-d', '-s', 'LanternPlayback:I', check=False, timeout=60)
        rows = [dict(PAIR.findall(l.split(':', 1)[1])) for l in out.splitlines() if 'kind=' in l and ':' in l]
        return rows[-1] if rows else {}

    def wait_play(self, check, what: str, timeout=120) -> dict:
        deadline = time.monotonic() + timeout
        last = {}
        while time.monotonic() < deadline:
            last = self.playback()
            try:
                if last and check(last):
                    return last
            except (KeyError, ValueError):
                pass
            time.sleep(1)
        raise EA.Failed(f'timed out waiting for {what}: {last}')

    CATCHUP_LABELS = {
        'Back': 'player-back',
        'PausePlay': 'play-pause',
        '−10s': 'seek-back',
        '+30s': 'seek-forward',
        'Audio': 'audio',
        'Captions': 'captions',
        'Return to live': 'return-live',
        'Play again': 'play-again',
    }

    def ctl(self) -> dict:
        root = self.lab.dump()
        visible = self.lab.find_id('player-hud', root) is not None
        chips = {}
        if visible:
            for label, rid in self.CATCHUP_LABELS.items():
                node = self.lab.find_id(rid, root)
                if node is None:
                    continue
                x1, y1, x2, y2 = map(int, re.findall(r'\d+', node.get('bounds')))
                chips[label] = {
                    'x': (x1 + x2) // 2,
                    'y': (y1 + y2) // 2,
                    'enabled': node.get('enabled') != 'false',
                    'focused': node.get('focused') == 'true',
                    'tag': rid,
                }
            if 'PausePlay' in chips:
                chips['Pause'] = chips['Play'] = chips['PausePlay']
        return {'visible': visible, 'rows': {}, 'chips': chips, 'focus': EA.focus_point(root) if visible else None}

    def controls(self):
        state = self.ctl()
        if state['visible']:
            return state
        if self.tv:
            self.lab.shell('input', 'keyevent', 'KEYCODE_DPAD_UP')
        else:
            rect = self.rect or (0, 500, 1080, 800)
            self.lab.shell('input', 'tap', str(rect[0] + rect[2] // 2), str(rect[1] + rect[3] // 2))
        time.sleep(0.6)
        return self.ctl()

    def steer(self, label: str):
        state = self.controls()
        target = state['chips'].get(label)
        if target is None:
            raise EA.Failed(f'no {label!r} control; have {sorted(state["chips"])}')
        if not target['enabled']:
            raise EA.Failed(f'{label!r} is disabled')
        for _ in range(20):
            state = self.ctl()
            target = state['chips'].get(label)
            if target is None:
                if state['visible']:
                    raise EA.Failed(f'{label!r} disappeared')
                self.controls()
                continue
            if target['focused']:
                break
            focused = next((b for b in state['chips'].values() if b['focused']), None) or state['focus']
            if focused is None:
                key = 'DPAD_UP'
            elif abs(focused['y'] - target['y']) > 10:
                key = 'DPAD_DOWN' if target['y'] > focused['y'] else 'DPAD_UP'
            else:
                key = 'DPAD_RIGHT' if target['x'] > focused['x'] else 'DPAD_LEFT'
            self.lab.shell('input', 'keyevent', f'KEYCODE_{key}')
            time.sleep(0.3)
        else:
            raise EA.Failed(f'D-pad could not reach {label!r}')
        self.lab.shell('input', 'keyevent', 'KEYCODE_DPAD_CENTER')

    def chip(self, label: str):
        if self.tv:
            with self.controls_held():
                self.steer(label)
            time.sleep(0.6)
            return
        state = self.controls()
        target = state['chips'].get(label)
        if target is None:
            raise EA.Failed(f'no {label!r} control; have {sorted(state["chips"])}')
        if not target['enabled']:
            raise EA.Failed(f'{label!r} is disabled')
        self.lab.shell('input', 'keyevent', 'KEYCODE_SHIFT_LEFT', '&&', 'sleep', '0.3', '&&', 'input', 'tap', str(target['x']), str(target['y']))
        time.sleep(0.6)

    def press(self, action: str):
        keys = {'pause': 'KEYCODE_MEDIA_PAUSE', 'play': 'KEYCODE_MEDIA_PLAY', 'forward': 'KEYCODE_MEDIA_FAST_FORWARD'}
        labels = {'pause': 'PausePlay', 'play': 'PausePlay', 'forward': '+30s', 'live': 'Return to live', 'again': 'Play again'}
        if self.tv and action in keys:
            self.lab.shell('input', 'keyevent', keys[action])
            time.sleep(0.8)
        else:
            self.chip(labels[action])

    def events(self, kind: str | None = None) -> list[dict]:
        return [e for e in self.fx.events() if kind is None or e['kind'] == kind]

    def leases(self) -> list[dict]:
        return self.fx.send({'cmd': 'leases'})['leases']

    def archive_frames(self, lease8: str) -> list[int]:
        files = sorted(p for p in self.fx.capture.glob(f'{lease8}-*.ts'))
        if not files:
            return []
        joined = self.report / f'{self.kind}-{lease8}-served.ts'
        with joined.open('wb') as out:
            for f in files:
                out.write(f.read_bytes())
        return TS.frame_ids(str(joined))

    def open_list(self):
        self.wait('^Live TV$|^Profile: Viewer', 60)
        if self.lab.find_id('tv-search') is None:
            self.activate('^Live TV$')
            time.sleep(0.8)
        self.enter_content()
        self.activate('^Archive Fixture', desc=True, timeout=60)
        time.sleep(0.8)
        self.enter_content()
        self.activate('^Earlier programmes$', timeout=40)
        self.wait('^Earlier on Archive Fixture$', 40)
        if self.tv:
            self.enter_content()

    def play(self, title='Archive family') -> dict:
        self.lab.shell('logcat', '-c', check=False)
        if self.tv:
            self.enter_content()
        self.activate(re.escape(title) + '$', timeout=40)
        return self.wait_play(lambda r: r.get('kind') == 'Catchup' and r['playing'] == 'true' and int(r['frames']) >= 10, 'catch-up frames', 150)

    def run(self):
        fx = self.fx
        first, count, fps = fx.ready['archive']['first'], fx.ready['archive']['count'], fx.ready['fps']
        archive = range(first * fps, (first + count) * fps)
        facts = self.setup()
        self.open_list()
        self.check('the reviewed channel lists its finished airing', self.lab.find('Archive family$') is not None, self.texts()[:12])
        # Play: a verified lease, Media3 renders the archive's own pictures, not live.
        row = self.play()
        lease = self.leases()[-1]
        frame = self.shown_frame('playing')
        self.check('the screen shows an archive picture (frame number inside the past airing)', frame in archive, {'frame': frame})
        served = self.archive_frames(lease['id'])
        self.check('bytes served to the app decode as the past airing only', bool(served) and all(f in archive for f in served),
                   {'first': served[:3], 'count': len(served)})
        self.check('no live lease was started for catch-up', not self.events('live-start'))
        # Pause: renewals continue while paused; position holds; nothing written.
        self.press('pause')
        paused = self.wait_play(lambda r: r['playing'] == 'false', 'paused')
        before = next(l for l in self.leases() if l['id'] == lease['id'])['renewals']
        time.sleep(34)
        after = next(l for l in self.leases() if l['id'] == lease['id'])['renewals']
        still = self.playback()
        self.check('the lease renews while paused (≥2 renewals in 34 s)', after - before >= 2, {'before': before, 'after': after})
        self.check('paused position holds', abs(float(still['position']) - float(paused['position'])) < 0.6,
                   {'paused': paused['position'], 'later': still['position']})
        self.check('paused picture is still the archive', self.shown_frame('paused') in archive)
        self.press('play')
        self.wait_play(lambda r: r['playing'] == 'true', 'resumed')
        # Seek forward to the end: natural end closes its own lease exactly once, no live, explicit replay.
        self.press('forward')
        time.sleep(1)
        self.wait('This programme finished.', 90)
        closes = [e for e in self.events('catchup-close') if e.get('lease') == lease['id']]
        self.check('natural end closes the lease exactly once', len(closes) == 1 and closes[0]['status'] == 200, closes)
        self.check('no automatic live or next programme after the end', not self.events('live-start') and len(self.leases()) == 1)
        self.shot('finished')
        self.press('again')
        self.wait_play(lambda r: r.get('kind') == 'Catchup' and r['playing'] == 'true', 'replay', 120)
        replay = self.leases()[-1]
        self.check('replay is a fresh lease', replay['id'] != lease['id'])
        # Rights lost (decision disabled): the next renewal stops Media3 and clears the picture.
        self.rect = self.surface() or self.rect
        fx.send({'cmd': 'disable'})
        self.wait('^Catch-up stopped$', 40)
        cleared = self.picture_cleared('lost')
        self.check('a lost lease removes the video surface', not cleared['surfaceNode'], cleared)
        self.check('the lost page offers Retry and Back only', self.lab.find('^Retry$') is not None and self.lab.find('^Back to programmes$') is not None)
        self.check('loss never falls back to live', not self.events('live-start'))
        fx.send({'cmd': 'enable'})
        self.lab.shell('logcat', '-c', check=False)
        self.activate('^Retry$')
        self.wait_play(lambda r: r.get('kind') == 'Catchup' and r['playing'] == 'true', 'retry', 120)
        # Return to live is explicit and releases the catch-up lease.
        retry = self.leases()[-1]
        self.lab.shell('logcat', '-c', check=False)
        self.press('live')
        self.wait_play(lambda r: r.get('kind') == 'Live' and int(r['frames']) >= 5, 'live after Return to live', 150)
        time.sleep(2)
        self.check('Return to live closed the catch-up lease', next(l for l in self.leases() if l['id'] == retry['id'])['released'] is not None)
        self.check('live started only after Return to live', len(self.events('live-start')) == 1)
        self.leave_player(lambda: self.surface() is not None)
        self.wait('^Watch live$|^Earlier programmes$', 40)
        time.sleep(1)
        # A grant that arrives after Back is closed and never attached.
        self.enter_content()
        self.activate('^Earlier programmes$', timeout=40)
        self.wait('^Earlier on Archive Fixture$', 40)
        fx.send({'cmd': 'delay', 'match': '^POST /api/tv/catchup/playback$', 'ms': 6000, 'after': True})
        known = {l['id'] for l in self.leases()}
        self.activate('Archive family$', timeout=40)
        time.sleep(1)
        self.lab.key('KEYCODE_BACK')
        time.sleep(9)
        late = [l for l in self.leases() if l['id'] not in known]
        self.check('the late grant was closed and never played', len(late) == 1 and late[0]['released'] is not None and late[0]['media'] == 0, late)
        # Hiding the app stops catch-up and asks before playing again.
        self.wait('^Earlier on Archive Fixture$|^Archive Fixture$|^Channel$', 40)
        if self.lab.find('^Earlier on Archive Fixture$') is None:
            self.enter_content()
            self.activate('^Earlier programmes$', timeout=40)
        self.play()
        hidden = self.leases()[-1]
        self.lab.key('KEYCODE_HOME')
        time.sleep(4)
        self.check('hiding closes the catch-up lease', next(l for l in self.leases() if l['id'] == hidden['id'])['released'] is not None)
        self.lab.shell('am', 'start', '-n', f'{PACKAGE}/.ui.MainActivity')
        self.wait('when Lantern was hidden', 40)
        self.check('nothing resumed by itself after returning', self.lab.find('^Retry$') is not None)
        state = fx.state()
        self.check('every lease ended; no catch-up or live session remains', state['sessions'] == 0 and state['catchupSlots'] == 0, state)
        self.check('no progress, history or viewing rows', sum(state['progressRows'].values()) == 0, state['progressRows'])
        return {'facts': facts, 'firstFrame': frame, 'played': row}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('kind', choices=['phone', 'tv'])
    parser.add_argument('--apk', required=True)
    parser.add_argument('--report', required=True)
    parser.add_argument('--media', default=str(SCRATCH_ROOT / 'media'))
    args = parser.parse_args()
    report = Path(args.report)
    report.mkdir(parents=True, exist_ok=True)
    SCRATCH_ROOT.mkdir(parents=True, exist_ok=True)
    Path(args.media).mkdir(parents=True, exist_ok=True)
    scratch = Path(tempfile.mkdtemp(prefix='lantern-android-catchup-', dir=SCRATCH_ROOT))
    os.chmod(scratch, 0o700)
    password = secrets.token_urlsafe(18)
    result: dict = {'kind': args.kind, 'evidence': 'task-owned Android emulator (software decoders); not a physical device', 'checks': []}
    started = time.monotonic()
    lab = fx = journey = None
    try:
        fx = Fixture(scratch, password, Path(args.media))
        lab = L.Lab(scratch)
        lab.start_adb()
        lab.boot(args.kind)
        if 'Success' not in lab.adb('install', '--no-streaming', str(Path(args.apk).resolve()), timeout=180):
            raise EA.Failed('install failed')
        journey = Journey(args.kind, lab, fx, report)
        try:
            result.update(journey.run())
            result['passed'] = True
        except Exception as e:  # noqa: BLE001
            result['passed'] = False
            result['failure'] = CODE.sub('[code]', f'{type(e).__name__}: {e}')[:2000]
            try:
                journey.shot('failure')
                raw = lab.shell('uiautomator', 'dump', '--compressed', '/data/local/tmp/lantern-ui.xml', check=False, timeout=60)
                (report / f'{args.kind}-failure-ui.xml').write_text(CODE.sub('[code]', lab.shell('cat', '/data/local/tmp/lantern-ui.xml', check=False)) + '\n' + raw + '\n')
            except Exception:  # noqa: BLE001
                pass
        result['checks'] = journey.checks
        logcat = lab.shell('logcat', '-d', '-v', 'brief', 'LanternPlayback:I', 'Lantern:V', 'AndroidRuntime:E', 'ExoPlayerImplInternal:E', '*:S', check=False, timeout=60)
        (report / f'{args.kind}-logcat.log').write_text(CODE.sub('[code]', L.redact(logcat)) + '\n')
        result['crashes'] = logcat.count('FATAL EXCEPTION')
        (report / f'{args.kind}-fixture-events.json').write_text(json.dumps(fx.events(), indent=0) + '\n')
        (report / f'{args.kind}-fixture-leases.json').write_text(json.dumps(fx.send({'cmd': 'leases'})['leases'], indent=1) + '\n')
        (report / f'{args.kind}-fixture-state.json').write_text(json.dumps(fx.state(), indent=1) + '\n')
    except Exception as e:  # noqa: BLE001
        result['passed'] = False
        result['failure'] = CODE.sub('[code]', f'{type(e).__name__}: {e}')[:2000]
    finally:
        if lab:
            result['emulatorCleanup'] = lab.close(keep_logs=report)
        if fx:
            result['fixtureCleanup'] = fx.stop()
            err = (scratch / 'fixture.err').read_text(errors='replace') if (scratch / 'fixture.err').exists() else ''
            (report / f'{args.kind}-fixture-stderr.log').write_text(L.redact(err)[-20000:] + '\n')
        shutil.rmtree(scratch, ignore_errors=True)
        result['scratchRemoved'] = not scratch.exists()
        result['seconds'] = round(time.monotonic() - started, 1)
        text = json.dumps(result, indent=2)
        if password in text:
            raise SystemExit('refusing to write a report containing a fixture secret')
        (report / f'{args.kind}-result.json').write_text(text + '\n')
        print(json.dumps({'passed': result.get('passed'), 'failure': result.get('failure')}), flush=True)
    sys.exit(0 if result.get('passed') else 1)


if __name__ == '__main__':
    main()
