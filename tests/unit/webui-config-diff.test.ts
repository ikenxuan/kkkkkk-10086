import { describe, expect, it } from 'vitest'

import { diffConfigChanges } from '../../webadapter/web/src/components/common/config-panel/utils'
import { validateConfig } from '../../webadapter/web/src/components/common/config-panel/validation'
import type { ConfigType } from '../../webadapter/web/src/types/config'

const createBaseConfig = (): ConfigType => ({
  amagi: {
    timeout: 15000,
    'User-Agent': 'Mozilla/5.0',
    cookies: {
      bilibili: '',
      douyin: '',
      kuaishou: '',
      xiaohongshu: ''
    },
    APIServer: false,
    APIServerMount: false,
    APIServerPort: 4567
  },
  app: {
    videoTool: true,
    priority: 800,
    removeCache: true,
    renderScale: 100,
    Theme: 3,
    ambientCover: {} as ConfigType['app']['ambientCover'],
    RenderWaitTime: 2,
    UpdateNotifyChannels: [],
    EmojiReply: true,
    parseTip: true,
    fakeForward: false,
    errorLogSendTo: ['master'],
    multiPageRender: false,
    multiPageHeight: 12000,
    livePhotoSystem: 'google',
    livePhotoMode: 'video_and_livephoto',
    qrLoginAddrType: 'lan',
    qrLoginExternalAddr: '',
    videoSendMode: 'file',
    usefilelimit: false,
    filelimit: 100,
    compress: false,
    compresstrigger: 80,
    compressvalue: 50,
    usegroupfile: false,
    groupfilevalue: 100,
    imageSendMode: 'url',
    downloadThrottle: false,
    downloadMaxSpeed: 0,
    downloadAutoReduce: false,
    downloadMinSpeed: 100
  },
  douyin: {
    switch: true,
    sendContent: ['info', 'live']
  } as unknown as ConfigType['douyin'],
  bilibili: {
    switch: true,
    sendContent: ['info', 'comment']
  } as unknown as ConfigType['bilibili'],
  kuaishou: {
    switch: true,
    sendContent: ['info', 'comment']
  } as unknown as ConfigType['kuaishou'],
  xiaohongshu: {
    switch: true,
    sendContent: ['info', 'comment']
  } as unknown as ConfigType['xiaohongshu'],
  pushlist: {
    douyin: [
      {
        switch: true,
        sec_uid: 'sec-1',
        short_id: 'short-1',
        remark: '作者A',
        group_id: ['100001:10000']
      }
    ],
    bilibili: []
  },
  local: {},
  meta: {
    version: '2.41.0',
    channel: 'dev',
    authKeySet: true
  }
})

describe('webui config diff & validation', () => {
  it('只改单个叶子时返回唯一一条 change', () => {
    const saved = createBaseConfig()
    const next = structuredClone(saved)
    next.amagi.timeout = 20000

    const changes = diffConfigChanges(saved, next)
    expect(changes).toEqual([{ path: ['amagi', 'timeout'], value: 20000 }])
  })

  it('修改数组元素时整个数组作为单个叶子提交，不按下标拍平', () => {
    const saved = createBaseConfig()
    const next = structuredClone(saved)
    next.pushlist.douyin[0]!.remark = '作者B'

    const changes = diffConfigChanges(saved, next)
    expect(changes).toHaveLength(1)
    expect(changes[0]?.path).toEqual(['pushlist', 'douyin'])
    expect(Array.isArray(changes[0]?.value)).toBe(true)
  })

  it('未做任何修改时返回空数组', () => {
    const saved = createBaseConfig()
    const next = structuredClone(saved)
    expect(diffConfigChanges(saved, next)).toEqual([])
  })

  it('douyin.sendContent 含 live 时追加 video，change 值保留 live 与 video', () => {
    const saved = createBaseConfig()
    const next = structuredClone(saved)
    ;(next.douyin as unknown as { sendContent: string[] }).sendContent = ['info', 'live', 'video']

    const changes = diffConfigChanges(saved, next)
    expect(changes).toHaveLength(1)
    expect(changes[0]).toEqual({
      path: ['douyin', 'sendContent'],
      value: ['info', 'live', 'video']
    })
  })

  it('validateConfig 跳过视图中缺失的 xiaohongshu.subCommentLimit，但对显式非法值报错', () => {
    const configWithoutSubLimit = createBaseConfig()
    const errorsMissing = validateConfig(configWithoutSubLimit)
    expect(errorsMissing['xiaohongshu.subCommentLimit']).toBeUndefined()

    const configWithInvalidSubLimit = structuredClone(configWithoutSubLimit)
    ;(configWithInvalidSubLimit.xiaohongshu as unknown as { subCommentLimit: number }).subCommentLimit = 1
    const errorsInvalid = validateConfig(configWithInvalidSubLimit)
    expect(errorsInvalid['xiaohongshu.subCommentLimit']).toBeTruthy()
  })
})
