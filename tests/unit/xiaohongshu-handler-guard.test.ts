import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { xiaohongshuFetcher } from '../../src/module/utils/amagiClient'
import { parseSucceeded, parseUnresolved } from '../../src/module/utils/parse-outcome'

/**
 * 取数方法名的全集。下面的期望数组都用 `satisfies` 钉在它上面：`toEqual` 的形参是
 * 无约束泛型，光写字面量的话上游改名后这里会静默变成「断言一串谁也不会调用的名字」。
 */
type XiaohongshuApiMethod = keyof typeof xiaohongshuFetcher

const configMock = vi.hoisted(() => ({
  app: { parseTip: false },
  cookies: { xiaohongshu: 'xhs-cookie' },
  xiaohongshu: { sendContent: [] as string[], numcomment: 5 }
}))

/**
 * 裸 fetcher 上只列被测那条路会用到的三个方法，而且都是具名 handle：
 * 写成 `new Proxy({}, { get: () => vi.fn() })` 的话每次属性访问都是一个新 `vi.fn()`，
 * 调用断言永远拿不到收到调用的那一份。
 *
 * `requestConfig` 是个哨兵值，用来认第三个实参真的到位 —— 小红书不在 `Base.amagi`
 * 的错误卡片包装里（那层只包 bilibili / douyin），cookie 和请求配置都得由调用点自己带。
 */
const api = vi.hoisted(() => {
  const requestConfig = { timeout: 15_000 }
  return {
    requestConfig,
    buildAmagiRequestConfig: vi.fn(() => requestConfig),
    fetcher: {
      fetchNoteDetail: vi.fn(),
      fetchEmojiList: vi.fn(),
      fetchNoteComments: vi.fn()
    } satisfies Partial<Record<XiaohongshuApiMethod, unknown>>
  }
})
const renderMock = vi.hoisted(() => vi.fn())
const downloadVideoMock = vi.hoisted(() => vi.fn())
const loggerDebug = vi.fn()
const loggerError = vi.fn()

globalThis.logger = {
  debug: loggerDebug,
  error: loggerError
} as unknown as typeof logger

vi.mock('../../src/module/utils/Config', () => ({
  default: configMock
}))

vi.mock('../../src/module/utils/Network/index', () => ({
  baseHeaders: {}
}))

vi.mock('../../src/module/utils/Render', () => ({
  Render: renderMock
}))

vi.mock('../../src/module/utils/Common', () => ({
  default: { removeFile: vi.fn() }
}))

vi.mock('../../src/module/utils/ImageHelper', () => ({
  processImageUrl: vi.fn()
}))

vi.mock('../../src/runtime/host/common', () => ({
  default: { makeForwardMsg: vi.fn() }
}))

vi.mock('../../src/module/platform/xiaohongshu/livePhoto', () => ({
  buildLivePhotoMessages: vi.fn(),
  // 批量入口的默认返回：results 为空 => 每张图都走普通图片回退分支。
  buildLivePhotoMessagesBatch: vi.fn(async () => ({ results: [], tempFiles: [], generatedLivePhoto: false })),
  buildLivePhotoTipMessage: vi.fn(),
  pickXiaohongshuImageUrl: vi.fn()
}))

// comments.js 不打桩：分页取数的 getCommentLimit、渲染 payload 的 buildRenderComments
// 都在里面，桩掉「置顶排在前面」这条就没在验真东西了。Config / ImageHelper 已经打过桩，
// 真模块跑起来没有外部依赖（表情列表拿 { success: true } 时 buildXiaohongshuEmojiList 自然返回 []）。

// 镜像 Base.ts:502 的判据：非对象不算发出；标量 message_id 看真假；
// message_id / data 数组非空算发出；带 error 且无发出记录算失败；其余算发出
const wasMessageSentStub = vi.hoisted(() => (status: unknown): boolean => {
  if (typeof status !== 'object' || status === null) return false
  const { message_id, data, error } = status as Record<string, unknown>
  if (typeof message_id === 'string' || typeof message_id === 'number') return Boolean(message_id)
  if (Array.isArray(message_id) && message_id.length > 0) return true
  if (Array.isArray(data) && data.length > 0) return true
  if (Array.isArray(error) || (error !== undefined && error !== null)) return false
  return true
})

