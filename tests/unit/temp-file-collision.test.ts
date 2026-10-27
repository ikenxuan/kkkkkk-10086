import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type { BaseEvent } from '../../src/module/utils/primitives/types'

/**
 * removeCache 下临时文件名的两个集中出口：视频走 `downloadVideo`，图片走 `processImageUrl`。
 *
 * 调用方给的名字只带毫秒时间戳，同一毫秒开始的两条下载会撞名：视频那条被
 * download-pipeline 当成断点续传、接着别人的字节写；图片那条直接覆盖，发错图。
 * 两条都要求名字里另带随机段，且扩展名仍在末尾。
 */

const state = vi.hoisted(() => ({
  dir: '',
  removeCache: true,
  /** 每次 `new Networks({ filepath })` 收到的落盘路径；探体积那次不带 filepath，不记 */
  downloadPaths: [] as string[]
}))

vi.mock('../../src/module/utils/host/Common', () => ({
  default: {
    get tempDri () { return { video: state.dir, images: state.dir } },
    mkdir: vi.fn(async () => true),
    removeFile: vi.fn(async () => true)
  }
}))

vi.mock('../../src/module/utils/config/Config', () => ({
  default: {
    get app () { return { removeCache: state.removeCache } },
    upload: { imageSendMode: 'file' },
    request: {}
  },
  resolveProxy: () => false
}))

vi.mock('../../src/module/utils/Network/index', () => ({
  baseHeaders: {},
  Networks: class {
    constructor (options: { filepath?: string }) {
      if (options.filepath !== undefined) state.downloadPaths.push(options.filepath)
    }

    async getHeaders (): Promise<Record<string, string>> { return {} }

    // 只关心落盘路径：在这里断掉，后面的 uploadFile 一步都不走
    async downloadStream (): Promise<never> { throw new Error('下载替身：到此为止') }
  }
}))

vi.mock('../../src/module/utils/host/Base', () => ({
  Base: class { botadapter = 'ICQQ' }
}))

vi.mock('../../src/module/utils/diagnostics/Version', () => ({
  default: { BotName: 'TRSS-Yunzai', pluginName: 'kkk' }
}))

vi.mock('axios', () => ({
  default: { get: vi.fn(async (url: string) => ({ data: Buffer.from(url) })) }
}))

const { downloadVideo } = await import('../../src/module/utils/host/upload')
const { processImageUrl } = await import('../../src/module/utils/media/image-helper')

state.dir = mkdtempSync(join(tmpdir(), 'kkk-temp-collision-'))

beforeEach(() => {
  state.removeCache = true
  state.downloadPaths.length = 0
})

afterAll(() => {
  rmSync(state.dir, { recursive: true, force: true })
})

/** 同一毫秒里两个调用方拼出来的同一个名字 */
const TIMESTAMP_TITLE = 'tmp_1793111173670.mp4'

const runDownload = async (title: { timestampTitle?: string, originTitle?: string }): Promise<void> => {
  await expect(downloadVideo({} as BaseEvent, { video_url: 'https://cdn.example.test/v.mp4', title })).rejects.toThrow('下载替身')
}

describe('downloadVideo 的临时文件名', () => {
  it('同一个 timestampTitle 的两次下载落到两个路径，扩展名仍在末尾', async () => {
    await runDownload({ timestampTitle: TIMESTAMP_TITLE })
    await runDownload({ timestampTitle: TIMESTAMP_TITLE })

    const [first, second] = state.downloadPaths
    expect(state.downloadPaths).toHaveLength(2)
    expect(first).not.toBe(second)
    for (const filepath of [first, second]) {
      expect(dirname(filepath)).toBe(state.dir)
      expect(basename(filepath)).toMatch(/^tmp_1793111173670_[0-9a-f-]{36}\.mp4$/)
    }
  })

  it('removeCache 关闭时按作品标题存档，不带随机段', async () => {
    state.removeCache = false

    await runDownload({ timestampTitle: TIMESTAMP_TITLE, originTitle: '作品标题' })

    expect(state.downloadPaths).toEqual([join(state.dir, '作品标题')])
  })
})

describe('processImageUrl 的临时文件名', () => {
  it('同一毫秒、同一序号的两张图落到两个文件，内容互不覆盖', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout'] })
    vi.setSystemTime(new Date('2026-10-27T10:00:00Z'))
    try {
      const [first, second] = await Promise.all([
        processImageUrl('https://img.example.test/first.jpg', 'title', 0),
        processImageUrl('https://img.example.test/second.jpg', 'title', 0)
      ])

      expect(first).not.toBe(second)
      for (const [uri, url] of [[first, 'https://img.example.test/first.jpg'], [second, 'https://img.example.test/second.jpg']]) {
        expect(uri.startsWith('file://')).toBe(true)
        const filepath = uri.slice('file://'.length)
        expect(basename(filepath)).toMatch(new RegExp(`^tmp_${Date.now()}_[0-9a-f-]{36}_0\\.jpg$`))
        expect(readFileSync(filepath, 'utf8')).toBe(url)
      }
    } finally {
      vi.useRealTimers()
    }
  })
})
