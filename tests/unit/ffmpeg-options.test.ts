import { constants } from 'node:buffer'
import fs from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ProxyConfig, ResolvedProxy } from '../../src/types/config'

const commonMock = vi.hoisted(() => ({
  canEncodeBase64: vi.fn<(byteLength: number) => boolean>().mockReturnValue(true),
  calculateBitrate: vi.fn(() => 100),
  getVideoFileSize: vi.fn(async () => 1),
  removeFile: vi.fn(),
  registerVideoPreview: vi.fn(),
  tempDri: { video: '' }
}))

const configMock = vi.hoisted(() => ({
  cookies: {} as Record<string, string | null | undefined>,
  request: {} as Record<string, unknown>,
  pushlist: {},
  upload: {} as Record<string, unknown>,
  app: {} as Record<string, unknown>
}))

const mergeFileMock = vi.hoisted(() => vi.fn())

vi.mock('../../src/module/utils/host/Common', () => ({
  default: commonMock
}))

// 两个平台必须合到一份替身里：amagiClient 是同一个模块，分两次 vi.mock 同一路径
// 后一次会静默盖掉前一次。
// importOriginal 只为拿到真的 wrapAmagiClient，不会拖上 amagi —— 那四个 fetcher 是
// lazyFetcher，只在属性访问时才 require，而这里两个都被替身盖掉了。
vi.mock('../../src/module/utils/amagi/amagi-client', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/module/utils/amagi/amagi-client')>()
  return {
    ...actual,
    bilibiliFetcher: new Proxy({}, { get: () => vi.fn() }),
    douyinFetcher: new Proxy({}, { get: () => vi.fn() }),
    buildAmagiRequestConfig: vi.fn(() => ({}))
  }
})

vi.mock('../../src/module/utils/media/ffmpeg', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/module/utils/media/ffmpeg')>()
  return {
    ...actual,
    mergeFile: mergeFileMock
  }
})

vi.mock('../../src/module/utils/Network/index', () => ({
  Networks: class {},
  baseHeaders: {}
}))

vi.mock('../../src/runtime/config', () => ({
  default: { masterQQ: [] }
}))

vi.mock('../../src/module/utils/render/Render', () => ({
  Render: vi.fn()
}))

// 推送路径的投递出口。这份用例只关心「卡片有没有被渲出来」，不关心发给了谁；
// 不挡掉它就会去碰宿主的 globalThis.Bot，在这里是 undefined。
vi.mock('../../src/module/utils/host/master-message', () => ({
  sendMasterMessage: vi.fn(async () => undefined),
  sendToMasters: vi.fn(async () => [])
}))

vi.mock('../../src/module/utils/diagnostics/Version', () => ({
  default: {
    pluginName: 'kkkkkk-10086',
    BotName: 'TRSS-Yunzai',
    BotVersion: 'test',
    version: 'test'
  }
}))

vi.mock('../../src/module/utils/config/Config', () => ({
  default: configMock,
  resolveProxy: (proxy: ProxyConfig | undefined): ResolvedProxy =>
    proxy?.switch
      ? { host: proxy.host, port: Number(proxy.port), protocol: proxy.protocol, auth: proxy.auth }
      : false
}))

import {
  normalizeCompressionOptions,
  normalizeLoopVideoOptions
} from '../../src/module/utils/media/ffmpeg'
import { wrapAmagiClient } from '../../src/module/utils/amagi/amagi-client'
import { Render } from '../../src/module/utils/render/Render'
import { Base } from '../../src/module/utils/host/Base'
import {
  isRemoteVideoTooLargeForUrlSend,
  uploadFile
} from '../../src/module/utils/host/upload'
import type { AmagiFetchers, BaseEvent, MessageTarget } from '../../src/module/utils/primitives/types'

