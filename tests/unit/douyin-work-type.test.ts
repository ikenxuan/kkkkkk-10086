import { describe, expect, it } from 'vitest'

import { getDouyinLiveVideoUrl, getDouyinWorkCoverUrl, isDouyinImage, isDouyinVideo, type DouyinAweme } from '../../src/module/platform/douyin/work-type'

describe('A2 独立文章头图', () => {
  const feCover = 'https://mock.invalid/article/fe.png'
  const contentCover = 'https://mock.invalid/article/content.png'
  const bodyCover = 'https://mock.invalid/article/body.png'
  const videoCover = 'https://mock.invalid/article/video.png'
  const selectCover = async (aweme: DouyinAweme | undefined) => {
    const module: Partial<{ getDouyinArticleCoverUrl: (value: DouyinAweme | undefined) => string }> =
      await import('../../src/module/platform/douyin/work-type')
    expect(module.getDouyinArticleCoverUrl, '专用文章头图 selector 必须提供同步 string 接口').toBeTypeOf('function')
    return module.getDouyinArticleCoverUrl?.(aweme)
  }
  const article = (feData: unknown, content: unknown): DouyinAweme => ({
    aweme_type: 163,
    article_info: {
      fe_data: JSON.stringify(feData),
      article_content: JSON.stringify(content)
    },
    video: { cover: { url_list: [videoCover] } },
    images: [{ url_list: [bodyCover] }]
  })

  it.each([
    ['A2-T01 F 优先于 C', { head_poster_list: { url_list: [feCover] } }, { head_poster_list: { url_list: [contentCover] } }, feCover],
    ['A2-T02 无 F 取 C', {}, { head_poster_list: { url_list: [contentCover] } }, contentCover],
    ['A2-T03 正文图不补独立头图', { image_list: [{ url_list: [bodyCover], url: bodyCover }] }, {}, ''],
    ['A2-T04 视频与顶层图集不补独立头图', {}, {}, ''],
    ['A2-T08 跳过空串与空白项', { head_poster_list: { url_list: ['', '  ', feCover] } }, { head_poster_list: { url_list: [contentCover] } }, feCover],
    ['A2-T09 列表形状错误', { head_poster_list: { url_list: feCover } }, { head_poster_list: { url_list: [contentCover] } }, contentCover],
    ['A2-T09 列表只有非字符串', { head_poster_list: { url_list: [null, 1, false, {}, []] } }, { head_poster_list: { url_list: [contentCover] } }, contentCover],
    ['A2-T09 头图字段不是对象', { head_poster_list: [feCover] }, { head_poster_list: { url_list: [contentCover] } }, contentCover],
    ['A2-T09 JSON 根为 null', null, { head_poster_list: { url_list: [contentCover] } }, contentCover],
    ['A2-T09 JSON 根为数组', [], { head_poster_list: { url_list: [contentCover] } }, contentCover],
    ['A2-T09 JSON 根为字符串', feCover, { head_poster_list: { url_list: [contentCover] } }, contentCover],
    ['A2-T09 C 内也跳过错误项', {}, { head_poster_list: { url_list: [false, '', contentCover, feCover] } }, contentCover]
  ])('%s', async (_name, feData, content, expected) => {
    expect(await selectCover(article(feData, content))).toBe(expected)
  })

  it.each([
    ['A2-T05 F 损坏', '{', JSON.stringify({ head_poster_list: { url_list: [contentCover] } }), contentCover],
    ['A2-T06 C 损坏', JSON.stringify({ head_poster_list: { url_list: [feCover] } }), '{', feCover],
    ['A2-T07 两处均损坏', '{', '{', '']
  ])('%s，独立解析另一来源', async (_name, feData, content, expected) => {
    const work = article({}, {})
    work.article_info = { fe_data: feData, article_content: content }
    expect(await selectCover(work)).toBe(expected)
  })

  it('A2-T10/T11 不改写两段 JSON 或正文图片，文章优先于 video/images', async () => {
    const work = article(
      { head_poster_list: { url_list: [feCover] }, image_list: [{ url: bodyCover }, { url: 'https://mock.invalid/article/body-2.png' }] },
      { markdown: `图前文字\n\n![正文图](${bodyCover})\n\n图后文字` }
    )
    const before = structuredClone(work)
    expect(await selectCover(work)).toBe(feCover)
    expect(work).toEqual(before)
    expect(isDouyinVideo(work)).toBe(false)
    expect(isDouyinImage(work)).toBe(false)
  })

  it('缺少文章数据时同步返回空字符串', async () => {
    const module = await import('../../src/module/platform/douyin/work-type')
    expect(module).toHaveProperty('getDouyinArticleCoverUrl', expect.any(Function))
    expect(await selectCover(undefined)).toBe('')
    expect(await selectCover({ aweme_type: 163 })).toBe('')
    expect(await selectCover({ article_info: {} })).toBe('')
    if ('getDouyinArticleCoverUrl' in module) expect(module.getDouyinArticleCoverUrl({})).toBe('')
  })

  it.each([
    'https://mock.invalid/article/head.HEIC',
    'https://mock.invalid/article/head.heif?size=10#cover',
    'https://mock.invalid/article/head%2Eheic',
    'https%3A%2F%2Fmock.invalid%2Farticle%2Fhead.heif',
    'data:image/heic;base64,AAAA',
    'DATA:IMAGE/HEIF,AAAA',
    'data%3Aimage%2Fheic%3Bbase64%2CAAAA',
    'https://mock.invalid/article/bad%.heic',
    '/article/head.heic?size=10',
    '/article/head.heif?size=10#cover',
    'relative-head.heic?size=10',
    'relative-head.heif?size=10#cover',
    '//mock.invalid/article/head.heic?size=10',
    '//mock.invalid/article/head.heif?size=10#cover',
    'relative-head.heif',
    'relative-head%2EHEIC',
    'relative-bad%.heif'
  ])('A2-T13 跳过扩展名、编码路径或 data MIME：%s', async rejected => {
    expect(await selectCover(article({ head_poster_list: { url_list: [rejected, feCover] } }, {}))).toBe(feCover)
  })

  it.each([
    'fmt', 'format', 'imageformat', 'image_format', 'image-format',
    'fileformat', 'file_format', 'file-format', 'type', 'imagetype',
    'image_type', 'image-type', 'mime', 'mimetype', 'mime_type',
    'mime-type', 'contenttype', 'content_type', 'content-type'
  ])('A2-T13 格式参数键 %s 大小写不敏感', async key => {
    const rejected = `https://mock.invalid/article/head.png?${key.toUpperCase()}=heic`
    expect(await selectCover(article({ head_poster_list: { url_list: [rejected, feCover] } }, {}))).toBe(feCover)
  })

  it.each([
    'heic', ' HEIF ', 'image/heic', 'image/heif', 'image/x-heic',
    'image/x-heif', 'IMAGE/HEIC;quality=90', 'image/x-heif;quality=90', 'head.heic', 'head.HEIF',
    'image/heic ;quality=90', 'image/heif \t;quality=90',
    'image/x-heic ;quality=90', 'IMAGE/X-HEIF \t;quality=90'
  ])('A2-T13 格式参数值 %s 被排除', async value => {
    const rejected = `https://mock.invalid/article/head.png?format=${encodeURIComponent(value)}`
    expect(await selectCover(article({ head_poster_list: { url_list: [rejected, feCover] } }, {}))).toBe(feCover)
  })

  it.each([
    '/article/head.png?format=heic',
    '/article/head.png?format=heif',
    'relative-head.png?format=heic',
    'relative-head.png?format=heif',
    '//mock.invalid/article/head.png?format=heic',
    '//mock.invalid/article/head.png?format=heif'
  ])('A2-T13 相对或协议相对地址的显式格式被排除：%s', async rejected => {
    expect(await selectCover(article({ head_poster_list: { url_list: [rejected, feCover] } }, {}))).toBe(feCover)
  })

  it.each([
    'https://mock.invalid/article/head.png?note=heic',
    '/article/head.png?note=heic&size=12%2F34',
    'relative-head.png?note=heif&size=12%2F34',
    '//mock.invalid/article/head.png?note=image%2Fheif&size=12%2F34',
    'https://mock.invalid/article/head.png?fmt=heic-preview',
    'https://mock.invalid/article/head.png?mime=image/heif-other',
    'https://mock.invalid/article/head.png?format=avif&size=12%2F34',
    'https://mock.invalid/article/bad%.jpeg',
    'https://mock.invalid/article/head.heic.png',
    'data:image/heic-other,AAAA',
    ' https://mock.invalid/article/head.jpeg?size=1 '
  ])('A2-T13 未明确声明 HEIC/HEIF 的地址原样返回：%s', async candidate => {
    expect(await selectCover(article({ head_poster_list: { url_list: [candidate, feCover] } }, {}))).toBe(candidate)
  })

  it('A2-T13 F 全排除后继续筛 C，两处全排除返回空串', async () => {
    const rejected = 'https://mock.invalid/article/head.heic'
    expect(await selectCover(article(
      { head_poster_list: { url_list: [rejected] } },
      { head_poster_list: { url_list: [rejected, contentCover] } }
    ))).toBe(contentCover)
    expect(await selectCover(article(
      { head_poster_list: { url_list: [rejected] } },
      { head_poster_list: { url_list: [rejected] } }
    ))).toBe('')
  })

  it('A2-T12 通用 selector 保持图集与既有文章回退', () => {
    expect(getDouyinWorkCoverUrl({ aweme_type: 68, images: [{ url_list: ['low', 'medium', 'high'] }] })).toBe('high')
    expect(getDouyinWorkCoverUrl(article(
      { head_poster_list: { url_list: [feCover] }, image_list: [{ url_list: [bodyCover] }] },
      { head_poster_list: { url_list: [contentCover] } }
    ))).toBe(bodyCover)
    expect(getDouyinWorkCoverUrl(article({}, {}))).toBe(videoCover)
  })
})

