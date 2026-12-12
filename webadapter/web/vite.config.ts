import { resolve } from 'node:path'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import { viteSingleFile } from 'vite-plugin-singlefile'
import { mockHostPlugin } from './dev/mock-host.ts'

const webRoot = resolve(import.meta.dirname)
const repoRoot = resolve(webRoot, '../..')

export default defineConfig({
  root: webRoot,
  base: './',
  plugins: [
    react(),
    tailwindcss(),
    viteSingleFile({ removeViteModuleLoader: true }),
    mockHostPlugin()
  ],
  resolve: {
    alias: {
      '@web': resolve(webRoot, 'src'),
      '@': resolve(repoRoot, 'src')
    }
  },
  server: {
    host: '127.0.0.1',
    port: 5181,
    open: '/kkk.html'
  },
  build: {
    outDir: resolve(repoRoot, 'webadapter'),
    emptyOutDir: false,
    assetsInlineLimit: Number.MAX_SAFE_INTEGER,
    cssCodeSplit: false,
    sourcemap: false,
    rollupOptions: {
      input: resolve(webRoot, 'kkk.html')
    }
  }
})