/**
 * 私聊联系人替身。
 *
 * 包把 `friend` 声明成 icqq 的 `Friend` —— 带 `private _info` 的 class，测试里造不出结构
 * 等价物。入参按 `MessageTarget` 收（`host/upload.ts` 的 `toMessageTarget` 真正读的就是这一层），
 * `fs.upload` 改名时这里照样红。
 * @param target 上传路径会从联系人上读到的那几个方法
 * @returns 事件上的 `friend`
 */
const asFriend = (target?: MessageTarget): BaseEvent['friend'] => target as BaseEvent['friend']

// 适配器形状照抄宿主 plugins/ICQQ-Plugin/index.js:62-65：id 是平台、name 是协议实现
const createUploadEvent = (
  reply?: BaseEvent['reply'],
  friend?: MessageTarget
): BaseEvent => ({
  isGroup: false,
  bot: {
    adapter: { id: 'QQ', name: 'ICQQ' }
  },
  friend: asFriend(friend),
  reply
})

const uploadDependencies = {
  resolveBotAdapter: () => 'ICQQ'
}

const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
const loggerError = vi.fn()
const loggerWarn = vi.fn()
const defaultLogger = {
  error: loggerError,
  mark: vi.fn(),
  warn: loggerWarn,
  yellow: (message: string) => message,
  debug: vi.fn(),
  info: vi.fn(),
  hex: (color: string) => (message: string) => `${color}${message}`
}
const defaultSegment = {
  file: vi.fn(file => ({ type: 'file', file })),
  video: vi.fn(file => ({ type: 'video', file }))
}

globalThis.logger = defaultLogger as unknown as typeof logger
globalThis.segment = defaultSegment as unknown as typeof segment

afterEach(() => {
  globalThis.logger = defaultLogger as unknown as typeof logger
  globalThis.segment = defaultSegment as unknown as typeof segment
  warnSpy.mockClear()
  loggerError.mockClear()
  loggerWarn.mockClear()
  defaultLogger.mark.mockClear()
  defaultLogger.debug.mockClear()
  defaultLogger.info.mockClear()
  defaultSegment.file.mockClear()
  defaultSegment.video.mockClear()
  configMock.cookies = {}
  configMock.request = {}
  configMock.pushlist = {}
  configMock.upload = {}
  configMock.app = {}
  mergeFileMock.mockReset()
  commonMock.canEncodeBase64.mockReset().mockReturnValue(true)
  commonMock.getVideoFileSize.mockReset().mockResolvedValue(1)
})

describe('C1 Common.canEncodeBase64 真实数字判据', () => {
  it('包含前缀的临界值与十进制、二进制体积分别按运行时字符串上限判断', async () => {
    const { default: common } = await vi.importActual<{ default: { canEncodeBase64: (byteLength: number) => boolean } }>('../../src/module/utils/host/Common')
    expect(common).toHaveProperty('canEncodeBase64', expect.any(Function))
    const byteLimit = Math.floor((constants.MAX_STRING_LENGTH - 9) / 4) * 3

    for (const byteLength of [0, 1, 2, 3, byteLimit - 1, byteLimit]) {
      expect(common.canEncodeBase64(byteLength), `byteLength=${byteLength}`).toBe(true)
    }
    expect(common.canEncodeBase64(byteLimit + 1)).toBe(false)
    for (const { byteLength, encodedLength } of [
      { byteLength: 400_000_000, encodedLength: 533_333_345 },
      { byteLength: 400 * 1024 * 1024, encodedLength: 559_240_545 }
    ]) {
      expect(common.canEncodeBase64(byteLength), `byteLength=${byteLength}`)
        .toBe(encodedLength <= constants.MAX_STRING_LENGTH)
    }
    expect(commonMock.canEncodeBase64).not.toHaveBeenCalled()
  })
})

