import { runInNewContext } from 'node:vm'
import { describe, expect, it } from 'vitest'

import { renderVideoPreviewPage } from '../../src/module/server/video-preview'

const getPreviewScript = (html: string) => {
  const script = html.match(/<script>\s*([\s\S]*?)\s*<\/script>/)?.[1]
  if (!script) throw new Error('预览 HTML 缺少脚本')
  return script
}

const readPreviewContext = (script: string) => {
  const context = { window: { __VIDEO_PREVIEW__: {} }, document: { getElementById: () => null } }
  runInNewContext(script, context)
  return context
}

describe('React video preview page', () => {
  it('renders the preview state and escapes untrusted values', () => {
    const filename = '</title><script>globalThis.pwned=true</script>\u2028\u2029.mp4'
    const videoUrl = '/kkk/v1/stream/example.mp4?x=<unsafe>'
    const html = renderVideoPreviewPage({
      filename,
      videoUrl,
      removeCache: true,
      createdAt: 1_000,
      expireAt: 61_000,
      eventsUrl: '/kkk/v1/video/example.mp4/events',
      now: () => 1_000,
      fontStylesheetUrls: ['/kkk/assets/fonts/webfont-harmony-sans-sc/css/index-full.css'],
      css: '.preview-test{display:block}'
    })

    expect(html).toContain('<!DOCTYPE html>')
    expect(html).toContain('id="preview-countdown"')
    expect(html).toContain('/kkk/v1/video/example.mp4/events')
    expect(html).toContain('.preview-test{display:block}')
    expect(html).toContain('01:00')
    expect(html).not.toContain('</title><script>globalThis.pwned=true</script>')
    expect(html).toContain('\\u003c/script>')

    const script = getPreviewScript(html)
    const serializedState = script.match(/window\.__VIDEO_PREVIEW__\s*=\s*(\{[\s\S]*?\})\s*;/)?.[1]
    expect(serializedState).toContain('\\u2028')
    expect(serializedState).toContain('\\u2029')
    expect(serializedState).not.toContain('\u2028')
    expect(serializedState).not.toContain('\u2029')
    expect(serializedState).not.toContain('<')
    const context = readPreviewContext(script)
    expect(context.window.__VIDEO_PREVIEW__).toMatchObject({ filename, videoUrl })
    expect(context).not.toHaveProperty('pwned')
  })

  it.each([
    'C:\\preview-private-fixture\\server-only\\clip.mp4',
    '/preview-private-fixture/server-only/clip.mp4'
  ])('渲染器只公开播放状态，不披露额外传入的路径 %s', filePath => {
    const options = {
      filename: 'clip.mp4',
      filePath,
      videoUrl: '/kkk/v1/stream/fixture',
      eventsUrl: '/kkk/v1/video/fixture/events',
      removeCache: true,
      createdAt: 1_000,
      expireAt: 61_000,
      now: () => 2_000,
      fontStylesheetUrls: [],
      css: ''
    }
    const html = renderVideoPreviewPage(options)
    expect(html).not.toContain('filePath')
    expect(html).not.toContain(filePath)
    expect(html).not.toContain(JSON.stringify(filePath).slice(1, -1))
    expect(html).not.toContain('preview-private-fixture')

    const state = readPreviewContext(getPreviewScript(html)).window.__VIDEO_PREVIEW__
    expect(state).not.toHaveProperty('filePath')
    expect(JSON.stringify(state)).not.toContain('preview-private-fixture')
    expect(state).toEqual({
      filename: 'clip.mp4',
      videoUrl: '/kkk/v1/stream/fixture',
      eventsUrl: '/kkk/v1/video/fixture/events',
      removeCache: true,
      createdAt: 1_000,
      expireAt: 61_000,
      serverNow: 2_000,
      remainingMs: 59_000,
      removed: false
    })
  })

  const createPreview = (removeCache: boolean, eventsUrl = '/kkk/v1/video/example.mp4/events') => {
    const html = renderVideoPreviewPage({
      filename: 'example.mp4',
      videoUrl: '/kkk/v1/stream/example.mp4',
      removeCache,
      createdAt: 1_000,
      expireAt: 61_000,
      eventsUrl,
      now: () => 1_000,
      fontStylesheetUrls: [],
      css: ''
    })
    const script = getPreviewScript(html)

    const countdown = { textContent: '' }
    class FakeEventSource {
      static instances: FakeEventSource[] = []
      onmessage?: (event: { data: string }) => void
      closed = false
      closeCalls = 0

      constructor (readonly url: string) {
        FakeEventSource.instances.push(this)
      }

      close (): void {
        this.closed = true
        this.closeCalls++
      }
    }

    runInNewContext(script, {
      window: {},
      document: { getElementById: () => countdown },
      EventSource: FakeEventSource
    })

    return { countdown, source: FakeEventSource.instances[0], instances: FakeEventSource.instances }
  }

  it.each([
    { removeCache: false, initial: '不删除', terminal: '不删除' },
    { removeCache: true, initial: '01:00', terminal: '00:00' }
  ])('removeCache=$removeCache 时终态只关闭一次，坏 JSON 不改变状态', ({ removeCache, initial, terminal }) => {
    const { countdown, source, instances } = createPreview(removeCache)
    expect(instances).toHaveLength(1)
    expect(source).toBeDefined()
    expect(source?.url).toBe('/kkk/v1/video/example.mp4/events')
    expect(source?.closeCalls).toBe(0)
    expect(source?.closed).toBe(false)
    expect(countdown.textContent).toBe(initial)

    expect(() => source?.onmessage?.({ data: '{' })).not.toThrow()
    expect(source?.closeCalls).toBe(0)
    expect(source?.closed).toBe(false)
    expect(instances).toHaveLength(1)
    expect(countdown.textContent).toBe(initial)

    const terminalEvent = { data: JSON.stringify({ removeCache, removed: true }) }
    source?.onmessage?.(terminalEvent)
    expect(source?.closeCalls).toBe(1)
    expect(source?.closed).toBe(true)
    expect(instances).toHaveLength(1)
    expect(countdown.textContent).toBe(terminal)

    expect(() => source?.onmessage?.(terminalEvent)).not.toThrow()
    expect(source?.closeCalls).toBe(1)
    expect(source?.closed).toBe(true)
    expect(instances).toHaveLength(1)
    expect(countdown.textContent).toBe(terminal)
  })

  it.each([
    { removeCache: false, ticking: '不删除', zero: '不删除' },
    { removeCache: true, ticking: '00:10', zero: '00:00' }
  ])('removeCache=$removeCache 时非终态和零秒都保持连接', ({ removeCache, ticking, zero }) => {
    const { countdown, source, instances } = createPreview(removeCache)
    for (const [remainingMs, expected] of [[10_000, ticking], [0, zero]] as const) {
      source?.onmessage?.({
        data: JSON.stringify({ removeCache, removed: false, remainingMs })
      })
      expect(source?.closeCalls).toBe(0)
      expect(source?.closed).toBe(false)
      expect(instances).toHaveLength(1)
      expect(countdown.textContent).toBe(expected)
    }
  })

  it.each([
    { payload: { expireAt: 61_000, serverNow: 1_000 }, expected: '01:00' },
    { payload: {}, expected: '--:--' },
    { payload: { remainingMs: -1_000 }, expected: '00:00' },
    { payload: { remainingMs: 3_661_000 }, expected: '01:01:01' }
  ])('非终态倒计时显示 $expected 且不关闭连接', ({ payload, expected }) => {
    const { countdown, source, instances } = createPreview(true)
    source?.onmessage?.({
      data: JSON.stringify({ removeCache: true, removed: false, ...payload })
    })
    expect(source?.closeCalls).toBe(0)
    expect(source?.closed).toBe(false)
    expect(instances).toHaveLength(1)
    expect(countdown.textContent).toBe(expected)
  })

  it.each([
    { removeCache: false, expected: '不删除' },
    { removeCache: true, expected: '01:00' }
  ])('removeCache=$removeCache 时没有事件 URL 不建连', ({ removeCache, expected }) => {
    const { countdown, instances } = createPreview(removeCache, '')
    expect(instances).toHaveLength(0)
    expect(countdown.textContent).toBe(expected)
  })
})