describe('isDouyinVideo 按 aweme_type 判定', () => {
  it('0 / 4 / 55 都算视频，4 是剧集合集', () => {
    // 剧集合集只给 aweme_type=4，没有 video 节点时结构兜底判不出来
    expect(isDouyinVideo({ aweme_type: 0 })).toBe(true)
    expect(isDouyinVideo({ aweme_type: 4 })).toBe(true)
    expect(isDouyinVideo({ aweme_type: 55 })).toBe(true)
  })

  it('68 图集与 163 文章仍然不是视频', () => {
    expect(isDouyinVideo({ aweme_type: 68, images: [{ url_list: ['https://p9.douyinpic.com/a.jpeg'] }] })).toBe(false)
    expect(isDouyinVideo({ aweme_type: 163, article_info: {} })).toBe(false)
  })

  it('剧集不会被图集分支抢走', () => {
    expect(isDouyinImage({ aweme_type: 4 })).toBe(false)
  })

  it('61 也是视频（上游 #371），没有 video 节点时同样不落进图集', () => {
    expect(isDouyinVideo({ aweme_type: 61 })).toBe(true)
    expect(isDouyinImage({ aweme_type: 61 })).toBe(false)
  })
})

/**
 * 抖音图床会把封面套上 `~tplv-dy-360p` 这类降质模板，签名绑在路径上，改 URL 换不回原图。
 *
 * 作品详情接口不返回 animated_cover，取封面的优先级会一路落到 cover_original_scale，
 * 而它的 url_list[0] 恰好常是降质模板 —— 旧实现「每个字段只看 url_list[0]、命中就返回」，
 * 于是把糊图当封面推出去。这组用例钉的就是「有清晰候选时不能选糊的」。
 */