vi.mock('../../src/module/utils/Base', () => ({
  Base: class {
    e: unknown

    constructor (e: unknown) {
      this.e = e
    }
  },
  downloadVideo: downloadVideoMock,
  wasMessageSent: wasMessageSentStub
}))

vi.mock('../../src/module/utils/amagiClient', () => ({
  xiaohongshuFetcher: api.fetcher,
  buildAmagiRequestConfig: api.buildAmagiRequestConfig
}))

/** 宿主 loader 把发送异常吞成这个形状（lib/plugins/loader.js:471-475），不抛也没发出去 */
const failedSend = () => ({ message_id: [], data: [], error: [new Error('发送消息错误')] })

/** 适配器汇报发送成功的形状，见 tests/unit/upload-send-result.test.ts */
const sentOk = () => ({ message_id: ['msg-1'], data: [{ id: 'msg-1' }], error: [] })

const { Xiaohongshu, fetchConfiguredNoteComments } = await import('../../src/module/platform/xiaohongshu/xiaohongshu')

/** 这次解析真正打过的取数方法，按名字排好序便于比对 */
const touchedApiMethods = (): XiaohongshuApiMethod[] => {
  const methods = Object.keys(api.fetcher) as Array<keyof typeof api.fetcher>
  return methods.filter(method => api.fetcher[method].mock.calls.length > 0).sort()
}

beforeEach(() => {
  configMock.app.parseTip = false
  configMock.cookies.xiaohongshu = 'xhs-cookie'
  configMock.xiaohongshu.sendContent = []
  configMock.xiaohongshu.numcomment = 5
  renderMock.mockReset()
  downloadVideoMock.mockReset()
  downloadVideoMock.mockResolvedValue(true)
  loggerDebug.mockClear()
  loggerError.mockClear()
  for (const method of Object.values(api.fetcher)) method.mockReset()
  api.fetcher.fetchNoteDetail.mockResolvedValue({
    success: true,
    data: {
      data: {
        items: [{ note_card: { note_id: 'note-1' } }]
      }
    }
  })
  api.fetcher.fetchEmojiList.mockResolvedValue({ success: true })
  api.fetcher.fetchNoteComments.mockResolvedValue({ success: true })
})

