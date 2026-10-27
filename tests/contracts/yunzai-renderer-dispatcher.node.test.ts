import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const source = fileURLToPath(new URL('../../src/runtime/puppeteer.ts', import.meta.url))

// 这个函数会被 toString() 搬进子进程（vm.SourceTextModule 要 --experimental-vm-modules），不能引用外层变量；类型标注在本进程加载时已被擦成空白
async function verifyRendererCompatibility (): Promise<void> {
  const assert: typeof import('node:assert/strict') = (await import('node:assert/strict')).default
  const fs = await import('node:fs')
  const path = await import('node:path')
  const vm = await import('node:vm')
  const { stripTypeScriptTypes } = await import('node:module')
  const code = stripTypeScriptTypes(fs.readFileSync(process.argv[1], 'utf8'))
  // 替身宿主根故意不等于 cwd：两者相等时退回 relative(process.cwd(), …) 也照样绿
  const clientRoot = path.join(process.cwd(), 'kkk-client-root')

  const loadWith = async (host: object): Promise<string[]> => {
    const errors: string[] = []
    const stubs: Record<string, Record<string, unknown>> = {
      'node:path': { isAbsolute: path.isAbsolute, relative: path.relative, sep: path.sep },
      '@/dir': { ClientPath: clientRoot },
      './import-host': { importHost: async () => ({ default: host }) },
      '@/module/utils/primitives/logger': { kkkLogger: { error: (...args: unknown[]) => { errors.push(args.map(String).join(' ')) } } },
      './screenshot-options': { convertScreenshotToPng: async (value: unknown) => value, ensureImageSegment: (value: unknown) => value, withPngScreenshot: (value: unknown) => value }
    }
    const context = vm.createContext({ process })
    const module = new vm.SourceTextModule(code, { context })
    await module.link(async specifier => {
      if (!Object.hasOwn(stubs, specifier)) throw new Error(`puppeteer.ts 多了一条没打桩的导入：${specifier}`)
      const values = stubs[specifier]
      return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [key, value] of Object.entries(values)) this.setExport(key, value)
      }, { context })
    })
    await module.evaluate()
    return errors
  }

  const makeRenderer = () => ({
    calls: 0,
    dealTpl (name: string, data: { value?: number, __kkkStaticHtmlFile?: string }): unknown {
      this.calls++
      return `ordinary:${name}:${data.value}`
    }
  })
  // 宿主 lib/puppeteer/puppeteer.js 会给 getRenderer() 的返回值挂上这两个接口，替身照抄，免得截图接口检查报错混进断言
  const withScreenshots = <Host extends object>(host: Host) => Object.assign(host, { screenshot: async () => false, screenshots: async () => false })

  const direct = withScreenshots(makeRenderer())
  const first = makeRenderer()
  const second = makeRenderer()
  const unsupported: { dealTpl?: unknown } = {}
  const dispatcher = withScreenshots<{ renderers: Map<string, object>, dealTpl?: unknown }>({ renderers: new Map([['first', first], ['second', second], ['unsupported', unsupported]]) })

  const cases: [host: object, backends: ReturnType<typeof makeRenderer>[]][] = [[direct, [direct]], [dispatcher, [first, second]]]
  for (const [host, backends] of cases) {
    assert.deepEqual(await loadWith(host), [], '至少装上一个后端时不该报 dealTpl 缺失')
    for (const renderer of backends) {
      const html = path.join(clientRoot, 'temp', 'html', 'standalone.html')
      assert.equal(renderer.dealTpl('static', { __kkkStaticHtmlFile: html }), './temp/html/standalone.html')
      assert.equal(renderer.calls, 0, '独立文档必须绕过宿主的模板预处理')
      assert.equal(renderer.dealTpl('ordinary', { value: 42 }), 'ordinary:ordinary:42')
      assert.equal(renderer.calls, 1, '普通模板仍走原 dealTpl，且保留原 this')
      assert.equal(renderer.dealTpl('static', { __kkkStaticHtmlFile: path.join(process.cwd(), 'temp', 'html', 'standalone.html') }), false, '相对路径要按宿主根 ClientPath 算，不是按 cwd')
      assert.equal(renderer.dealTpl('static', { __kkkStaticHtmlFile: path.resolve(process.cwd(), '..', 'outside.html') }), false)
      assert.equal(renderer.dealTpl('static', { __kkkStaticHtmlFile: process.cwd() }), false)
    }
  }
  assert.equal(dispatcher.dealTpl, undefined, '调度器本身没有 dealTpl，不能凭空给它装一个')
  assert.equal(unsupported.dealTpl, undefined, '没有 dealTpl 的后端原样跳过')

  const errors = await loadWith(withScreenshots({ renderers: new Map([['unsupported', {}]]) }))
  assert.equal(errors.length, 1, '一个后端都没装上时报且只报一条')
  assert.match(errors[0], /缺少 dealTpl/)
}

test('独立 HTML 拦截对直连后端与调度模式的每个后端都生效', () => {
  const result = spawnSync(process.execPath, [
    '--experimental-vm-modules', '--input-type=module', '-e',
    `await (${verifyRendererCompatibility.toString()})()`, source
  ], { encoding: 'utf8', timeout: 30_000 })
  assert.equal(result.status, 0, result.error?.message || result.stderr || result.stdout)
})