describe('V1/V2 uploadFile 的 base64 出口', () => {
  it.each([
    { entry: 'videoSendMode', encodable: false },
    { entry: 'sendbase64', encodable: false },
    { entry: 'videoSendMode', encodable: true },
    { entry: 'sendbase64', encodable: true }
  ])('$entry 入口只按压缩后路径决定是否编码：$encodable', async ({ entry, encodable }) => {
    configMock.upload = {
      compress: true,
      compresstrigger: 100,
      compressvalue: 50,
      [entry]: entry === 'videoSendMode' ? 'base64' : true
    }
    mergeFileMock.mockResolvedValueOnce(10).mockResolvedValueOnce('compressed.mp4')
    const byteLimit = Math.floor((constants.MAX_STRING_LENGTH - 9) / 4) * 3
    const bytes = Buffer.from('abc')
    const sourceSize = encodable ? byteLimit + 1 : bytes.length
    const finalSize = encodable ? bytes.length : byteLimit + 1
    const stats = fs.statSync(import.meta.filename)
    const stat = vi.spyOn(fs, 'statSync').mockImplementation(filepath => (
      Object.assign(stats, { size: filepath === 'compressed.mp4' ? finalSize : sourceSize })
    ))
    const asyncStat = vi.spyOn(fs.promises, 'stat').mockImplementation(async filepath => (
      Object.assign(stats, { size: filepath === 'compressed.mp4' ? finalSize : sourceSize })
    ))
    const read = vi.spyOn(fs, 'readFileSync').mockReturnValue(bytes)
    const encode = vi.spyOn(bytes, 'toString')
    commonMock.canEncodeBase64.mockImplementation(byteLength => byteLength === bytes.length)
    const reply = vi.fn().mockResolvedValue({ message_id: 'sent' })
    try {
      await expect(uploadFile(
        createUploadEvent(reply, {}),
        { filepath: 'source.mp4', totalBytes: 200 },
        '',
        undefined,
        uploadDependencies
      )).resolves.toBe(true)

      expect([...stat.mock.calls, ...asyncStat.mock.calls].map(([filepath]) => filepath)).toEqual(['compressed.mp4'])
      expect(commonMock.canEncodeBase64).toHaveBeenCalledExactlyOnceWith(finalSize)
      expect(defaultSegment.video).toHaveBeenCalledExactlyOnceWith(encodable ? 'base64://YWJj' : 'file://compressed.mp4')
      expect(reply).toHaveBeenCalledTimes(3)
      expect(read).toHaveBeenCalledTimes(encodable ? 1 : 0)
      expect(encode).toHaveBeenCalledTimes(encodable ? 1 : 0)
      expect(loggerWarn).toHaveBeenCalledTimes(encodable ? 1 : 2)
      if (encodable) {
        expect(read).toHaveBeenCalledWith('compressed.mp4')
        expect(commonMock.canEncodeBase64.mock.invocationCallOrder[0]).toBeLessThan(read.mock.invocationCallOrder[0])
        expect(encode).toHaveBeenCalledWith('base64')
        expect(defaultLogger.mark).toHaveBeenCalledWith('已开启base64转换...')
      } else {
        expect(defaultLogger.mark).not.toHaveBeenCalledWith('已开启base64转换...')
      }
    } finally {
      encode.mockRestore()
      read.mockRestore()
      asyncStat.mockRestore()
      stat.mockRestore()
    }
  })

  it.each(['videoSendMode', 'sendbase64'])('%s 不得让群文件额外 stat、整读或编码', async entry => {
    configMock.upload = { [entry]: entry === 'videoSendMode' ? 'base64' : true }
    const bytes = Buffer.from('abc')
    const stat = vi.spyOn(fs, 'statSync')
    const asyncStat = vi.spyOn(fs.promises, 'stat')
    const read = vi.spyOn(fs, 'readFileSync').mockReturnValue(bytes)
    const encode = vi.spyOn(bytes, 'toString')
    const upload = vi.fn().mockResolvedValue(undefined)
    const reply = vi.fn().mockResolvedValue({ message_id: 'sent' })
    try {
      await expect(uploadFile(
        createUploadEvent(reply, { fs: { upload } }),
        { filepath: 'group.mp4', totalBytes: 500 },
        '',
        { useGroupFile: true },
        uploadDependencies
      )).resolves.toBe(true)

      expect(upload).toHaveBeenCalledExactlyOnceWith('group.mp4')
      expect(reply).not.toHaveBeenCalled()
      expect(defaultSegment.video).not.toHaveBeenCalled()
      expect(stat).not.toHaveBeenCalled()
      expect(asyncStat).not.toHaveBeenCalled()
      expect(commonMock.canEncodeBase64).not.toHaveBeenCalled()
      expect(read).not.toHaveBeenCalled()
      expect(encode).not.toHaveBeenCalled()
      expect(loggerWarn).not.toHaveBeenCalled()
    } finally {
      encode.mockRestore()
      read.mockRestore()
      asyncStat.mockRestore()
      stat.mockRestore()
    }
  })

  it.each([
    { active: true, messageId: 'sent', expected: true },
    { active: true, messageId: 0, expected: false },
    { active: false, messageId: 'sent', expected: true },
    { active: false, messageId: 0, expected: false }
  ])('非 base64 保持 active=$active、message_id=$messageId 的返回值', async ({ active, messageId, expected }) => {
    configMock.upload = { videoSendMode: 'file' }
    const stat = vi.spyOn(fs, 'statSync')
    const asyncStat = vi.spyOn(fs.promises, 'stat')
    const read = vi.spyOn(fs, 'readFileSync')
    const reply = vi.fn().mockResolvedValue({ message_id: messageId })
    const sendMsg = vi.fn().mockResolvedValue({ message_id: messageId })
    const pickGroup = vi.fn(() => ({ sendMsg }))
    vi.stubGlobal('Bot', { 'test-bot': { pickGroup } })
    try {
      await expect(uploadFile(
        createUploadEvent(reply, {}),
        { filepath: 'local.mp4', totalBytes: 1 },
        '',
        { active, activeOption: { uin: 'test-bot', group_id: 'test-group' } },
        uploadDependencies
      )).resolves.toBe(expected)

      expect(defaultSegment.video).toHaveBeenCalledExactlyOnceWith('file://local.mp4')
      expect(reply).toHaveBeenCalledTimes(active ? 0 : 1)
      expect(sendMsg).toHaveBeenCalledTimes(active ? 1 : 0)
      if (active) expect(pickGroup).toHaveBeenCalledExactlyOnceWith('test-group')
      expect(stat).not.toHaveBeenCalled()
      expect(asyncStat).not.toHaveBeenCalled()
      expect(commonMock.canEncodeBase64).not.toHaveBeenCalled()
      expect(read).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
      read.mockRestore()
      asyncStat.mockRestore()
      stat.mockRestore()
    }
  })
})

