import { beforeEach, describe, expect, it, vi } from 'vitest'

const configMock = vi.hoisted(() => ({
  douyin: {} as { numcomment?: number, numcomments?: number },
  bilibili: {} as { numcomment?: number, bilibilinumcomments?: number },
  kuaishou: {} as { numcomment?: number, kuaishounumcomments?: number },
  xiaohongshu: {} as { numcomment?: number }
}))

// comment-limit 经 utils barrel 取 Config；不桩它会顺着 barrel 走到宿主 lib/config/config.js 的顶层 await
vi.mock('../../src/module/utils/config/Config', () => ({ default: configMock }))

import {
  bilibiliCommentLimit,
  douyinCommentLimit,
  kuaishouCommentLimit,
  resolveCommentLimit,
  xiaohongshuCommentLimit
} from '../../src/module/platform/common/comment-limit'

describe('resolveCommentLimit 取整', () => {
  // amagi 评论端点的 number 全是 int()，小数原样发过去就是 PARAM_INVALID
  it.each([
    ['0.5 → 0（不出评论图）', 0.5, 0],
    ['2.7 → 2', 2.7, 2],
    ['0 → 0', 0, 0],
    ['整数原样', 8, 8]
  ])('%s', (_label, preferred, expected) => {
    expect(resolveCommentLimit(preferred, 3)).toBe(expected)
  })

  // 取整若套在 preferred 上，Math.floor(undefined) 是 NaN，`??` 不认 NaN 为空，旧键就永远回落不到
  it('新键缺失时回落旧键，而不是变成 NaN', () => {
    expect(resolveCommentLimit(undefined, 3)).toBe(3)
  })

  it('回落到的旧键是小数时同样取整', () => {
    expect(resolveCommentLimit(undefined, 4.9)).toBe(4)
  })

  it('两个键都缺时回落 5', () => {
    expect(resolveCommentLimit(undefined, undefined)).toBe(5)
  })

  // 调用点只认 `> 0`：负数与 NaN 取整后仍然过不了闸门，不需要另外兜
  it.each([
    ['负数', -1.5],
    ['NaN', Number.NaN]
  ])('%s 取整后过不了 > 0', (_label, preferred) => {
    expect(resolveCommentLimit(preferred, 3) > 0).toBe(false)
  })
})

describe('四个平台 wrapper 各读各的键', () => {
  beforeEach(() => {
    configMock.douyin = {}
    configMock.bilibili = {}
    configMock.kuaishou = {}
    configMock.xiaohongshu = {}
  })

  it('抖音：新键 numcomment 优先，旧键 numcomments 兜底', () => {
    configMock.douyin = { numcomments: 3.6 }
    expect(douyinCommentLimit()).toBe(3)
    configMock.douyin = { numcomment: 7.2, numcomments: 3 }
    expect(douyinCommentLimit()).toBe(7)
  })

  it('B站：新键 numcomment 优先，旧键 bilibilinumcomments 兜底', () => {
    configMock.bilibili = { bilibilinumcomments: 4.1 }
    expect(bilibiliCommentLimit()).toBe(4)
    configMock.bilibili = { numcomment: 6.9, bilibilinumcomments: 4 }
    expect(bilibiliCommentLimit()).toBe(6)
  })

  it('快手：新键 numcomment 优先，旧键 kuaishounumcomments 兜底', () => {
    configMock.kuaishou = { kuaishounumcomments: 2.2 }
    expect(kuaishouCommentLimit()).toBe(2)
    configMock.kuaishou = { numcomment: 9.5, kuaishounumcomments: 2 }
    expect(kuaishouCommentLimit()).toBe(9)
  })

  // 小红书没有旧键：缺键直接回落 5，而不是去读别的平台的键
  it('小红书：只读 numcomment，缺键回落 5', () => {
    configMock.xiaohongshu = { numcomment: 1.8 }
    expect(xiaohongshuCommentLimit()).toBe(1)
    configMock.xiaohongshu = {}
    expect(xiaohongshuCommentLimit()).toBe(5)
  })

  // 四个值互不相同才分得出谁读了谁的那一节
  it('不会读到别的平台的键', () => {
    configMock.douyin = { numcomment: 1 }
    configMock.bilibili = { numcomment: 2 }
    configMock.kuaishou = { numcomment: 3 }
    configMock.xiaohongshu = { numcomment: 4 }
    expect([douyinCommentLimit(), bilibiliCommentLimit(), kuaishouCommentLimit(), xiaohongshuCommentLimit()])
      .toEqual([1, 2, 3, 4])
  })
})
