import { defineConfig, loadEnv } from 'vite'
import { tanstackStart } from '@tanstack/react-start/plugin/vite'
import react from '@vitejs/plugin-react'

export default defineConfig(({ mode }) => {
  for (const [key, value] of Object.entries(loadEnv(mode, process.cwd(), ''))) {
    if ((key.startsWith('LANTERN_') || key === 'JELLYFIN_URL') && process.env[key] === undefined)
      process.env[key] = value
  }
  return {
    plugins: [tanstackStart(), react()],
    server: { host: '127.0.0.1', port: 4317, strictPort: true },
  }
})
