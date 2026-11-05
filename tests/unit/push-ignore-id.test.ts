import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { getBilibiliID } from '../../src/module/platform/bilibili/getid'
import type { getDouyinID } from '../../src/module/platform/douyin/getid'
import { parseSucceeded, parseUnresolved } from '../../src/module/utils/parse/parse-outcome'
import { PluginContextDouble } from '../helpers/plugin-context'

const mocks = vi.hoisted(() => ({
  getDouyinID: vi.fn<typeof getDouyinID>(),
  getBilibiliID: vi.fn<typeof getBilibiliID>(),
  parseWork: vi.fn(),
  fetchDynamicDetail: vi.fn(),
  getDouyinDB: vi.fn(),
  getBilibiliDB: vi.fn(),
  addAwemeCache: vi.fn(),
  addDynamicCache: vi.fn(),
  requestConfig: { timeout: 15_000 }
}))

const config = vi.hoisted(() => ({
  app: { defaulttool: false, priority: 500 },
  douyin: { push: { switch: false } },
  bilibili: { push: { switch: false } },
  pushlist: {
    douyin: [] as Array<{ sec_uid: string, group_id: string[] }>,
    bilibili: [] as Array<{ host_mid: number, group_id: string[] }>
  }
}))

vi.mock('../../src/module/utils/index', () => ({
  Config: config,
  wrapWithErrorHandler: (fn: unknown) => fn
}))
vi.mock('../../src/module/platform/douyin/index', () => ({
  DouYinpush: class {},
  getDouyinID: mocks.getDouyinID
}))
vi.mock('../../src/module/platform/bilibili/index', () => ({
  Bilibilipush: class {},
  getBilibiliID: mocks.getBilibiliID
}))
vi.mock('../../src/module/utils/amagi/amagi-client', () => ({
  douyinFetcher: { parseWork: mocks.parseWork },
  bilibiliFetcher: { fetchDynamicDetail: mocks.fetchDynamicDetail },
  buildAmagiRequestConfig: () => mocks.requestConfig
}))
vi.mock('../../src/module/db/index', () => ({
  getDouyinDB: mocks.getDouyinDB,
  getBilibiliDB: mocks.getBilibiliDB
}))

Object.assign(globalThis, { plugin: PluginContextDouble as unknown as typeof plugin })

const { kkkPush: KkkPush } = await import('../../src/apps/push')
const DOUYIN_URL = 'https://www.douyin.com/video/12345'
const BILIBILI_URL = 'https://t.bilibili.com/98765'
const createEvent = () => ({ msg: '#kkk推送全局忽略', user_id: 1, group_id: 100, reply: vi.fn() })

beforeEach(() => {
  vi.resetAllMocks()
  config.pushlist.douyin = [{ sec_uid: 'sec-1', group_id: ['100:bot-1', '200:bot-2', ':empty'] }]
  config.pushlist.bilibili = [{ host_mid: 42, group_id: ['100:bot-1', '200:bot-2', ':empty'] }]
  mocks.getDouyinID.mockResolvedValue(parseUnresolved('未提供可识别的抖音链接'))
  mocks.getBilibiliID.mockResolvedValue(parseUnresolved('未提供可识别的B站链接'))
  mocks.getDouyinDB.mockResolvedValue({ addAwemeCache: mocks.addAwemeCache })
  mocks.getBilibiliDB.mockResolvedValue({ addDynamicCache: mocks.addDynamicCache })
  mocks.parseWork.mockResolvedValue({ data: { aweme_detail: { author: { sec_uid: 'sec-1' } } } })
  mocks.fetchDynamicDetail.mockResolvedValue({
    data: { data: { item: { type: 'DYNAMIC_TYPE_AV', modules: { module_author: { mid: 42 } } } } }
  })
})

