import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { builtinModules } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..', '..')
const importBuilt = async <Module = Record<string, unknown>>(relative: string): Promise<Module> => await import(pathToFileURL(path.join(root, relative)).href)
const createIsolatedCacheManager = async () => {
  const cacheRoot = await mkdtemp(path.join(tmpdir(), 'kkk-react-template-dist-'))
  const { CacheManager, createCacheLifecycle } = await importBuilt<typeof import('@/module/utils/cache/workspace')>('lib/module/utils/cache/workspace.js')
  return {
    cacheRoot,
    manager: new CacheManager({
      htmlRoot: path.join(cacheRoot, 'html'),
      mediaRoot: path.join(cacheRoot, 'media'),
      lifecycle: createCacheLifecycle(),
      generation: 1,
      policy: { minAgeMs: 0 }
    })
  }
}

// 字体超过 ktr 的 assetsInlineLimit 必然被转成绝对 file://，这是上游既定设计。
const FONT_URL_EXTENSIONS = ['.woff2', '.woff', '.otf', '.ttf']
const CONTROL_ENTRIES = new Set(['.kkk-cache.json', '.leases'])
const listWorkspaceFiles = (dir: string, prefix = ''): string[] => {
  const entries: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!prefix && CONTROL_ENTRIES.has(entry.name)) continue
    const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) {
      const children = listWorkspaceFiles(path.join(dir, entry.name), relativePath)
      entries.push(...(children.length > 0 ? children : [`${relativePath}/`]))
    } else {
      entries.push(relativePath)
    }
  }
  return entries.sort()
}

test('the standalone bundle ships the two artifacts the runtime and typechecker load', () => {
  // registry.ts 用 import() 直接加载这一个文件；index.d.mts 是 tsc 唯一能看到的类型面。
  assert.equal(existsSync(path.join(root, 'lib/react-template/index.mjs')), true)
  assert.equal(existsSync(path.join(root, 'lib/react-template/index.d.mts')), true)

  // 分片管线时代的产物必须一个都不剩：留着的话 template:clean 会被误认为已经生效，
  // 而 registry.ts 的那条 import 早就不看它们了。
  for (const stale of [
    'lib/template-registry.js',
    'lib/template-style.css',
    'lib/template-chunks',
    'lib/template-assets',
    'resources/react-template/bridge.html'
  ]) {
    assert.equal(existsSync(path.join(root, stale)), false, `${stale} 应当已被 standalone 迁移删除`)
  }
})

test('the bundle exposes createTemplateRenderer as its only required entry point', async () => {
  const standalone = await importBuilt('lib/react-template/index.mjs')
  // registry.ts 在这个导出缺失时会抛一条自己的错误信息，单独断言是为了让构建配置
  // （karin.template.ts 的 singleChunk / format）出问题时失败信息指向真正的原因。
  assert.equal(typeof standalone.createTemplateRenderer, 'function')
})