describe('Base compatibility', () => {
  it('falls back to ICQQ when a scheduled task has no event', () => {
    expect(new Base(undefined).botadapter).toBe('ICQQ')
  })

  it('uses the event reply even when no contact target is attached', async () => {
    const reply = vi.fn().mockResolvedValue({ message_id: 'sent' })

    await expect(uploadFile(
      createUploadEvent(reply),
      { filepath: 'preview.mp4', totalBytes: 1 },
      '',
      undefined,
      uploadDependencies
    )).resolves.toBe(true)
    expect(reply).toHaveBeenCalledTimes(1)
  })

  it('keeps falsy message IDs classified as failed sends', async () => {
    const reply = vi.fn().mockResolvedValue({ message_id: 0 })

    await expect(uploadFile(
      createUploadEvent(reply, {}),
      { filepath: 'preview.mp4', totalBytes: 1 },
      '',
      undefined,
      uploadDependencies
    )).resolves.toBe(false)
  })

  it('logs the original upload error when an event has no reply method', async () => {
    await expect(uploadFile(
      createUploadEvent(undefined, {}),
      { filepath: 'preview.mp4', totalBytes: 1 },
      '',
      undefined,
      uploadDependencies
    )).resolves.toBe(false)
    expect(loggerError).toHaveBeenCalledTimes(1)
  })

  it('keeps handling string-valued Bilibili error codes', async () => {
    // 字符串码要经 wrapAmagiClient 抛成 AmagiError 才像线上：直接 new 得给 number 型的 code 加 cast，就盖掉了「运行期真会收到字符串」这个前提
    const stub = {
      fetchVideoInfo: async () => ({
        success: false,
        code: '-400',
        message: 'unexpected'
      })
      // satisfies 而不是 as：方法名照 AmagiFetchers['bilibili'] 校验，上游改名时这里会红
    } satisfies Partial<Record<keyof AmagiFetchers['bilibili'], unknown>>
    const base = new Base(undefined, {
      bilibiliFetcher: wrapAmagiClient(stub) as unknown as AmagiFetchers['bilibili']
    })

    // 无事件才走推送路径的码表判断（有事件时 Base 一律原样抛、不出卡）：readAmagiFailureCode 把 '-400' 归一后查 B站公共码表，-400 在表内
    await expect(base.amagi.bilibili.fetchVideoInfo({ bvid: 'BV1' })).rejects.toThrow('unexpected')
    // 过了公共码表这道闸才会去渲卡片；字符串码没归一化的话这里是 0 次
    expect(vi.mocked(Render)).toHaveBeenCalledTimes(1)
  })

  it('keeps numeric compression reply IDs unchanged', async () => {
    configMock.upload = {
      compress: true,
      compresstrigger: 1,
      compressvalue: 1,
      videoSendMode: 'url'
    }
    mergeFileMock
      .mockResolvedValueOnce(10)
      .mockResolvedValueOnce('compressed.mp4')
    const reply = vi.fn()
      .mockResolvedValueOnce({ message_id: 123 })
      .mockResolvedValueOnce({ message_id: 'compression-result' })
      .mockResolvedValueOnce({ message_id: 'video-result' })

    await uploadFile(
      createUploadEvent(reply, {}),
      { filepath: 'preview.mp4', totalBytes: 2 },
      '',
      undefined,
      uploadDependencies
    )

    expect(reply.mock.calls[1]?.[0]).toEqual([expect.any(String), { type: 'reply', id: 123 }])
  })

  it('unwraps QQBot array message IDs before quoting the compression notice', async () => {
    // QQBot（wind-trace/Yunzai-QQBot-Plugin index.js:807）的 message_id 是数组，
    // 引用元素应取首个 ID，不能直接传入整个数组
    configMock.upload = {
      compress: true,
      compresstrigger: 1,
      compressvalue: 1,
      videoSendMode: 'url'
    }
    mergeFileMock
      .mockResolvedValueOnce(10)
      .mockResolvedValueOnce('compressed.mp4')
    const reply = vi.fn()
      .mockResolvedValueOnce({ message_id: ['notice-id'], data: [{ id: 'notice-id' }], error: [] })
      .mockResolvedValueOnce({ message_id: ['result-id'], data: [{ id: 'result-id' }], error: [] })
      .mockResolvedValueOnce({ message_id: ['video-id'], data: [{ id: 'video-id' }], error: [] })

    await uploadFile(
      createUploadEvent(reply, {}),
      { filepath: 'preview.mp4', totalBytes: 2 },
      '',
      undefined,
      uploadDependencies
    )

    expect(reply.mock.calls[1]?.[0]).toEqual([expect.any(String), { type: 'reply', id: 'notice-id' }])
  })

  it('omits the quote when the compression notice has no usable message ID', async () => {
    configMock.upload = {
      compress: true,
      compresstrigger: 1,
      compressvalue: 1,
      videoSendMode: 'url'
    }
    mergeFileMock
      .mockResolvedValueOnce(10)
      .mockResolvedValueOnce('compressed.mp4')
    const reply = vi.fn()
      .mockResolvedValueOnce({ message_id: [], data: [], error: [] })
      .mockResolvedValueOnce({ message_id: 'compression-result' })
      .mockResolvedValueOnce({ message_id: 'video-result' })

    await expect(uploadFile(
      createUploadEvent(reply, {}),
      { filepath: 'preview.mp4', totalBytes: 2 },
      '',
      undefined,
      uploadDependencies
    )).resolves.toBe(true)

    expect(reply.mock.calls[1]?.[0]).toEqual([expect.any(String)])
  })

  it('keeps uploading the video when the compression-done notice fails', async () => {
    configMock.upload = {
      compress: true,
      compresstrigger: 1,
      compressvalue: 1,
      videoSendMode: 'url'
    }
    mergeFileMock
      .mockResolvedValueOnce(10)
      .mockResolvedValueOnce('compressed.mp4')
    const reply = vi.fn()
      .mockResolvedValueOnce({ message_id: 123 })
      .mockRejectedValueOnce(new Error('notice rejected'))
      .mockResolvedValueOnce({ message_id: 'video-result' })

    await expect(uploadFile(
      createUploadEvent(reply, {}),
      { filepath: 'preview.mp4', totalBytes: 2 },
      '',
      undefined,
      uploadDependencies
    )).resolves.toBe(true)

    expect(reply).toHaveBeenCalledTimes(3)
    expect(reply.mock.calls[2]?.[0]).toEqual({ type: 'video', file: 'file://compressed.mp4' })
    expect(loggerWarn).toHaveBeenCalledWith('压缩完成通知发送失败，继续上传视频: notice rejected')
  })

  it('keeps compression notice reply failures observable', async () => {
    configMock.upload = {
      compress: true,
      compresstrigger: 1,
      compressvalue: 1,
      videoSendMode: 'url'
    }
    mergeFileMock.mockResolvedValueOnce(10)

    await expect(uploadFile(
      createUploadEvent(undefined, {}),
      { filepath: 'preview.mp4', totalBytes: 2 },
      '',
      undefined,
      uploadDependencies
    )).rejects.toThrow()
  })
})

