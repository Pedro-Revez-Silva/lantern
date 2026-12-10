import { defineConfig, loadEnv } from 'vite'
import { tanstackStart } from '@tanstack/react-start/plugin/vite'
import react from '@vitejs/plugin-react'

export default defineConfig(({ command, isPreview, mode }) => {
  for (const [key, value] of Object.entries(loadEnv(mode, process.cwd(), ''))) {
    if ((key.startsWith('LANTERN_') || key === 'JELLYFIN_URL') && process.env[key] === undefined)
      process.env[key] = value
  }
  if (command === 'serve' && !isPreview) process.env.LANTERN_DEMO ??= 'true'
  const staticClient = process.env.LANTERN_BUILD_STATIC === 'true'
  return {
    plugins: [tanstackStart(staticClient ? { spa: { enabled: true } } : {}), react()],
    ...(staticClient ? { build: { outDir: 'dist/static' } } : {}),
    server: { host: '127.0.0.1', port: 4317, strictPort: true },
    preview: { host: '127.0.0.1' },
  }
})
