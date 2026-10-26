import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { Writable } from 'node:stream'
import { Store } from '../src/server/store.ts'
import { recoverAccount } from '../src/server/identity.ts'

// Passwords enter through stdin, never command-line arguments, environment
// variables, logs or a generated credentials file. TTY input is not echoed.
if (existsSync('.env')) process.loadEnvFile('.env')
const args = process.argv.slice(2)
if (args.length !== 2 || args[0] !== '--username' || !args[1]) {
  console.error('Usage: bun run account:reset --username <household-username>')
  process.exitCode = 1
} else {
  const path = resolve(process.env.LANTERN_DB || '.data/lantern.sqlite')
  if (!existsSync(path)) {
    console.error('The configured Lantern database does not exist.')
    process.exitCode = 1
  } else {
    const muted = new Writable({
      write(_chunk, _encoding, done) {
        done()
      },
    })
    const terminal = !!process.stdin.isTTY
    const lines = createInterface({
      input: process.stdin,
      ...(terminal ? { output: muted, terminal: true } : { terminal: false, crlfDelay: Infinity }),
    })
    const abort = new AbortController()
    lines.on('SIGINT', () => abort.abort())
    const iterator = terminal ? null : lines[Symbol.asyncIterator]()
    const read = async (label: string) => {
      if (terminal) {
        process.stdout.write(label)
        const value = await lines.question('', { signal: abort.signal })
        process.stdout.write('\n')
        return value
      }
      const next = await iterator!.next()
      if (next.done) throw new Error('Two password lines are required on standard input.')
      return next.value
    }
    let store: Store | undefined
    try {
      const password = await read('New household password: ')
      const confirmation = await read('Confirm household password: ')
      if (password !== confirmation) throw new Error('Passwords do not match.')
      store = new Store(path, { demo: false })
      await recoverAccount(store, args[1], password)
      console.log(
        'Password updated. All sign-ins for this household were revoked; profiles and history were kept.',
      )
    } catch (error) {
      console.error(
        abort.signal.aborted ? 'Password recovery cancelled.' : (error as Error).message,
      )
      process.exitCode = abort.signal.aborted ? 130 : 1
    } finally {
      store?.close()
      lines.close()
      muted.end()
    }
  }
}
