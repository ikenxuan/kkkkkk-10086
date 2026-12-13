import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { otherHelpBasic, otherHelpMember } from '../../ktr/template/other/help/mock'
import type { getBilibiliID } from '../../src/module/platform/bilibili/getid'
import type { getDouyinID } from '../../src/module/platform/douyin/getid'
import { parseSucceeded, parseUnresolved } from '../../src/module/utils/parse/parse-outcome'
import type { MessageEvent } from '../../src/types/message'
import { PluginContextDouble } from '../helpers/plugin-context'

const mocks = vi.hoisted(() => ({
  getDouyinID: vi.fn<typeof getDouyinID>(),
  getBilibiliID: vi.fn<typeof getBilibiliID>(),
  parseWork: vi.fn(),
  fetchDynamicDetail: vi.fn(),
  fetchGuestUserInfo: vi.fn(),
  searchContent: vi.fn(),
  fetchUserProfile: vi.fn(),
  fetchUserCard: vi.fn(),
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
  cookies: { bilibili: '' },
  modify: vi.fn(),
  update: vi.fn(),
  pushlist: {
    douyin: [] as Array<{ sec_uid: string, group_id: string[] }>,
    bilibili: [] as Array<{ host_mid: number, group_id: string[] }>
  }
}))

vi.mock('../../src/module/utils/host/Base', async () => {
  const { douyinFetcher, bilibiliFetcher } = await import('../../src/module/utils/amagi/amagi-client')
  return {
    Base: class {
      e: MessageEvent | undefined
      amagi = { douyin: douyinFetcher, bilibili: bilibiliFetcher }
      constructor (event?: MessageEvent) { this.e = event }
    }
  }
})
vi.mock('../../src/module/utils/host/Common', () => ({ default: { count: String } }))
vi.mock('../../src/module/utils/render/Render', () => ({ Render: vi.fn() }))
vi.mock('../../src/module/utils/ErrorHandler/index', () => ({ wrapWithErrorHandler: (fn: unknown) => fn }))
vi.mock('../../src/module/platform/douyin/index', async () => ({
  DouYinpush: (await import('../../src/module/platform/douyin/push/push')).DouYinpush,
  getDouyinID: mocks.getDouyinID
}))
vi.mock('../../src/module/platform/bilibili/index', async () => ({
  Bilibilipush: (await import('../../src/module/platform/bilibili/push/push')).Bilibilipush,
  getBilibiliID: mocks.getBilibiliID
}))
vi.mock('../../src/module/utils/amagi/amagi-client', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/module/utils/amagi/amagi-client')>()
  return {
    ...actual,
    douyinFetcher: actual.wrapAmagiClient({
      parseWork: mocks.parseWork,
      fetchGuestUserInfo: mocks.fetchGuestUserInfo,
      searchContent: mocks.searchContent,
      fetchUserProfile: mocks.fetchUserProfile
    }),
    bilibiliFetcher: actual.wrapAmagiClient({
      fetchDynamicDetail: mocks.fetchDynamicDetail,
      fetchUserCard: mocks.fetchUserCard
    }),
    buildAmagiRequestConfig: () => mocks.requestConfig,
    loadAmagiEnums: () => ({ DynamicType: {} })
  }
})
vi.mock('../../src/module/utils/config/Config', () => ({ default: config }))
vi.mock('../../src/module/hot-reload/index', () => ({ registerDisposer: vi.fn() }))
vi.mock('../../src/module/utils/Network/DownloadBudget', () => ({ withDownloadBucket: vi.fn() }))
vi.mock('../../src/module/platform/bilibili/push/fetch', () => ({}))
vi.mock('../../src/module/platform/douyin/push/fetch', () => ({}))
vi.mock('../../src/module/platform/bilibili/push/deliver', () => ({}))
vi.mock('../../src/module/platform/douyin/push/deliver', () => ({}))
vi.mock('../../src/module/platform/douyin/work-type', () => ({ getDouyinLiveVideoUrl: vi.fn() }))
vi.mock('../../src/module/db/index', () => ({
  getDouyinDB: mocks.getDouyinDB,
  getBilibiliDB: mocks.getBilibiliDB
}))

Object.assign(globalThis, { plugin: PluginContextDouble as unknown as typeof plugin })

const { kkkPush: KkkPush } = await import('../../src/apps/push')
const { DouYinpush } = await import('../../src/module/platform/douyin/push/push')
const { Bilibilipush } = await import('../../src/module/platform/bilibili/push/push')
const { AmagiError } = await import('../../src/module/utils/amagi/amagi-client')
const { buildHelpGroups } = await import('../../src/module/help/content')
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