describe('Xiaohongshu guarded Amagi integration', () => {
  it('loads note data through the shared fetcher with an explicit cookie, not a bound client', async () => {
    const reply = vi.fn()
    const handler = new Xiaohongshu({ reply } as never)

    await expect(handler.parse({ type: 'note', note_id: 'note-1', xsec_token: 'token-1' }))
      .resolves.toEqual(parseUnresolved('小红书未产生可发送内容；note_id=note-1；sendContent=[]'))

    expect(api.fetcher.fetchNoteDetail).toHaveBeenCalledWith(
      { typeMode: 'strict', note_id: 'note-1', xsec_token: 'token-1' },
      'xhs-cookie',
      api.requestConfig
    )
    // sendContent 为空时除了笔记详情一个接口都不该碰
    expect(touchedApiMethods()).toEqual(['fetchNoteDetail'] satisfies XiaohongshuApiMethod[])
    expect(reply).not.toHaveBeenCalled()
  })

  /**
   * 上游在取数之前就会回一句「检测到小红书链接，开始解析」，本仓库的 bilibili/douyin/kuaishou
   * 也都有，只有小红书漏了 —— 开了 parseTip 的用户在小红书链接上看不到任何反馈。
   */
  it('replies with the parse tip when parseTip is enabled', async () => {
    configMock.app.parseTip = true
    const reply = vi.fn()
    const handler = new Xiaohongshu({ reply } as never)

    await expect(handler.parse({ type: 'note', note_id: 'note-1', xsec_token: 'token-1' }))
      .resolves.toEqual(parseUnresolved('小红书未产生可发送内容；note_id=note-1；sendContent=[]'))

    expect(reply).toHaveBeenCalledWith('检测到小红书链接，开始解析')
  })

  it('replies and stays unresolved when the configured Cookie is missing', async () => {
    configMock.cookies.xiaohongshu = ''
    const reply = vi.fn()
    const handler = new Xiaohongshu({ reply } as never)

    await expect(handler.parse({ type: 'note', note_id: 'note-cookie', xsec_token: 'token-1' }))
      .resolves.toEqual(parseUnresolved('未配置小红书 Cookies；note_id=note-cookie'))

    expect(reply).toHaveBeenCalledWith('我还没有小红书 Cookies，暂时无法解析')
    expect(touchedApiMethods()).toEqual([])
  })

  it('keeps note_id in an empty detail error', async () => {
    api.fetcher.fetchNoteDetail.mockResolvedValue({ success: true, data: { data: { items: [] } } })
    const handler = new Xiaohongshu({ reply: vi.fn() } as never)

    await expect(handler.parse({ type: 'note', note_id: 'note-empty', xsec_token: 'token-1' }))
      .rejects.toThrow('小红书笔记数据为空；note_id=note-empty')
  })

  it('keeps note_id in the emoji fallback log', async () => {
    configMock.xiaohongshu.sendContent = ['info']
    const emojiError = new Error('emoji exploded')
    api.fetcher.fetchEmojiList.mockRejectedValue(emojiError)
    renderMock.mockResolvedValue('rendered-note-card')
    const handler = new Xiaohongshu({ reply: vi.fn() } as never)

    await handler.parse({ type: 'note', note_id: 'note-emoji', xsec_token: 'token-1' })

    expect(loggerDebug).toHaveBeenCalledWith('[小红书] 获取表情列表失败，使用纯文本渲染；note_id=note-emoji: emoji exploded')
  })

  it('returns succeeded only after sending a rendered card', async () => {
    configMock.xiaohongshu.sendContent = ['info']
    renderMock.mockResolvedValue('rendered-note-card')
    // 用例意图是「卡片发到用户手上了」，所以 reply 要回适配器汇报成功的形状
    const reply = vi.fn().mockResolvedValue(sentOk())
    const handler = new Xiaohongshu({ reply } as never)

    await expect(handler.parse({ type: 'note', note_id: 'note-output', xsec_token: 'token-1' }))
      .resolves.toEqual(parseSucceeded())

    expect(reply).toHaveBeenCalledWith('rendered-note-card')
  })

  it('stays unresolved when video delivery reports no output', async () => {
    configMock.xiaohongshu.sendContent = ['video']
    api.fetcher.fetchNoteDetail.mockResolvedValue({
      success: true,
      data: {
        data: {
          items: [{ note_card: { note_id: 'note-video', video: { url_default: 'https://example.com/video.mp4' } } }]
        }
      }
    })
    downloadVideoMock.mockResolvedValue(false)
    const handler = new Xiaohongshu({ reply: vi.fn() } as never)

    await expect(handler.parse({ type: 'note', note_id: 'note-video', xsec_token: 'token-1' }))
      .resolves.toEqual(parseUnresolved('小红书未产生可发送内容；note_id=note-video；sendContent=["video"]'))
  })

  it('propagates a technical media task failure instead of reporting success or unresolved', async () => {
    configMock.xiaohongshu.sendContent = ['video']
    api.fetcher.fetchNoteDetail.mockResolvedValue({
      success: true,
      data: {
        data: {
          items: [{ note_card: { note_id: 'note-throw', video: { url_default: 'https://example.com/video.mp4' } } }]
        }
      }
    })
    const technicalError = new Error('download exploded')
    downloadVideoMock.mockRejectedValue(technicalError)
    const handler = new Xiaohongshu({ reply: vi.fn() } as never)

    await expect(handler.parse({ type: 'note', note_id: 'note-throw', xsec_token: 'token-1' }))
      .rejects.toMatchObject({ name: 'AggregateError', errors: [technicalError] })
    expect(loggerError).toHaveBeenCalledWith('[小红书] 视频下载与发送任务失败；note_id=note-throw', technicalError)
  })

  it('stays silent when parseTip is disabled', async () => {
    configMock.app.parseTip = false
    const reply = vi.fn()
    const handler = new Xiaohongshu({ reply } as never)

    await handler.parse({ type: 'note', note_id: 'note-1', xsec_token: 'token-1' })

    expect(reply).not.toHaveBeenCalledWith('检测到小红书链接，开始解析')
  })
})

