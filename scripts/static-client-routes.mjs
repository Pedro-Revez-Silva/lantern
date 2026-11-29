import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const root = 'src/routes'
const manifest = { documents: [], server: ['/Library/$', '/_serverFn/$'] }
for (const name of (await readdir(root, { recursive: true })).sort()) {
  if (!/\.tsx?$/.test(name) || name === '__root.tsx') continue
  const source = await readFile(join(root, name), 'utf8')
  const route = /\bcreateFileRoute\(['"]([^'"]+)['"]\)/.exec(source)?.[1]
  if (!route) throw new Error(`Could not find the route path in ${name}.`)
  const routes = /\bserver:\s*\{/.test(source) ? manifest.server : manifest.documents
  routes.push(route)
}
const { default: start } = await import('../dist/static/server/server.js')
const notFound = await start.fetch(new Request('http://127.0.0.1/__lantern-static-not-found__'))
if (notFound.status !== 404) throw new Error('Could not render the static not-found document.')
const marker = '__lantern_unsupported_api_target__'
const unsupported = await start.fetch(
  new Request(`http://127.0.0.1/api/${marker}`, { method: 'PUT' }),
)
if (unsupported.status !== 200) throw new Error('Could not render the unsupported API document.')
const apiDocument = (await unsupported.text())
  .replace(`"#api#$#api#${marker}"`, `"${marker}"`)
  .replace(/(u:)\d+(?=,s:"success")/g, '$1__lantern_unsupported_api_time__')
if (
  !apiDocument.includes(`"${marker}"`) ||
  !apiDocument.includes('__lantern_unsupported_api_time__')
)
  throw new Error('Could not locate the unsupported API document route and render times.')
await Promise.all([
  writeFile('dist/static/client/.lantern-routes.json', JSON.stringify(manifest) + '\n'),
  writeFile('dist/static/client/_not-found.html', await notFound.text()),
  writeFile('dist/static/client/_api-unsupported.html', apiDocument),
])