describe('uploadFile 群文件分流', () => {
  const createGroupFileEvent = () => {
    const upload = vi.fn().mockResolvedValue(undefined)
    const reply = vi.fn().mockResolvedValue({ message_id: 'sent' })
    return {
      upload,
      reply,
      event: {
        isGroup: false,
        bot: { adapter: { id: 'QQ', name: 'ICQQ' } },
        friend: asFriend({ fs: { upload } }),
        reply
      } satisfies BaseEvent
    }
  }

  it.each([
    { groupfilevalue: undefined, totalBytes: 1536, fileCalls: 0 },
    { groupfilevalue: undefined, totalBytes: 1536.01, fileCalls: 1 },
    { groupfilevalue: 0, totalBytes: 1536, fileCalls: 0 },
    { groupfilevalue: 0, totalBytes: 1536.01, fileCalls: 1 }
  ])('阈值为 $groupfilevalue 时，$totalBytes MB 的文件通道调用 $fileCalls 次', async ({ groupfilevalue, totalBytes, fileCalls }) => {
    configMock.upload = {
      compress: false,
      usegroupfile: true,
      ...(groupfilevalue === undefined ? {} : { groupfilevalue })
    }
    const { upload, reply, event } = createGroupFileEvent()

    await expect(uploadFile(
      event,
      { filepath: 'boundary.mp4', totalBytes },
      '',
      undefined,
      uploadDependencies
    )).resolves.toBe(true)

    expect(upload).toHaveBeenCalledTimes(fileCalls)
    expect(reply).toHaveBeenCalledTimes(1 - fileCalls)
    expect(defaultSegment.video).toHaveBeenCalledTimes(1 - fileCalls)
  })

  it('尊重调用方传入的 useGroupFile: true，即使 usegroupfile 开关是关着的', async () => {
    // 回归：旧实现在读取之前就用配置覆盖了这个入参，导致 filelimit 放到 1536 也永远走不到群文件
    configMock.upload = { compress: false, usegroupfile: false }
    const { upload, reply, event } = createGroupFileEvent()

    await expect(uploadFile(
      event,
      { filepath: 'huge.mp4', totalBytes: 500 },
      '',
      { useGroupFile: true },
      uploadDependencies
    )).resolves.toBe(true)

    expect(upload).toHaveBeenCalledWith('huge.mp4')
    expect(reply).not.toHaveBeenCalled()
  })

  it.each([
    { groupfilevalue: 50, totalBytes: 60 },
    { groupfilevalue: 100, totalBytes: 200 }
  ])('调用方传入的 false 只表示「不强制」，不会否决用户配置的 $groupfilevalue MB 分流线', async ({ groupfilevalue, totalBytes }) => {
    // 如果这里写成 `options?.useGroupFile ?? 配置`，downloadVideo 对小文件传的 false
    // 会把用户设的 groupfilevalue 一起吃掉，这条断言就是防止那种退化
    configMock.upload = { compress: false, usegroupfile: true, groupfilevalue }
    const { upload, reply, event } = createGroupFileEvent()

    await expect(uploadFile(
      event,
      { filepath: 'mid.mp4', totalBytes },
      '',
      { useGroupFile: false },
      uploadDependencies
    )).resolves.toBe(true)

    expect(upload).toHaveBeenCalledExactlyOnceWith('mid.mp4')
    expect(reply).not.toHaveBeenCalled()
  })

  it.each([500, 1536.01])('调用方没要求、配置也没开时，%s MB 仍然走消息段', async totalBytes => {
    configMock.upload = { compress: false, usegroupfile: false }
    const { upload, reply, event } = createGroupFileEvent()

    await expect(uploadFile(
      event,
      { filepath: 'small.mp4', totalBytes },
      '',
      undefined,
      uploadDependencies
    )).resolves.toBe(true)

    expect(upload).not.toHaveBeenCalled()
    expect(reply).toHaveBeenCalledExactlyOnceWith({ type: 'video', file: 'file://small.mp4' })
  })

  it('配置的分流线未越过时不会误走群文件', async () => {
    configMock.upload = { usegroupfile: true, groupfilevalue: 100 }
    const { upload, reply, event } = createGroupFileEvent()

    await expect(uploadFile(
      event,
      { filepath: 'small.mp4', totalBytes: 80 },
      '',
      { useGroupFile: false },
      uploadDependencies
    )).resolves.toBe(true)

    expect(upload).not.toHaveBeenCalled()
    expect(reply).toHaveBeenCalledTimes(1)
  })

  it.each([
    { useGroupFile: true, fileCalls: 1 },
    { useGroupFile: false, fileCalls: 0 }
  ])('压缩后低于阈值时，useGroupFile=$useGroupFile 的文件通道调用 $fileCalls 次', async ({ useGroupFile, fileCalls }) => {
    configMock.upload = {
      compress: true,
      compresstrigger: 100,
      compressvalue: 50,
      usegroupfile: true,
      groupfilevalue: 1536
    }
    mergeFileMock.mockResolvedValueOnce(10).mockResolvedValueOnce('compressed.mp4')
    commonMock.getVideoFileSize.mockResolvedValueOnce(50)
    const { upload, reply, event } = createGroupFileEvent()

    await expect(uploadFile(
      event,
      { filepath: 'huge.mp4', totalBytes: 1536.01 },
      '',
      { useGroupFile },
      uploadDependencies
    )).resolves.toBe(true)

    expect(mergeFileMock).toHaveBeenCalledTimes(2)
    expect(commonMock.getVideoFileSize).toHaveBeenCalledExactlyOnceWith('compressed.mp4')
    expect(upload).toHaveBeenCalledTimes(fileCalls)
    if (useGroupFile) expect(upload).toHaveBeenCalledWith('compressed.mp4')
    expect(defaultSegment.video).toHaveBeenCalledTimes(1 - fileCalls)
    expect(reply).toHaveBeenCalledTimes(3 - fileCalls)
  })

  it('群文件接口缺失时如实报失败，不再假装发送成功', async () => {
    // icqq 只有 Group 有 fs（lib/group.d.ts 的 readonly fs: Gfs），私聊的 Friend 没有；
    // 旧实现被可选链吞掉后照样 return true，文件没发出去却报成功
    configMock.upload = {}
    const reply = vi.fn().mockResolvedValue({ message_id: 'sent' })
    const event = {
      isGroup: false,
      bot: { adapter: { id: 'QQ', name: 'ICQQ' } },
      friend: asFriend({}),
      reply
    } satisfies BaseEvent

    await expect(uploadFile(
      event,
      { filepath: 'huge.mp4', totalBytes: 500 },
      '',
      { useGroupFile: true },
      uploadDependencies
    )).resolves.toBe(false)

    expect(loggerError).toHaveBeenCalledTimes(1)
    expect(reply).not.toHaveBeenCalled()
  })
})