/*
  宿主 loader 发送抛错时 reply 返回 `{ error: [err] }` 而不是抛出去
  （lib/plugins/loader.js:471-475），所以「reply 调过了」不等于内容到了用户手上。
  判据统一走 wasMessageSent，四个平台一致。
*/
describe('Xiaohongshu 只把真发出去的 reply 算作产出', () => {
  const NOTE = { type: 'note' as const, note_id: 'note-send', xsec_token: 'token-1' }

  it('每条 reply 都报发送失败时判 unresolved', async () => {
    configMock.xiaohongshu.sendContent = ['info']
    renderMock.mockResolvedValue('rendered-note-card')
    const reply = vi.fn().mockResolvedValue(failedSend())
    const handler = new Xiaohongshu({ reply } as never)

    await expect(handler.parse(NOTE))
      .resolves.toEqual(parseUnresolved('小红书未产生可发送内容；note_id=note-send；sendContent=["info"]'))

    expect(reply).toHaveBeenCalledWith('rendered-note-card')
  })

  it('reply 报已发送时判 succeeded', async () => {
    configMock.xiaohongshu.sendContent = ['info']
    renderMock.mockResolvedValue('rendered-note-card')
    const reply = vi.fn().mockResolvedValue(sentOk())
    const handler = new Xiaohongshu({ reply } as never)

    await expect(handler.parse(NOTE)).resolves.toEqual(parseSucceeded())
  })

  // 笔记卡发失败、评论卡发出去了：至少一条到用户手上就算这次解析有产出
  it('一条支线发失败另一条发成功时仍判 succeeded', async () => {
    configMock.xiaohongshu.sendContent = ['info', 'comment']
    renderMock.mockImplementation(async (route: string) => `rendered:${route}`)
    api.fetcher.fetchNoteComments.mockResolvedValue({
      success: true,
      data: { data: { comments: [{ id: 'c1', user_info: { nickname: 'u1' }, show_tags: [] }], has_more: false } }
    })
    const reply = vi.fn(async (message: unknown) =>
      message === 'rendered:xiaohongshu/comment' ? sentOk() : failedSend())
    const handler = new Xiaohongshu({ reply } as never)

    await expect(handler.parse(NOTE)).resolves.toEqual(parseSucceeded())

    expect(reply).toHaveBeenCalledWith('rendered:xiaohongshu/noteInfo')
    expect(reply).toHaveBeenCalledWith('rendered:xiaohongshu/comment')
  })

  /*
    「开始解析」「这个笔记没有评论 ~」「未找到可用的视频地址」都只是状态说明，
    发出去了用户手上仍然什么内容都没有，不能把 unresolved 顶成 succeeded。
  */
  it('进度提示与「没有评论」这类说明不算业务内容', async () => {
    configMock.app.parseTip = true
    configMock.xiaohongshu.sendContent = ['comment']
    api.fetcher.fetchNoteComments.mockResolvedValue({
      success: true,
      data: { data: { comments: [], has_more: false } }
    })
    const reply = vi.fn().mockResolvedValue(sentOk())
    const handler = new Xiaohongshu({ reply } as never)

    await expect(handler.parse(NOTE))
      .resolves.toEqual(parseUnresolved('小红书未产生可发送内容；note_id=note-send；sendContent=["comment"]'))

    expect(reply).toHaveBeenCalledWith('检测到小红书链接，开始解析')
    expect(reply).toHaveBeenCalledWith('这个笔记没有评论 ~')
  })

  it('「未找到可用的视频地址」发出去了也不算产出', async () => {
    configMock.xiaohongshu.sendContent = ['video']
    api.fetcher.fetchNoteDetail.mockResolvedValue({
      success: true,
      data: { data: { items: [{ note_card: { note_id: 'note-send', video: { media: { stream: {} } } } }] } }
    })
    const reply = vi.fn().mockResolvedValue(sentOk())
    const handler = new Xiaohongshu({ reply } as never)

    await expect(handler.parse(NOTE))
      .resolves.toEqual(parseUnresolved('小红书未产生可发送内容；note_id=note-send；sendContent=["video"]'))

    expect(reply).toHaveBeenCalledWith('未找到可用的视频地址')
    expect(downloadVideoMock).not.toHaveBeenCalled()
  })

  // 「我还没有小红书 Cookies」同理：这条早退在 reply 之前就定了 unresolved，
  // 提示发成功也不能翻案
  it('缺 Cookie 的提示发送成功也仍判 unresolved', async () => {
    configMock.cookies.xiaohongshu = ''
    const reply = vi.fn().mockResolvedValue(sentOk())
    const handler = new Xiaohongshu({ reply } as never)

    await expect(handler.parse(NOTE))
      .resolves.toEqual(parseUnresolved('未配置小红书 Cookies；note_id=note-send'))
  })
})