test('构建后的渲染器只往受管工作区写一个 HTML：除字体外的资源全部内联，字体走绝对 file://', async () => {
  // 类型取自源码：lib 产物就是它的构建结果，tsc 不看 lib
  const runtime = await importBuilt<typeof import('@/module/utils/react-template/registry')>('lib/module/utils/react-template/registry.js')
  const { cacheRoot, manager } = await createIsolatedCacheManager()
  const previousCapture = process.env.KKK_TEMPLATE_CAPTURE
  const previousNodeEnv = process.env.NODE_ENV
  delete process.env.KKK_TEMPLATE_CAPTURE
  process.env.NODE_ENV = 'production'
  let rendered: Awaited<ReturnType<typeof runtime.renderReactTemplate>> | undefined

  try {
    rendered = await runtime.renderReactTemplate(
      'other/help',
      { title: 'DIST_CONTRACT', list: [], menu: [] },
      { scale: 1, theme: { mode: 'light' } },
      manager
    )

    // 返回的是路径 + cleanup，不是 HTML 字符串。回到字符串形态就意味着有人重新把文档
    // 交给 Yunzai 的 dealTpl 去编译，art-template 会再次咬到模板里的 {{。
    assert.deepEqual(Object.keys(rendered).sort(), ['cleanup', 'htmlPath', 'route'])
    assert.equal(rendered.route, 'other/help')
    assert.equal(typeof rendered.cleanup, 'function')

    const outputDir = path.dirname(rendered.htmlPath)
    assert.equal(path.dirname(outputDir), path.join(cacheRoot, 'html'))
    const workspaceEntries = listWorkspaceFiles(outputDir)
    // 目录里除了 HTML 什么都没有，相对路径在 Puppeteer 里必然 404（绝对 file:// 不是，所以只放行字体）。
    assert.deepEqual(workspaceEntries, [path.basename(rendered.htmlPath)])

    const html = readFileSync(rendered.htmlPath, 'utf8')
    assert.match(html, /^<!doctype html>/i)
    assert.match(html, /DIST_CONTRACT/)

    // 同时设上下界：空壳缺 CSS/字体会低于下界，意外膨胀会超过上界。
    const bytes = Buffer.byteLength(html)
    assert.ok(bytes > 100 * 1024, `文档只有 ${bytes} 字节，样式与字体没有被内联进来`)
    assert.ok(bytes < 2 * 1024 * 1024, `文档膨胀到 ${bytes} 字节`)

    assert.match(html, /@font-face/)
    assert.match(html, /data:font\/woff2/)

    const fileUrls = html.match(/file:\/\/[^"')\s]+/gi) ?? []
    // 字体链整体断掉时这里会变成 0 条，而下面「每条都是字体」在空集上恒真，护栏会静默放行。
    assert.ok(fileUrls.length > 0, `文档里只有 ${fileUrls.length} 条 file:// 引用，字体样式表根本没被注入`)
    for (const url of fileUrls) {
      assert.ok(
        FONT_URL_EXTENSIONS.some(extension => url.toLowerCase().endsWith(extension)),
        `只有字体允许走绝对 file://，这一条不是字体：${url}`
      )
    }
    assert.doesNotMatch(html, /\/template-assets\//i)
    assert.equal(
      html.match(/(?:src|href)="(?!data:|https?:|#)[^"]*"/gi),
      null,
      '不能出现相对路径资源引用：一次性工作区里只有这一个 HTML 文件'
    )

    // 静态 SSR 文档，没有脚本。有脚本就意味着截图可能抓到 hydration 之前的那一帧，
    // 而 screenshotFile 不会等 JS 跑完。
    assert.equal(html.match(/<script/gi), null)

    await rendered.cleanup()
    assert.equal(existsSync(outputDir), false, 'cleanup 必须删掉整个一次性目录')
    // 幂等：Render.ts 的 finally 和错误分支都可能调到它。
    await rendered.cleanup()
  } finally {
    await rendered?.cleanup()
    await rm(cacheRoot, { recursive: true, force: true })
    if (previousCapture === undefined) delete process.env.KKK_TEMPLATE_CAPTURE
    else process.env.KKK_TEMPLATE_CAPTURE = previousCapture
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = previousNodeEnv
  }
})

test('bundle 的裸 import 只有 karin.template.ts external 列的包，且不内联 WASM', () => {
  const bundle = readFileSync(path.join(root, 'lib/react-template/index.mjs'), 'utf8')
  const specifiers = [...bundle.matchAll(/^(?:import|export)\s(?:[^;]*?\sfrom\s+)?["']([^"']+)["']/gm)].map(match => match[1])
  const isBuiltin = (specifier: string) => specifier.startsWith('node:') || builtinModules.includes(specifier)
  const count = (needle: string) => bundle.split(needle).length - 1
  assert.ok(specifiers.filter(specifier => specifier.startsWith('node:')).length >= 5, 'T1匹配到的node:说明符不足5条')
  assert.deepEqual(
    { wasmBase64Magic: count('AGFzbQ'), wasmInitFn: count('__wasm_init'), qrcodeRegion: count('//#region node_modules/.pnpm/@ikenxuan+qrcode@') + count('// node_modules/.pnpm/@ikenxuan+qrcode@') },
    { wasmBase64Magic: 0, wasmInitFn: 0, qrcodeRegion: 0 },
    'bundle 里有内联 WASM'
  )
  assert.deepEqual([...new Set(specifiers.filter(specifier => !isBuiltin(specifier)))].sort(), ['@ikenxuan/qrcode'], 'bundle 的裸 import 只许是 karin.template.ts external 列的包')
})

test('外置的 qrcode 在 lib/ 原位能解析，出的码能扫回原文', { timeout: 10_000 }, async () => {
  const VERIFY_URL = 'https://verify.example.invalid/captcha/verify?platform=douyin&scene=web_risk&challenge=dist-contract'
  const { renderReactTemplate } = await importBuilt<typeof import('@/module/utils/react-template/registry')>('lib/module/utils/react-template/registry.js')
  const { cacheRoot, manager } = await createIsolatedCacheManager()
  const previousCapture = process.env.KKK_TEMPLATE_CAPTURE
  process.env.KKK_TEMPLATE_CAPTURE = '1'
  let rendered: Awaited<ReturnType<typeof renderReactTemplate>> | undefined

  try {
    rendered = await renderReactTemplate(
      'other/verifyQr',
      { share_url: VERIFY_URL, platform: '抖音' },
      { scale: 1, theme: { mode: 'light' } },
      manager
    )
    const outputDir = path.dirname(rendered.htmlPath)
    const htmlName = path.basename(rendered.htmlPath)
    const captureJson = path.join(outputDir, 'capture', 'other', 'verifyQr', 'data', 'captured.json')
    const workspaceEntries = listWorkspaceFiles(outputDir)
    assert.equal(workspaceEntries.includes(htmlName), true)
    assert.deepEqual(workspaceEntries.filter(entry => entry !== htmlName), ['capture/other/verifyQr/data/captured.json'])
    assert.deepEqual(listWorkspaceFiles(path.join(outputDir, 'capture')), ['other/verifyQr/data/captured.json'])
    assert.equal(existsSync(captureJson), true)
    const captured = JSON.parse(readFileSync(captureJson, 'utf8'))
    assert.equal(captured.data.share_url, VERIFY_URL)

    const html = readFileSync(rendered.htmlPath, 'utf8')
    const qrs = [...html.matchAll(/data:image\/webp;base64,([A-Za-z0-9+/=]+)/g)]
    assert.equal(qrs.length, 1)
    const { scan } = await import('@ikenxuan/qrcode')
    assert.equal(await scan(Buffer.from(qrs[0][1], 'base64')), VERIFY_URL)

    await rendered.cleanup()
    await rendered.cleanup()
    assert.equal(existsSync(rendered.htmlPath), true)
    assert.equal(existsSync(captureJson), true)
  } finally {
    await rendered?.cleanup()
    if (previousCapture === undefined) delete process.env.KKK_TEMPLATE_CAPTURE
    else process.env.KKK_TEMPLATE_CAPTURE = previousCapture
    await rm(cacheRoot, { recursive: true, force: true })
  }
})