const videoAweme = (video: Record<string, { url_list: string[] }>) => ({
  aweme_type: 0,
  video
})

describe('getDouyinWorkCoverUrl 视频封面降质规避', () => {
  it('候选里同时有降质图和原图时选原图', () => {
    // cover_original_scale 排在 cover 前面，但它整条 url_list 都是 360p 模板，
    // 按旧的「取第一个字段的 [0]」会返回它
    const cover = getDouyinWorkCoverUrl(videoAweme({
      cover_original_scale: { url_list: ['https://p9.douyinpic.com/a~tplv-dy-360p.jpeg'] },
      cover: { url_list: ['https://p9.douyinpic.com/a~tplv-dy-origin.jpeg'] }
    }))

    expect(cover).toBe('https://p9.douyinpic.com/a~tplv-dy-origin.jpeg')
  })

  it('同一个字段内部也会跳过降质项', () => {
    // 降质与原图常挂在同一个 url_list 的不同下标上，只取 [0] 永远看不到后面的原图
    const cover = getDouyinWorkCoverUrl(videoAweme({
      cover_original_scale: {
        url_list: [
          'https://p9.douyinpic.com/a~tplv-dy-480p.jpeg',
          'https://p9.douyinpic.com/a~tplv-dy-origin.jpeg'
        ]
      }
    }))

    expect(cover).toBe('https://p9.douyinpic.com/a~tplv-dy-origin.jpeg')
  })

  it('全部候选都被降质时退回第一个，不能返回空串', () => {
    // 兜底行为必须不比修复前差：没有干净候选时仍要给出一个能显示的封面
    const cover = getDouyinWorkCoverUrl(videoAweme({
      cover_original_scale: { url_list: ['https://p9.douyinpic.com/a~tplv-dy-270p.jpeg'] },
      cover: { url_list: ['https://p9.douyinpic.com/b~tplv-dy-540p.jpeg'] }
    }))

    expect(cover).toBe('https://p9.douyinpic.com/a~tplv-dy-270p.jpeg')
  })

  it('保留本仓库比上游多出来的 dynamic_cover 候选', () => {
    // 上游的候选表里没有 dynamic_cover，这是本仓库自己加的兜底，不能为了对齐上游删掉
    const cover = getDouyinWorkCoverUrl(videoAweme({
      dynamic_cover: { url_list: ['https://p9.douyinpic.com/dynamic.jpeg'] }
    }))

    expect(cover).toBe('https://p9.douyinpic.com/dynamic.jpeg')
  })

  it('优先级不变：animated_cover 仍然排在最前', () => {
    const cover = getDouyinWorkCoverUrl(videoAweme({
      animated_cover: { url_list: ['https://p9.douyinpic.com/animated.jpeg'] },
      dynamic_cover: { url_list: ['https://p9.douyinpic.com/dynamic.jpeg'] },
      cover: { url_list: ['https://p9.douyinpic.com/cover.jpeg'] }
    }))

    expect(cover).toBe('https://p9.douyinpic.com/animated.jpeg')
  })

  it('没有任何候选时返回空串', () => {
    expect(getDouyinWorkCoverUrl(videoAweme({}))).toBe('')
    expect(getDouyinWorkCoverUrl(undefined)).toBe('')
  })

  it('低清模板判定不误伤 URL 里正常出现的 360p 字样', () => {
    // 只有跟在 ~tplv- 后面的处理模板才是降质标记；查询串里的 360p 不算
    const cover = getDouyinWorkCoverUrl(videoAweme({
      cover: { url_list: ['https://p9.douyinpic.com/real-cover.jpeg?ratio=360p'] }
    }))

    expect(cover).toBe('https://p9.douyinpic.com/real-cover.jpeg?ratio=360p')
  })
})

