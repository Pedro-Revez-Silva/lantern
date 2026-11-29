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
await writeFile('dist/static/client/.lantern-routes.json', JSON.stringify(manifest) + '\n')
