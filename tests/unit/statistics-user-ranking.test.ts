import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

import { buildGroupUserRanking } from '../../src/module/utils/statistics/user-ranking'
import type { MessageEvent } from '../../src/types/message'

/** 造一行成员补全输入，不依赖聚合层的返回值 */
const row = (userId: string, count = 1, segments: Array<{ platform: 'douyin' | 'bilibili' | 'kuaishou' | 'xiaohongshu'; count: number }> = [{ platform: 'douyin', count }]) => ({
  key: userId,
  count,
  segments
})

/** 造一个只带 gml 的假 Bot，模拟宿主的群成员表 */
const eventWithMembers = (
  members: Map<string | number, unknown>,
  groupKey: string | number = '10086'
): MessageEvent => ({
  bot: { gml: new Map([[groupKey, members]]) }
} as unknown as MessageEvent)

describe('buildGroupUserRanking', () => {
  it('群名片优先于昵称', () => {
    const e = eventWithMembers(new Map([['1', { card: '名片', nickname: '昵称' }]]))

    expect(buildGroupUserRanking(e, '10086', [row('1')])[0]?.name).toBe('名片')
  })

  it('没有名片时退回昵称，两者都没有时退回 name', () => {
    const e = eventWithMembers(new Map<string | number, unknown>([
      ['1', { nickname: '昵称' }],
      ['2', { name: '只有 name' }]
    ]))

    const ranking = buildGroupUserRanking(e, '10086', [row('1'), row('2')])
    expect(ranking.map(entry => entry.name)).toEqual(['昵称', '只有 name'])
  })

  it('群号与用户号都按宿主的 Number(id) || id 归一化，number 键也查得到', () => {
    // icqq 的 gml 两层键都是 number
    const e = eventWithMembers(new Map<string | number, unknown>([[114514, { card: '数字键' }]]), 10086)

    expect(buildGroupUserRanking(e, '10086', [row('114514')])[0]?.name).toBe('数字键')
  })

  it('查不到昵称时短 ID 原样显示', () => {
    const e = eventWithMembers(new Map())

    expect(buildGroupUserRanking(e, '10086', [row('114514')])[0]?.name).toBe('114514')
  })

  it('查不到昵称时长 openid 截断成头尾，不整串铺出来', () => {
    const openid = 'A1B2C3D4E5F60718293A4B5C6D7E8F90'
    const e = eventWithMembers(new Map())

    const entry = buildGroupUserRanking(e, '10086', [row(openid)])[0]
    expect(entry?.name).toBe('A1B2C3…8F90')
    // userId 本身不动，调用点还能拿它做别的
    expect(entry?.userId).toBe(openid)
  })

  it('纯数字 QQ 号给头像直链，openid 现场生成一张，绝不留空', () => {
    const e = eventWithMembers(new Map())

    expect(buildGroupUserRanking(e, '10086', [row('114514')])[0]?.avatar)
      .toBe('https://q1.qlogo.cn/g?b=qq&nk=114514&s=640')
    // 模板契约要求 avatar 必有值，拿不到直链就得是一张能直接喂给 <img> 的 PNG
    expect(buildGroupUserRanking(e, '10086', [row('A1B2C3D4E5F6')])[0]?.avatar)
      .toMatch(/^data:image\/png;base64,[A-Za-z0-9+/]+=*$/)
  })

  it('平台构成原样带过去，次数与顺序都不改', () => {
    const e = eventWithMembers(new Map())
    const segments = [
      { platform: 'douyin' as const, count: 3 },
      { platform: 'bilibili' as const, count: 2 },
      { platform: 'kuaishou' as const, count: 1 },
      { platform: 'xiaohongshu' as const, count: 1 }
    ]

    const entry = buildGroupUserRanking(e, '10086', [row('1', 7, segments)])[0]
    expect(entry?.count).toBe(7)
    expect(entry?.segments).toEqual(segments)
  })

  it('宿主完全没有 gml 时不炸，全部回落成 userId', () => {
    const e = {} as MessageEvent

    expect(buildGroupUserRanking(e, '10086', [row('114514')])[0]?.name).toBe('114514')
  })

  it('空输入返回空数组', () => {
    expect(buildGroupUserRanking({} as MessageEvent, '10086', [])).toEqual([])
  })

  it('T5：多行按输入保序，昵称换行、分段和零次数行原样保留', () => {
    const event = eventWithMembers(new Map([
      ['b', { card: '乙\n第二行' }],
      ['a', { nickname: '甲' }]
    ]))
    const ranking = buildGroupUserRanking(event, '10086', [
      row('a', 5, [{ platform: 'douyin', count: 3 }, { platform: 'bilibili', count: 2 }]),
      row('b', 0, [])
    ])

    expect(ranking).toMatchObject([
      { userId: 'a', name: '甲', count: 5, segments: [{ platform: 'douyin', count: 3 }, { platform: 'bilibili', count: 2 }] },
      { userId: 'b', name: '乙\n第二行', count: 0, segments: [] }
    ])
    expect(ranking.map(entry => entry.userId)).toEqual(['a', 'b'])
    expect(ranking[0].segments.reduce((sum, segment) => sum + segment.count, 0)).toBe(5)
    expect(ranking.every(entry => /^data:image\/png;base64,/.test(entry.avatar))).toBe(true)
  })
})