afterEach(() => vi.restoreAllMocks())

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
  const modify = vi.fn(() => true)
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
    expect(event.reply).toHaveBeenCalledExactlyOnceWith('抖音推送已关闭，几秒内自动生效（不支持重建的宿主上要重启 Bot）')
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
    expect(master.reply).toHaveBeenCalledExactlyOnceWith('B站推送已开启，几秒内自动生效（不支持重建的宿主上要重启 Bot）')
  })
})

describe('推送开关与推送机器人的写入结果', () => {
  const modify = vi.fn<(name: string, key: string, value: unknown) => boolean>()
  const update = vi.fn<(name: string, key: string, mutate: (current: unknown) => unknown) => boolean>()
  const createMasterEvent = (msg: string) => ({ msg, user_id: 1, isPrivate: true, isMaster: true, reply: vi.fn() })

  beforeEach(() => {
    Object.assign(config, { modify, update })
  })

  it.each([
    { method: 'setdyPush', msg: '#设置抖音推送开启', file: 'douyin', reply: '抖音推送开关没能写入 config/config/douyin.yaml，这个文件可能有语法错误，修好后再试' },
    { method: 'setbiliPush', msg: '#设置B站推送关闭', file: 'bilibili', reply: 'B站推送开关没能写入 config/config/bilibili.yaml，这个文件可能有语法错误，修好后再试' }
  ] as const)('$method：modify 返回 false 时回写入失败，不回已开启/已关闭', async ({ method, msg, file, reply }) => {
    modify.mockReturnValue(false)
    const event = createMasterEvent(msg)

    await expect(new KkkPush()[method](event)).resolves.toBe(true)

    expect(modify).toHaveBeenCalledExactlyOnceWith(file, 'push.switch', msg.endsWith('开启'))
    expect(event.reply).toHaveBeenCalledExactlyOnceWith(reply)
  })

  it.each([
    { douyin: true, bilibili: true, reply: '推送机器人已修改为bot-9' },
    { douyin: false, bilibili: true, reply: '推送机器人已修改为bot-9，但抖音推送列表没能写入 config/config/pushlist.yaml，再发一次这条命令补上' },
    { douyin: true, bilibili: false, reply: '推送机器人已修改为bot-9，但B站推送列表没能写入 config/config/pushlist.yaml，再发一次这条命令补上' },
    { douyin: false, bilibili: false, reply: '推送机器人没能写入 config/config/pushlist.yaml，这个文件可能有语法错误，修好后再试' }
  ])('changeBotID：抖音写入 $douyin、B站写入 $bilibili', async ({ douyin, bilibili, reply }) => {
    update.mockImplementation((_name, key) => key === 'douyin' ? douyin : bilibili)
    const event = createMasterEvent('#kkk设置推送机器人bot-9')

    await expect(new KkkPush().changeBotID(event)).resolves.toBe(true)

    expect(update.mock.calls.map(([name, key]) => [name, key])).toEqual([['pushlist', 'douyin'], ['pushlist', 'bilibili']])
    expect(update.mock.calls[0]![2]([{ sec_uid: 'sec-1', group_id: ['100:bot-1'] }])).toEqual([{ sec_uid: 'sec-1', group_id: ['100:bot-9'] }])
    expect(event.reply).toHaveBeenCalledExactlyOnceWith(reply)
  })
})

