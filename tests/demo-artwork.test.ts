import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { Store, seedDemo } from '../src/server/store.ts'

test('the demo catalogue shows only shipped artwork with a credited licence', async (t) => {
  const store = new Store(':memory:', { demo: true })
  t.after(() => store.close())
  await seedDemo(store)
  const titles = store.all('SELECT id,poster FROM titles WHERE sample=1')
  assert.ok(titles.length > 0)
  for (const title of titles)
    assert.ok(existsSync(join('public', title.poster)), `${title.id} has no artwork`)
  const requested = store.all(
    'SELECT title_id FROM interests WHERE title_id NOT IN (SELECT id FROM titles)',
  )
  assert.deepEqual(requested, [])
  const credits = readFileSync('docs/attribution.md', 'utf8').split('\n')
  for (const image of readdirSync('public/art').filter((name) => name.endsWith('.jpg'))) {
    const credit = credits.find((line) => line.startsWith(`| \`${image}\``)) ?? ''
    assert.match(credit, /\]\(https:\/\/creativecommons\.org\/licenses\/by\/[34]\.0\/\)/, image)
  }
})
