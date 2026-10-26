import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'

const hostState = vi.hoisted(() => ({ current: undefined as unknown }))
const loggerMock = vi.hoisted(() => ({ error: vi.fn(), debug: vi.fn() }))

vi.mock('../../src/runtime/import-host', () => ({
  importHost: async () => ({ default: hostState.current })
}))
vi.mock('../../src/module/utils/primitives/logger', () => ({ kkkLogger: loggerMock }))
vi.mock('../../src/runtime/screenshot-options', () => ({
  convertScreenshotToPng: async (value: unknown) => value,
  ensureImageSegment: (value: unknown) => value,
  withPngScreenshot: (value: Record<string, unknown>) => ({ ...value })
}))

type Data = Record<string, unknown>
type Watcher = { close: Mock<() => unknown> }

const HTML_PATH = join(process.cwd(), 'temp', 'kkkkkk-10086-ktr-ha2', 'fixed.html')
const OTHER_TPL = './plugins/other/resources/help.html'

/** 照抄宿主 lib/renderer/Renderer.js:26-27 的两张静态表与 :70-111 的 readTpl/watch */
const makeRendererStatics = () => {
  const html: Record<string, unknown> = {}
  const watcher: Record<string, Watcher | undefined> = {}
  const readTpl = (tplFile: string): unknown => {
    if (!html[tplFile]) {
      html[tplFile] = '<html></html>'
      if (!watcher[tplFile]) watcher[tplFile] = { close: vi.fn<() => unknown>(async () => undefined) }
    }
    return html[tplFile]
  }
  return { html, watcher, readTpl }
}

/** 后端：renderers/puppeteer 的 screenshot 先 dealTpl 再截图，截图本身的错误被它吞成 false */
const makeBackend = (capture: () => Promise<unknown>) => ({
  id: 'puppeteer',
  dealTpl: (name: string) => `./temp/html/${name}/ordinary.html`,
  async render (this: { dealTpl: (name: string, data: Data) => string | false }, name: string, data: Data) {
    if (!this.dealTpl(name, data)) return false
    return await capture()
  }
})

/** 调度器：照抄宿主 lib/renderer/loader.js:66-80 与 lib/puppeteer/puppeteer.js:8-19 */
const makeDispatcher = (
  statics: ReturnType<typeof makeRendererStatics>,
  backend: ReturnType<typeof makeBackend>,
  wrap: (image: unknown) => unknown = image => ({ type: 'image', file: image })
) => {
  const dispatcher = {
    renderers: new Map([[backend.id, backend]]),
    async render (name: string, data: Data) {
      const html = statics.readTpl(data.tplFile as string)
      if (!html) return false
      for (const renderer of [backend]) {
        try {
          const res = await renderer.render(name, data)
          if (res) return res
        } catch {}
      }
    },
    async screenshot (name: string, data: Data) {
      const image = await dispatcher.render(name, data)
      return image ? wrap(image) : image
    },
    async screenshots (name: string, data: Data) {
      data.multiPage = true
      const images = (await dispatcher.render(name, data)) as unknown[] | false | undefined
      return images ? images.map(wrap) : false
    }
  }
  return dispatcher
}

const loadPuppeteer = async (host: unknown) => {
  hostState.current = host
  vi.resetModules()
  return (await import('../../src/runtime/puppeteer')).default
}

const seedOtherTemplate = (statics: ReturnType<typeof makeRendererStatics>): Watcher => {
  statics.readTpl(OTHER_TPL)
  return statics.watcher[OTHER_TPL] as Watcher
}

const expectReleased = (statics: ReturnType<typeof makeRendererStatics>, closed: Watcher, other: Watcher) => {
  expect(Object.hasOwn(statics.html, HTML_PATH)).toBe(false)
  expect(Object.hasOwn(statics.watcher, HTML_PATH)).toBe(false)
  expect(closed.close).toHaveBeenCalledTimes(1)
  expect(statics.html[OTHER_TPL]).toBe('<html></html>')
  expect(statics.watcher[OTHER_TPL]).toBe(other)
  expect(other.close).not.toHaveBeenCalled()
}

