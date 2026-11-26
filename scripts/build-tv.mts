import { build } from 'vite'
import { mkdir, copyFile, writeFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { resolve, join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { serverOrigin } from '../clients/tizen/avplay.ts'

const { values } = parseArgs({
  args: process.argv.slice(2).filter((arg) => arg !== '--'),
  options: { server: { type: 'string' } },
})
if (!values.server)
  throw new Error(
    'Pass --server with the LAN/HTTPS origin your TV can reach. Example: bun run tv:build --server https://lantern.example',
  )
const origin = serverOrigin(values.server)
const root = resolve('dist/tizen')
await build({
  configFile: false,
  publicDir: false,
  define: { LANTERN_SERVER: JSON.stringify(origin) },
  build: {
    target: 'chrome85',
    outDir: root,
    emptyOutDir: true,
    lib: {
      entry: resolve('clients/tizen/main.ts'),
      name: 'LanternTV',
      formats: ['iife'],
      fileName: () => 'app.js',
    },
  },
})
await mkdir(root, { recursive: true })
for (const file of ['index.html', 'tv.css'])
  await copyFile(resolve('clients/tizen', file), join(root, file))
await copyFile(resolve('public/fonts/manrope-latin.woff2'), join(root, 'manrope-latin.woff2'))
await copyFile(resolve('public/fonts/Manrope-OFL.txt'), join(root, 'Manrope-OFL.txt'))
// Derive the package icon from the existing vector asset; FFmpeg is already a project prerequisite.
execFileSync('ffmpeg', [
  '-v',
  'error',
  '-y',
  '-i',
  resolve('public/favicon.svg'),
  '-vf',
  'scale=117:117',
  '-frames:v',
  '1',
  '-update',
  '1',
  join(root, 'icon.png'),
])
const xml = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')
await writeFile(
  join(root, 'config.xml'),
  `<?xml version="1.0" encoding="UTF-8"?>
<widget xmlns="http://www.w3.org/ns/widgets" xmlns:tizen="http://tizen.org/ns/widgets" id="https://lantern.local/tv" version="0.1.0" viewmodes="maximized">
  <tizen:application id="LanternTV1.Lantern" package="LanternTV1" required_version="6.5" />
  <name>Lantern</name>
  <content src="index.html" />
  <icon src="icon.png" />
  <access origin="${xml(origin)}" subdomains="false" />
  <access origin="https://image.tmdb.org" subdomains="false" />
  <tizen:profile name="tv-samsung" />
  <tizen:privilege name="http://tizen.org/privilege/internet" />
  <tizen:privilege name="http://tizen.org/privilege/tv.inputdevice" />
  <tizen:setting screen-orientation="landscape" context-menu="disable" background-support="disable" encryption="disable" install-location="auto" hwkey-event="enable" />
  <tizen:content-security-policy>default-src 'self'; script-src 'self'; connect-src ${xml(origin)}; img-src 'self' ${xml(origin)} https://image.tmdb.org; media-src ${xml(origin)}; object-src 'self'; style-src 'self'; font-src 'self';</tizen:content-security-policy>
  <tizen:metadata key="http://samsung.com/tv/metadata/use.network" value="true" />
  <tizen:metadata key="http://samsung.com/tv/metadata/prelaunch.support" value="false" />
</widget>
`,
)
// This is a review/build artifact. Signing with a Samsung certificate is still required for installation.
const archive = resolve('dist/lantern-tv-unsigned.wgt')
execFileSync('python3', [
  '-c',
  'import pathlib,sys,zipfile; root=pathlib.Path(sys.argv[1]); output=pathlib.Path(sys.argv[2]); z=zipfile.ZipFile(output,"w",zipfile.ZIP_DEFLATED); [z.write(p,p.relative_to(root)) for p in sorted(root.rglob("*")) if p.is_file()]; z.close()',
  root,
  archive,
])
console.log(
  `TV client: ${root}\nUnsigned package: ${archive}\nServer: ${origin}\nSign with the Samsung TV SDK before installation.`,
)
