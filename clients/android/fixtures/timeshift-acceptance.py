"""Android live pause/rewind acceptance against a real loopback Lantern.

    python3 -I timeshift-acceptance.py phone|tv --apk <debug apk> --report <dir> [--media <dir>]

Boots a task-owned API 36 emulator (android_lab.py, private adb, explicit
serial), starts timeshift-fixture.mts (production handler, SQLite, real
FFmpeg native pipelines and provider samplers over generated media) and
drives the real app: touch on the phone image, D-pad and media keys only on
the Android TV image. Media3 decodes on the emulator's software decoders.

Clock measurement: every picture carries its frame number (top-half bands).
A paused screenshot gives the frame shown; the app's diagnostic line gives
Media3's own time of the last rendered picture; the bytes the fixture served
to the app are decoded with FFmpeg to map frame numbers to the pipeline
clock. Media3's lead = its time - (pipeline point - snapshot start).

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

spec = importlib.util.spec_from_file_location('emulator_acceptance', HERE / 'emulator-acceptance.py')
EA = importlib.util.module_from_spec(spec)
spec.loader.exec_module(EA)  # type: ignore[union-attr]

REPO = HERE.parents[2]
PACKAGE = 'local.lantern.client'
CODE = EA.CODE
FPS = 25
HUD_MARGIN = 56
MEASURED_SHARE = 0.05
PAIR = re.compile(r'(\w+)=(\S*)')
SCRATCH_ROOT = L.SCRATCH / 'timeshift'


def frame_ids(path: str, crop: str = 'iw:ih/2:0:0') -> list[int]:
    p = subprocess.run(['ffmpeg', '-v', 'error', '-protocol_whitelist', 'file,crypto,data', '-i', path, '-map', '0:v:0', '-an',
                        '-vf', f'crop={crop},scale=8:2:flags=area,format=gray', '-fps_mode', 'passthrough', '-f', 'rawvideo', 'pipe:1'],
                       stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=300)
    if p.returncode:
        raise RuntimeError(p.stderr.decode()[-300:])
    ids = []
    for o in range(0, len(p.stdout) - 15, 16):
        ids.append(sum(1 << k for k in range(16) if p.stdout[o + k] > 125))
    return ids


def uncovered_luma(path: str, region: tuple[int, int, int, int], covered: list[tuple[int, int, int, int]]) -> tuple[float, float]:
    x, y, w, h = region
    p = subprocess.run(['ffmpeg', '-v', 'error', '-i', path, '-vf', f'crop={w}:{h}:{x}:{y},format=gray', '-f', 'rawvideo', 'pipe:1'],
                       stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=60)
    data = p.stdout
    if len(data) != w * h:
        return -1.0, 0.0
    total = count = 0
    for row in range(h):
        line = data[row * w:(row + 1) * w]
        at = 0
        for a, b in sorted((max(x1 - x, 0), min(x2 - x, w)) for x1, y1, x2, y2 in covered if y1 <= y + row < y2):
            if a > at:
                total += sum(line[at:a])
                count += a - at
            at = max(at, b)
        if at < w:
            total += sum(line[at:w])
            count += w - at
    return (total / count if count else -1.0), count / (w * h)


def beeps(path: str) -> list[float]:
    p = subprocess.run(['ffmpeg', '-v', 'info', '-hide_banner', '-nostats', '-copyts', '-protocol_whitelist', 'file,crypto,data', '-i', path,
                        '-map', '0:a:0', '-af', 'silencedetect=noise=-30dB:d=0.005', '-f', 'null', '-'],
                       stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=300, text=True)
    return [float(m) for m in re.findall(r'silence_end: (-?[\d.]+)', p.stderr)]


def pts(path: str) -> list[float]:
    p = subprocess.run(['ffprobe', '-v', 'error', '-protocol_whitelist', 'file,crypto,data', '-select_streams', 'v:0',
                        '-show_entries', 'frame=pts_time', '-of', 'json', path], stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=300)
    return sorted(float(f['pts_time']) for f in json.loads(p.stdout or '{"frames":[]}').get('frames', []) if 'pts_time' in f)


class Fixture:
    def __init__(self, scratch: Path, password: str, media: Path):
        env = {k: v for k, v in os.environ.items() if not k.startswith('LANTERN_')}
        env.update(LANTERN_FIXTURE_PASSWORD=password, LANTERN_FIXTURE_MEDIA=str(media), TMPDIR=str(scratch))
        hook = os.environ.get('LANTERN_NODE_IMPORT')
        node = ['node'] + (['--import', hook] if hook else []) + ['--experimental-strip-types']
        self.proc = subprocess.Popen(node + [str(HERE / 'timeshift-fixture.mts'), '--port', '0'], cwd=scratch, env=env,
                                     stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=(scratch / 'fixture.err').open('w'),
                                     text=True, start_new_session=True)
        self.ready = json.loads(self.proc.stdout.readline() or '{}')
        if not self.ready.get('ready'):
            raise EA.Failed('fixture did not start: ' + json.dumps(self.ready)[:300])
        self.capture = Path(self.ready['capture'])

    def send(self, command: dict) -> dict:
        self.proc.stdin.write(json.dumps(command) + '\n')
        self.proc.stdin.flush()
        return json.loads(self.proc.stdout.readline())

    def state(self) -> dict:
        return self.send({'cmd': 'state'})['state']

    def events(self) -> list[dict]:
        return self.send({'cmd': 'requests'})['events']

    def views(self) -> list[dict]:
        return self.send({'cmd': 'views'})['views']

    def leases(self) -> list[dict]:
        return self.send({'cmd': 'leases'})['leases']

    def stop(self) -> dict:
        result = {}
        if self.proc.poll() is None:
            try:
                result = self.send({'cmd': 'stop'})
                self.proc.wait(timeout=90)
            except Exception:  # noqa: BLE001
                os.killpg(self.proc.pid, 9)
                self.proc.wait(timeout=10)
        result['stopped'] = self.proc.poll() is not None
        return result


class Journey(EA.Journey):
    def __init__(self, kind, lab, fx, report):
        super().__init__(kind, lab, fx, report, '')
        self.measurements: list[dict] = []
        self.rect = None

    # ------------------------------------------------------------- reading
    def log(self) -> list[dict]:
        out = self.lab.shell('logcat', '-d', '-s', 'LanternTimeshift:I', check=False, timeout=60)
        rows = []
        for line in out.splitlines():
            if 'event=' not in line:
                continue
            row = dict(PAIR.findall(line.split(':', 1)[1] if ': ' in line else line))
            row['raw'] = line
            rows.append(row)
        return rows

    def tick(self) -> dict:
        ticks = [r for r in self.log() if r.get('event') == 'tick']
        return ticks[-1] if ticks else {}

    def wait_tick(self, check, what: str, timeout=120):
        deadline = time.monotonic() + timeout
        last = {}
        while time.monotonic() < deadline:
            last = self.tick()
            try:
                if last and check(last):
                    return last
            except (KeyError, ValueError, TypeError):
                pass
            time.sleep(1)
        raise EA.Failed(f'timed out waiting for {what}: {({k: v for k, v in last.items() if k != "raw"})} {self.texts()[:10]}')

    @staticmethod
    def num(row: dict, key: str) -> float:
        v = row.get(key)
        return float(v) if v not in (None, 'null', '') else float('nan')

    def surface(self):
        """The visible video SurfaceView's rectangle on screen, or None (destroyed/hidden)."""
        for n in self.tree():
            if n['cls'] == 'android.view.SurfaceView' and n['flags'][0] == 'V' and n['w'] > 100 and n['h'] > 100:
                return n['x'], n['y'], n['w'], n['h']
        return None

    def shown_frame(self, name: str) -> int:
        """Frame number on screen now (top half of the video rectangle)."""
        rect = self.surface() or self.rect
        if rect is None:
            (self.report / f'{self.kind}-dumpsys-top.txt').write_text(self.lab.shell('dumpsys', 'activity', 'top', check=False, timeout=30)[-60000:])
            raise EA.Failed('no video surface on screen')
        self.rect = rect
        x, y, w, h = rect
        path = self.report / f'{self.kind}-{name}.png'
        self.lab.screenshot(path)
        # Inset by a few pixels so scaling borders do not blur the outer bands.
        return frame_ids(str(path), crop=f'{w - 8}:{h // 2 - 8}:{x + 4}:{y + 4}')[0]

    def picture_cleared(self, name: str) -> dict:
        rect = self.rect
        path = self.report / f'{self.kind}-{name}.png'
        self.lab.screenshot(path)
        root = self.lab.dump()
        hud = self.lab.find_id('player-hud', root)
        covered = []
        for node in ([] if hud is None else hud.iter('node')):
            if node is hud or not (node.get('text') or node.get('resource-id')):
                continue
            x1, y1, x2, y2 = map(int, re.findall(r'\d+', node.get('bounds')))
            covered.append((x1 - HUD_MARGIN, y1 - HUD_MARGIN, x2 + HUD_MARGIN, y2 + HUD_MARGIN))
        x, y, w, h = rect
        top, top_share = uncovered_luma(str(path), (x + 4, y + 4, w - 8, h // 2 - 8), covered)
        bottom, bottom_share = uncovered_luma(str(path), (x + 4, y + h // 2 + 4, w - 8, h // 4), covered)
        result = {'topLuma': round(top, 2), 'bottomLuma': round(bottom, 2), 'topMeasured': round(top_share, 3), 'bottomMeasured': round(bottom_share, 3),
                  'surfaceNode': self.surface() is not None}
        if min(top, bottom) < 0 or min(top_share, bottom_share) < MEASURED_SHARE:
            raise EA.Failed(f'too little of the picture area is left to measure: {result}')
        return result

    # ------------------------------------------------------------- acting
    VIEW = re.compile(r'^(\s*)([\w.$]+)\{[0-9a-f]+ (\S{9}) (\S{8}) (-?\d+),(-?\d+)-(-?\d+),(-?\d+)')

    def tree(self) -> list[dict]:
        """The app's views from `dumpsys activity top` with absolute bounds: instant, unlike a
        uiautomator dump, which waits for an idle UI while live playback updates its diagnostics."""
        out = self.lab.shell('dumpsys', 'activity', 'top', check=False, timeout=30)
        lines = out.splitlines()
        try:
            # The visible window of our activity (a stale, invisible one may be listed first).
            first = [i for i, l in enumerate(lines) if 'DecorView{' in l and 'MainActivity' in l and re.search(r'\{[0-9a-f]+ V', l)][-1]
        except IndexError:
            return []
        nodes, stack = [], []
        for line in lines[first:]:
            m = self.VIEW.match(line)
            if not m:
                if nodes and line.strip() and not line.startswith(' '):
                    break
                continue
            indent = len(m.group(1))
            while stack and stack[-1]['indent'] >= indent:
                stack.pop()
            parent = stack[-1] if stack else None
            l, t, r, b = map(int, m.group(5, 6, 7, 8))
            ox, oy = (parent['x'], parent['y']) if parent else (0, 0)
            node = {'indent': indent, 'cls': m.group(2), 'flags': m.group(3), 'private': m.group(4), 'x': ox + l, 'y': oy + t,
                    'w': r - l, 'h': b - t, 'parent': parent, 'children': []}
            if parent:
                parent['children'].append(node)
            nodes.append(node)
            stack.append(node)
        return nodes

    HUD_LABELS = {
        'Back': 'player-back',
        'PausePlay': 'play-pause',
        '−30s': 'seek-back',
        '+30s': 'seek-forward',
        'Live': 'return-live',
        'Return to live': 'return-live',
        'Oldest available': 'oldest-available',
        'Audio': 'audio',
        'Captions': 'captions',
        'Quality': 'quality',
        'Version': 'version',
        'More': 'more',
        'Play again': 'play-again',
    }

    def hud_root(self):
        return self.lab.dump()

    def hud_chips(self, root=None):
        root = root if root is not None else self.hud_root()
        chips = {}
        for label, rid in self.HUD_LABELS.items():
            node = self.lab.find_id(rid, root)
            if node is None:
                continue
            x1, y1, x2, y2 = map(int, re.findall(r'\d+', node.get('bounds')))
            entry = {
                'x': (x1 + x2) // 2,
                'y': (y1 + y2) // 2,
                'enabled': node.get('enabled') != 'false',
                'focused': node.get('focused') == 'true',
                'visible': True,
                'tag': rid,
            }
            chips[label] = entry
        if 'PausePlay' in chips:
            chips['Pause'] = chips['Play'] = chips['PausePlay']
        return chips

    def ctl(self) -> dict:
        root = self.hud_root()
        visible = self.lab.find_id('player-hud', root) is not None
        return {'visible': visible, 'rows': {}, 'chips': self.hud_chips(root) if visible else {}, 'focus': EA.focus_point(root) if visible else None}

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

    def shown_texts(self):
        with self.controls_held():
            time.sleep(0.8)
            return self.texts()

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
        """Touch on the phone; D-pad focus and centre on TV."""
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

    def dialog_pick(self, index: int):
        """Choose the index-th Compose sheet row (touch, or D-pad on TV)."""
        deadline = time.monotonic() + 30
        node = None
        rid = f'sheet-option-{index}'
        while time.monotonic() < deadline and node is None:
            node = self.lab.find_id(rid)
            if node is None:
                time.sleep(0.5)
        if node is None:
            raise EA.Failed(f'sheet has no row {index}')
        label = node.get('text') or next((c.get('text') for c in node.iter('node') if c.get('text')), '')
        if self.tv:
            for _ in range(12):
                if self.lab.focused_id() == rid:
                    break
                self.lab.key('KEYCODE_DPAD_DOWN')
            self.lab.key('KEYCODE_DPAD_CENTER')
        else:
            x, y = self.lab.center(node)
            self.lab.shell('input', 'tap', str(x), str(y))
        time.sleep(1)
        return label

    def enabled(self, label: str) -> bool:
        return bool(self.controls()['chips'].get(label, {}).get('enabled'))

    def press(self, action: str):
        """The same state machine through touch (phone) or remote media keys (TV)."""
        keys = {'pause': 'KEYCODE_MEDIA_PAUSE', 'play': 'KEYCODE_MEDIA_PLAY', 'back30': 'KEYCODE_MEDIA_REWIND', 'fwd30': 'KEYCODE_MEDIA_FAST_FORWARD',
                'toggle': 'KEYCODE_MEDIA_PLAY_PAUSE'}
        labels = {'pause': 'Pause', 'play': 'Play', 'back30': '−30s', 'fwd30': '+30s', 'live': 'Return to live', 'oldest': 'Oldest available',
                  'return': 'Return to live', 'toggle': None}
        if self.tv and action in keys:
            self.lab.shell('input', 'keyevent', keys[action])
            time.sleep(0.6)
        elif action == 'pause':
            self.pause_by_touch()
        else:
            self.chip(labels[action] or 'PausePlay')

    def pause_by_touch(self):
        for attempt in range(1, 4):
            self.chip('Pause')
            deadline = time.monotonic() + 3
            while time.monotonic() < deadline:
                if self.tick().get('paused') == 'true':
                    return
                time.sleep(0.5)
            root = self.lab.dump()
            notice = self.lab.find_id('player-message', root)
            self.measurements.append({
                'label': 'pause tap repeated', 'attempt': attempt,
                'controlsVisible': self.lab.find_id('player-hud', root) is not None,
                'notice': None if notice is None else [n.get('text') for n in notice.iter('node') if n.get('text')],
            })
        raise EA.Failed('Pause had no effect after three taps')

    def leave(self):
        self.leave_player(lambda: self.surface() is not None)
        self.wait('^Watch live$', 40)
        time.sleep(1)

    def watch(self, channel: str):
        self.wait('^Live TV$|^Profile: Viewer', 60)
        if self.lab.find_id('tv-search') is None:
            self.activate('^Live TV$')
            time.sleep(0.8)
        self.enter_content()
        self.activate('^' + re.escape(channel), desc=True, timeout=60)
        time.sleep(0.8)
        self.lab.shell('logcat', '-c', check=False)
        self.enter_content()
        self.activate('^Watch live$', timeout=40)
        return self.wait_tick(lambda r: r['mode'] == 'live' and int(r['rendered']) >= 10, f'{channel} live frames', 150)

    def window_at_least(self, seconds: float, timeout=200):
        return self.wait_tick(lambda r: r['available'] == 'true' and self.num(r, 'live') - self.num(r, 'oldest') >= seconds,
                              f'a {seconds}s pause window', timeout)

    # ---------------------------------------------------------- measuring
    def view_media(self, view_id8: str):
        """Playlist entries of a served snapshot with pipeline starts and decoded first frame numbers."""
        d = self.fx.capture / view_id8
        playlists = sorted(p for p in d.glob('*.m3u8')) if d.exists() else []
        return d, playlists

    def segment_map(self, view: dict, view_id8: str) -> list[dict]:
        """For each captured video segment of the view: pipeline start, duration and frame numbers."""
        d, playlists = self.view_media(view_id8)
        best = []
        for pl in playlists:
            text = pl.read_text()
            if '#EXTINF' not in text:
                continue
            at = view['start']
            entries = []
            lines = text.splitlines()
            for i, line in enumerate(lines):
                if line.startswith('#EXTINF:'):
                    duration = float(line[8:].rstrip(','))
                    uri = lines[i + 1]
                    found = re.search(r'native=([^&]+)', uri)
                    if not found:
                        continue
                    name = found.group(1)
                    entries.append({'name': name, 'start': round(at, 6), 'duration': duration})
                    at += duration
            if not entries:
                continue
            video = []
            for e in entries:
                f = d / e['name'].replace('%2F', '_')
                if not f.exists():
                    continue
                try:
                    ids = frame_ids(str(f))
                except RuntimeError:
                    ids = []  # an audio rendition
                if ids:
                    video.append({**e, 'first': ids[0], 'count': len(ids), 'contiguous': ids == list(range(ids[0], ids[0] + len(ids)))})
            if len(video) > len(best):
                best = video
        return best

    @staticmethod
    def point_of(frame: int, segments: list[dict]) -> float | None:
        for s in segments:
            if s['first'] <= frame < s['first'] + s['count']:
                return s['start'] + (frame - s['first']) / FPS
        return None

    def latest_view(self, before: int = -1) -> dict:
        views = self.fx.views()
        return views[before] if views else {}

    def lead(self, label: str, view: dict, frame: int, tick: dict) -> dict:
        segments = self.segment_map(view['reply'], view['id'])
        point = self.point_of(frame, segments)
        last = self.num(tick, 'lastUs') / 1e6
        first = self.num(tick, 'firstUs') / 1e6
        result = {
            'label': label, 'frameOnScreen': frame, 'pipelinePoint': point, 'media3LastFrameSeconds': last,
            'media3FirstFrameSeconds': first, 'viewStart': view['reply']['start'], 'viewPosition': view['reply']['position'],
            'presentationDelay': view['reply'].get('presentationDelay', 0), 'segmentsDecoded': len(segments),
            'allSegmentsContiguous': all(s['contiguous'] for s in segments),
        }
        if point is not None:
            result['measuredLead'] = round(last - (point - view['reply']['start']), 4)
        # The first picture after the aligned open: Media3 time of the segment at `position` plus the lead.
        seg = next((s for s in segments if abs(s['start'] - view['reply']['position']) < 0.002), None)
        if seg is not None:
            result['openSegmentFirstFrame'] = seg['first']
            result['firstPictureLead'] = round(first - (view['reply']['position'] - view['reply']['start']), 4)
        self.measurements.append(result)
        return result

    # ------------------------------------------------------------ journeys
    def setup(self):
        lab, fx = self.lab, self.fx
        facts = lab.facts()
        self.check('emulator API 36 and expected form factor', facts['api'] == 36 and facts['leanback'] == self.tv, facts)
        lab.shell('am', 'start', '-n', f'{PACKAGE}/.ui.MainActivity')
        self.wait('Connect to your Lantern', 60)
        self.type_rid('server-address', f"http://10.0.2.2:{fx.ready['port']}")
        self.activate('^Allow unencrypted')
        self.activate('^Continue$')
        node = self.wait('^Connection code', 60, desc=True)
        code = node.get('content-desc').replace('Connection code ', '').replace(' ', '')
        self.check('household manager approves the pairing code', fx.send({'cmd': 'approve', 'code': code}).get('ok') is True)
        self.wait('Who’s watching', 60)
        self.select_profile('Viewer')
        self.wait('^Profile: Viewer', 60, desc=True)
        return facts

    def measure(self, channel: str, label: str, continuation: bool):
        """Pause from live, resume, a paused snapshot frame, -30 s, optional continuation, Return to live."""
        fx = self.fx
        before = fx.state()
        self.watch(channel)
        self.window_at_least(48)
        leases = [l for l in fx.leases() if l['released'] is None]
        self.check(f'{label}: one lease for the visit', len(leases) == 1, leases)
        lease = leases[0]
        hb0 = lease['heartbeats']
        # Pause from live: the picture freezes at once; the matching retained point is reserved.
        self.press('pause')
        time.sleep(2)
        live_frame = self.shown_frame(f'{label}-paused-live')
        tick = self.wait_tick(lambda r: r['paused'] == 'true' and r['held'] not in ('null', None), 'a reserved paused point', 30)
        held = self.num(tick, 'held')
        time.sleep(12)
        lease = next(l for l in fx.leases() if l['id'] == lease['id'])
        state = fx.state()
        self.check(f'{label}: paused from live, the lease is renewed while paused and nothing is written',
                   lease['heartbeats'] > hb0 and sum(state['progressRows'].values()) == sum(before['progressRows'].values()),
                   {'heartbeats': [hb0, lease['heartbeats']], 'progress': state['progressRows']})
        # Resume opens the reserved point as a snapshot; pause again to read its picture.
        views0 = len(fx.views())
        self.press('play')
        self.wait_tick(lambda r: r['mode'] == 'view' and r['firstUs'] != '-1' and r['playing'] == 'true', 'the resumed snapshot', 60)
        view = fx.views()[-1]
        self.check(f'{label}: Resume opened exactly the reserved point', len(fx.views()) == views0 + 1 and abs(view['reply']['position'] - held) < 0.002,
                   {'held': held, 'view': view['reply']})
        time.sleep(1.5)
        self.press('pause')
        time.sleep(2.5)
        tick = self.wait_tick(lambda r: r['mode'] == 'view' and r['playing'] == 'false', 'a paused snapshot', 20)
        self.check(f'{label}: pausing inside a snapshot raises no notice', self.lab.find_id('player-message') is None, self.texts()[:6])
        frame = self.shown_frame(f'{label}-paused-view')
        a = self.lead(f'{label}: paused after resume', view, frame, self.tick())
        segs = self.segment_map(view['reply'], view['id'])
        resumed = next((s['first'] for s in segs if abs(s['start'] - view['reply']['position']) < 0.002), None)
        a['pauseFromLiveFrame'] = live_frame
        a['resumeFirstFrame'] = resumed
        a['pauseResumeRepeatSeconds'] = None if resumed is None else round((live_frame - resumed) / FPS, 3)
        self.check(f'{label}: the paused snapshot picture is the served frame at Media3’s time (lead measured)', 'measuredLead' in a, a)
        # -30 s inside the snapshot (or a new snapshot): keyframe accurate on the pipeline clock.
        self.press('back30')
        time.sleep(3)
        self.press('pause')
        time.sleep(2.5)
        self.wait_tick(lambda r: r['playing'] == 'false', 'paused after -30 s', 20)
        view_b = fx.views()[-1]
        frame_b = self.shown_frame(f'{label}-paused-back30')
        b = self.lead(f'{label}: paused after -30 s', view_b, frame_b, self.tick())
        self.check(f'{label}: -30 s moved back about 30 s of source pictures', b.get('pipelinePoint') is not None and a.get('pipelinePoint') is not None and
                   20 <= a['pipelinePoint'] - b['pipelinePoint'] <= 36, {'before': a.get('pipelinePoint'), 'after': b.get('pipelinePoint')})
        if continuation:
            first = fx.views()[-1]
            count = len(fx.views())
            self.press('play')
            deadline = time.monotonic() + 120
            while time.monotonic() < deadline and len(fx.views()) == count:
                time.sleep(2)
            nxt = fx.views()[-1]
            ok = nxt['id'] != first['id'] and nxt['request'] == {'at': first['reply']['end']} and abs(nxt['reply']['position'] - first['reply']['end']) < 0.002
            old = self.segment_map(first['reply'], first['id'])
            self.wait_tick(lambda r: r['mode'] == 'view' and r['firstUs'] != '-1', 'the continued snapshot', 60)
            new = self.segment_map(nxt['reply'], nxt['id'])
            last_old = next((s for s in old if abs(s['start'] + s['duration'] - first['reply']['end']) < 0.002), None)
            first_new = next((s for s in new if abs(s['start'] - nxt['reply']['position']) < 0.002), None)
            rows = self.log()
            runs = [r for r in rows if r.get('event') == 'tick' and r.get('mode') == 'view']
            ended_run = max((int(r['run']) for r in runs if int(r['run']) < int(runs[-1]['run'])), default=None)
            # The old instance's own end event carries its last rendered picture and counters.
            old_last = [r for r in rows if r.get('event') == 'ended' and ended_run is not None and int(r['run']) == ended_run]
            detail = {'request': nxt['request'], 'previousEnd': first['reply']['end'], 'nextPosition': nxt['reply']['position'],
                      'lastServedFrameBeforeEnd': None if not last_old else last_old['first'] + last_old['count'] - 1,
                      'firstServedFrameAfter': None if not first_new else first_new['first'],
                      'oldRunLastFrameSeconds': None if not old_last else self.num(old_last[-1], 'lastUs') / 1e6,
                      'oldRunDropped': None if not old_last else old_last[-1].get('dropped'),
                      'newRunFirstFrameSeconds': self.num(self.tick(), 'firstUs') / 1e6,
                      'newRunStart': nxt['reply']['start'],
                      'expectedOldRunLastFrameSeconds': round(first['reply']['end'] - first['reply']['start'] - 1 / FPS + b.get('measuredLead', 0), 4),
                      'expectedNewRunFirstFrameSeconds': round(nxt['reply']['position'] - nxt['reply']['start'] + b.get('measuredLead', 0), 4)}
            detail['oldRunRendered'] = None if not old_last else old_last[-1].get('rendered')
            detail['oldRunSkipped'] = None if not old_last else old_last[-1].get('skipped')
            contiguous = last_old is not None and first_new is not None and detail['firstServedFrameAfter'] == detail['lastServedFrameBeforeEnd'] + 1
            # Media3 rendered the old snapshot's last picture and opened the next at its keyframe.
            exact = bool(old_last) and abs(detail['oldRunLastFrameSeconds'] - detail['expectedOldRunLastFrameSeconds']) < 0.002 and \
                abs(detail['newRunFirstFrameSeconds'] - detail['expectedNewRunFirstFrameSeconds']) < 0.002
            detail['media3EdgesExact'] = exact
            self.check(f'{label}: natural end continued from the snapshot’s own end, next source picture exactly once', ok and contiguous, detail)
            self.measurements.append({'label': f'{label}: continuation', **detail})
        (self.report / f'{self.kind}-{label}-timeshift.log').write_text('\n'.join(r['raw'] for r in self.log()) + '\n')
        # Return to live drops the snapshot and reattaches the ordinary lease URL.
        events0 = len(fx.events())
        self.press('live')
        self.wait_tick(lambda r: r['mode'] == 'live' and r['paused'] == 'false' and int(r['rendered']) > 3, 'ordinary live again', 60)
        later = fx.events()[events0:]
        self.check(f'{label}: Return to live dropped the snapshot and resumed the lease’s ordinary URL',
                   any(e['kind'] == 'timeshift-delete' and e['status'] == 200 for e in later) and any(e['kind'] == 'live-media' and e['status'] == 200 for e in later))
        state = fx.state()
        self.check(f'{label}: one slot, one session and one source connection through every reopen',
                   len(state['slots']) == 1 and state['sessions'] == 1 and len([l for l in fx.leases() if l['released'] is None]) == 1,
                   {'slots': state['slots'], 'sessions': state['sessions'], 'raw': state['rawConnections'][-3:]})
        self.leave()
        released = next(l for l in fx.leases() if l['id'] == lease['id'])
        self.check(f'{label}: Back released the visit’s lease once', released['released'] is not None and fx.state()['sessions'] == 0)
        after = fx.state()
        self.check(f'{label}: no progress or history was written', after['progressRows'] == before['progressRows'], after['progressRows'])
        self.lab.key('KEYCODE_BACK')
        time.sleep(1)

    def expiry(self, channel: str):
        """A paused point leaves the window: its picture is really cleared and choices persist."""
        fx = self.fx
        fx.send({'cmd': 'setting', 'minutes': '1'})
        self.watch(channel)
        self.window_at_least(40)
        for _ in range(4):
            self.press('back30')
            time.sleep(3)
            if any('oldest point still in the pause buffer' in t for t in self.texts()):
                break
        self.press('pause')
        time.sleep(2)
        self.shown_frame('expiry-paused')
        tick = self.wait_tick(lambda r: r['recovery'] == 'true', 'expiry recovery', 60)
        time.sleep(1.5)
        cleared = self.picture_cleared('expiry-cleared')
        texts = self.texts()
        self.check('expired paused point: picture cleared (surface destroyed, no source picture)', tick['surface'] == 'false' and cleared['topLuma'] < 12 and cleared['bottomLuma'] < 12,
                   {'tick': {k: tick.get(k) for k in ['surface', 'mode', 'recovery']}, **cleared})
        self.check('expired paused point offers Oldest available and Return to live', 'Oldest available' in texts and 'Return to live' in texts and
                   any('no longer in the pause buffer' in t for t in texts), texts[:12])
        if self.tv:
            self.check('remote focus moved to the first recovery choice', self.ctl()['chips']['Oldest available']['focused'])
        time.sleep(12)
        self.check('recovery choices survive later heartbeats; nothing resumed', 'Oldest available' in self.texts() and self.tick()['recovery'] == 'true'
                   and self.tick()['mode'] in ('live', 'view') and self.tick()['surface'] == 'false')
        # Media keys cannot resume an expired point.
        if self.tv:
            self.lab.shell('input', 'keyevent', 'KEYCODE_MEDIA_PLAY')
            time.sleep(1.5)
            self.check('Play cannot resume an expired point', self.tick()['recovery'] == 'true' and any('Choose Oldest available' in t for t in self.texts()))
        # The oldest point keeps moving: a prune can win the race against Media3's first fetch.
        # A failed prepare must keep the choices; the viewer simply chooses again.
        attempts = []
        for _ in range(4):
            views0 = len(fx.views())
            self.press('oldest')
            try:
                self.wait_tick(lambda r: r['mode'] == 'view' and r['recovery'] == 'false' and r['surface'] == 'true' and r['firstUs'] != '-1', 'the oldest point', 25)
                attempts.append('shown')
                break
            except EA.Failed:
                tick = self.tick()
                attempts.append({'recoveryKept': tick.get('recovery') == 'true', 'surface': tick.get('surface'),
                                 'media410': any(e['kind'] == 'view-media' and e['status'] == 410 for e in fx.events()[-40:])})
                self.check('a failed Oldest prepare keeps the recovery choices and a cleared picture', tick.get('recovery') == 'true' and tick.get('surface') == 'false', attempts[-1])
        v = fx.views()[-1]
        self.check('Oldest available opened exactly the window’s oldest point', attempts[-1] == 'shown' and len(fx.views()) == views0 + 1 and v['request'] == {'oldest': True} and v['reply']['position'] == v['reply']['oldest'], attempts)
        self.press('live')
        self.wait_tick(lambda r: r['mode'] == 'live' and r['recovery'] == 'false', 'live after recovery', 60)
        self.leave()
        fx.send({'cmd': 'setting', 'minutes': '2'})
        self.lab.key('KEYCODE_BACK')
        time.sleep(1)

    def revocations(self, channel: str):
        """Restriction while paused, buffer turned off, a delayed late grant, lease loss and hiding."""
        fx = self.fx
        self.watch(channel)
        self.window_at_least(40)
        self.press('back30')
        self.wait_tick(lambda r: r['mode'] == 'view' and r['firstUs'] != '-1', 'a snapshot', 60)
        self.press('pause')
        time.sleep(2)
        self.shown_frame('restricted-paused')
        fx.send({'cmd': 'restrict', 'ageLimit': 12})
        tick = self.wait_tick(lambda r: r['recovery'] == 'true', 'restriction recovery', 30)
        cleared = self.picture_cleared('restricted-cleared')
        texts = self.texts()
        self.check('a restriction while paused clears the buffered picture and offers only Return to live',
                   tick['surface'] == 'false' and cleared['topLuma'] < 12 and 'Return to live' in texts and 'Oldest available' not in texts and
                   any('profiles without content limits' in t for t in texts), {'texts': texts[:12], **cleared})
        self.press('return')
        tick = self.wait_tick(lambda r: r['mode'] == 'live' and r['recovery'] == 'false' and int(r['rendered']) > 3, 'restricted ordinary live', 60)
        shown = self.shown_texts()
        self.check('the restricted profile keeps honest ordinary live with the reason', tick['reason'] == 'restricted' and
                   any(t.startswith('Live only · Pause and rewind are available only on profiles') for t in shown), shown[:10])
        # Controls refuse with the reason instead of acting.
        views0 = len(fx.views())
        if self.tv:
            self.lab.shell('input', 'keyevent', 'KEYCODE_MEDIA_REWIND')
        else:
            self.check('−30 s is disabled while restricted', not self.enabled('−30s'))
        time.sleep(2)
        self.check('no snapshot is requested for a restricted profile', len(fx.views()) == views0)
        fx.send({'cmd': 'restrict', 'ageLimit': None})
        # The provider sampler stopped with its only entitled viewer: it says so until a new tune.
        tick = self.wait_tick(lambda r: r['reason'] != 'restricted', 'the reason after the limit is removed', 40)
        self.check('after the limit is removed the lease reports the server’s honest state (no silent buffer)',
                   tick['available'] == 'true' or (tick['reason'] == 'restart' and tick['recovery'] == 'false' and tick['mode'] == 'live'),
                   {k: tick.get(k) for k in ['available', 'reason', 'mode']})
        if tick['available'] != 'true':
            self.leave()
            self.lab.shell('logcat', '-c', check=False)
            self.activate('^Watch live$', timeout=40)
            self.wait_tick(lambda r: r['mode'] == 'live' and int(r['rendered']) >= 10, 'a new tune', 150)
            self.window_at_least(40)
        # Buffer authority lost while playing a snapshot.
        self.press('back30')
        self.wait_tick(lambda r: r['mode'] == 'view' and r['firstUs'] != '-1', 'another snapshot', 60)
        fx.send({'cmd': 'setting', 'minutes': None})
        tick = self.wait_tick(lambda r: r['recovery'] == 'true', 'buffer-off recovery', 30)
        self.check('turning the buffer off clears the snapshot picture and offers Return to live', tick['surface'] == 'false' and
                   any('not turned on' in t for t in self.texts()), self.texts()[:10])
        fx.send({'cmd': 'setting', 'minutes': '2'})
        self.press('return')
        self.wait_tick(lambda r: r['mode'] == 'live' and int(r['rendered']) > 3, 'ordinary live after buffer off', 60)
        self.leave()
        self.lab.key('KEYCODE_BACK')
        time.sleep(1)

    def late_and_lifecycle(self, channel: str):
        fx = self.fx
        # Duplicate presses while busy create one snapshot.
        self.watch(channel)
        self.window_at_least(40)
        views0 = len(fx.views())
        fx.send({'cmd': 'delay', 'match': '^POST /api/tv/timeshift/', 'ms': 2500, 'after': True})
        if self.tv:
            self.lab.shell('input', 'keyevent', 'KEYCODE_MEDIA_REWIND', 'KEYCODE_MEDIA_REWIND', 'KEYCODE_MEDIA_REWIND')
        else:
            b = self.controls()['chips']['−30s']
            x, y = b['x'], b['y']
            self.lab.shell('input', 'tap', str(x), str(y), '&&', 'input', 'tap', str(x), str(y), '&&', 'input', 'tap', str(x), str(y))
        self.wait_tick(lambda r: r['mode'] == 'view' and r['firstUs'] != '-1', 'the single snapshot', 60)
        time.sleep(2)
        self.check('repeated presses while busy create exactly one snapshot', len(fx.views()) == views0 + 1, len(fx.views()) - views0)
        # Back while a snapshot grant is delayed: nothing attaches; the lease closes once.
        fx.send({'cmd': 'delay', 'match': '^POST /api/tv/timeshift/', 'ms': 6000, 'after': True})
        events0 = len(fx.events())
        self.press('back30')
        time.sleep(0.8)
        self.leave_player(lambda: self.surface() is not None, settle=0)
        self.wait('^Watch live$', 30)
        time.sleep(9)
        later = fx.events()[events0:]
        back_at = next((e['t'] for e in later if e['kind'] == 'lease-release'), None)
        delivered = next((e['t'] for e in later if e['kind'] == 'timeshift-post-reply-delivered'), None)
        media_after = [e for e in later if back_at is not None and e['t'] > back_at and e['kind'] in ('view-media', 'live-media')]
        opens_after = [r for r in self.log() if r.get('event') in ('open-view', 'open-live')][-1:]
        self.check('a snapshot grant delivered after Back is never attached and nothing plays afterwards',
                   back_at is not None and delivered is not None and delivered > back_at and not media_after and fx.state()['sessions'] == 0,
                   {'releasedAt': back_at, 'grantDeliveredAt': delivered, 'mediaAfter': len(media_after), 'lastOpen': [o.get('event') for o in opens_after]})
        # A delayed lease close followed by a new visit: the new player is never replaced or left invisible.
        fx.send({'cmd': 'delay', 'match': '^DELETE /api/tv/session/', 'ms': 7000, 'after': True})
        self.lab.shell('logcat', '-c', check=False)
        self.activate('^Watch live$', timeout=40)
        self.wait_tick(lambda r: r['mode'] == 'live' and int(r['rendered']) >= 5, 'visit A', 120)
        self.leave_player(lambda: self.surface() is not None)
        self.wait('^Watch live$', 30)
        self.activate('^Watch live$', timeout=40)
        time.sleep(12)
        tick = self.tick()
        open_leases = [l for l in fx.leases() if l['released'] is None]
        self.check('a delayed close never replaces or hides the newer visit', len(open_leases) == 1 and tick.get('mode') == 'live' and
                   int(tick.get('rendered', 0)) > 50 and tick.get('surface') == 'true' and self.lab.find('^Watch live$') is None,
                   {'open': open_leases, 'tick': {k: tick.get(k) for k in ['instance', 'run', 'rendered', 'surface']}})
        # Hiding closes live and clears the picture; returning needs an explicit Watch live.
        self.press('back30')
        self.wait_tick(lambda r: r['mode'] == 'view' and r['firstUs'] != '-1', 'a snapshot before hiding', 60)
        self.press('pause')
        time.sleep(1)
        self.lab.key('KEYCODE_HOME')
        time.sleep(5)
        state = fx.state()
        events0 = len(fx.events())
        time.sleep(8)
        quiet = [e for e in fx.events()[events0:] if e['kind'] not in ('other',)]
        self.check('hiding closed the lease and nothing renews or plays while hidden', state['sessions'] == 0 and not quiet, quiet[:5])
        self.lab.shell('am', 'start', '-n', f'{PACKAGE}/.ui.MainActivity')
        self.wait('stopped when Lantern was hidden', 30)
        time.sleep(3)
        self.check('returning shows the reason and nothing re-tunes by itself', fx.state()['sessions'] == 0)
        # Losing the lease on the server stops the visit with no automatic retune.
        starts0 = len([e for e in fx.events() if e['kind'] == 'lease-start'])
        self.activate('^Watch live$', timeout=40)
        self.wait_tick(lambda r: r['mode'] == 'live' and int(r['rendered']) >= 5, 'a visit to revoke', 120)
        fx.send({'cmd': 'release-leases'})
        self.wait('expired|stopped|Playback failed', 40)
        time.sleep(12)
        starts = len([e for e in fx.events() if e['kind'] == 'lease-start'])
        self.check('a lease lost on the server stops playback with no automatic retune', starts == starts0 + 1 and fx.state()['sessions'] == 0, {'starts': [starts0, starts]})
        self.lab.key('KEYCODE_BACK')
        time.sleep(1)

    def preemption(self, channel: str, other: str):
        """A recording that needs the tuner stops live; nothing reclaims it."""
        fx = self.fx
        fx.send({'cmd': 'tuners', 'value': 1})
        policy = fx.send({'cmd': 'policy', 'mode': 'preempt'})
        self.check('the household allows recordings to stop live TV', policy.get('ok') is True, policy)
        self.watch(channel)
        self.window_at_least(20)
        self.press('back30')
        self.wait_tick(lambda r: r['mode'] == 'view', 'a snapshot before the recording', 60)
        starts0 = len([e for e in fx.events() if e['kind'] == 'lease-start'])
        rec = fx.send({'cmd': 'record', 'channel': other, 'seconds': 20})
        self.wait('scheduled recording needed this channel|tuner', 40)
        time.sleep(10)
        starts = len([e for e in fx.events() if e['kind'] == 'lease-start'])
        self.check('a recording that needs the tuner stops live and nothing re-tunes', rec.get('ok') and starts == starts0 and 'Retry' in self.texts(),
                   {'record': rec, 'starts': [starts0, starts], 'texts': self.texts()[:6]})
        deadline = time.monotonic() + 90
        while time.monotonic() < deadline and any(s in ('scheduled', 'recording') for s in fx.state()['recordings']):
            time.sleep(2)
        fx.send({'cmd': 'policy', 'mode': 'share'})
        fx.send({'cmd': 'tuners', 'value': 2})
        self.lab.key('KEYCODE_BACK')
        time.sleep(1)
        self.lab.key('KEYCODE_BACK')
        time.sleep(1)

    def audio_choice(self, channel: str):
        """The selected audio language survives snapshot reopens and Return to live."""
        fx = self.fx
        self.watch(channel)
        self.window_at_least(40)
        self.chip('Audio')
        picked = self.dialog_pick(1)
        tick = self.wait_tick(lambda r: r['audio'] in ('por', 'pt'), 'the chosen audio language', 30)
        self.press('back30')
        tick = self.wait_tick(lambda r: r['mode'] == 'view' and r['firstUs'] != '-1' and r['audio'] not in ('null', None), 'the snapshot audio', 60)
        self.check('the chosen audio language carries into the snapshot reopen', tick['audio'] in ('por', 'pt') and tick['audioTracks'] == '2', {'picked': picked, **{k: tick.get(k) for k in ['audio', 'audioTracks']}})
        self.press('live')
        tick = self.wait_tick(lambda r: r['mode'] == 'live' and r['audio'] not in ('null', None) and int(r['rendered']) > 3, 'live audio', 60)
        self.check('…and into Return to live', tick['audio'] in ('por', 'pt'), tick.get('audio'))
        self.leave()
        self.lab.key('KEYCODE_BACK')
        time.sleep(1)

    def profile_switch(self, channel: str):
        fx = self.fx
        self.watch(channel)
        time.sleep(2)
        fx.send({'cmd': 'switch-native-profile', 'profile': 'kids'})
        self.wait('Choose your profile again|Who’s watching', 60)
        time.sleep(3)
        self.check('a profile switch on the server ends the visit; nothing keeps playing', fx.state()['sessions'] == 0 and self.tick().get('event') == 'tick')
        self.activate('^Viewer$')
        self.wait('^Profile: Viewer', 60, desc=True)

    def run(self):
        facts = self.setup()
        plan = os.environ.get('LANTERN_TIMESHIFT_PLAN', 'full').split(',')
        every = 'full' in plan or 'measure' in plan
        if every or 'm-native' in plan:
            self.measure('Native One', 'native-adaptive', continuation=True)
        if every or 'm-copy' in plan:
            self.fx.send({'cmd': 'mode', 'value': 'copy'})
            self.measure('Native Two', 'native-copy', continuation=not self.tv)
            self.fx.send({'cmd': 'mode', 'value': 'adaptive'})
        if every or 'm-plain' in plan:
            self.measure('Provider Plain', 'provider-plain', continuation=not self.tv)
        if every or 'm-bframes' in plan:
            self.measure('Provider Reorder', 'provider-bframes', continuation=True)
        if every or 'm-fmp4' in plan:
            self.measure('Provider Fragmented', 'provider-fmp4', continuation=not self.tv)
        if 'expiry' in plan or 'full' in plan:
            self.expiry('Provider Plain')
        if 'revocation' in plan or 'full' in plan:
            self.revocations('Provider Reorder')
        if 'late' in plan or 'full' in plan:
            self.late_and_lifecycle('Provider Plain')
        if ('audio' in plan or 'full' in plan) and not self.tv:
            self.audio_choice('Native One')
        if ('preempt' in plan or 'full' in plan) and not self.tv:
            self.preemption('Provider Plain', 'Native One')
        if 'profile' in plan or 'full' in plan:
            self.profile_switch('Provider Fragmented')
        state = self.fx.state()
        events = self.fx.events()
        unreleased = [l for l in self.fx.leases() if l['released'] is None]
        # A lease the server already ended (profile switch, revocation) is refused at its release: the
        # app still sent exactly one release for it; the server's own session table is the authority.
        attempts = {l['id']: [e['status'] for e in events if e['kind'] == 'lease-release' and e['path'].endswith(l['id']) or
                              (e['kind'] == 'lease-release' and l['id'] in e['path'])] for l in unreleased}
        self.check('every lease ended on the server; no session remains', state['sessions'] == 0 and state['liveViewers'] == 0,
                   {'unreleasedByApp': unreleased, 'releaseAttempts': attempts})
        self.check('no progress or history rows for any live visit', sum(state['progressRows'].values()) == 0, state['progressRows'])
        return {'facts': facts}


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
    scratch = Path(tempfile.mkdtemp(prefix='lantern-android-timeshift-', dir=SCRATCH_ROOT))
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
        result['measurements'] = journey.measurements
        logcat = lab.shell('logcat', '-d', '-v', 'brief', 'LanternTimeshift:I', 'LanternPlayback:I', 'Lantern:V', 'AndroidRuntime:E', 'ExoPlayerImplInternal:E', '*:S', check=False, timeout=60)
        (report / f'{args.kind}-logcat.log').write_text(CODE.sub('[code]', L.redact(logcat)) + '\n')
        result['crashes'] = logcat.count('FATAL EXCEPTION')
        (report / f'{args.kind}-fixture-events.json').write_text(json.dumps(fx.events(), indent=0) + '\n')
        (report / f'{args.kind}-fixture-views.json').write_text(json.dumps(fx.views(), indent=1) + '\n')
        (report / f'{args.kind}-fixture-leases.json').write_text(json.dumps(fx.leases(), indent=1) + '\n')
        (report / f'{args.kind}-fixture-state.json').write_text(json.dumps(fx.state(), indent=1) + '\n')
        if os.environ.get('LANTERN_KEEP_CAPTURE') and fx.capture.exists():
            shutil.copytree(fx.capture, report / f'{args.kind}-capture', dirs_exist_ok=True)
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
