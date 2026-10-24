import { describe, expect, it } from 'vitest'

// 条数由调用点传进来，comments.ts 不读 Config，这里不需要任何 mock
import { buildRenderComments } from '../../src/module/platform/xiaohongshu/parse/comments'

/**
 * `xiaohongshu/comment` 模板把 ip_location 原样插进 JSX（`{props.ip_location}`），
 * 没有任何空值分支，所以这里给空串就是评论头上一段突兀的留白。
 * 上游兜的是「未知」—— 这组用例把主评论、子评论两处对齐钉住。
 */
describe('buildRenderComments ip_location 兜底', () => {
  const comment = (overrides: Record<string, unknown> = {}) => ({
    id: 'c1',
    user_info: { nickname: '张三' },
    show_tags: [],
    ...overrides
  })

  it('主评论缺少 ip_location 时兜「未知」而不是空串', () => {
    const [rendered] = buildRenderComments([comment()], [], 'note-1', 10)

    expect(rendered?.ip_location).toBe('未知')
  })

  it('主评论 ip_location 为空串时同样兜「未知」', () => {
    const [rendered] = buildRenderComments([comment({ ip_location: '' })], [], 'note-1', 10)

    expect(rendered?.ip_location).toBe('未知')
  })

  it('子评论缺少 ip_location 时兜「未知」', () => {
    const [rendered] = buildRenderComments(
      [comment({ sub_comments: [{ id: 'sub1', user_info: { nickname: '李四' } }] })],
      [],
      'note-1',
      10
    )

    expect(rendered?.sub_comments[0]?.ip_location).toBe('未知')
  })

  it('有真实归属地时原样保留', () => {
    const [rendered] = buildRenderComments([comment({ ip_location: '广东' })], [], 'note-1', 10)

    expect(rendered?.ip_location).toBe('广东')
  })
})

/**
 * 渲染列表按调用点传进来的条数截断，模板头部的「评论数量」必须跟截断后的卡片数一致。
 * 这里钉住截断本身，条数怎么从配置算出来由 handler-guard 那组用例覆盖。
 */
describe('buildRenderComments 渲染条数受 limit 约束', () => {
  const comments = Array.from({ length: 5 }, (_, index) => ({
    id: `c${index}`,
    user_info: { nickname: `u${index}` },
    show_tags: []
  }))

  it('抓回来的条数超过 limit 时只渲染前 N 条', () => {
    expect(buildRenderComments(comments, [], 'note-1', 2)).toHaveLength(2)
  })

  // limit 为 0 时调用点压根不会建评论支线，这里只钉住「真传进来也不会漏出卡片」
  it('limit 为 0 时渲染空列表', () => {
    expect(buildRenderComments(comments, [], 'note-1', 0)).toHaveLength(0)
  })
})