describe('screenshotFile 清理宿主调度器 readTpl 留下的缓存', () => {
  let statics: ReturnType<typeof makeRendererStatics>

  beforeEach(() => {
    statics = makeRendererStatics()
    globalThis.Renderer = statics
    loggerMock.debug.mockClear()
  })

  afterEach(() => {
    globalThis.Renderer = undefined
  })

  /** 截图过程中抓住本次的 watcher，结束后再断言它被 close */
  const watchCapture = (result: () => Promise<unknown>) => {
    const seen: { watcher?: Watcher } = {}
    const capture = async () => {
      seen.watcher = statics.watcher[HTML_PATH]
      return await result()
    }
    return { seen, capture }
  }

  it('成功路径：删掉本次的 html 与 watcher 键并 close，别的模板不受影响', async () => {
    const other = seedOtherTemplate(statics)
    const { seen, capture } = watchCapture(async () => Buffer.from('png'))
    const puppeteer = await loadPuppeteer(makeDispatcher(statics, makeBackend(capture)))

    const image = await puppeteer.screenshotFile('kkk/react/test', HTML_PATH, {})

    expect(image).toMatchObject({ type: 'image' })
    expect(seen.watcher).toBeDefined()
    expectReleased(statics, seen.watcher as Watcher, other)
  })

  it('抛错路径：原错误原样抛出，缓存照样清掉', async () => {
    const other = seedOtherTemplate(statics)
    const { seen, capture } = watchCapture(async () => Buffer.from('png'))
    const failure = new Error('segment.image exploded')
    const puppeteer = await loadPuppeteer(makeDispatcher(statics, makeBackend(capture), () => { throw failure }))

    await expect(puppeteer.screenshotFile('kkk/react/test', HTML_PATH, {})).rejects.toBe(failure)

    expectReleased(statics, seen.watcher as Watcher, other)
  })

  it('超时路径：后端把 goto 超时吞成 false，结果原样返回且缓存清掉', async () => {
    const other = seedOtherTemplate(statics)
    const { seen, capture } = watchCapture(async () => false)
    const puppeteer = await loadPuppeteer(makeDispatcher(statics, makeBackend(capture)))

    await expect(puppeteer.screenshotFile('kkk/react/test', HTML_PATH, {})).resolves.toBeFalsy()

    expectReleased(statics, seen.watcher as Watcher, other)
  })

  it('screenshotsFile 同样清理', async () => {
    const other = seedOtherTemplate(statics)
    const { seen, capture } = watchCapture(async () => [Buffer.from('a'), Buffer.from('b')])
    const puppeteer = await loadPuppeteer(makeDispatcher(statics, makeBackend(capture)))

    const images = await puppeteer.screenshotsFile('kkk/react/test', HTML_PATH, {})

    expect(images).toHaveLength(2)
    expectReleased(statics, seen.watcher as Watcher, other)
  })

  it('watcher.close 同步抛错或异步拒绝都不影响截图结果，也不盖住原错误', async () => {
    const { seen, capture } = watchCapture(async () => Buffer.from('png'))
    const puppeteer = await loadPuppeteer(makeDispatcher(statics, makeBackend(capture)))
    const breakClose = (impl: () => unknown) => {
      statics.readTpl(HTML_PATH)
      ;(statics.watcher[HTML_PATH] as Watcher).close.mockImplementation(impl)
    }

    breakClose(() => { throw new Error('close sync') })
    await expect(puppeteer.screenshotFile('kkk/react/test', HTML_PATH, {})).resolves.toMatchObject({ type: 'image' })

    breakClose(async () => { throw new Error('close async') })
    await expect(puppeteer.screenshotFile('kkk/react/test', HTML_PATH, {})).resolves.toMatchObject({ type: 'image' })
    await vi.waitFor(() => expect(loggerMock.debug).toHaveBeenCalledTimes(2))

    const failure = new Error('host failed')
    const failing = await loadPuppeteer(makeDispatcher(statics, makeBackend(capture), () => { throw failure }))
    breakClose(() => { throw new Error('close sync') })
    await expect(failing.screenshotFile('kkk/react/test', HTML_PATH, {})).rejects.toBe(failure)

    expect(seen.watcher).toBeDefined()
    expect(Object.hasOwn(statics.html, HTML_PATH)).toBe(false)
  })

  it('普通 screenshot 不碰宿主缓存', async () => {
    const other = seedOtherTemplate(statics)
    const puppeteer = await loadPuppeteer(makeDispatcher(statics, makeBackend(async () => Buffer.from('png'))))

    await puppeteer.screenshot('other', { tplFile: OTHER_TPL })

    expect(statics.html[OTHER_TPL]).toBe('<html></html>')
    expect(other.close).not.toHaveBeenCalled()
  })
})

describe('直连形状下清理安全空转', () => {
  beforeEach(() => {
    loggerMock.debug.mockClear()
  })

  afterEach(() => {
    globalThis.Renderer = undefined
  })

  /** 直连：getRenderer() 拿到后端实例本身，宿主 puppeteer.js 给它挂 screenshot，从不调 readTpl */
  const makeDirect = () => {
    const backend = makeBackend(async () => Buffer.from('png'))
    return Object.assign(backend, {
      screenshot: async (name: string, data: Data) => {
        const image = await backend.render(name, data)
        return image ? { type: 'image', file: image } : image
      },
      screenshots: async () => false
    })
  }

  it.each([
    ['没有 Renderer 全局', undefined],
    ['Renderer 上没有缓存表', {}],
    ['缓存表里没有本次的键', { html: { [OTHER_TPL]: '<html></html>' }, watcher: {} }]
  ])('%s', async (_label, renderer) => {
    const before = structuredClone(renderer)
    globalThis.Renderer = renderer
    const puppeteer = await loadPuppeteer(makeDirect())

    await expect(puppeteer.screenshotFile('kkk/react/test', HTML_PATH, {})).resolves.toMatchObject({ type: 'image' })

    expect(globalThis.Renderer).toEqual(before)
    expect(loggerMock.debug).not.toHaveBeenCalled()
  })
})