describe('Xiaohongshu paginated comments', () => {
  it('fetches additional pages until the configured comment count is reached', async () => {
    configMock.xiaohongshu.numcomment = 3
    const fetchComments = vi.fn()
      .mockResolvedValueOnce({
        success: true,
        data: {
          data: {
            comments: [{ id: 'comment-1' }],
            cursor: 'cursor-1',
            has_more: true
          }
        }
      })
      .mockResolvedValueOnce({
        success: true,
        data: {
          data: {
            comments: [{ id: 'comment-2' }, { id: 'comment-3' }],
            cursor: 'cursor-2',
            has_more: true
          }
        }
      })

    const result = await fetchConfiguredNoteComments(
      { type: 'note', note_id: 'note-1', xsec_token: 'token-1' },
      fetchComments
    )

    expect(fetchComments).toHaveBeenCalledTimes(2)
    expect(fetchComments).toHaveBeenNthCalledWith(1, {
      typeMode: 'strict',
      note_id: 'note-1',
      xsec_token: 'token-1'
    })
    expect(fetchComments).toHaveBeenNthCalledWith(2, {
      typeMode: 'strict',
      note_id: 'note-1',
      cursor: 'cursor-1',
      xsec_token: 'token-1'
    })
    expect(result.data?.data?.comments).toEqual([
      { id: 'comment-1' },
      { id: 'comment-2' },
      { id: 'comment-3' }
    ])
  })

  /**
   * 不传 fetchComments 时的默认取数：走模块级 fetcher，cookie 与请求配置由调用点自己带。
   * 这条链路上没有绑定 cookie 的 client，漏掉第二个实参就是一次未登录请求。
   */
  it('falls back to the shared fetcher when no comment fetcher is injected', async () => {
    configMock.xiaohongshu.numcomment = 1
    api.fetcher.fetchNoteComments.mockResolvedValue({
      success: true,
      data: { data: { comments: [{ id: 'comment-1' }], has_more: false } }
    })

    const result = await fetchConfiguredNoteComments({ type: 'note', note_id: 'note-1', xsec_token: 'token-1' })

    expect(api.fetcher.fetchNoteComments).toHaveBeenCalledWith(
      { typeMode: 'strict', note_id: 'note-1', xsec_token: 'token-1' },
      'xhs-cookie',
      api.requestConfig
    )
    expect(result.data?.data?.comments).toEqual([{ id: 'comment-1' }])
  })
})
describe('Xiaohongshu comment pagination stop conditions', () => {
  it('does not request another page when the first page already reaches numcomment', async () => {
    configMock.xiaohongshu.numcomment = 2
    const fetchComments = vi.fn().mockResolvedValue({
      data: {
        data: {
          comments: [{ id: 'comment-1' }, { id: 'comment-2' }],
          cursor: 'cursor-1',
          has_more: true
        }
      }
    })

    const result = await fetchConfiguredNoteComments(
      { type: 'note', note_id: 'note-1', xsec_token: 'token-1' },
      fetchComments
    )

    expect(fetchComments).toHaveBeenCalledTimes(1)
    expect(result.data?.data?.comments).toHaveLength(2)
  })

  it('stops when the response says there are no more pages', async () => {
    configMock.xiaohongshu.numcomment = 4
    const fetchComments = vi.fn().mockResolvedValue({
      data: {
        data: {
          comments: [{ id: 'comment-1' }],
          cursor: 'cursor-1',
          has_more: false
        }
      }
    })

    const result = await fetchConfiguredNoteComments(
      { type: 'note', note_id: 'note-1', xsec_token: 'token-1' },
      fetchComments
    )

    expect(fetchComments).toHaveBeenCalledTimes(1)
    expect(result.data?.data?.comments).toEqual([{ id: 'comment-1' }])
  })

  it('stops when a cursor repeats instead of requesting the same page forever', async () => {
    configMock.xiaohongshu.numcomment = 5
    const fetchComments = vi.fn()
      .mockResolvedValueOnce({
        data: {
          data: {
            comments: [{ id: 'comment-1' }],
            cursor: 'cursor-1',
            has_more: true
          }
        }
      })
      .mockResolvedValueOnce({
        data: {
          data: {
            comments: [{ id: 'comment-2' }],
            cursor: 'cursor-1',
            has_more: true
          }
        }
      })

    const result = await fetchConfiguredNoteComments(
      { type: 'note', note_id: 'note-1', xsec_token: 'token-1' },
      fetchComments
    )

    expect(fetchComments).toHaveBeenCalledTimes(2)
    expect(result.data?.data?.comments).toEqual([
      { id: 'comment-1' },
      { id: 'comment-2' }
    ])
  })

  it('does not request a page when has_more is true but the cursor is empty', async () => {
    configMock.xiaohongshu.numcomment = 5
    const fetchComments = vi.fn().mockResolvedValue({
      data: {
        data: {
          comments: [{ id: 'comment-1' }],
          cursor: '',
          has_more: true
        }
      }
    })

    await fetchConfiguredNoteComments(
      { type: 'note', note_id: 'note-1', xsec_token: 'token-1' },
      fetchComments
    )

    expect(fetchComments).toHaveBeenCalledTimes(1)
  })
})