describe('推送全局忽略的 getid 边界', () => {
  it('抖音成功值的作品 ID 用于查询与逐群写标记，不向 API 或数据库透传信封', async () => {
    mocks.getDouyinID.mockResolvedValueOnce(parseSucceeded({ type: 'one_work', aweme_id: '12345' }))
    const event = createEvent()

    await expect(new KkkPush().ignoreDouyinWork(event, DOUYIN_URL)).resolves.toBe(true)

    expect(mocks.getDouyinID).toHaveBeenCalledExactlyOnceWith(DOUYIN_URL, false)
    expect(mocks.parseWork).toHaveBeenCalledExactlyOnceWith({ aweme_id: '12345' }, mocks.requestConfig)
    expect(mocks.getDouyinDB).toHaveBeenCalledTimes(1)
    expect(mocks.addAwemeCache.mock.calls).toEqual([
      ['12345', 'sec-1', '100', 'post'],
      ['12345', 'sec-1', '200', 'post']
    ])
    expect(event.reply).toHaveBeenCalledExactlyOnceWith('已忽略抖音作品 12345，共 2 个群组标记为已处理')
    expect(mocks.getBilibiliID).not.toHaveBeenCalled()
    expect(mocks.fetchDynamicDetail).not.toHaveBeenCalled()
    expect(mocks.getBilibiliDB).not.toHaveBeenCalled()
  })

  it('B站成功值的动态 ID 用于查询与逐群写标记，作者与动态类型取自响应', async () => {
    mocks.getBilibiliID.mockResolvedValueOnce(parseSucceeded({ type: 'dynamic_info', dynamic_id: '98765' }))
    const event = createEvent()

    await expect(new KkkPush().ignoreBilibiliDynamic(event, BILIBILI_URL)).resolves.toBe(true)

    expect(mocks.getBilibiliID).toHaveBeenCalledExactlyOnceWith(BILIBILI_URL, false)
    expect(mocks.fetchDynamicDetail).toHaveBeenCalledExactlyOnceWith({ dynamic_id: '98765' }, mocks.requestConfig)
    expect(mocks.getBilibiliDB).toHaveBeenCalledTimes(1)
    expect(mocks.addDynamicCache.mock.calls).toEqual([
      ['98765', 42, '100', 'DYNAMIC_TYPE_AV'],
      ['98765', 42, '200', 'DYNAMIC_TYPE_AV']
    ])
    expect(event.reply).toHaveBeenCalledExactlyOnceWith('已忽略B站动态 98765，共 2 个群组标记为已处理')
    expect(mocks.getDouyinID).not.toHaveBeenCalled()
    expect(mocks.parseWork).not.toHaveBeenCalled()
    expect(mocks.getDouyinDB).not.toHaveBeenCalled()
  })

  it.each(['unresolved', 'missing-id'] as const)('抖音 %s 只回复原提示，不取作品或数据库', async outcome => {
    mocks.getDouyinID.mockResolvedValueOnce(outcome === 'unresolved'
      ? parseUnresolved('无法识别的抖音链接')
      : parseSucceeded({ type: 'one_work', is_mp4: true }))
    const event = createEvent()

    await expect(new KkkPush().ignoreDouyinWork(event, DOUYIN_URL)).resolves.toBe(true)

    expect(mocks.getDouyinID).toHaveBeenCalledExactlyOnceWith(DOUYIN_URL, false)
    expect(event.reply).toHaveBeenCalledExactlyOnceWith('无法解析该抖音作品链接')
    expect(mocks.parseWork).not.toHaveBeenCalled()
    expect(mocks.fetchDynamicDetail).not.toHaveBeenCalled()
    expect(mocks.getDouyinDB).not.toHaveBeenCalled()
    expect(mocks.getBilibiliDB).not.toHaveBeenCalled()
    expect(mocks.addAwemeCache).not.toHaveBeenCalled()
    expect(mocks.addDynamicCache).not.toHaveBeenCalled()
  })

  it.each(['unresolved', 'missing-id'] as const)('B站 %s 只回复原提示，不取动态或数据库', async outcome => {
    mocks.getBilibiliID.mockResolvedValueOnce(outcome === 'unresolved'
      ? parseUnresolved('无法识别的B站链接')
      : parseSucceeded({ type: 'dynamic_info' }))
    const event = createEvent()

    await expect(new KkkPush().ignoreBilibiliDynamic(event, BILIBILI_URL)).resolves.toBe(true)

    expect(mocks.getBilibiliID).toHaveBeenCalledExactlyOnceWith(BILIBILI_URL, false)
    expect(event.reply).toHaveBeenCalledExactlyOnceWith('无法解析该B站动态链接')
    expect(mocks.parseWork).not.toHaveBeenCalled()
    expect(mocks.fetchDynamicDetail).not.toHaveBeenCalled()
    expect(mocks.getDouyinDB).not.toHaveBeenCalled()
    expect(mocks.getBilibiliDB).not.toHaveBeenCalled()
    expect(mocks.addAwemeCache).not.toHaveBeenCalled()
    expect(mocks.addDynamicCache).not.toHaveBeenCalled()
  })

  it.each([
    { subscribed: true, message: '无法获取该作品作者信息' },
    { subscribed: false, message: '该作品对应的博主未在推送订阅中，跳过' }
  ])('抖音作者或订阅不匹配时不写标记：$message', async ({ subscribed, message }) => {
    mocks.getDouyinID.mockResolvedValueOnce(parseSucceeded({ type: 'one_work', aweme_id: '12345' }))
    if (subscribed) mocks.parseWork.mockResolvedValueOnce({ data: { aweme_detail: {} } })
    else config.pushlist.douyin = []
    const event = createEvent()

    await expect(new KkkPush().ignoreDouyinWork(event, DOUYIN_URL)).resolves.toBe(true)

    expect(mocks.getDouyinID).toHaveBeenCalledExactlyOnceWith(DOUYIN_URL, false)
    expect(mocks.parseWork).toHaveBeenCalledExactlyOnceWith({ aweme_id: '12345' }, mocks.requestConfig)
    expect(mocks.getDouyinDB).not.toHaveBeenCalled()
    expect(mocks.addAwemeCache).not.toHaveBeenCalled()
    expect(event.reply).toHaveBeenCalledExactlyOnceWith(message)
  })

  it.each([
    { subscribed: true, message: '无法获取该动态作者信息' },
    { subscribed: false, message: '该动态对应的UP主未在推送订阅中，跳过' }
  ])('B站作者或订阅不匹配时不写标记：$message', async ({ subscribed, message }) => {
    mocks.getBilibiliID.mockResolvedValueOnce(parseSucceeded({ type: 'dynamic_info', dynamic_id: '98765' }))
    if (subscribed) mocks.fetchDynamicDetail.mockResolvedValueOnce({ data: { item: {} } })
    else config.pushlist.bilibili = []
    const event = createEvent()

    await expect(new KkkPush().ignoreBilibiliDynamic(event, BILIBILI_URL)).resolves.toBe(true)

    expect(mocks.getBilibiliID).toHaveBeenCalledExactlyOnceWith(BILIBILI_URL, false)
    expect(mocks.fetchDynamicDetail).toHaveBeenCalledExactlyOnceWith({ dynamic_id: '98765' }, mocks.requestConfig)
    expect(mocks.getBilibiliDB).not.toHaveBeenCalled()
    expect(mocks.addDynamicCache).not.toHaveBeenCalled()
    expect(event.reply).toHaveBeenCalledExactlyOnceWith(message)
  })

  it.each(['douyin', 'bilibili'] as const)('%s getid reject 仍向上抛，不冒充未解析或成功', async platform => {
    const failure = new Error('getid failed')
    const event = createEvent()
    const app = new KkkPush()
    if (platform === 'douyin') mocks.getDouyinID.mockRejectedValueOnce(failure)
    else mocks.getBilibiliID.mockRejectedValueOnce(failure)

    await expect(platform === 'douyin'
      ? app.ignoreDouyinWork(event, DOUYIN_URL)
      : app.ignoreBilibiliDynamic(event, BILIBILI_URL)).rejects.toBe(failure)

    expect(platform === 'douyin' ? mocks.getDouyinID : mocks.getBilibiliID)
      .toHaveBeenCalledExactlyOnceWith(platform === 'douyin' ? DOUYIN_URL : BILIBILI_URL, false)
    expect(event.reply).not.toHaveBeenCalled()
    expect(mocks.parseWork).not.toHaveBeenCalled()
    expect(mocks.fetchDynamicDetail).not.toHaveBeenCalled()
    expect(mocks.getDouyinDB).not.toHaveBeenCalled()
    expect(mocks.getBilibiliDB).not.toHaveBeenCalled()
  })
})

