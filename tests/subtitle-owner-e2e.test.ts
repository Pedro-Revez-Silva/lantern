/**
 * Cross-repository acceptance with the REAL Subtitler CLI and Python owner
 * (scoped-requests-v1) on a synthetic owner catalogue. Only operations that need
 * no model, provider, decoder or paid API run here: capabilities, preview,
 * cancel, status and a reviewed problem report (archive + rejection).
 *
 * Opt-in (it needs a built binary and the owner's Python dependencies):
 *   LANTERN_SUBTITLE_OWNER_E2E_BINARY=/abs/subtitler
 *   LANTERN_SUBTITLE_OWNER_E2E_PYTHON=/abs/venv/bin/python
 *   LANTERN_SUBTITLE_OWNER_E2E_MANAGER=/abs/subtitler/manager
 * Without them the test reports itself skipped; a skip proves nothing.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { handleRequest } from '../src/server/http.ts'
import { scanLibrary } from '../src/server/library.ts'
import { subtitleOwnerRunSettled } from '../src/server/subtitle-owner.ts'
import {
  OWNER_SCHEMA,
  captionBytes,
  evidenceFixture,
  mediaBytes,
  ownerFingerprint,
} from './helpers/subtitle-evidence.ts'

const binary = process.env.LANTERN_SUBTITLE_OWNER_E2E_BINARY,
  python = process.env.LANTERN_SUBTITLE_OWNER_E2E_PYTHON,
  managerDir = process.env.LANTERN_SUBTITLE_OWNER_E2E_MANAGER
const sha = async (path: string) =>
  createHash('sha256')
    .update(await readFile(path))
    .digest('hex')

test(
  'real owner: report withdraws exactly the reviewed caption; preview/cancel bind exactly',
  {
    skip: !binary || !python || !managerDir ? 'real Subtitler binary/python not configured' : false,
  },
  async () => {
    const options = { command: binary!, config: '', state: '' }
    const fx = await evidenceFixture('owner-e2e', {
      evidence: 'none',
      store: { subtitleOwner: options },
    })
    try {
      const media = await mediaBytes(join(fx.root, 'Fixture.Film.2026.mp4'), 'film')
      const stem = media.slice(0, -4)
      const en = await captionBytes(`${stem}.subtitler.en.srt`, 'Hello.')
      const pt = await captionBytes(`${stem}.subtitler.pt-PT.pt.srt`, 'Olá.')
      await scanLibrary(fx.store)
      const file = fx.store.one('SELECT * FROM files WHERE path=?', media)!
      fx.store.run('UPDATE titles SET age_rating=12 WHERE id=?', file.title_id)
      const captions = fx.store.all('SELECT id,language FROM subtitles WHERE file_id=?', file.id)
      const enId = captions.find((c) => c.language === 'en')!.id
      // A synthetic owner catalogue: the owner's schema, one media row, two captions,
      // an unrelated queued job, a setting and a paid reservation that must survive.
      const db = new DatabaseSync(fx.catalogue)
      db.exec('PRAGMA journal_mode=WAL')
      db.exec(OWNER_SCHEMA)
      db.exec(
        "CREATE TABLE IF NOT EXISTS work_queue(path TEXT, kind TEXT, fingerprint TEXT, state TEXT DEFAULT 'queued', available REAL DEFAULT 0, priority INTEGER DEFAULT 0, resource TEXT DEFAULT 'disk', last_run REAL DEFAULT 0, PRIMARY KEY(path,kind));" +
          'CREATE TABLE IF NOT EXISTS paid_ledger(id INTEGER PRIMARY KEY, day TEXT, operation TEXT, reserved REAL);',
      )
      const fp = ownerFingerprint(media)
      db.prepare('INSERT INTO media(path,fingerprint,item,status) VALUES (?,?,?,?)').run(
        media,
        fp,
        JSON.stringify({ Path: media, Source: 'radarr', Title: 'Fixture' }),
        'managed',
      )
      const enSha = await sha(en),
        ptSha = await sha(pt)
      for (const [lang, output, value, derived] of [
        ['en', en, enSha, null],
        ['pt-PT', pt, ptSha, enSha],
      ] as const)
        db.prepare('INSERT INTO captions VALUES (?,?,?,?,?)').run(
          media,
          fp,
          lang,
          value,
          JSON.stringify({
            output,
            sha: value,
            source_id: `provider:${lang}`,
            input_sha: 'f'.repeat(64),
            content: { status: 'verified_samples' },
            timing: { method: 'sampled_word_timestamps' },
            ...(derived ? { derived_from_sha: derived } : {}),
          }),
        )
      db.exec(
        "INSERT INTO work_queue(path,kind,fingerprint) VALUES ('/elsewhere/Other.mkv','files','1:2:3:4');" +
          'INSERT INTO settings VALUES (\'required_languages\',\'["en","pt-PT"]\');' +
          "INSERT INTO paid_ledger(day,operation,reserved) VALUES ('2026-11-10','translate',0.1);",
      )
      db.close()
      const unrelated = () => {
        const owner = new DatabaseSync(fx.catalogue, { readOnly: true })
        try {
          return JSON.stringify([
            owner.prepare('SELECT * FROM work_queue ORDER BY path').all(),
            owner.prepare("SELECT * FROM settings WHERE key NOT LIKE 'scheduler_%'").all(),
            owner.prepare('SELECT * FROM paid_ledger').all(),
            owner.prepare('SELECT * FROM feedback').all(),
            owner.prepare("SELECT * FROM captions WHERE language='pt-PT'").all(),
          ])
        } finally {
          owner.close()
        }
      }
      const before = unrelated()
      const config = join(fx.scratch, 'subtitler.yaml')
      await writeFile(
        config,
        [
          'telemetry:',
          '  enabled: false',
          'subtitles:',
          '  required_languages: [en, pt-PT]',
          'management:',
          '  enabled: true',
          `  state_dir: ${fx.state}`,
          `  quarantine_dir: ${join(fx.scratch, 'owner-archive')}`,
          `  python: ${python}`,
          `  script: ${join(managerDir!, 'manager.py')}`,
          '  verify_words: true',
          '  requests:',
          '    enabled: true',
          '',
        ].join('\n'),
      )
      Object.assign(options, { config, state: join(fx.scratch, 'owner-locks') })
      const call = (path: string, method = 'GET', body?: unknown) =>
        handleRequest(
          fx.store,
          new Request(`http://lantern.local/api/manage/subtitle-owner${path}`, {
            method,
            headers: {
              Cookie: `lantern_device=${fx.raw}`,
              Origin: 'http://lantern.local',
              'Content-Type': 'application/json',
              'X-Lantern-Request': '1',
              'X-Lantern-Profile': fx.profile().id,
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          }),
        )
      const ok = async (response: Response, status: number) => {
        const text = await response.text()
        assert.equal(response.status, status, text)
        return JSON.parse(text)
      }
      const status = await ok(await call(''), 200)
      assert.deepEqual([status.available, status.languages], [true, ['en', 'pt-PT']])
      await ok(
        await call('/policy', 'POST', { state: 'on', expectedRevision: status.policy.revision }),
        200,
      )
      // Preview of a generation binds exactly and is cancelled without any run.
      const generate = await ok(
        await call('/reviews', 'POST', {
          requestId: '1'.repeat(32),
          titleId: file.title_id,
          episodeId: null,
          fileId: file.id,
          action: 'generate',
          language: 'pt-PT',
          captionId: null,
          reason: 'missing',
          methods: ['existing', 'providers'],
          paid: { allowed: false, ceilingMicrousd: '0' },
        }),
        409, // The owner already holds an accepted pt-PT caption at its destination.
      )
      assert.match(generate.error, /already/)
      const report = await ok(
        await call('/reviews', 'POST', {
          requestId: '2'.repeat(32),
          titleId: file.title_id,
          episodeId: null,
          fileId: file.id,
          action: 'report',
          language: 'en',
          captionId: enId,
          reason: 'wrong_text',
          methods: [],
          paid: { allowed: false, ceilingMicrousd: '0' },
        }),
        201,
      )
      assert.deepEqual(
        report.affected.map((a: { language: string; effect: string }) => [a.language, a.effect]),
        [
          ['en', 'withdraw'],
          ['pt-PT', 'unchanged'],
        ],
      )
      await ok(
        await call(`/requests/${report.id}/confirm`, 'POST', {
          digest: report.digest,
          acknowledge: true,
          paidAcknowledge: false,
        }),
        202,
      )
      await subtitleOwnerRunSettled(fx.store, report.id)
      const done = await ok(await call(`/requests/${report.id}`), 200)
      assert.deepEqual([done.state, done.outcome, done.held], ['completed', 'reported', false])
      assert.ok(!existsSync(en))
      assert.equal(await sha(pt), ptSha)
      const archived = readdirSync(join(fx.scratch, 'owner-archive', 'subtitles'), {
        recursive: true,
      })
        .map(String)
        .filter((name) => name.endsWith('.srt'))
      // The verified archive copy and the retained withdrawn original inode.
      assert.deepEqual(archived.map((name) => name.includes('-displaced-')).sort(), [false, true])
      assert.equal(unrelated(), before)
      assert.equal(Number(fx.store.one('SELECT COUNT(*) n FROM media_claims')!.n), 0)
      assert.ok(statSync(media).isFile())
      await scanLibrary(fx.store)
      assert.deepEqual(
        fx.store
          .all('SELECT language FROM subtitles WHERE file_id=?', file.id)
          .map((r) => r.language),
        ['pt-PT'],
      )
    } finally {
      fx.store.close()
      await rm(fx.scratch, { recursive: true, force: true })
    }
  },
)

test(
  'real owner: a scoped generation runs the real media tools under the guard and publishes nothing unverifiable',
  {
    skip: !binary || !python || !managerDir ? 'real Subtitler binary/python not configured' : false,
  },
  async () => {
    const options = { command: binary!, config: '', state: '' }
    const fx = await evidenceFixture('owner-e2e-generate', {
      evidence: 'none',
      store: { subtitleOwner: options },
    })
    try {
      // Real media: 60 s of video and a SILENT English-tagged dialogue track, so
      // timing alignment can never be established and the outcome is definite.
      const media = join(fx.root, 'Fixture.Quiet.2026.mkv')
      const made = spawnSync(
        'ffmpeg',
        [
          '-y',
          '-hide_banner',
          '-loglevel',
          'error',
          '-f',
          'lavfi',
          '-i',
          'anullsrc=r=16000:cl=mono',
          '-f',
          'lavfi',
          '-i',
          'testsrc=size=160x120:rate=5',
          '-t',
          '60',
          '-c:v',
          'libx264',
          '-pix_fmt',
          'yuv420p',
          '-c:a',
          'aac',
          '-metadata:s:a:0',
          'language=eng',
          '-shortest',
          media,
        ],
        { stdio: 'ignore' },
      )
      assert.equal(made.status, 0, 'ffmpeg could not create the synthetic media')
      const cue = (i: number) =>
        `${i + 1}\n00:00:${String(1 + i * 2).padStart(2, '0')},000 --> 00:00:${String(2 + i * 2).padStart(2, '0')},500\nHello friend number ${i}, we should visit the beautiful garden tomorrow.\n`
      const sidecar = `${media.slice(0, -4)}.en.srt`
      await writeFile(sidecar, Array.from({ length: 28 }, (_, i) => cue(i)).join('\n'))
      await scanLibrary(fx.store)
      const file = fx.store.one('SELECT * FROM files WHERE path=?', media)!
      fx.store.run('UPDATE titles SET age_rating=12 WHERE id=?', file.title_id)
      const db = new DatabaseSync(fx.catalogue)
      db.exec('PRAGMA journal_mode=WAL')
      db.exec(OWNER_SCHEMA)
      db.exec(
        "CREATE TABLE IF NOT EXISTS work_queue(path TEXT, kind TEXT, fingerprint TEXT, state TEXT DEFAULT 'queued', available REAL DEFAULT 0, priority INTEGER DEFAULT 0, resource TEXT DEFAULT 'disk', last_run REAL DEFAULT 0, PRIMARY KEY(path,kind));" +
          "INSERT INTO work_queue(path,kind,fingerprint) VALUES ('/elsewhere/Other.mkv','files','1:2:3:4');" +
          'INSERT INTO settings VALUES (\'required_languages\',\'["en","pt-PT"]\');',
      )
      db.prepare('INSERT INTO media(path,fingerprint,item,status) VALUES (?,?,?,?)').run(
        media,
        ownerFingerprint(media),
        JSON.stringify({
          Path: media,
          Source: 'radarr',
          Title: 'Quiet',
          OriginalLanguage: 'English',
        }),
        'needs_attention',
      )
      db.close()
      const snapshot = () => {
        const owner = new DatabaseSync(fx.catalogue, { readOnly: true })
        try {
          return JSON.stringify([
            owner.prepare('SELECT * FROM work_queue ORDER BY path').all(),
            owner.prepare("SELECT * FROM settings WHERE key NOT LIKE 'scheduler_%'").all(),
            owner.prepare('SELECT path,fingerprint,item,status,next_try,checked FROM media').all(),
            owner.prepare('SELECT * FROM captions').all(),
            owner.prepare('SELECT * FROM feedback').all(),
          ])
        } finally {
          owner.close()
        }
      }
      const before = snapshot(),
        mediaBefore = await sha(media),
        sidecarBefore = await sha(sidecar)
      const config = join(fx.scratch, 'subtitler.yaml')
      await writeFile(
        config,
        [
          'telemetry:',
          '  enabled: false',
          `temp_dir: ${join(fx.scratch, 'owner-work')}`,
          'subtitles:',
          '  required_languages: [en, pt-PT]',
          'management:',
          '  enabled: true',
          `  state_dir: ${fx.state}`,
          `  quarantine_dir: ${join(fx.scratch, 'owner-archive')}`,
          `  python: ${python}`,
          `  script: ${join(managerDir!, 'manager.py')}`,
          '  verify_words: false',
          '  requests:',
          '    enabled: true',
          '',
        ].join('\n'),
      )
      Object.assign(options, { config, state: join(fx.scratch, 'owner-locks') })
      const call = (path: string, method = 'GET', body?: unknown) =>
        handleRequest(
          fx.store,
          new Request(`http://lantern.local/api/manage/subtitle-owner${path}`, {
            method,
            headers: {
              Cookie: `lantern_device=${fx.raw}`,
              Origin: 'http://lantern.local',
              'Content-Type': 'application/json',
              'X-Lantern-Request': '1',
              'X-Lantern-Profile': fx.profile().id,
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          }),
        )
      const ok = async (response: Response, status: number) => {
        const text = await response.text()
        assert.equal(response.status, status, text)
        return JSON.parse(text)
      }
      const status = await ok(await call(''), 200)
      assert.deepEqual(status.methods, ['existing', 'providers'])
      await ok(
        await call('/policy', 'POST', { state: 'on', expectedRevision: status.policy.revision }),
        200,
      )
      const review = await ok(
        await call('/reviews', 'POST', {
          requestId: '3'.repeat(32),
          titleId: file.title_id,
          episodeId: null,
          fileId: file.id,
          action: 'generate',
          language: 'en',
          captionId: null,
          reason: 'missing',
          methods: ['existing'],
          paid: { allowed: false, ceilingMicrousd: '0' },
        }),
        201,
      )
      assert.deepEqual(review.affected, [
        { captionId: null, language: 'en', effect: 'publish_new' },
      ])
      await ok(
        await call(`/requests/${review.id}/confirm`, 'POST', {
          digest: review.digest,
          acknowledge: true,
          paidAcknowledge: false,
        }),
        202,
      )
      await subtitleOwnerRunSettled(fx.store, review.id)
      const done = await ok(await call(`/requests/${review.id}`), 200)
      assert.deepEqual(
        [done.state, done.outcome, done.published, done.held, done.paidMicrousd],
        ['failed', 'no_verified_caption', null, false, '0'],
      )
      assert.ok(!existsSync(`${media.slice(0, -4)}.subtitler.en.srt`))
      // The real media tools ran under the scoped guard (audio was extracted).
      assert.ok(
        readdirSync(join(fx.state, 'media-cache'), { recursive: true })
          .map(String)
          .some((name) => name.endsWith('.wav')),
      )
      assert.equal(snapshot(), before)
      assert.equal(await sha(media), mediaBefore)
      assert.equal(await sha(sidecar), sidecarBefore)
      assert.equal(Number(fx.store.one('SELECT COUNT(*) n FROM media_claims')!.n), 0)
      const owner = new DatabaseSync(fx.catalogue, { readOnly: true })
      try {
        const state = owner.prepare('SELECT state FROM scoped_requests WHERE id=?').get(review.id)
        assert.equal(state?.state, 'failed')
        // Only the reviewed language may carry candidate bookkeeping.
        for (const table of ['rejected', 'candidate_reviews'])
          for (const row of owner.prepare(`SELECT language FROM ${table}`).all())
            assert.equal(row.language, 'en')
      } finally {
        owner.close()
      }
    } finally {
      fx.store.close()
      await rm(fx.scratch, { recursive: true, force: true })
    }
  },
)

test(
  'real owner with local stand-ins: identity-safe publication and repair reach the native scanner',
  {
    skip: !binary || !python || !managerDir ? 'real Subtitler binary/python not configured' : false,
  },
  async () => {
    const options = { command: binary!, config: '', state: '' }
    const fx = await evidenceFixture('owner-e2e-publish', {
      evidence: 'none',
      store: { subtitleOwner: options },
    })
    try {
      // Only acquisition, probing/reference and the sampled-word verifier are
      // deterministic stand-ins; every guard, placement, record and receipt is real.
      // "sampled" below is the stand-in verifier's protocol answer, not verified audio.
      const wrapper = join(fx.scratch, 'standin-python')
      await writeFile(
        wrapper,
        [
          `#!${python}`,
          'import os, sys, runpy',
          `sys.path.insert(0, ${JSON.stringify(managerDir)})`,
          'import manager',
          'from test_manager import dialogue',
          'manager.Manager.probe = lambda self, path: ([{"codec_type": "audio", "index": 1, "tags": {"language": "eng"}}], 120)',
          'manager.Manager.reference = lambda *args: None',
          'manager.Manager.local_candidates = lambda *args: iter(())',
          'def candidates(self, item, lang, work):',
          '    self.provider_health = {"local_standin": "searched"}',
          '    cues = dialogue()',
          '    cues[0].text = "Hello friend number %d, we should visit the garden." % os.getpid()',
          '    candidate = work / "local.srt"',
          '    cues.save(str(candidate), format_="srt")',
          '    yield candidate, {"source": "local_standin", "source_id": "local_standin:%s:%d" % (lang, os.getpid())}',
          'manager.Manager.provider_candidates = candidates',
          'manager.Manager.verify_words = lambda *args, **kw: {"status": "verified_samples", "samples": [], "method": "local_standin"}',
          'runpy.run_path(sys.argv[1], run_name="__main__")',
          '',
        ].join('\n'),
        { mode: 0o700 },
      )
      const media = await mediaBytes(join(fx.root, 'Fixture.Published.2026.mp4'), 'published')
      const stem = media.slice(0, -4)
      const pt = await captionBytes(`${stem}.subtitler.pt-PT.pt.srt`, 'Olá.')
      await scanLibrary(fx.store)
      const file = fx.store.one('SELECT * FROM files WHERE path=?', media)!
      fx.store.run('UPDATE titles SET age_rating=12 WHERE id=?', file.title_id)
      const db = new DatabaseSync(fx.catalogue)
      db.exec('PRAGMA journal_mode=WAL')
      db.exec(OWNER_SCHEMA)
      db.exec(
        "CREATE TABLE IF NOT EXISTS work_queue(path TEXT, kind TEXT, fingerprint TEXT, state TEXT DEFAULT 'queued', available REAL DEFAULT 0, priority INTEGER DEFAULT 0, resource TEXT DEFAULT 'disk', last_run REAL DEFAULT 0, PRIMARY KEY(path,kind));" +
          'CREATE TABLE IF NOT EXISTS paid_ledger(id INTEGER PRIMARY KEY, day TEXT, operation TEXT, reserved REAL);' +
          "INSERT INTO work_queue(path,kind,fingerprint) VALUES ('/elsewhere/Other.mkv','files','1:2:3:4');" +
          'INSERT INTO settings VALUES (\'required_languages\',\'["en","pt-PT"]\');' +
          "INSERT INTO paid_ledger(day,operation,reserved) VALUES ('2026-11-10','translate',0.1);",
      )
      db.prepare('INSERT INTO media(path,fingerprint,item,status) VALUES (?,?,?,?)').run(
        media,
        ownerFingerprint(media),
        JSON.stringify({
          Path: media,
          Source: 'radarr',
          Title: 'Published',
          OriginalLanguage: 'English',
        }),
        'managed',
      )
      db.close()
      const unrelated = () => {
        const owner = new DatabaseSync(fx.catalogue, { readOnly: true })
        try {
          return JSON.stringify([
            owner.prepare('SELECT * FROM work_queue ORDER BY path').all(),
            owner.prepare("SELECT * FROM settings WHERE key NOT LIKE 'scheduler_%'").all(),
            owner.prepare('SELECT * FROM paid_ledger').all(),
            owner.prepare('SELECT * FROM feedback').all(),
            owner.prepare("SELECT * FROM captions WHERE language<>'en'").all(),
          ])
        } finally {
          owner.close()
        }
      }
      const before = unrelated(),
        mediaBefore = await sha(media),
        ptBefore = await sha(pt)
      const config = join(fx.scratch, 'subtitler.yaml')
      await writeFile(
        config,
        [
          'telemetry:',
          '  enabled: false',
          `temp_dir: ${join(fx.scratch, 'owner-work')}`,
          'subtitles:',
          '  required_languages: [en, pt-PT]',
          'management:',
          '  enabled: true',
          `  state_dir: ${fx.state}`,
          `  quarantine_dir: ${join(fx.scratch, 'owner-archive')}`,
          `  python: ${wrapper}`,
          `  script: ${join(managerDir!, 'manager.py')}`,
          '  verify_words: true',
          '  requests:',
          '    enabled: true',
          '',
        ].join('\n'),
      )
      Object.assign(options, { config, state: join(fx.scratch, 'owner-locks') })
      const call = (path: string, method = 'GET', body?: unknown) =>
        handleRequest(
          fx.store,
          new Request(`http://lantern.local/api/manage/subtitle-owner${path}`, {
            method,
            headers: {
              Cookie: `lantern_device=${fx.raw}`,
              Origin: 'http://lantern.local',
              'Content-Type': 'application/json',
              'X-Lantern-Request': '1',
              'X-Lantern-Profile': fx.profile().id,
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          }),
        )
      const ok = async (response: Response, status: number) => {
        const text = await response.text()
        assert.equal(response.status, status, text)
        return JSON.parse(text)
      }
      const status = await ok(await call(''), 200)
      await ok(
        await call('/policy', 'POST', { state: 'on', expectedRevision: status.policy.revision }),
        200,
      )
      const run = async (body: Record<string, unknown>) => {
        const review = await ok(
          await call('/reviews', 'POST', {
            titleId: file.title_id,
            episodeId: null,
            fileId: file.id,
            language: 'en',
            methods: ['providers'],
            paid: { allowed: false, ceilingMicrousd: '0' },
            ...body,
          }),
          201,
        )
        await ok(
          await call(`/requests/${review.id}/confirm`, 'POST', {
            digest: review.digest,
            acknowledge: true,
            paidAcknowledge: false,
          }),
          202,
        )
        await subtitleOwnerRunSettled(fx.store, review.id)
        return { review, done: await ok(await call(`/requests/${review.id}`), 200) }
      }
      // 1. Generation of the missing English caption.
      const generated = await run({
        requestId: '4'.repeat(32),
        action: 'generate',
        captionId: null,
        reason: 'missing',
      })
      assert.deepEqual(
        [
          generated.done.state,
          generated.done.outcome,
          generated.done.published,
          generated.done.held,
        ],
        ['completed', 'published', { language: 'en', evidence: 'sampled' }, false],
      )
      const target = `${stem}.subtitler.en.srt`
      const first = await readFile(target)
      await scanLibrary(fx.store)
      const caption = fx.store.one(
        'SELECT * FROM subtitles WHERE file_id=? AND language=? AND path=?',
        file.id,
        'en',
        target,
      )
      assert.ok(caption, 'the ordinary scanner attaches the published owner output')
      // 2. Repair of exactly that published caption: an identity-checked exchange.
      const firstInode = statSync(target).ino
      const repaired = await run({
        requestId: '5'.repeat(32),
        action: 'repair',
        captionId: caption.id,
        reason: 'wrong_text',
      })
      assert.deepEqual(
        [repaired.done.state, repaired.done.outcome, repaired.done.previousRetained],
        ['completed', 'published', true],
      )
      assert.notDeepEqual(await readFile(target), first)
      assert.notEqual(statSync(target).ino, firstInode)
      const archived = readdirSync(join(fx.scratch, 'owner-archive', 'subtitles'), {
        recursive: true,
      })
        .map(String)
        .filter((name) => name.endsWith('.srt'))
      // The verified archive copy, and the displaced original inode itself (never unlinked).
      assert.deepEqual(archived.map((name) => name.includes('-displaced-')).sort(), [false, true])
      const retained = archived.find((name) => name.includes('-displaced-'))!
      assert.equal(
        statSync(join(fx.scratch, 'owner-archive', 'subtitles', retained)).ino,
        firstInode,
      )
      assert.deepEqual(
        await readFile(join(fx.scratch, 'owner-archive', 'subtitles', retained)),
        first,
      )
      assert.ok(
        !readdirSync(join(fx.root)).some((n) => n.startsWith('.subtitler-')),
        'no staging or withdrawal names remain',
      )
      await scanLibrary(fx.store)
      assert.ok(fx.store.one('SELECT 1 FROM subtitles WHERE file_id=? AND path=?', file.id, target))
      assert.equal(unrelated(), before)
      assert.equal(await sha(media), mediaBefore)
      assert.equal(await sha(pt), ptBefore)
      assert.equal(Number(fx.store.one('SELECT COUNT(*) n FROM media_claims')!.n), 0)
    } finally {
      fx.store.close()
      await rm(fx.scratch, { recursive: true, force: true })
    }
  },
)