describe.each(['设置', '订阅'])('%s 推送同义命令', prefix => {
  const createSubscriptionEvent = (msg: string) => ({
    msg, user_id: 1, group_id: 100, self_id: 'bot-1', group_name: '测试群', reply: vi.fn()
  })
  const database = {
    isSubscribed: vi.fn(),
    subscribeDouyinUser: vi.fn(),
    unsubscribeDouyinUser: vi.fn(),
    subscribeBilibiliUser: vi.fn(),
    unsubscribeBilibiliUser: vi.fn()
  }

  beforeEach(() => {
    config.cookies.bilibili = 'synthetic-test-cookie'
    config.pushlist.douyin = []
    config.pushlist.bilibili = []
    config.modify = vi.fn().mockReturnValue(true)
    config.update = vi.fn().mockImplementation((_name: string, key: 'douyin' | 'bilibili', mutate: (current: unknown) => unknown) => {
      Object.assign(config.pushlist, { [key]: mutate(config.pushlist[key]) })
      return true
    })
    mocks.fetchGuestUserInfo.mockResolvedValue({ data: { user_info: { sec_uid: 'sec-1', unique_id: '123456789' } } })
    mocks.searchContent.mockResolvedValue({ data: { data: [{ card_unique_name: 'user', user_list: [{ user_info: { sec_uid: 'sec-1' } }] }] } })
    mocks.fetchUserProfile.mockResolvedValue({ data: { user: { unique_id: '123456789', nickname: '测试博主' } } })
    mocks.fetchUserCard.mockResolvedValue({ data: { data: { card: { mid: 12345, name: '测试UP主' } } } })
    mocks.getDouyinDB.mockResolvedValue(database)
    mocks.getBilibiliDB.mockResolvedValue(database)
    database.isSubscribed.mockResolvedValue(false)
    vi.spyOn(DouYinpush.prototype, 'renderPushList').mockResolvedValue(undefined)
    vi.spyOn(Bilibilipush.prototype, 'renderPushList').mockResolvedValue(undefined)
    vi.spyOn(DouYinpush.prototype, 'settingBySecUid')
  })

  afterEach(() => {
    Object.assign(config.douyin.push, { permission: undefined })
    Object.assign(config.bilibili.push, { permission: undefined })
  })

  it.each([
    ['抖音', 'setdyPush'],
    ['B站', 'setbiliPush'],
    ['b站', 'setbiliPush']
  ])('A1 %s 原路由接走同一 handler，不放宽句首', (platform, method) => {
    const rule = new KkkPush().rule?.find(item => item.fnc === method)
    expect(rule?.reg).toBeInstanceOf(RegExp)
    const pattern = rule?.reg as RegExp
    expect(pattern.test(`#${prefix}${platform}推送 123456789`)).toBe(true)
    expect(pattern.test(`我想#${prefix}${platform}推送 123456789`)).toBe(false)
    expect(pattern.test(`${prefix}${platform}推送 123456789`)).toBe(false)
  })

  it('A2 精确抖音号成功不搜索，真实 settingBySecUid 只调用一次', async () => {
    await expect(new KkkPush().setdyPush(createSubscriptionEvent(`#${prefix}抖音推送 123456789 `))).resolves.toBe(true)
    expect(mocks.fetchGuestUserInfo).toHaveBeenCalledExactlyOnceWith({ unique_id: '123456789' }, mocks.requestConfig)
    expect(mocks.searchContent).not.toHaveBeenCalled()
    expect(DouYinpush.prototype.settingBySecUid).toHaveBeenCalledExactlyOnceWith('sec-1')
    expect(mocks.fetchUserProfile).toHaveBeenCalledExactlyOnceWith({ sec_uid: 'sec-1' }, mocks.requestConfig)
    expect(database.subscribeDouyinUser).toHaveBeenCalledExactlyOnceWith('100', 'bot-1', 'sec-1', '123456789', '测试博主')
  })

  it.each([
    { label: 'reject', response: new Error('guest failed') },
    { label: '{}', response: {} },
    { label: '{data:{}}', response: { data: {} } },
    { label: '空 user_info', response: { data: { user_info: {} } } }
  ])('A2 SDK $label 经真实 resolver 回退搜索一次', async ({ response }) => {
    if (response instanceof Error) mocks.fetchGuestUserInfo.mockRejectedValueOnce(response)
    else mocks.fetchGuestUserInfo.mockResolvedValueOnce(response)
    await expect(new KkkPush().setdyPush(createSubscriptionEvent(`#${prefix}抖音推送 123456789`))).resolves.toBe(true)
    expect(mocks.fetchGuestUserInfo).toHaveBeenCalledExactlyOnceWith({ unique_id: '123456789' }, mocks.requestConfig)
    expect(mocks.searchContent).toHaveBeenCalledExactlyOnceWith({ query: '123456789' }, mocks.requestConfig)
    expect(DouYinpush.prototype.settingBySecUid).toHaveBeenCalledExactlyOnceWith('sec-1')
    expect(database.subscribeDouyinUser).toHaveBeenCalledTimes(1)
  })

  it.each(['UID:12345', 'uid:12345', ' 12345 '])('A3 B站参数 %s 传同一 host_mid', async suffix => {
    await expect(new KkkPush().setbiliPush(createSubscriptionEvent(`#${prefix}B站推送${suffix}`))).resolves.toBe(true)
    expect(mocks.fetchUserCard).toHaveBeenCalledExactlyOnceWith({ host_mid: 12345 }, mocks.requestConfig)
    expect(database.subscribeBilibiliUser).toHaveBeenCalledExactlyOnceWith('100', 'bot-1', 12345, '测试UP主')
  })

  it.each([' UID:12345', 'abc', '12345x'])('A3 不自动修正旧非法输入 %s', async suffix => {
    const event = createSubscriptionEvent(`#${prefix}B站推送${suffix}`)
    await expect(new KkkPush().setbiliPush(event)).resolves.toBe(true)
    expect(mocks.fetchUserCard).not.toHaveBeenCalled()
    expect(config.update).not.toHaveBeenCalled()
    expect(mocks.getBilibiliDB).not.toHaveBeenCalled()
    expect(event.reply).not.toHaveBeenCalled()
  })

  it('A3 无 Cookie 保留原提示，不取数、不订阅', async () => {
    config.cookies.bilibili = ''
    const event = createSubscriptionEvent(`#${prefix}B站推送UID:12345`)
    await expect(new KkkPush().setbiliPush(event)).resolves.toBe(true)
    expect(event.reply).toHaveBeenCalledExactlyOnceWith('\n请先配置B站Cookie', true)
    expect(mocks.fetchUserCard).not.toHaveBeenCalled()
    expect(config.update).not.toHaveBeenCalled()
    expect(mocks.getBilibiliDB).not.toHaveBeenCalled()
  })

  describe.each([
    { platform: 'douyin', name: '抖音', method: 'setdyPush', permission: 'group.admin', hostPermission: 'admin' },
    { platform: 'bilibili', name: 'B站', method: 'setbiliPush', permission: 'group.owner', hostPermission: 'owner' }
  ] as const)('$name 权限、开关与订阅', ({ platform, name, method, permission, hostPermission }) => {
    it.each(['开启', '123456789'])('A4 私聊非主人 %s 在取数和写入前被拦截', async suffix => {
      Object.assign(config[platform].push, { permission })
      const event = { ...createSubscriptionEvent(`#${prefix}${name}推送 ${suffix}`), isPrivate: true, isMaster: false }
      const app = new KkkPush()
      expect(app.rule?.find(rule => rule.fnc === method)?.permission).toBe(hostPermission)
      await expect(app[method](event)).resolves.toBe(true)
      expect(event.reply).toHaveBeenCalledExactlyOnceWith('暂无权限，该命令只能在群聊中使用')
      expect(config.modify).not.toHaveBeenCalled()
      expect(config.update).not.toHaveBeenCalled()
      for (const fetcher of [mocks.fetchGuestUserInfo, mocks.searchContent, mocks.fetchUserProfile, mocks.fetchUserCard, mocks.getDouyinDB, mocks.getBilibiliDB]) {
        expect(fetcher).not.toHaveBeenCalled()
      }
    })

    it.each(['开启', '关闭'])('A4 主人私聊 %s 只写原 push.switch', async suffix => {
      Object.assign(config[platform].push, { permission })
      const event = { ...createSubscriptionEvent(`#${prefix}${name}推送 ${suffix}`), isPrivate: true, isMaster: true }
      await expect(new KkkPush()[method](event)).resolves.toBe(true)
      expect(config.modify).toHaveBeenCalledExactlyOnceWith(platform, 'push.switch', suffix === '开启')
      expect(event.reply).toHaveBeenCalledExactlyOnceWith(`${name}推送已${suffix}，几秒内自动生效（不支持重建的宿主上要重启 Bot）`)
      expect(config.update).not.toHaveBeenCalled()
      for (const fetcher of [mocks.fetchGuestUserInfo, mocks.searchContent, mocks.fetchUserProfile, mocks.fetchUserCard, mocks.getDouyinDB, mocks.getBilibiliDB]) {
        expect(fetcher).not.toHaveBeenCalled()
      }
    })

    it('A4 主人私聊订阅参数不取数、不写订阅', async () => {
      const event = { ...createSubscriptionEvent(`#${prefix}${name}推送 123456789`), isPrivate: true, isMaster: true }
      await expect(new KkkPush()[method](event)).resolves.toBe(true)
      expect(config.modify).not.toHaveBeenCalled()
      expect(config.update).not.toHaveBeenCalled()
      for (const fetcher of [mocks.fetchGuestUserInfo, mocks.searchContent, mocks.fetchUserProfile, mocks.fetchUserCard, mocks.getDouyinDB, mocks.getBilibiliDB]) {
        expect(fetcher).not.toHaveBeenCalled()
      }
      expect(event.reply).not.toHaveBeenCalled()
    })

    it('A4 群内重复订阅仍取消，不变成只添加', async () => {
      const event = createSubscriptionEvent(`#${prefix}${name}推送 ${platform === 'douyin' ? '123456789' : '12345'}`)
      const app = new KkkPush()
      await expect(app[method](event)).resolves.toBe(true)
      database.isSubscribed.mockResolvedValue(true)
      await expect(app[method](event)).resolves.toBe(true)
      expect(config.update).toHaveBeenCalledTimes(2)
      expect(config.pushlist[platform]).toEqual([])
      const subscribe = platform === 'douyin' ? database.subscribeDouyinUser : database.subscribeBilibiliUser
      const unsubscribe = platform === 'douyin' ? database.unsubscribeDouyinUser : database.unsubscribeBilibiliUser
      expect(subscribe).toHaveBeenCalledTimes(1)
      expect(unsubscribe).toHaveBeenCalledExactlyOnceWith('100', platform === 'douyin' ? 'sec-1' : 12345)
      expect(event.reply).toHaveBeenCalledWith(expect.stringContaining('删除成功！'))
    })

    it('A5 modify false 仅尝试一次，原 YAML 提示且零订阅', async () => {
      config.modify.mockReturnValue(false)
      const event = { ...createSubscriptionEvent(`#${prefix}${name}推送 开启`), isPrivate: true, isMaster: true }
      await expect(new KkkPush()[method](event)).resolves.toBe(true)
      expect(config.modify).toHaveBeenCalledExactlyOnceWith(platform, 'push.switch', true)
      expect(event.reply).toHaveBeenCalledExactlyOnceWith(`${name}推送开关没能写入 config/config/${platform}.yaml，这个文件可能有语法错误，修好后再试`)
      expect(config.update).not.toHaveBeenCalled()
      expect(mocks.getDouyinDB).not.toHaveBeenCalled()
      expect(mocks.getBilibiliDB).not.toHaveBeenCalled()
    })

    it('A5 update false 零 DB、成功回复、列表渲染与重试', async () => {
      config.update.mockReturnValue(false)
      const event = createSubscriptionEvent(`#${prefix}${name}推送 ${platform === 'douyin' ? '123456789' : '12345'}`)
      await expect(new KkkPush()[method](event)).resolves.toBe(true)
      expect(config.update).toHaveBeenCalledExactlyOnceWith('pushlist', platform, expect.any(Function))
      expect(config.pushlist[platform]).toEqual([])
      expect(event.reply).toHaveBeenCalledExactlyOnceWith('订阅配置保存失败，未执行本次数据库变更。')
      expect(mocks.getDouyinDB).not.toHaveBeenCalled()
      expect(mocks.getBilibiliDB).not.toHaveBeenCalled()
      expect(DouYinpush.prototype.renderPushList).not.toHaveBeenCalled()
      expect(Bilibilipush.prototype.renderPushList).not.toHaveBeenCalled()
    })
  })

  describe.each(['searchContent', 'fetchUserProfile', 'fetchUserCard'] as const)('A5 %s', endpoint => {
    beforeEach(() => {
      if (endpoint === 'searchContent') mocks.fetchGuestUserInfo.mockResolvedValue({})
    })

    it.each(['reject', '失败信封'])('%s 保原错误，零切换且不重试', async mode => {
      const failure = new Error('SDK failed')
      if (mode === 'reject') mocks[endpoint].mockRejectedValueOnce(failure)
      else {
        mocks[endpoint].mockResolvedValueOnce({
          success: false,
          message: 'SDK failed',
          error: { kind: 'network', code: 'NETWORK_ERROR', message: 'SDK failed', retryable: false }
        })
      }
      const event = createSubscriptionEvent(endpoint === 'fetchUserCard' ? `#${prefix}B站推送 12345` : `#${prefix}抖音推送 123456789`)
      const app = new KkkPush()
      const result = endpoint === 'fetchUserCard' ? app.setbiliPush(event) : app.setdyPush(event)
      if (mode === 'reject') await expect(result).rejects.toBe(failure)
      else {
        await expect(result).rejects.toBeInstanceOf(AmagiError)
        await expect(result).rejects.toMatchObject({ reason: 'SDK failed', kind: 'network', amagiCode: 'NETWORK_ERROR' })
      }
      expect(mocks[endpoint]).toHaveBeenCalledTimes(1)
      expect(config.update).not.toHaveBeenCalled()
      expect(mocks.getDouyinDB).not.toHaveBeenCalled()
      expect(mocks.getBilibiliDB).not.toHaveBeenCalled()
      expect(event.reply).not.toHaveBeenCalled()
    })
  })

  it.each([
    { endpoint: 'searchContent', label: 'null', response: null, error: TypeError, message: '抖音搜索数据返回结构异常' },
    { endpoint: 'searchContent', label: '{}', response: {}, error: TypeError, message: undefined },
    { endpoint: 'searchContent', label: '{data:{}}', response: { data: {} }, error: Error, message: '未找到用户信息' },
    { endpoint: 'searchContent', label: '空 data 数组', response: { data: { data: [] } }, error: Error, message: '未找到用户信息' },
    { endpoint: 'searchContent', label: '空 user_list', response: { data: { data: [{ card_unique_name: 'user', user_list: [] }] } }, error: Error, message: '无法获取用户sec_uid' },
    { endpoint: 'fetchUserProfile', label: '{}', response: {}, error: Error, message: '获取用户信息失败' },
    { endpoint: 'fetchUserProfile', label: '{data:{}}', response: { data: {} }, error: Error, message: '获取用户信息失败' },
    { endpoint: 'fetchUserProfile', label: '空 user', response: { data: { user: {} } }, error: Error, message: '无法获取用户抖音号' },
    { endpoint: 'fetchUserCard', label: 'null', response: null, error: TypeError, message: 'B站用户主页数据返回结构异常' },
    { endpoint: 'fetchUserCard', label: '{}', response: {}, error: TypeError, message: undefined },
    { endpoint: 'fetchUserCard', label: '{data:{}}', response: { data: {} }, error: TypeError, message: undefined },
    { endpoint: 'fetchUserCard', label: '{data:{data:{}}}', response: { data: { data: {} } }, error: TypeError, message: undefined }
  ] as const)('A5 $endpoint 业务 $label 保原失败，零切换', async ({ endpoint, response, error, message }) => {
    if (endpoint === 'searchContent') mocks.fetchGuestUserInfo.mockResolvedValue({})
    mocks[endpoint].mockResolvedValueOnce(response)
    const event = createSubscriptionEvent(endpoint === 'fetchUserCard' ? `#${prefix}B站推送 12345` : `#${prefix}抖音推送 123456789`)
    const app = new KkkPush()
    const result = endpoint === 'fetchUserCard' ? app.setbiliPush(event) : app.setdyPush(event)
    await expect(result).rejects.toBeInstanceOf(error)
    if (message) await expect(result).rejects.toThrow(message)
    expect(mocks[endpoint]).toHaveBeenCalledTimes(1)
    expect(config.update).not.toHaveBeenCalled()
    expect(mocks.getDouyinDB).not.toHaveBeenCalled()
    expect(mocks.getBilibiliDB).not.toHaveBeenCalled()
    expect(DouYinpush.prototype.renderPushList).not.toHaveBeenCalled()
    expect(Bilibilipush.prototype.renderPushList).not.toHaveBeenCalled()
    expect(event.reply).not.toHaveBeenCalled()
  })
})