/**
 * 排行区块里「名字」那几格的裁字回归。
 *
 * 为什么读源码而不是渲染组件：出问题的是 CSS 裁切，而裁没裁只有真正出图
 * （puppeteer 的布局 + 亚像素取整）时才看得出来；jsdom 没有布局引擎，
 * 渲染出 DOM 也测不到「字符被切掉一半」。所以这里钉的是唯一那条复发入口 ——
 * 「别再把裁切类名加回这几格」。
 */
const templateSource = (path: string): string => readFileSync(resolve(import.meta.dirname, '..', '..', path), 'utf8')

const RANK_LIST = 'ktr/template/statistics/components/RankList.tsx'
const GLOBAL_STATISTICS = 'ktr/template/statistics/global/components/GlobalStatistics.tsx'

/**
 * 会把字形裁掉一半的类名。
 *
 * `truncate` 是 overflow:hidden + white-space:nowrap + text-overflow:ellipsis 三件套，
 * 后面几个是把它拆开写时的等价物 —— 只要盒子宽度是 flex 压出来的分数值，
 * 省略号就可能画不出来而绘制照样停在边界上，也就是「最后一个字符只剩一半」。
 */
const CLIPPING_CLASSES = ['truncate', 'overflow-hidden', 'text-ellipsis', 'whitespace-nowrap', 'line-clamp']

/**
 * 取「直接渲染 `{expr}...` 的那个元素」的 className 串。
 *
 * 不用正则整段匹配：昵称这类表达式在同一个组件里还会出现在 `alt=` / `key=` 上，
 * 靠「紧挨在 `">` 后面」这个位置关系筛出真正带样式的那一个，比堆转义可靠。
 */
const classNameRendering = (source: string, expr: string): string => {
  const needle = `{${expr}`
  for (let at = source.indexOf(needle); at !== -1; at = source.indexOf(needle, at + 1)) {
    // JSX 里标签和表达式之间可能换行缩进，先把这段空白去掉再看是不是标签结尾
    const before = source.slice(0, at).replace(/\s+$/, '')
    if (!before.endsWith('">')) continue
    const opens = before.lastIndexOf('className="')
    if (opens === -1) continue
    const className = before.slice(opens + 'className="'.length, before.length - 2)
    // 收尾的 `">` 也可能是别的属性（alt= 之类）的，那种情况下切出来会跨过引号
    if (className.includes('"')) continue
    return className
  }
  throw new Error(`模板里找不到渲染 ${expr} 的元素，这条断言要跟着模板一起更新`)
}

describe('排行区块的名字不能被裁', () => {
  it('榜单的名字用 break-all 换行，不带任何裁切类名', () => {
    const className = classNameRendering(templateSource(RANK_LIST), 'row.name')

    // 必须是 break-all 而不是 break-words：只有它会压低 min-content 宽度，
    // 长昵称 / openid 才缩得进被 flex 压窄的那一列，理由详见模板里的注释
    expect(className.split(/\s+/)).toContain('break-all')
    for (const clipping of CLIPPING_CLASSES) {
      expect(className).not.toContain(clipping)
    }
  })

  /**
   * 上一条只守住 RankList 自己。全局海报的群组排行曾经是自己排的版，
   * 改回去的话上面那条照样全绿、裁切却回来了，所以这里钉死它走的是同一个组件。
   */
  it('全局海报的群组排行走 RankList，不自己排版', () => {
    expect(templateSource(GLOBAL_STATISTICS)).toContain('<RankList rows={groupRows}')
  })
})
