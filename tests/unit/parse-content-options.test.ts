/**
 * 解析可选项的值从中文迁到英文之后，两条判据必须同时成立：
 * 老用户文件里的中文值照旧生效，面板上选的中文落盘变英文。
 * 直播是这次新加的一项，它在两个平台上第一次受开关控制，所以也在这里钉住。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const configMock = vi.hoisted(() => {
  const douyin: Record<string, unknown> = {}
  const bilibili: Record<string, unknown> = {}
  return {
    douyin,
    bilibili,
    getConfig: vi.fn((name: string) => (name === 'douyin' ? douyin : bilibili))
  }
})

const renderMock = vi.hoisted(() => vi.fn())
const buildLiveStreamForwardMock = vi.hoisted(() => vi.fn())
const listBilibiliLiveStreamsMock = vi.hoisted(() => vi.fn())
const enqueueLivePreviewMock = vi.hoisted(() => vi.fn())

vi.mock('../../src/module/utils/config/Config', () => ({ default: configMock }))
vi.mock('../../src/module/utils/render/Render', () => ({ Render: renderMock }))
vi.mock('../../src/module/utils/host/Common', () => ({
  default: {
    count: (value: unknown) => String(value),
    getCurrentTime: () => '2026-01-01 00:00:00'
  }
}))

vi.mock('../../src/module/utils/amagi/amagi-client', () => ({
  buildAmagiRequestConfig: () => ({})
}))

vi.mock('../../src/module/platform/bilibili/shared/dynamic-text', () => ({
  getUsernameMetadata: () => ({ name: 'anchor' })
}))

vi.mock('../../src/module/platform/bilibili/shared/dynamic-card', () => ({
  replacetext: (text: string) => text
}))

vi.mock('../../src/module/platform/bilibili/parse/live-stream', () => ({
  listBilibiliLiveStreams: listBilibiliLiveStreamsMock
}))

vi.mock('../../src/module/platform/common/live-stream-forward', () => ({
  buildLiveStreamForward: buildLiveStreamForwardMock
}))

vi.mock('../../src/module/platform/live/preview', () => ({
  enqueueLivePreview: enqueueLivePreviewMock
}))

const { hasDouyinContent } = await import('../../src/module/platform/douyin/parse/content-guard')
const { hasBilibiliContent } = await import('../../src/module/platform/bilibili/parse/content-guard')
const { parseLiveRoomDetail } = await import('../../src/module/platform/bilibili/parse/live-parse')
const { douyin: douyinSchemas } = await import('../../src/module/guoba/schemas/douyin')
const { bilibili: bilibiliSchemas } = await import('../../src/module/guoba/schemas/bilibili')
const { xiaohongshu: xiaohongshuSchemas } = await import('../../src/module/guoba/schemas/xiaohongshu')

beforeEach(() => {
  for (const key of Object.keys(configMock.douyin)) delete configMock.douyin[key]
  for (const key of Object.keys(configMock.bilibili)) delete configMock.bilibili[key]
  configMock.getConfig.mockClear()
  renderMock.mockReset()
  renderMock.mockResolvedValue(['card'])
  buildLiveStreamForwardMock.mockReset()
  buildLiveStreamForwardMock.mockResolvedValue({ type: 'forward' })
  listBilibiliLiveStreamsMock.mockReset()
  listBilibiliLiveStreamsMock.mockResolvedValue([
    { qn: 10000, qualityName: '原画', protocol: 'flv', url: 'https://live.test/原画.flv' }
  ])
  enqueueLivePreviewMock.mockReset()
})

describe('抖音解析可选项的中英兼容', () => {
  it('旧配置里的中文值照旧生效', () => {
    configMock.douyin.douyinTip = ['视频', '评论图']

    expect(hasDouyinContent('video')).toBe(true)
    expect(hasDouyinContent('comment')).toBe(true)
    expect(hasDouyinContent('image')).toBe(false)
    expect(hasDouyinContent('music')).toBe(false)
    expect(hasDouyinContent('tip')).toBe(false)
  })

  // 直播是后加的选项：老配置的数组里不可能有它，缺项只能读成「没表态」，不能读成关
  it('旧配置（中文旧键 + 没有 live 的新键）升级后直播默认开', () => {
    configMock.douyin.douyinTip = ['提示信息', '评论图', '视频', '背景音乐', '图集']
    configMock.douyin.sendContent = ['info', 'comment', 'video']

    expect(hasDouyinContent('live', 'live')).toBe(true)
  })

  it('旧键已英文化后两个键都不含 live 才算关', () => {
    configMock.douyin.douyinTip = ['tip', 'comment', 'video', 'music', 'image']
    configMock.douyin.sendContent = ['info', 'comment', 'video']

    expect(hasDouyinContent('live', 'live')).toBe(false)
  })

  it('任一键含 live 就开，与另一个键无关', () => {
    configMock.douyin.douyinTip = ['tip']
    configMock.douyin.sendContent = ['live']
    expect(hasDouyinContent('live', 'live')).toBe(true)

    configMock.douyin.douyinTip = ['live']
    configMock.douyin.sendContent = ['info']
    expect(hasDouyinContent('live', 'live')).toBe(true)
  })

  it('五个中文值一个不落都能映射到英文', () => {
    configMock.douyin.douyinTip = ['提示信息', '评论图', '视频', '背景音乐', '图集']

    expect(hasDouyinContent('tip')).toBe(true)
    expect(hasDouyinContent('comment')).toBe(true)
    expect(hasDouyinContent('video')).toBe(true)
    expect(hasDouyinContent('music')).toBe(true)
    expect(hasDouyinContent('image')).toBe(true)
  })

  // 只勾直播时 live 自己走 isLiveEnabled 的兜底（只判键在不在 TIP_ALIASES 里），别的 legacy 键才照得出「直播」映射到了什么值
  it('只勾了中文「直播」时除 live 之外的项全是关的', () => {
    configMock.douyin.douyinTip = ['直播']

    expect(hasDouyinContent('live')).toBe(true)
    expect(hasDouyinContent('image')).toBe(false)
    expect(hasDouyinContent('tip')).toBe(false)
    expect(hasDouyinContent('comment')).toBe(false)
    expect(hasDouyinContent('video')).toBe(false)
    expect(hasDouyinContent('music')).toBe(false)
  })

  it('新配置里的英文值生效', () => {
    configMock.douyin.douyinTip = ['image', 'music']

    expect(hasDouyinContent('image')).toBe(true)
    expect(hasDouyinContent('music')).toBe(true)
    expect(hasDouyinContent('video')).toBe(false)
  })

  it('中英混存时两种写法同时生效', () => {
    configMock.douyin.douyinTip = ['图集', 'music', '直播']

    expect(hasDouyinContent('image')).toBe(true)
    expect(hasDouyinContent('music')).toBe(true)
    expect(hasDouyinContent('live')).toBe(true)
    expect(hasDouyinContent('comment')).toBe(false)
  })

  // 中文「视频」在新键里分成了 info（信息卡）和 video（视频文件）两项，所以归一化只给旧键做
  it('sendContent 不做归一化，中文值在新键上不命中', () => {
    configMock.douyin.sendContent = ['视频']
    configMock.douyin.douyinTip = []

    expect(hasDouyinContent('video', 'video')).toBe(false)
    expect(hasDouyinContent('video', 'info')).toBe(false)
  })

  it('新键有值时新键说话，旧键的中文值不再参与', () => {
    configMock.douyin.sendContent = ['info']
    configMock.douyin.douyinTip = ['视频', '评论图']

    expect(hasDouyinContent('video', 'info')).toBe(true)
    expect(hasDouyinContent('video', 'video')).toBe(false)
    expect(hasDouyinContent('comment', 'comment')).toBe(false)
  })

  it('新键为空数组时退回旧键，中文值仍然生效', () => {
    configMock.douyin.sendContent = []
    configMock.douyin.douyinTip = ['评论图']

    expect(hasDouyinContent('comment', 'comment')).toBe(true)
  })
})

describe('B站解析可选项的中英兼容', () => {
  it('五个中文值一个不落都能映射到英文', () => {
    configMock.bilibili.bilibiliTip = ['提示信息', '简介', '评论图', '视频', '动态']

    expect(hasBilibiliContent('tip')).toBe(true)
    expect(hasBilibiliContent('info')).toBe(true)
    expect(hasBilibiliContent('comment')).toBe(true)
    expect(hasBilibiliContent('video')).toBe(true)
    expect(hasBilibiliContent('dynamic')).toBe(true)
  })

  // 与抖音侧同一条判据：live 走兜底恒为真，「直播」映射到了什么值只能靠别的 legacy 键照出来
  it('只勾了中文「直播」时除 live 之外的项全是关的', () => {
    configMock.bilibili.bilibiliTip = ['直播']

    expect(hasBilibiliContent('live')).toBe(true)
    expect(hasBilibiliContent('info')).toBe(false)
    expect(hasBilibiliContent('tip')).toBe(false)
    expect(hasBilibiliContent('comment')).toBe(false)
    expect(hasBilibiliContent('video')).toBe(false)
    expect(hasBilibiliContent('dynamic')).toBe(false)
  })

  it('旧配置升级后直播默认开，旧键英文化后两键都不含 live 才关', () => {
    configMock.bilibili.bilibiliTip = ['提示信息', '简介', '评论图', '视频']
    configMock.bilibili.sendContent = ['info', 'video', 'comment']
    expect(hasBilibiliContent('live', 'live')).toBe(true)

    configMock.bilibili.bilibiliTip = ['tip', 'info', 'comment', 'video']
    expect(hasBilibiliContent('live', 'live')).toBe(false)
  })

  it('旧配置里只勾了动态时别的项都是关的', () => {
    configMock.bilibili.bilibiliTip = ['动态']

    expect(hasBilibiliContent('dynamic')).toBe(true)
    expect(hasBilibiliContent('info')).toBe(false)
    expect(hasBilibiliContent('video')).toBe(false)
  })

  it('新配置里的英文值生效', () => {
    configMock.bilibili.bilibiliTip = ['dynamic', 'live']

    expect(hasBilibiliContent('dynamic')).toBe(true)
    expect(hasBilibiliContent('live')).toBe(true)
    expect(hasBilibiliContent('tip')).toBe(false)
  })

  it('中英混存时两种写法同时生效', () => {
    configMock.bilibili.bilibiliTip = ['简介', 'dynamic']

    expect(hasBilibiliContent('info')).toBe(true)
    expect(hasBilibiliContent('dynamic')).toBe(true)
    expect(hasBilibiliContent('comment')).toBe(false)
  })

  it('新键有值时新键说话', () => {
    configMock.bilibili.sendContent = ['video']
    configMock.bilibili.bilibiliTip = ['简介']

    expect(hasBilibiliContent('video', 'video')).toBe(true)
    expect(hasBilibiliContent('info', 'info')).toBe(false)
  })
})

describe('锅巴面板选中文、落盘存英文', () => {
  const optionsOf = (schemas: unknown[], field: string): Array<{ label: string, value: string | number }> => {
    const schema = (schemas as Array<{ field?: string, componentProps?: { options?: Array<{ label: string, value: string | number }> } }>)
      .find(item => item.field === field)
    return schema?.componentProps?.options ?? []
  }

  it('抖音旧键的候选项标签是中文、值是英文', () => {
    expect(optionsOf(douyinSchemas, 'douyin.douyinTip')).toEqual([
      { label: '提示信息', value: 'tip' },
      { label: '背景音乐', value: 'music' },
      { label: '评论图', value: 'comment' },
      { label: '视频', value: 'video' },
      { label: '图集', value: 'image' },
      { label: '直播', value: 'live' }
    ])
  })

  it('B站旧键的候选项标签是中文、值是英文', () => {
    expect(optionsOf(bilibiliSchemas, 'bilibili.bilibiliTip')).toEqual([
      { label: '提示信息', value: 'tip' },
      { label: '简介', value: 'info' },
      { label: '评论图', value: 'comment' },
      { label: '视频', value: 'video' },
      { label: '动态', value: 'dynamic' },
      { label: '直播', value: 'live' }
    ])
  })

  it('两个平台的发送内容都多了直播一项', () => {
    expect(optionsOf(douyinSchemas, 'douyin.sendContent')).toContainEqual({ label: '直播', value: 'live' })
    expect(optionsOf(bilibiliSchemas, 'bilibili.sendContent')).toContainEqual({ label: '直播', value: 'live' })
  })

  // 小红书没有直播，候选项表是共用的，所以它必须把这一项滤掉
  it('小红书的发送内容里没有直播', () => {
    expect(optionsOf(xiaohongshuSchemas, 'xiaohongshu.sendContent')).not.toContainEqual({ label: '直播', value: 'live' })
  })

  it('两个平台都有地址清单转发消息的开关', () => {
    const fields = [...douyinSchemas, ...bilibiliSchemas].map(schema => schema.field)

    expect(fields).toContain('douyin.liveStreamForward')
    expect(fields).toContain('bilibili.liveStreamForward')
  })
})

describe('B站直播解析受直播开关控制', () => {
  const liveInfo = {
    data: {
      data: {
        user_cover: 'https://live.test/cover.jpg',
        title: '直播标题',
        area_name: '虚拟主播',
        room_id: 1017,
        online: 340,
        live_time: '2026-01-01 00:00:00'
      }
    }
  }
  const roomInit = { data: { data: { uid: 42, live_status: 1 } } }
  const userCard = {
    data: { data: { card: { name: '主播', face: 'https://live.test/face.jpg', pendant: { image: '' }, fans: 1234 } } }
  }

  const makeCtx = (): { e: { reply: ReturnType<typeof vi.fn> }, amagi: unknown } => ({
    e: { reply: vi.fn().mockResolvedValue({ message_id: 'ok' }) },
    amagi: {
      bilibili: {
        fetchLiveRoomInfo: vi.fn().mockResolvedValue(liveInfo),
        fetchLiveRoomInitInfo: vi.fn().mockResolvedValue(roomInit),
        fetchUserCard: vi.fn().mockResolvedValue(userCard)
      }
    }
  })

  const run = async (ctx: ReturnType<typeof makeCtx>): Promise<unknown> =>
    // 两个成员就是 LiveParseContext 要的全部，测试替身靠结构兼容直接传
    await parseLiveRoomDetail(ctx as never, { room_id: 1017 } as never)

  it('关掉直播时直接早退，一个接口都不打', async () => {
    configMock.bilibili.bilibiliTip = ['dynamic']
    const ctx = makeCtx()

    expect(await run(ctx)).toEqual({ outcome: 'unresolved', reason: 'B站直播解析已关闭' })
    expect(ctx.e.reply).not.toHaveBeenCalled()
    expect(renderMock).not.toHaveBeenCalled()
  })

  it('旧配置里的中文「直播」也能打开它', async () => {
    configMock.bilibili.bilibiliTip = ['直播']
    configMock.bilibili.liveStreamForward = true
    const ctx = makeCtx()

    expect(await run(ctx)).toBeUndefined()
    expect(renderMock).toHaveBeenCalledOnce()
  })

  it('新键勾了 live 时照常出卡片和地址清单', async () => {
    configMock.bilibili.sendContent = ['live']
    configMock.bilibili.liveStreamForward = true
    const ctx = makeCtx()

    expect(await run(ctx)).toBeUndefined()
    expect(renderMock).toHaveBeenCalledWith('bilibili/dynamic/DYNAMIC_TYPE_LIVE_RCMD', expect.objectContaining({
      image_url: 'https://live.test/cover.jpg'
    }))
    expect(ctx.e.reply).toHaveBeenCalledWith(['card'])
    expect(ctx.e.reply).toHaveBeenCalledWith({ type: 'forward' })
    expect(enqueueLivePreviewMock).toHaveBeenCalledOnce()
  })

  it('新键勾了别的内容但没勾 live 时早退', async () => {
    // 旧键已是英文 = 用户存过新面板，这时两个键都不含 live 才是真关
    configMock.bilibili.bilibiliTip = ['tip', 'info', 'comment', 'video', 'dynamic']
    configMock.bilibili.sendContent = ['info', 'video', 'comment']
    const ctx = makeCtx()

    expect(await run(ctx)).toEqual({ outcome: 'unresolved', reason: 'B站直播解析已关闭' })
    expect(renderMock).not.toHaveBeenCalled()
  })

  it('老配置（中文旧键 + 没有 live 的新键）升级后直播照常解析', async () => {
    configMock.bilibili.bilibiliTip = ['提示信息', '简介', '评论图', '视频']
    configMock.bilibili.sendContent = ['info', 'video', 'comment']
    configMock.bilibili.liveStreamForward = true
    const ctx = makeCtx()

    expect(await run(ctx)).toBeUndefined()
    expect(renderMock).toHaveBeenCalledOnce()
    expect(ctx.e.reply).toHaveBeenCalledWith(['card'])
  })

  it('关掉地址清单转发时卡片照发，连拉流接口都不打', async () => {
    configMock.bilibili.sendContent = ['live']
    configMock.bilibili.liveStreamForward = false
    const ctx = makeCtx()

    expect(await run(ctx)).toBeUndefined()
    expect(ctx.e.reply).toHaveBeenCalledWith(['card'])
    expect(listBilibiliLiveStreamsMock).not.toHaveBeenCalled()
    expect(buildLiveStreamForwardMock).not.toHaveBeenCalled()
    expect(ctx.e.reply).toHaveBeenCalledOnce()
  })

  it('开着地址清单转发时才走拉流接口', async () => {
    configMock.bilibili.sendContent = ['live']
    configMock.bilibili.liveStreamForward = true
    const ctx = makeCtx()

    await run(ctx)

    expect(listBilibiliLiveStreamsMock).toHaveBeenCalledWith(1017)
    expect(buildLiveStreamForwardMock).toHaveBeenCalledOnce()
  })

  // 读的是 `=== true`：键缺失（默认值只写在 yaml 里）和 YAML 里的字符串脏值都不算开
  for (const [label, value] of [['键缺失', undefined], ['字符串 true', 'true']] as const) {
    it(`liveStreamForward 为${label}时卡片照发但不走拉流接口`, async () => {
      configMock.bilibili.sendContent = ['live']
      configMock.bilibili.liveStreamForward = value
      const ctx = makeCtx()

      expect(await run(ctx)).toBeUndefined()
      expect(ctx.e.reply).toHaveBeenCalledExactlyOnceWith(['card'])
      expect(listBilibiliLiveStreamsMock).not.toHaveBeenCalled()
      expect(buildLiveStreamForwardMock).not.toHaveBeenCalled()
    })
  }

  // 未开播那条支线排在直播开关之后，关掉时连「未开播」都不该发
  it('关掉直播时未开播的提示也不发', async () => {
    configMock.bilibili.bilibiliTip = []
    const ctx = makeCtx()
    ctx.amagi = {
      bilibili: {
        fetchLiveRoomInfo: vi.fn().mockResolvedValue(liveInfo),
        fetchLiveRoomInitInfo: vi.fn().mockResolvedValue({ data: { data: { uid: 42, live_status: 0 } } }),
        fetchUserCard: vi.fn().mockResolvedValue(userCard)
      }
    }

    expect(await run(ctx)).toEqual({ outcome: 'unresolved', reason: 'B站直播解析已关闭' })
    expect(ctx.e.reply).not.toHaveBeenCalled()
  })
})