describe('设置推送命令落在群主/群管理员档时的私聊守卫', () => {
  const modify = vi.fn()
  const createSetEvent = (msg: string, isMaster: boolean) => ({ msg, user_id: 1, isPrivate: true, isMaster, reply: vi.fn() })

  beforeEach(() => {
    Object.assign(config, { modify })
  })

  afterEach(() => {
    Object.assign(config.douyin.push, { permission: undefined })
    Object.assign(config.bilibili.push, { permission: undefined })
  })

  it('抖音 group.admin：rule 落到宿主 admin，私聊非主人不改配置、回守卫那句', async () => {
    Object.assign(config.douyin.push, { permission: 'group.admin' })
    const app = new KkkPush()
    const event = createSetEvent('#设置抖音推送关闭', false)

    expect(app.rule?.find(rule => rule.fnc === 'setdyPush')?.permission).toBe('admin')
    await expect(app.setdyPush(event)).resolves.toBe(true)

    expect(modify).not.toHaveBeenCalled()
    expect(event.reply).toHaveBeenCalledExactlyOnceWith('暂无权限，该命令只能在群聊中使用')
  })

  it('抖音 group.admin：主人私聊照常开关', async () => {
    Object.assign(config.douyin.push, { permission: 'group.admin' })
    const event = createSetEvent('#设置抖音推送关闭', true)

    await expect(new KkkPush().setdyPush(event)).resolves.toBe(true)

    expect(modify).toHaveBeenCalledExactlyOnceWith('douyin', 'push.switch', false)
    expect(event.reply).toHaveBeenCalledExactlyOnceWith('抖音推送已关闭，几秒内自动生效')
  })

  it('B站 group.owner：私聊非主人被拦，主人照常开关', async () => {
    Object.assign(config.bilibili.push, { permission: 'group.owner' })
    const app = new KkkPush()
    const member = createSetEvent('#设置B站推送开启', false)
    const master = createSetEvent('#设置B站推送开启', true)

    expect(app.rule?.find(rule => rule.fnc === 'setbiliPush')?.permission).toBe('owner')
    await expect(app.setbiliPush(member)).resolves.toBe(true)
    expect(modify).not.toHaveBeenCalled()
    expect(member.reply).toHaveBeenCalledExactlyOnceWith('暂无权限，该命令只能在群聊中使用')

    await expect(app.setbiliPush(master)).resolves.toBe(true)
    expect(modify).toHaveBeenCalledExactlyOnceWith('bilibili', 'push.switch', true)
    expect(master.reply).toHaveBeenCalledExactlyOnceWith('B站推送已开启，几秒内自动生效')
  })
})