/**
 * 实况图取地址：必须走 `url_list` 的签名直链，不能自己拼 `aweme.snssdk.com`。
 *
 * 实测三条代价（都拿真实作品量过）：snssdk 在这条路上冷握手 5.7 秒而直链 0.3 秒
 * （线上表现是一个五张图的作品五张全 ECONNRESET，全部退化成静态图）；
 * `ratio=1080p` 会覆盖已选中的档位；302 会落到 `*.ctydoh.cn:20080` 这类随机字串域名。
 */
const DIRECT_H264 = 'https://v26-web.douyinvod.com/abc/?a=1128&sign=h264sig'
const DIRECT_FALLBACK = 'https://v11-weba.douyinvod.com/def/?a=1128&sign=fallbacksig'

describe('getDouyinLiveVideoUrl 实况图取地址', () => {
  it('优先返回 play_addr_h264 的签名直链', () => {
    const url = getDouyinLiveVideoUrl({
      video: {
        play_addr_h264: { uri: 'v0300fg10000abcdef', url_list: [DIRECT_H264, DIRECT_FALLBACK] },
        play_addr: { uri: 'v0300fg10000abcdef', url_list: ['https://v11-weba.douyinvod.com/other/'] }
      }
    })

    expect(url).toBe(DIRECT_H264)
  })

  it('h264 缺 url_list 时退到 play_addr 的直链，而不是就地拼 snssdk', () => {
    // 关键点：play_addr_h264 存在但只有 uri，旧实现会立刻拿这个 uri 拼 snssdk，
    // 白白放掉 play_addr 上现成的直链
    const url = getDouyinLiveVideoUrl({
      video: {
        play_addr_h264: { uri: 'v0300fg10000abcdef' },
        play_addr: { uri: 'v0300fg10000abcdef', url_list: [DIRECT_FALLBACK] }
      }
    })

    expect(url).toBe(DIRECT_FALLBACK)
  })

  it('同一个 url_list 里跳过空串，取第一条真地址', () => {
    const url = getDouyinLiveVideoUrl({
      video: { play_addr_h264: { url_list: ['', DIRECT_H264] } }
    })

    expect(url).toBe(DIRECT_H264)
  })

  it('两个字段都没有 url_list 时才兜底拼 snssdk', () => {
    // 兜底不能删：老数据或异常响应确实可能只给 uri。但它必须是最后一步。
    const url = getDouyinLiveVideoUrl({
      video: { play_addr: { uri: 'v0300fg10000abcdef' } }
    })

    expect(url).toBe('https://aweme.snssdk.com/aweme/v1/play/?video_id=v0300fg10000abcdef&ratio=1080p&line=0')
  })

  it('拿到直链时绝不含 snssdk / ratio 参数', () => {
    // ratio=1080p 会让服务端按 ratio 重新给流，覆盖挑好的档位
    const url = getDouyinLiveVideoUrl({
      video: { play_addr_h264: { uri: 'v0300fg10000abcdef', url_list: [DIRECT_H264] } }
    })

    expect(url).not.toContain('aweme.snssdk.com')
    expect(url).not.toContain('ratio=')
  })

  it('没有 video 节点或整个入参缺失时返回空串', () => {
    expect(getDouyinLiveVideoUrl({})).toBe('')
    expect(getDouyinLiveVideoUrl(undefined)).toBe('')
    expect(getDouyinLiveVideoUrl({ video: {} })).toBe('')
    expect(getDouyinLiveVideoUrl({ video: { play_addr_h264: { url_list: [] } } })).toBe('')
  })
})