describe('isRemoteVideoTooLargeForUrlSend', () => {
  it('体积探不到时一律放行，不许堵住远程直发', () => {
    // downloadVideo 探不到 content-range 时算出来的就是 0，这是常态而非异常：
    // 判成 true 会让所有不给响应头的源站永久失去远程直发能力
    expect(isRemoteVideoTooLargeForUrlSend(0)).toBe(false)
    expect(isRemoteVideoTooLargeForUrlSend(NaN)).toBe(false)
    expect(isRemoteVideoTooLargeForUrlSend(-1)).toBe(false)
    expect(isRemoteVideoTooLargeForUrlSend(Infinity)).toBe(false)
  })

  it('体积已知且超上限时才拦，且不再按适配器分档', () => {
    // 原来 QQBot 按 75MB、名单内适配器按 102MB；现在统一一个上限，
    // 「要不要走群文件」全交给 upload.usegroupfile / groupfilevalue
    expect(isRemoteVideoTooLargeForUrlSend(75.1)).toBe(false)
    expect(isRemoteVideoTooLargeForUrlSend(101.9)).toBe(false)
    expect(isRemoteVideoTooLargeForUrlSend(102)).toBe(false)
    expect(isRemoteVideoTooLargeForUrlSend(102.5)).toBe(true)
    expect(isRemoteVideoTooLargeForUrlSend(500)).toBe(true)
  })
})