describe('A6 订阅帮助与面板 mock', () => {
  it.each([
    ['#设置抖音推送 + 抖音号', '在群聊中发送以对该群订阅该抖音博主的作品更新；也支持 #订阅抖音推送'],
    ['#设置B站推送 + UP主UID', '在群聊中发送以对该群订阅该B站UP主的稿件/动态更新；也支持 #订阅B站推送']
  ])('%s 保原标题、追加别名并保留再次取消说明', (title, description) => {
    const groups = buildHelpGroups()
    const subgroup = groups.flatMap(group => group.subGroups ?? []).find(group => group.items.some(item => item.title === title))
    expect(subgroup?.title).toBe('在群聊中再发送一次即可取消订阅')
    expect(subgroup?.items.find(item => item.title === title)?.description).toBe(description)
    const mockGroup = otherHelpBasic.menu?.flatMap(group => group.subGroups ?? []).find(group => group.items.some(item => item.title === title))
    expect(mockGroup?.title).toBe('在群聊中再发送一次即可取消订阅')
    expect(mockGroup?.items.find(item => item.title === title)?.description).toBe(description)
    expect(otherHelpBasic.list.find(item => item.title === title)?.description).toBe(description)
    expect(otherHelpMember.list.some(item => item.title === title)).toBe(false)
  })
})
