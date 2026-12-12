import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { defineConfig } from '@karinjs/template-react'
import type { UserConfig, ViteDevServer } from 'vite'

import { APPLE_EMOJI_ASSET_PATH, isAppleEmojiFilename } from './ktr/utils/appleEmoji'
import { AVATAR_PROXY_PATH, isProxyableAvatarUrl } from './ktr/utils/avatarProxy'
import { templateFonts } from './src/module/utils/render/template-fonts'

const root = fileURLToPath(new URL('.', import.meta.url))
const require = createRequire(import.meta.url)

/** 代理上游的超时，比模板侧 loadQRCodeAvatar 的 5s 略宽，让超时判定落在模板侧 */
const AVATAR_PROXY_TIMEOUT_MS = 8000

/**
 * 面板预览用的头像代理插件：`q*.qlogo.cn` 这类头像 CDN 不发 CORS 头，浏览器分支直接 fetch 会被拦，
 * 这里在 dev 服务器上开一个同源端点把字节原样转发回来，让面板预览也能嵌上头像。
 * 只在 serve 生效；生产渲染走 Node SSR，服务端 fetch 不受同源策略约束，用不到它。
 */
const avatarProxyPlugin = () => ({
  name: 'kkk-avatar-proxy-plugin',
  configureServer (server: ViteDevServer) {
    server.middlewares.use(AVATAR_PROXY_PATH, async (req, res) => {
      try {
        // connect 会剥掉挂载前缀，这里只剩 `/?url=...`
        const target = new URL(req.url ?? '/', 'http://localhost').searchParams.get('url')
        if (!target || !isProxyableAvatarUrl(target)) {
          res.statusCode = 400
          res.end()
          return
        }

        const upstream = await fetch(target, {
          headers: { accept: 'image/png,image/jpeg,image/webp,image/*;q=0.8' },
          signal: AbortSignal.timeout(AVATAR_PROXY_TIMEOUT_MS)
        })
        if (!upstream.ok) {
          res.statusCode = 502
          res.end()
          return
        }

        res.statusCode = 200
        res.setHeader('content-type', upstream.headers.get('content-type') ?? 'application/octet-stream')
        res.setHeader('access-control-allow-origin', '*')
        res.setHeader('cache-control', 'public, max-age=3600')
        res.end(Buffer.from(await upstream.arrayBuffer()))
      } catch {
        res.statusCode = 502
        res.end()
      }
    })
  }
})

/** 按需从已安装的数据包提供 Apple emoji PNG，KTR sandbox 与模板同源加载。 */
const appleEmojiAssetPlugin = () => ({
  name: 'kkk-apple-emoji-assets-plugin',
  configureServer (server: ViteDevServer) {
    server.middlewares.use(APPLE_EMOJI_ASSET_PATH, (req, res) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.statusCode = 405
        res.end()
        return
      }

      const pathname = new URL(req.url ?? '/', 'http://localhost').pathname
      const match = /^\/([0-9a-f]+(?:-[0-9a-f]+)*)\.png$/.exec(pathname)
      const filename = match?.[1]
      if (!filename || !isAppleEmojiFilename(filename)) {
        res.statusCode = 404
        res.end()
        return
      }

      try {
        const packageRoot = dirname(require.resolve('emoji-datasource-apple/package.json'))
        const assetPath = join(packageRoot, 'img', 'apple', '64', `${filename}.png`)
        const asset = readFileSync(assetPath)
        res.statusCode = 200
        res.setHeader('Content-Type', 'image/png')
        res.setHeader('Cache-Control', 'public, max-age=3600')
        res.setHeader('Content-Length', asset.byteLength)
        if (req.method === 'HEAD') res.end()
        else res.end(asset)
      } catch {
        res.statusCode = 404
        res.end()
      }
    })
  }
})

/**
 * 开发面板的模板字体：面板预览跑在浏览器里，模板 CSS 里只有字体家族名。
 *
 * 生产渲染由 `registry.ts` 以 extraStylePaths 读包内样式表，这里用 vite 的 `/@fs` 把同一份
 * CSS 交给面板，包内相对 url() 由 vite 接着解析，预览和实际成图的字体因此一致。
 */
const fontLinkPlugin = () => ({
  name: 'kkk-font-link-plugin',
  transformIndexHtml: () => templateFonts.map(font => ({
    tag: 'link',
    attrs: { rel: 'stylesheet', href: `/@fs/${font.stylesheetPath.split(sep).join('/')}` },
    injectTo: 'head' as const
  }))
})

export default defineConfig({
  dir: {
    template: 'ktr/template',
    assets: 'resources',
    copyAssets: false
  },
  /**
   * host 钉成 IPv4 回环，不用 ktr 的默认 `'localhost'`。
   *
   * `localhost` 在 Node 18+ 会优先解析成 IPv6 的 `::1`，dev server 于是只监听
   * `[::1]:5180`（`Get-NetTCPConnection -LocalPort 5180` 只有 `::1` 一条）。
   * 本机的 IPv6 回环连不通 —— 自建一个 `[::1]` 服务器连自己都是 `EACCES`，
   * 而同样的探针换 `127.0.0.1` 正常 —— 面板就表现成「起来了但打不开」。
   * 显式写 IPv4 后浏览器和 curl 都能连上；要暴露给局域网再改 `'0.0.0.0'`。
   */
  dev: {
    host: '127.0.0.1'
  },
  standalone: {
    outDir: 'lib/react-template',
    target: 'node22',
    format: 'esm',
    minify: false,
    sourcemap: false,
    assets: 'copy',
    external: ['@ikenxuan/qrcode'],
    singleChunk: true
  },
  // 测试 tsconfig 把本包映射到恒等替身 defineConfig，回调拿不到上下文类型，只能显式标注
  vite: ({ command }: { command: 'serve' | 'build' }): UserConfig => ({
    // 只有面板预览需要注入 link / 开代理端点；build 走 SSR，样式表由渲染时的 extraStylePaths 读进来
    plugins: command === 'serve' ? [avatarProxyPlugin(), fontLinkPlugin(), appleEmojiAssetPlugin()] : [],
    build: {
      rollupOptions: {
        // ktr 独立构建不挂 plugin-react，它自带的 "use client" 静音器不在场；lucide / heroui 每个模块报一条，约 900 行盖住真告警
        onwarn (warning, defaultHandler) {
          if (warning.code === 'MODULE_LEVEL_DIRECTIVE') return
          defaultHandler(warning)
        }
      }
    },
    resolve: {
      dedupe: ['react', 'react-dom'],
      alias: [
        {
          find: '@kkk/richtext',
          replacement: resolve(root, 'ktr/richtext/index.ts')
        },
        // vite 默认不读 tsconfig paths，ktr dev 面板解析不了 src/richtext 内部的 `@/` 互引；锚在 ^@\/ 是为了放过 @kkk/、@karinjs/ 等 scoped 包
        {
          find: /^@\//,
          replacement: `${resolve(root, 'src').split(sep).join('/')}/`
        }
      ]
    }
  })
})