describe('normalizeCompressionOptions', () => {
  it('derives ffmpeg rate defaults without replacing explicit zero CRF', () => {
    expect(normalizeCompressionOptions({
      path: 'input.mp4',
      resultPath: 'output.mp4',
      targetBitrate: 800,
      crf: 0
    })).toEqual({
      path: 'input.mp4',
      resultPath: 'output.mp4',
      targetBitrate: 800,
      maxRate: 1200,
      bufSize: 1600,
      crf: 0,
      compatibleOutput: false
    })
  })

  it('rejects a missing target bitrate', () => {
    expect(() => normalizeCompressionOptions({
      path: 'input.mp4',
      resultPath: 'output.mp4'
    })).toThrow('压缩视频需要指定目标比特率')
  })
})

describe('normalizeLoopVideoOptions', () => {
  it('clamps loop count and keeps existing transition defaults', () => {
    expect(normalizeLoopVideoOptions({
      inputPath: 'input.mp4',
      outputPath: 'output.mp4',
      loopCount: 0,
      staticImagePath: 'still.jpg'
    })).toEqual({
      inputPath: 'input.mp4',
      outputPath: 'output.mp4',
      loopCount: 1,
      staticImagePath: 'still.jpg',
      transitionEnabled: true,
      mergeMode: 'independent',
      bgmPath: undefined,
      context: undefined
    })
  })
})
