/**
 * Unicode emoji 分词。
 *
 * 这片的失效方式是「出死图」或「把正文切碎」，两样都只在真机出图时才看得见，所以判据全钉在这里：
 *
 * - **没注册解析器时整段原样返回**。ktr 开发面板跑在浏览器里，读不到 node_modules，
 *   也不该为此打包 19.5MB 图源 —— 那条路必须是纯文本。
 * - **命不中文件清单的序列回退文本**。清单是「有没有图可查」的唯一判据，
 *   绕过它就会生成指向不存在 PNG 的节点，渲染出来是一个破图图标。
 * - **回退段与相邻文本合并**。不合并会把一句话碎成一堆单字节点，行内换行跟着乱。
 * - **裸 ™ © ® 保持文字**，带 VS16 的同一个字符仍按表情处理；显式 VS15 一律按文字。
 * - **补 VS16 这一步不能丢**。数据集里 ❤ 只落盘 `2764-fe0f`，而评论原文大量是裸 ❤。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  APPLE_EMOJI_64_FILES,
  isBareTextSequence,
  setUnicodeEmojiSrcResolver,
  splitUnicodeEmoji
} from '../../src/richtext/parse/index'

/** 解析器：清单里有的就给一个假 src，其余返回 null */
const resolverFromManifest = (filename: string): string | null =>
  APPLE_EMOJI_64_FILES.has(filename) ? `data:image/png;base64,${filename}` : null

/** 只取 kind 序列，断言切分结构时比整条对象好读 */
const kinds = (text: string): string[] => splitUnicodeEmoji(text).map(part => part.kind)

/** 取 emoji 段命中的文件名 */
const filenames = (text: string): string[] =>
  splitUnicodeEmoji(text).flatMap(part => part.kind === 'emoji' ? [part.filename] : [])

beforeEach(() => {
  setUnicodeEmojiSrcResolver(resolverFromManifest)
})

afterEach(() => {
  setUnicodeEmojiSrcResolver(null)
})

describe('没注册解析器', () => {
  it('整段原样返回一个文本段', () => {
    setUnicodeEmojiSrcResolver(null)

    expect(splitUnicodeEmoji('笑死 \u{1F602} 了')).toEqual([{ kind: 'text', text: '笑死 \u{1F602} 了' }])
  })
})

describe('splitUnicodeEmoji', () => {
  it('把文本与 emoji 切开', () => {
    expect(kinds('前\u{1F602}后')).toEqual(['text', 'emoji', 'text'])
  })

  it('纯文本不产生 emoji 段', () => {
    expect(splitUnicodeEmoji('一句普通的话')).toEqual([{ kind: 'text', text: '一句普通的话' }])
  })

  it('emoji 段带上原序列与 src', () => {
    const parts = splitUnicodeEmoji('\u{1F602}')

    expect(parts).toHaveLength(1)
    expect(parts[0]).toMatchObject({ kind: 'emoji', sequence: '\u{1F602}', filename: '1f602' })
    expect(parts[0]?.kind === 'emoji' && parts[0].src).toContain('data:image/png;base64,')
  })

  it('裸 ❤ 靠补 VS16 命中数据集', () => {
    // 数据集里只落盘 2764-fe0f，评论原文大量是裸 ❤；补 VS16 这步丢了这一条就回退成文本
    expect(filenames('\u{2764}')).toEqual(['2764-fe0f'])
  })

  it('带 VS16 的 ❤️ 命中同一个文件', () => {
    expect(filenames('\u{2764}\u{FE0F}')).toEqual(['2764-fe0f'])
  })

  it('肤色修饰算同一个序列', () => {
    expect(filenames('\u{1F44D}\u{1F3FD}')).toEqual(['1f44d-1f3fd'])
  })

  it('ZWJ 组合（家庭）不被拆成单个成员', () => {
    const parts = splitUnicodeEmoji('\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F466}')

    expect(parts).toHaveLength(1)
    expect(filenames('\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F466}')).toEqual(['1f468-200d-1f469-200d-1f466'])
  })

  it('国旗按成对区域指示符识别', () => {
    expect(filenames('\u{1F1E8}\u{1F1F3}')).toEqual(['1f1e8-1f1f3'])
  })

  it('keycap 的 VS16 补在 U+20E3 之前', () => {
    // 补在尾部会得到 0039-20e3-fe0f，数据集里没有这个名字，整条就静默回退成文本
    expect(filenames('9\u{20E3}')).toEqual(['0039-fe0f-20e3'])
  })

  it('命不中文件清单的序列回退成文本', () => {
    // 私用区码位永远不在数据集里，照样生成 emoji 节点就会出死图
    expect(kinds('\u{1F02C}')).toEqual(['text'])
  })

  it('文件清单是唯一判据：解析器照样给 src 也不上图', () => {
    // 上一条用的解析器自己也查清单，两道闸是冗余的，证明不了清单在起作用；
    // 这里换成「来者不拒」的解析器，清单就成了唯一拦得住死图的东西
    setUnicodeEmojiSrcResolver(() => 'data:image/png;base64,AAAA')

    expect(kinds('\u{1F02C}')).toEqual(['text'])
  })

  it('解析器返回 null 时也回退成文本', () => {
    setUnicodeEmojiSrcResolver(() => null)

    expect(kinds('前\u{1F602}后')).toEqual(['text'])
  })

  it('回退段与相邻文本合并成一段', () => {
    expect(splitUnicodeEmoji('a\u{00A9}b')).toEqual([{ kind: 'text', text: 'a\u{00A9}b' }])
  })

  it('连续 emoji 各自成段', () => {
    expect(kinds('\u{1F602}\u{1F44D}')).toEqual(['emoji', 'emoji'])
  })

  it('显式 VS15 按文字呈现', () => {
    expect(kinds('\u{2764}\u{FE0E}')).toEqual(['text'])
  })

  it('同一个解析器实例被反复调用时结果稳定', () => {
    // 正则带 /g，lastIndex 不重置会让第二次调用从上次的位置接着找
    expect(kinds('前\u{1F602}后')).toEqual(['text', 'emoji', 'text'])
    expect(kinds('前\u{1F602}后')).toEqual(['text', 'emoji', 'text'])
  })
})

describe('isBareTextSequence', () => {
  it('裸 ™ © ® 算文字', () => {
    expect(isBareTextSequence('\u{2122}')).toBe(true)
    expect(isBareTextSequence('\u{00A9}')).toBe(true)
    expect(isBareTextSequence('\u{00AE}')).toBe(true)
  })

  it('带 VS16 的同一字符不算文字', () => {
    expect(isBareTextSequence('\u{00A9}\u{FE0F}')).toBe(false)
  })

  it('普通 emoji 不算文字', () => {
    expect(isBareTextSequence('\u{1F602}')).toBe(false)
  })
})

describe('APPLE_EMOJI_64_FILES', () => {
  it('清单非空，且命名是小写十六进制加连字符', () => {
    // 空清单会让所有 emoji 静默回退文本，而上面每条用例都照样绿
    expect(APPLE_EMOJI_64_FILES.size).toBeGreaterThan(3000)
    for (const name of APPLE_EMOJI_64_FILES) {
      expect(name, name).toMatch(/^[0-9a-f]{4,}(?:-[0-9a-f]{4,})*$/)
    }
  })
})
