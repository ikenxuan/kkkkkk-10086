import { beforeEach, describe, expect, it, vi } from 'vitest'
import { loadRealAmagiEnums } from '../helpers/amagi-enums'

const mocks = vi.hoisted(() => ({
  logger: { debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn(), mark: vi.fn() },
  requestConfig: { timeout: 1234, headers: {}, proxy: false }
}))

vi.mock('../../src/module/utils/host/Base', () => {
  class Base {}
  return {
    Base
  }
})
vi.mock('../../src/module/utils/render/Render', () => ({ Render: vi.fn() }))
vi.mock('../../src/module/utils/config/Config', () => ({ default: { bilibili: {}, cookies: { bilibili: '' }, upload: {} } }))
vi.mock('../../src/module/utils/Network/index', () => ({ Networks: class {} }))
vi.mock('../../src/module/utils/media/ffmpeg', () => ({ mergeFile: vi.fn() }))
vi.mock('../../src/module/utils/host/Common', () => ({ default: {} }))
vi.mock('../../src/module/utils/host/upload', () => ({
  downloadFile: vi.fn(),
  uploadFile: vi.fn(),
  downloadVideo: vi.fn()
}))
vi.mock('../../src/module/utils/media/image-helper', () => ({ processImageUrl: vi.fn() }))
vi.mock('../../src/module/utils/primitives/send-result', () => ({ wasMessageSent: vi.fn() }))

vi.mock('../../src/module/utils/amagi/amagi-client', () => ({
  loadAmagiEnums: loadRealAmagiEnums,
  bilibiliFetcher: new Proxy({}, { get: () => vi.fn() }),
  buildAmagiRequestConfig: vi.fn(() => mocks.requestConfig)
}))

vi.mock('../../src/module/utils/primitives/logger', () => ({
  kkkLogger: mocks.logger
}))

vi.mock('../../src/module/platform/bilibili/gen-params', () => ({
  checkCk: vi.fn(),
  genParams: vi.fn()
}))

vi.mock('../../src/module/platform/common/danmaku', () => ({
  burnDanmaku: vi.fn()
}))

vi.mock('../../src/runtime/common', () => ({
  default: { makeForwardMsg: vi.fn() }
}))

import { Bilibili } from '../../src/module/platform/bilibili/parse/bilibili'

type SegmentResult = { elems: Array<Record<string, unknown>> } | Error

const createSubject = (segments: Record<number, SegmentResult>) => {
  const fetchVideoDanmaku = vi.fn(async (params: { cid: number, segment_index: number }) => {
    const result = segments[params.segment_index] ?? { elems: [] }
    if (result instanceof Error) throw result
    return { success: true, data: result }
  })
  // 多调任何别的 fetcher 方法当场炸，不让它静默拿到 undefined
  const bilibili = new Proxy({ fetchVideoDanmaku }, {
    get: (target, prop) => {
      if (prop in target) return Reflect.get(target, prop)
      throw new Error(`Unexpected Bilibili fetcher method: ${String(prop)}`)
    }
  })
  const subject = Object.create(Bilibili.prototype) as Bilibili
  Object.assign(subject, { amagi: { bilibili } })
  return { subject, fetchVideoDanmaku }
}

const elem = (progress: number, content: string) => ({
  progress, mode: 1, fontsize: 25, color: 16777215, content
})

describe('Bilibili.fetchVideoDanmakuList', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('700 秒按 2 段取，segment_index 依次 1、2，cid 转成 number，两段按序合并', async () => {
    const { subject, fetchVideoDanmaku } = createSubject({
      1: { elems: [elem(1000, 'a'), elem(2000, 'b')] },
      2: { elems: [elem(400000, 'c')] }
    })

    const list = await subject.fetchVideoDanmakuList('456', 700)

    expect(fetchVideoDanmaku).toHaveBeenCalledTimes(2)
    expect(fetchVideoDanmaku).toHaveBeenNthCalledWith(1, { cid: 456, segment_index: 1 }, mocks.requestConfig)
    expect(fetchVideoDanmaku).toHaveBeenNthCalledWith(2, { cid: 456, segment_index: 2 }, mocks.requestConfig)
    expect(list.map(item => item.content)).toEqual(['a', 'b', 'c'])
    expect(mocks.logger.debug).not.toHaveBeenCalledWith(expect.stringContaining('段获取失败'))
  })

  it('duration 为 0 时恰好取 1 段，且不按时长丢弃', async () => {
    const { subject, fetchVideoDanmaku } = createSubject({
      1: { elems: [elem(999999, 'late')] }
    })

    const list = await subject.fetchVideoDanmakuList(456, 0)

    expect(fetchVideoDanmaku).toHaveBeenCalledTimes(1)
    expect(fetchVideoDanmaku).toHaveBeenCalledWith({ cid: 456, segment_index: 1 }, mocks.requestConfig)
    expect(list.map(item => item.content)).toEqual(['late'])
  })

  it('progress 超过 duration * 1000 的条目被丢掉，恰好等于的保留', async () => {
    const { subject } = createSubject({
      1: { elems: [elem(120000, 'edge'), elem(120001, 'over'), elem(5000, 'in')] }
    })

    const list = await subject.fetchVideoDanmakuList(456, 120)

    expect(list.map(item => item.content)).toEqual(['edge', 'in'])
  })

  it('第 2 段失败只丢那一段：返回第 1 段，不抛、不记 warn', async () => {
    const { subject, fetchVideoDanmaku } = createSubject({
      1: { elems: [elem(1000, 'first')] },
      2: new Error('segment 2 failed')
    })

    const list = await subject.fetchVideoDanmakuList(456, 700)

    expect(fetchVideoDanmaku).toHaveBeenCalledTimes(2)
    expect(list.map(item => item.content)).toEqual(['first'])
    expect(mocks.logger.warn).not.toHaveBeenCalled()
    expect(mocks.logger.debug).toHaveBeenCalledWith('[B站] 弹幕 1/2 段获取失败，失败的段按无弹幕处理，首个失败：第 2 段：segment 2 failed')
  })

  it('cid 为空串时零调用，返回空数组', async () => {
    const { subject, fetchVideoDanmaku } = createSubject({})

    await expect(subject.fetchVideoDanmakuList('', 700)).resolves.toEqual([])
    expect(fetchVideoDanmaku).not.toHaveBeenCalled()
  })

  it('输出只留五个键：缺 fontsize 补 25、mode 为 0 补 1、颜色 0 保留为黑色', async () => {
    const { subject } = createSubject({
      1: {
        elems: [{
          progress: 3000,
          mode: 0,
          color: 0,
          content: '<b>&amp;',
          id: '1',
          idStr: '1',
          midHash: 'abc',
          pool: 0,
          weight: 10
        }]
      }
    })

    const list = await subject.fetchVideoDanmakuList(456, 60)

    expect(list).toHaveLength(1)
    expect(Object.keys(list[0] ?? {}).sort()).toEqual(['color', 'content', 'fontsize', 'mode', 'progress'])
    expect(list[0]).toEqual({ progress: 3000, mode: 1, fontsize: 25, color: 0, content: '<b>&amp;' })
  })
})