describe('Xiaohongshu comment rendering after pagination', () => {
  it('keeps pinned comments ahead of later pages and retains the configured render limit', async () => {
    configMock.xiaohongshu.sendContent = ['comment']
    configMock.xiaohongshu.numcomment = 2
    api.fetcher.fetchNoteComments
      .mockResolvedValueOnce({
        success: true,
        data: {
          data: {
            comments: [
              { id: 'regular', user_info: { nickname: 'regular' }, show_tags: [] }
            ],
            cursor: 'cursor-1',
            has_more: true
          }
        }
      })
      .mockResolvedValueOnce({
        success: true,
        data: {
          data: {
            comments: [
              { id: 'pinned', user_info: { nickname: 'pinned' }, show_tags: ['user_top'] }
            ],
            cursor: 'cursor-2',
            has_more: false
          }
        }
      })
    renderMock.mockResolvedValue('rendered-comment-image')

    const handler = new Xiaohongshu({ reply: vi.fn() } as never)
    await handler.parse({ type: 'note', note_id: 'note-1', xsec_token: 'token-1' })

    expect(renderMock).toHaveBeenCalledWith('xiaohongshu/comment', expect.objectContaining({
      CommentLength: 2,
      CommentsData: [
        expect.objectContaining({ id: 'pinned', show_tags: ['user_top'] }),
        expect.objectContaining({ id: 'regular' })
      ]
    }))
  })

  /**
   * 分页取数为了凑够 numcomment 条会把整页拿回来，comments 往往比真正渲染的多。
   * CommentLength 是模板头部那句「评论数量：N条」，跟卡片数对不上就是明摆着的错数：
   * 限 2 条却写「评论数量：5条」。
   */
  it('reports the rendered comment count, not the fetched page size', async () => {
    configMock.xiaohongshu.sendContent = ['comment']
    configMock.xiaohongshu.numcomment = 2
    // 一页就返回 5 条，超过 numcomment=2
    api.fetcher.fetchNoteComments.mockResolvedValue({
      success: true,
      data: {
        data: {
          comments: Array.from({ length: 5 }, (_, index) => ({
            id: `c${index}`,
            user_info: { nickname: `u${index}` },
            show_tags: []
          })),
          has_more: false
        }
      }
    })
    renderMock.mockResolvedValue('rendered-comment-image')

    const handler = new Xiaohongshu({ reply: vi.fn() } as never)
    await handler.parse({ type: 'note', note_id: 'note-1', xsec_token: 'token-1' })

    const payload = renderMock.mock.calls.find(([template]) => template === 'xiaohongshu/comment')?.[1]
    expect(payload.CommentsData).toHaveLength(2)
    expect(payload.CommentLength).toBe(2)
  })
})
