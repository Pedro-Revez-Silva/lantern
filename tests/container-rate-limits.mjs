import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'

const frontDoor = 'http://127.0.0.1:4317'
const limitedAfter = (...statuses) => [...statuses, 429]
const spoofed = (family, secret) => ({
  'X-Lantern-Counted-Rate-Limit': family,
  ...(secret === undefined ? {} : { 'X-Lantern-Internal-Proxy-Secret': secret }),
})
const signIn = (username) => ({
  path: '/api/auth/login',
  body: { username, password: 'wrong password' },
})
const registration = (username) => ({
  path: '/api/auth/register',
  body: { username, password: 'fixture password', name: 'Fixture' },
})

async function attempts(count, { path, body }, headers = {}, server = frontDoor) {
  const statuses = []
  while (statuses.length < count) {
    const response = await fetch(`${server}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Lantern-Request': '1', ...headers },
      body: JSON.stringify(body),
    })
    await response.arrayBuffer()
    statuses.push(response.status)
  }
  return statuses
}

function attemptsInsideContainer(count, request, headers = {}) {
  const parameters = [count, request, headers, 'http://127.0.0.1:4318']
  const script = `${attempts}
attempts(...${JSON.stringify(parameters)}).then((statuses) => console.log(JSON.stringify(statuses)))`
  return JSON.parse(
    execFileSync('docker', ['compose', 'exec', '-T', 'lantern', 'node', '-e', script], {
      encoding: 'utf8',
    }),
  )
}

async function signInsAreLimited() {
  const refused = limitedAfter(...Array(10).fill(401))
  assert.deepEqual(await attempts(11, signIn('plain')), refused)
  assert.deepEqual(await attempts(11, signIn('spoofed'), spoofed('login')), refused)
  for (const secret of ['', 'undefined', '0'.repeat(64)])
    assert.deepEqual(
      await attempts(11, signIn(`guess-${secret}`), spoofed('login', secret)),
      refused,
    )
}

async function nodeTrustsOnlyTheFrontDoorCount() {
  const taken = registration('owner')
  assert.deepEqual(attemptsInsideContainer(11, taken), limitedAfter(...Array(10).fill(409)))
  assert.deepEqual(attemptsInsideContainer(1, taken, spoofed('registration')), [429])
  assert.deepEqual(
    await attempts(11, registration(`\u{16D67}${randomUUID()}`), spoofed('login')),
    limitedAfter(200, ...Array(9).fill(409)),
  )
}

await signInsAreLimited()
if (process.argv.includes('--handoff')) await nodeTrustsOnlyTheFrontDoorCount()
console.log('The rate limits hold.')
