/**
 * 动态类型 → B站评论区 `type` 的映射。
 *
 * 这张表此前零覆盖，而它错了的症状很隐蔽：评论接口照常 200，只是 oid 被按错误的
 * 评论区类型去查，结果是「评论图是空的」或者「评论图里是别人的评论」，日志干净。
 *
 * 所以这里钉三件事：
 *
 * - **每个动态类型落在哪个评论区**，逐条对。
 * - **返回类型是字面量联合而不是 `number`**。amagi 把评论接口的 `type` 收窄成了
 *   字面量联合，返回 `number` 会在调用点报不可赋值；放宽回去这条类型断言会红。
 * - **未列出的类型兜底 1**，且匹配是整串相等 —— 不能让 `DYNAMIC_TYPE_AV_SOMETHING`
 *   这种新类型名靠前缀蹭中视频评论区。
 */
import { describe, expect, expectTypeOf, it } from 'vitest'

import { mapping_table } from '../../src/module/platform/bilibili/parse/comments'

/** 动态类型 → 期望的评论区 type */
const CASES: Array<[string, number]> = [
  ['DYNAMIC_TYPE_AV', 1],
  ['DYNAMIC_TYPE_PGC', 1],
  ['DYNAMIC_TYPE_UGC_SEASON', 1],
  ['DYNAMIC_TYPE_DRAW', 11],
  ['DYNAMIC_TYPE_ARTICLE', 12],
  ['DYNAMIC_TYPE_LIVE_RCMD', 17],
  ['DYNAMIC_TYPE_FORWARD', 17],
  ['DYNAMIC_TYPE_WORD', 17],
  ['DYNAMIC_TYPE_COMMON_SQUARE', 17],
  ['DYNAMIC_TYPE_MEDIALIST', 19]
]

describe('mapping_table', () => {
  it.each(CASES)('%s 走 type=%i 的评论区', (dynamicType, areaType) => {
    expect(mapping_table(dynamicType)).toBe(areaType)
  })

  it('返回类型收成字面量联合，而不是 number', () => {
    // 放宽成 number 时这条会红：amagi 的 fetchComments 只收那几个字面量
    expectTypeOf(mapping_table('DYNAMIC_TYPE_AV')).toEqualTypeOf<1 | 11 | 12 | 17 | 19>()
  })

  it('未知类型、空串都兜底到视频评论区', () => {
    expect(mapping_table('DYNAMIC_TYPE_WHATEVER')).toBe(1)
    expect(mapping_table('')).toBe(1)
  })

  it('按整串相等匹配，不按前缀', () => {
    // 'DYNAMIC_TYPE_AV' 是 'DYNAMIC_TYPE_AV_COLLECTION' 的前缀，靠前缀命中就会把
    // 将来某个新类型悄悄塞进视频评论区；兜底值恰好也是 1，所以这里要连带验相邻的 11
    expect(mapping_table('DYNAMIC_TYPE_DRAW_EXTRA')).toBe(1)
    expect(mapping_table('DYNAMIC_TYPE_DRA')).toBe(1)
  })

  it('覆盖了表里全部取值，没有漏掉某个评论区', () => {
    // 少写一个 case 时这条会红：上面 it.each 的条数再多也证明不了「表没扩」
    expect([...new Set(CASES.map(([, areaType]) => areaType))].sort((a, b) => a - b))
      .toEqual([1, 11, 12, 17, 19])
  })
})
