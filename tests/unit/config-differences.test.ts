import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import YAML from 'yaml'
import { describe, expect, it } from 'vitest'
import type {
  AppConfig,
  BilibiliDynamicType,
  BilibiliPushConfig,
  DouyinConfig,
  KuaishouConfig
} from '../../src/types/config'

const readDefaultConfig = async (name: 'app' | 'bilibili' | 'douyin' | 'kuaishou'): Promise<Record<string, unknown>> =>
  YAML.parse(await readFile(join(process.cwd(), 'config', 'default_config', `${name}.yaml`), 'utf8')) as Record<string, unknown>

describe('v2.42 default configuration differences', () => {
  it('ships the three supported Bilibili dynamic types as the parse allow-list', async () => {
    const expected: BilibiliDynamicType[] = [
      'DYNAMIC_TYPE_AV',
      'DYNAMIC_TYPE_DRAW',
      'DYNAMIC_TYPE_ARTICLE'
    ]
    const typedConfig: BilibiliPushConfig = { parseDynamicTypes: expected }
    const config = await readDefaultConfig('bilibili')
    const push = config.push as Record<string, unknown>

    expect(typedConfig.parseDynamicTypes).toEqual(expected)
    expect(push.parseDynamicTypes).toEqual(expected)
  })

  it('ships intelligent theme and ambient-cover defaults', async () => {
    const typedConfig: AppConfig = {
      Theme: 3,
      ambientCover: {
        coverOpacity: 0.7,
        overlayEdgeOpacity: 0.9,
        overlayMiddleOpacity: 0.2
      }
    }
    const config = await readDefaultConfig('app')

    expect(typedConfig.Theme).toBe(3)
    expect(config.Theme).toBe(3)
    expect(typedConfig.ambientCover).toEqual({
      coverOpacity: 0.7,
      overlayEdgeOpacity: 0.9,
      overlayMiddleOpacity: 0.2
    })
    expect(config.ambientCover).toEqual({
      coverOpacity: 0.7,
      overlayEdgeOpacity: 0.9,
      overlayMiddleOpacity: 0.2
    })
  })

  // 调用点读的是 `=== true`，所以这个默认值就是「用户没配过时到底测不测速」的唯一答案：
  // 用户文件缺这个键时 getDefOrConfig 的浅展开会把 default 这份兜上来（顶层键，不是嵌套层）。
  // 写成字符串 'true' 或者挪进某个嵌套块里，三个下载调用点都会静默退回不测速
  it('ships Douyin CDN probing on by default', async () => {
    const typedConfig: DouyinConfig = { douyinCdnProbe: true }
    const config = await readDefaultConfig('douyin')

    expect(typedConfig.douyinCdnProbe).toBe(true)
    expect(config.douyinCdnProbe).toBe(true)
  })

  it('ships Bilibili and Douyin CDN probing with the same factory default', async () => {
    const [bilibili, douyin] = await Promise.all([readDefaultConfig('bilibili'), readDefaultConfig('douyin')])

    expect(douyin.douyinCdnProbe).toBe(bilibili.bilibiliCdnProbe)
  })

  // 快手刻意不跟上面那条同值：djvod 与 kwaicdn 的主机名逐作品变化，按主机名缓存基本
  // 不命中；而同一个文件下主地址对备用地址吞吐只差约 15%，开了多半只是白等一轮测速
  it('ships Kuaishou CDN probing off by default', async () => {
    const typedConfig: KuaishouConfig = { kuaishouCdnProbe: false }
    const config = await readDefaultConfig('kuaishou')

    expect(typedConfig.kuaishouCdnProbe).toBe(false)
    expect(config.kuaishouCdnProbe).toBe(false)
  })

  /**
   * 数组型配置的新成员只对全新安装生效：`initCfg` 只补缺键，从不往已有数组里塞元素。
   * 所以这两份 yaml 是新用户拿到 `live` 的唯一来源 —— 少一条，`isLiveEnabled` 的中文兜底
   * （`TIP_ALIASES` 的键只有中文）在全英文的新默认值上一个都不命中，直播解析对全新安装静默关闭。
   * 老用户恰好相反，走的就是那条中文兜底，所以只写 configMock 的用例怎么跑都绿。
   */
  it('ships live in both platforms content allow-lists', async () => {
    const [bilibili, douyin] = await Promise.all([readDefaultConfig('bilibili'), readDefaultConfig('douyin')])
    const hasLive = (list: unknown): boolean => Array.isArray(list) && list.includes('live')

    expect({
      'douyin.douyinTip': hasLive(douyin.douyinTip),
      'douyin.sendContent': hasLive(douyin.sendContent),
      'bilibili.bilibiliTip': hasLive(bilibili.bilibiliTip),
      'bilibili.sendContent': hasLive(bilibili.sendContent)
    }).toEqual({
      'douyin.douyinTip': true,
      'douyin.sendContent': true,
      'bilibili.bilibiliTip': true,
      'bilibili.sendContent': true
    })
  })
})
