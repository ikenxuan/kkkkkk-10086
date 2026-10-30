import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const config = vi.hoisted(() => ({
  app: { videoTool: true as boolean | undefined },
  douyin: { switch: true as boolean | undefined },
  bilibili: { switch: true as boolean | undefined },
  kuaishou: { switch: true as boolean | undefined },
  xiaohongshu: { switch: true as boolean | undefined }
}))

vi.mock('../../src/module/utils/config/Config', () => ({ default: config }))

import {
  SUPPORTED_PLATFORM_REGISTRY,
  buildPlatformRoutePattern,
  classifySupportedLink,
  extractSupportedLinks,
  hasSupportedLinkInEvent,
  type SupportedPlatform
} from '../../src/module/platform/supported-links'

import {
  BILIBILI_HOST_SUFFIXES,
  DOUYIN_HOST_SUFFIXES,
  KUAISHOU_HOST_SUFFIXES,
  XIAOHONGSHU_HOST_SUFFIXES
} from '@/module/platform/link-hosts'

const allPlatforms = new Set<SupportedPlatform>([
  'bilibili',
  'douyin',
  'kuaishou',
  'xiaohongshu'
])

describe('supported links', () => {
  beforeEach(() => {
    config.app.videoTool = true
    config.douyin.switch = true
    config.bilibili.switch = true
    config.kuaishou.switch = true
    config.xiaohongshu.switch = true
  })

  it.each([
    ['bilibili', 'https://www.bilibili.com/video/BV1xx411c7mD'],
    ['bilibili', 'https://b23.tv/AbCd12'],
    ['bilibili', 'BV1xx411c7mD'],
    ['bilibili', 'av170001'],
    ['douyin', 'https://www.douyin.com/video/1234567890'],
    ['douyin', 'https://v.douyin.com/AbCd12'],
    ['douyin', 'https://aweme.snssdk.com/aweme/v1/play/?video_id=abc123'],
    ['kuaishou', 'https://www.kuaishou.com/short-video/3xabc123'],
    ['kuaishou', 'https://v.kuaishou.com/AbC123'],
    ['xiaohongshu', 'https://www.xiaohongshu.com/explore/abc123'],
    ['xiaohongshu', 'https://xhslink.com/AbC123']
  ] as const)('classifies %s target %s', (platform, link) => {
    expect(classifySupportedLink(link, allPlatforms)).toBe(platform)
  })

  it.each([
    ['bilibili', 'b23.tv/AbCd12'],
    ['bilibili', 'www.bilibili.com/video/BV1xx411c7mD'],
    ['douyin', 'v.douyin.com/AbCd12'],
    ['kuaishou', 'kuaishou.com/f/AbC123'],
    ['xiaohongshu', 'xhslink.com/AbC123']
  ] as const)('classifies scheme-less %s target %s', (platform, link) => {
    expect(classifySupportedLink(link, allPlatforms)).toBe(platform)
  })

  it.each([
    ['bilibili', 'https://BILIBILI.COM/a'],
    ['bilibili', 'https://sub.bili2233.cn/a'],
    ['douyin', 'https://Sub.DOUYIN.COM/video/123'],
    ['douyin', 'https://user:{{PASSWORD_0gg6jkfp}}@v.douyin.com/share'],
    ['xiaohongshu', 'https://Sub.XIAOHONGSHU.COM/explore/abc123'],
    ['xiaohongshu', 'https://user:{{PASSWORD_0gg6jkfp}}@xhslink.cn/share']
  ] as const)('按真实 hostname 分类合法大小写、子域与 userinfo %s %s', (platform, link) => {
    expect(classifySupportedLink(link, allPlatforms)).toBe(platform)
  })

  it.each([
    'https://bilibili.com@127.0.0.1/video/BV1xx411c7mD',
    'https://douyin.com@evil.invalid/video/123',
    'https://xiaohongshu.com@127.0.0.1/explore/abc123',
    'https://evildouyin.com/video/123',
    'https://douyin.com.evil.invalid/video/123',
    'https://xhslink.cn.evil.invalid/share'
  ])('粗筛可见平台提示但精确分类拒绝伪装 hostname %s', link => {
    expect(SUPPORTED_PLATFORM_REGISTRY.some(item => buildPlatformRoutePattern(item).test(link))).toBe(true)
    expect(classifySupportedLink(link, allPlatforms)).toBeUndefined()
    expect(extractSupportedLinks(link, allPlatforms)).toStrictEqual([])
  })

  it('prefixes extracted scheme-less links with https so downstream reads them as URLs', () => {
    expect(extractSupportedLinks(
      [
        'b23.tv/AbCd12',
        'v.douyin.com/AbCd12',
        'kuaishou.com/f/AbC123',
        'xhslink.com/AbC123',
        'www.bilibili.com/video/BV1xx411c7mD'
      ].join(' '),
      allPlatforms
    )).toEqual([
      { platform: 'bilibili', link: 'https://b23.tv/AbCd12' },
      { platform: 'douyin', link: 'https://v.douyin.com/AbCd12' },
      { platform: 'kuaishou', link: 'https://kuaishou.com/f/AbC123' },
      { platform: 'xiaohongshu', link: 'https://xhslink.com/AbC123' },
      { platform: 'bilibili', link: 'https://www.bilibili.com/video/BV1xx411c7mD' }
    ])
  })

  it('mixes scheme-less and scheme-carrying links in body order', () => {
    expect(extractSupportedLinks(
      '先 b23.tv/First1 再 https://v.douyin.com/Second2 然后 xhslink.com/Third3',
      allPlatforms
    )).toEqual([
      { platform: 'bilibili', link: 'https://b23.tv/First1' },
      { platform: 'douyin', link: 'https://v.douyin.com/Second2' },
      { platform: 'xiaohongshu', link: 'https://xhslink.com/Third3' }
    ])
  })

  it('strips trailing punctuation and backslash escapes from scheme-less links', () => {
    expect(extractSupportedLinks(
      '（b23.tv/AbCd12）》 v.douyin.com\\/Dy123!?',
      allPlatforms
    )).toEqual([
      { platform: 'bilibili', link: 'https://b23.tv/AbCd12' },
      { platform: 'douyin', link: 'https://v.douyin.com/Dy123' }
    ])
  })

  it('treats a bare host without a path as a mention, not a link', () => {
    expect(extractSupportedLinks(
      '我用 bilibili.com 看视频，douyin.com 也刷，b23.tv/ 这种也不算',
      allPlatforms
    )).toEqual([])
    expect(classifySupportedLink('bilibili.com', allPlatforms)).toBeUndefined()
    expect(classifySupportedLink('b23.tv/', allPlatforms)).toBeUndefined()
  })

  it('never turns a registered host inside another target into a second candidate', () => {
    expect(extractSupportedLinks(
      'https://example.com/?to=b23.tv/AbCd12 https://evilbilibili.com/a evilb23.tv/x',
      allPlatforms
    )).toEqual([])
  })

  it('keeps only the outermost target when a bare link carries another link in its query', () => {
    expect(extractSupportedLinks(
      'b23.tv/AbCd12?to=https://v.douyin.com/Dy123',
      allPlatforms
    )).toEqual([
      { platform: 'bilibili', link: 'https://b23.tv/AbCd12?to=https://v.douyin.com/Dy123' }
    ])
  })

  it('does not extract scheme-less links for disabled platforms', () => {
    config.bilibili.switch = false

    expect(extractSupportedLinks('b23.tv/AbCd12 v.douyin.com/Dy123')).toEqual([
      { platform: 'douyin', link: 'https://v.douyin.com/Dy123' }
    ])
  })

  it('detects scheme-less links in existing event content', () => {
    expect(hasSupportedLinkInEvent({ msg: '快来看 b23.tv/AbCd12' }, allPlatforms)).toBe(true)
    expect(hasSupportedLinkInEvent({ msg: '我用 bilibili.com 看视频' }, allPlatforms)).toBe(false)
  })

  it('keeps the four platform registrations in one shared source', () => {
    expect(SUPPORTED_PLATFORM_REGISTRY.map(item => item.platform)).toEqual([
      'douyin',
      'bilibili',
      'kuaishou',
      'xiaohongshu'
    ])
    const hostSources = [DOUYIN_HOST_SUFFIXES, BILIBILI_HOST_SUFFIXES, KUAISHOU_HOST_SUFFIXES, XIAOHONGSHU_HOST_SUFFIXES]
    expect(hostSources).toStrictEqual([
      ['douyin.com', 'iesdouyin.com', 'webcast.amemv.com', 'aweme.snssdk.com'],
      ['bilibili.com', 'b23.tv', 'bili2233.cn'],
      ['kuaishou.com'],
      ['xiaohongshu.com', 'xhslink.com', 'xhslink.cn']
    ])
    SUPPORTED_PLATFORM_REGISTRY.forEach((item, index) => {
      expect(item.hosts, item.platform).toBe(hostSources[index])
    })
    expect(SUPPORTED_PLATFORM_REGISTRY.every(item => typeof item.isEnabled === 'function')).toBe(true)
  })

  describe('buildPlatformRoutePattern', () => {
    const patternFor = (platform: SupportedPlatform): RegExp =>
      buildPlatformRoutePattern(SUPPORTED_PLATFORM_REGISTRY.find(item => item.platform === platform)!)

    it('放行本平台每一个注册 host，不问子域名和路径', () => {
      for (const item of SUPPORTED_PLATFORM_REGISTRY) {
        const pattern = buildPlatformRoutePattern(item)
        for (const host of item.hosts) {
          expect(pattern.test(`https://${host}/x/1`), host).toBe(true)
          expect(pattern.test(`https://www.${host}/x/1`), `www.${host}`).toBe(true)
          expect(pattern.test(`看看这个 https://${host}/x/1 复制打开`), `正文里的 ${host}`).toBe(true)
        }
      }
    })

    it('host 里的点号已转义，`bilibiliXcom` 这类串不再命中', () => {
      const pattern = patternFor('bilibili')

      expect(pattern.test('bilibiliXcom')).toBe(false)
      expect(pattern.test('b23Xtv')).toBe(false)
      expect(pattern.test('bili2233Xcn')).toBe(false)
      expect(pattern.test('bilibili.com/video/BV1xx411c7mD')).toBe(true)
    })

    it('B站的裸工作号靠 routeHints 放行，`av` 当普通词时不放行', () => {
      const pattern = patternFor('bilibili')

      expect(pattern.test('BV1xx411c7mD')).toBe(true)
      expect(pattern.test('av123')).toBe(true)
      expect(pattern.test('聊聊 av 画质')).toBe(false)
      expect(pattern.test('这个 BV1xx411c7mD 不在行首')).toBe(false)
    })

    it('快手分享文案靠 routeHints 放行，只出现一次「快手」不放行', () => {
      const pattern = patternFor('kuaishou')

      expect(pattern.test('快手 看看这个作品 快手')).toBe(true)
      expect(pattern.test('快手\n多行分享文案\n快手')).toBe(true)
      expect(pattern.test('我在快手刷到一个视频')).toBe(false)
    })

    it('不带 g 标志：宿主拿同一个对象反复 test，lastIndex 会让它隔次漏判', () => {
      for (const item of SUPPORTED_PLATFORM_REGISTRY) {
        const pattern = buildPlatformRoutePattern(item)
        const sample = `https://${item.hosts[0]!}/x/1`

        expect(pattern.global, item.platform).toBe(false)
        expect(pattern.test(sample), `${item.platform} 第一次`).toBe(true)
        expect(pattern.test(sample), `${item.platform} 第二次`).toBe(true)
      }
    })

    it('不放行别家平台的链接，也不放行普通聊天', () => {
      expect(patternFor('kuaishou').test('https://www.bilibili.com/video/BV1xx411c7mD')).toBe(false)
      expect(patternFor('xiaohongshu').test('https://v.douyin.com/AbCd12')).toBe(false)
      for (const item of SUPPORTED_PLATFORM_REGISTRY) {
        const pattern = buildPlatformRoutePattern(item)
        expect(pattern.test('今天天气不错'), item.platform).toBe(false)
        expect(pattern.test('https://example.com/video/123'), item.platform).toBe(false)
      }
    })
  })

  it('extracts every supported target in body order and labels its platform', () => {
    const message = [
      '普通链接 https://example.com/nope。',
      'B站 BV1xx411c7mD，',
      '抖音 https:\\/\\/v.douyin.com\\/AbCd12！',
      '快手 https://v.kuaishou.com/Ks123；',
      '小红书 https://xhslink.cn/Xhs123。',
      'B站长链 https://www.bilibili.com/video/BV1Q541167Qg?share=1,'
    ].join(' ')

    expect(extractSupportedLinks(message, allPlatforms)).toEqual([
      { platform: 'bilibili', link: 'BV1xx411c7mD' },
      { platform: 'douyin', link: 'https://v.douyin.com/AbCd12' },
      { platform: 'kuaishou', link: 'https://v.kuaishou.com/Ks123' },
      { platform: 'xiaohongshu', link: 'https://xhslink.cn/Xhs123' },
      { platform: 'bilibili', link: 'https://www.bilibili.com/video/BV1Q541167Qg?share=1' }
    ])
  })

  it('removes trailing Chinese and English punctuation', () => {
    expect(extractSupportedLinks(
      '（https://b23.tv/AbCd12）》 https://v.douyin.com/Dy123!?',
      allPlatforms
    ).map(item => item.link)).toEqual([
      'https://b23.tv/AbCd12',
      'https://v.douyin.com/Dy123'
    ])
  })

  it('uses URL hostname boundaries and never reclassifies URL contents as bare Bilibili IDs', () => {
    expect(extractSupportedLinks(
      'https://evilbilibili.com/a https://example.com/?q=av170001 https://v.kuaishou.com/BV1xx411c7mD',
      allPlatforms
    )).toEqual([
      { platform: 'kuaishou', link: 'https://v.kuaishou.com/BV1xx411c7mD' }
    ])
  })

  it('stops URLs at Chinese separators and removes curved quote punctuation', () => {
    expect(extractSupportedLinks(
      'https://b23.tv/AbCd12” https://b23.tv/Next123。下一条',
      allPlatforms
    ).map(item => item.link)).toEqual([
      'https://b23.tv/AbCd12',
      'https://b23.tv/Next123'
    ])
  })

  it('extraction only follows platform switches while the singleCD exemption also needs the global switch', () => {
    config.app.videoTool = false
    expect(extractSupportedLinks('https://b23.tv/AbCd12')).toEqual([
      { platform: 'bilibili', link: 'https://b23.tv/AbCd12' }
    ])
    expect(hasSupportedLinkInEvent({ msg: 'https://v.douyin.com/Dy123' })).toBe(false)

    config.app.videoTool = true
    config.bilibili.switch = false
    expect(extractSupportedLinks('https://b23.tv/AbCd12 https://v.douyin.com/Dy123')).toEqual([
      { platform: 'douyin', link: 'https://v.douyin.com/Dy123' }
    ])
    expect(hasSupportedLinkInEvent({ msg: 'https://b23.tv/AbCd12' })).toBe(false)
    expect(hasSupportedLinkInEvent({ msg: 'https://v.douyin.com/Dy123' })).toBe(true)
  })

  it('denies the singleCD exemption when the global switch is off even with explicit platforms', () => {
    config.app.videoTool = false
    expect(hasSupportedLinkInEvent({ msg: 'https://v.douyin.com/Dy123' }, allPlatforms)).toBe(false)

    config.app.videoTool = true
    expect(hasSupportedLinkInEvent({ msg: 'https://v.douyin.com/Dy123' }, allPlatforms)).toBe(true)
  })

  it('never reads Config.app for an event without any link shape, even with the global switch off', () => {
    const app = { videoTool: false as boolean | undefined }
    let appReads = 0
    Object.defineProperty(config, 'app', { get: () => { appReads += 1; return app }, configurable: true })
    try {
      expect(hasSupportedLinkInEvent({ msg: '今天天气不错', raw_message: '我用 bilibili.com 看视频' })).toBe(false)
      expect(appReads).toBe(0)

      // 对照：同一个 getter 在有候选时确实被读到，证明上面的 0 不是计数器没接上
      expect(hasSupportedLinkInEvent({ msg: 'https://v.douyin.com/Dy123' })).toBe(false)
      expect(appReads).toBe(1)
    } finally {
      Object.defineProperty(config, 'app', { value: app, writable: true, configurable: true, enumerable: true })
    }
  })

  it('does not deduplicate at the extraction layer', () => {
    const first = 'https://www.bilibili.com/video/BV1xx411c7mD?a=1&b=2'
    const reordered = 'https://www.bilibili.com/video/BV1xx411c7mD?b=2&a=1'

    expect(extractSupportedLinks(`${first} ${first} ${reordered}`, allPlatforms).map(item => item.link)).toEqual([
      first,
      first,
      reordered
    ])
  })

  it('excludes disabled platforms and ordinary URLs', () => {
    const douyinOnly = new Set<SupportedPlatform>(['douyin'])
    const message = 'https://b23.tv/AbCd12 https://example.com/a https://v.douyin.com/Dy123'

    expect(extractSupportedLinks(message, douyinOnly)).toEqual([
      { platform: 'douyin', link: 'https://v.douyin.com/Dy123' }
    ])
    expect(classifySupportedLink('https://b23.tv/AbCd12', douyinOnly)).toBeUndefined()
  })

  it.each([
    { msg: 'https://b23.tv/FromMsg' },
    { raw_message: 'https://v.douyin.com/FromRaw' },
    { message: [{ type: 'text', text: 'https://v.kuaishou.com/FromText' }] },
    { message: [{ type: 'json', data: { text: 'https://xhslink.com/FromJson' } }] },
    { message: [{ type: 'xml', data: '<msg>https://b23.tv/FromXml</msg>' }] }
  ])('synchronously detects enabled links in existing event content', event => {
    expect(hasSupportedLinkInEvent(event, allPlatforms)).toBe(true)
  })

  it('never reads an asynchronous reply while checking an event', () => {
    const getReply = vi.fn().mockRejectedValue(new Error('must not be called'))
    const event = {
      msg: 'https://example.com/nope',
      getReply,
      message: [{ type: 'text', text: 'still ordinary text' }]
    }

    expect(hasSupportedLinkInEvent(event, allPlatforms)).toBe(false)
    expect(getReply).not.toHaveBeenCalled()
  })

  describe('platform switch reads on the per-message hot path', () => {
    afterEach(() => {
      vi.restoreAllMocks()
    })

    it('never consults the switches when the event carries no link-shaped text', () => {
      const spies = SUPPORTED_PLATFORM_REGISTRY.map(item => vi.spyOn(item, 'isEnabled'))

      expect(hasSupportedLinkInEvent({
        msg: '今天聊聊 av 画质和 BV 编码，都不是编号',
        raw_message: 'http:/ 断掉的协议头也不算',
        message: [
          { type: 'text', text: '还是普通文本' },
          { type: 'json', data: { text: '{"prompt":"[分享]"}' } }
        ]
      })).toBe(false)
      expect(extractSupportedLinks('没有链接的一句话')).toEqual([])
      expect(hasSupportedLinkInEvent({})).toBe(false)

      for (const spy of spies) expect(spy).not.toHaveBeenCalled()
    })

    it('consults each switch exactly once per event when link-shaped text is present', () => {
      const spies = SUPPORTED_PLATFORM_REGISTRY.map(item => vi.spyOn(item, 'isEnabled'))

      expect(hasSupportedLinkInEvent({
        msg: 'https://b23.tv/AbCd12',
        raw_message: 'https://b23.tv/AbCd12',
        message: [{ type: 'text', text: '看看这个 BV1xx411c7mD' }]
      })).toBe(true)

      for (const spy of spies) expect(spy).toHaveBeenCalledTimes(1)
    })

    it('still consults the switches for an ordinary URL and reports no supported link', () => {
      const spies = SUPPORTED_PLATFORM_REGISTRY.map(item => vi.spyOn(item, 'isEnabled'))

      expect(hasSupportedLinkInEvent({ msg: 'https://example.com/nope' })).toBe(false)

      for (const spy of spies) expect(spy).toHaveBeenCalledTimes(1)
    })
  })
})
