import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterAll, describe, expect, it, vi } from 'vitest'

/**
 * Unicode emoji 图源的真实链路：清单 ↔ 数据包、宿主解析器 → `data:` URL、SSR 出 `<img>`。
 * `richtext-unicode-emoji.test.ts` 只测分词，解析器在那边是替身。
 */

// 注册解析器的同时会登记热重载 disposer，单测里不需要那套运行时
vi.mock('../../src/module/hot-reload/index', () => ({ registerDisposer: vi.fn() }))

await import('../../src/module/utils/render/emoji-assets')
const {
  APPLE_EMOJI_64_FILES,
  createEmojiNode,
  createRichTextDocument,
  createTextNode,
  renderRichTextToReact,
  setUnicodeEmojiSrcResolver
} = await import('../../ktr/richtext/index')

const require = createRequire(import.meta.url)
const emojiPackageDir = path.join(path.dirname(require.resolve('emoji-datasource-apple/package.json')), 'img', 'apple', '64')

afterAll(() => {
  // 解析器是模块级状态，不注销会漏进同进程的其它测试文件
  setUnicodeEmojiSrcResolver(null)
})

describe('appleEmojiFiles 清单', () => {
  it('每个文件名都真实存在于数据包内：漏跑 gen:emoji 或换了数据集版本时在这里炸', () => {
    const missing = [...APPLE_EMOJI_64_FILES].filter(stem => !existsSync(path.join(emojiPackageDir, `${stem}.png`)))

    expect(missing).toEqual([])
  })
})

describe('createRichTextDocument 的 emoji 图片化', () => {
  it('真实解析器给出 data: URL，且命中模板侧图片来源白名单', () => {
    const doc = createRichTextDocument([createTextNode('好耶🔥')])
    const emojiNode = doc.nodes.find(node => node.type === 'emoji')

    if (emojiNode?.type !== 'emoji') throw new Error('expected an emoji node')
    expect(emojiNode.name).toBe('🔥')
    expect(emojiNode.src).toMatch(/^data:image\/png;base64,[a-z0-9+/=]+$/i)
    expect(emojiNode.scale).toBe(0.8)
  })

  it('平台表情节点原样保留', () => {
    const doc = createRichTextDocument([createEmojiNode('小黄脸', 'https://i0.hdslb.com/bfs/emote/emote.png')])

    expect(doc.nodes).toHaveLength(1)
    expect(doc.nodes[0]).toMatchObject({ type: 'emoji', src: 'https://i0.hdslb.com/bfs/emote/emote.png' })
  })

  it('端到端 SSR：emoji 出内联图，两侧文字照常输出', () => {
    const html = renderToStaticMarkup(renderRichTextToReact(createRichTextDocument([createTextNode('好耶🔥中文')])))

    expect(html.match(/<img /g)).toHaveLength(1)
    expect(html).toContain('src="data:image/png;base64,')
    expect(html).toContain('alt="🔥"')
    expect(html).toContain('好耶')
    expect(html).toContain('中文')
  })
})
