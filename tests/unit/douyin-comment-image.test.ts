import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { RawDouyinComment } from '../../src/module/platform/douyin/types'

/**
 * 一张评论配图取不到，不能把整批评论图带走。
 *
 * 回归背景：`processCommentImage` 里那次 HEIC 探测原来是裸 await，线上抖音图床
 * ETIMEDOUT 时异常穿透 `douyinComments` 的 `for...of` —— 已经解析好、已经拉完子评论的
 * 评论连同 `imageUrls` 一起随栈销毁，`Render('douyin/comment')` 压根没执行，
 * 用户侧一句提示都没有，只有日志里一行「评论图渲染与发送任务失败」。
 */
vi.stubGlobal('logger', {
  debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), mark: vi.fn()
})

const networksOptions = vi.hoisted(() => [] as Array<Record<string, unknown>>)
const getHeadersMock = vi.hoisted(() => vi.fn())
const requestMock = vi.hoisted(() => vi.fn())
const fetchCommentRepliesMock = vi.hoisted(() => vi.fn())

vi.mock('../../src/module/utils/Network/client', () => ({
  Networks: class Networks {
    constructor (options: Record<string, unknown>) { networksOptions.push(options) }
    getHeaders = getHeadersMock
    request = requestMock
  }
}))

vi.mock('../../src/module/utils/config/Config', () => ({ default: { douyin: { subCommentLimit: 3 }, cookies: { douyin: '' } } }))
vi.mock('../../src/module/utils/Network/index', () => ({
  baseHeaders: {},
  Networks: class Networks {
    constructor (options: Record<string, unknown>) { networksOptions.push(options) }
    getHeaders = getHeadersMock
    request = requestMock
  }
}))

vi.mock('../../src/module/utils/amagi/amagi-client', () => ({
  buildAmagiRequestConfig: () => ({}),
  douyinFetcher: { fetchCommentReplies: fetchCommentRepliesMock }
}))

vi.mock('heic-convert', () => ({ default: vi.fn(async () => Buffer.from('jpeg-bytes')) }))

const { douyinComments } = await import('../../src/module/platform/douyin/parse/comments')
const { default: convert } = await import('heic-convert')

/** 不给 cid / aweme_id：`fetchReplyComments` 会当场返回 []，这份用例不碰子评论 */
const withImage = (url: string, diggCount: number, text = '正文'): Record<string, unknown> => ({
  user: { nickname: '甲', avatar_thumb: { url_list: ['https://example.com/avatar.jpg'] } },
  text,
  create_time: 1,
  digg_count: diggCount,
  image_list: [{ origin_url: { url_list: [url] } }]
})

const run = async (comments: Array<Record<string, unknown>>) =>
  await douyinComments({ data: { comments } } as never)

beforeEach(() => {
  networksOptions.length = 0
  getHeadersMock.mockReset()
  requestMock.mockReset()
  fetchCommentRepliesMock.mockReset().mockResolvedValue({ data: { comments: null } })
  vi.mocked(convert).mockReset()
  vi.mocked(convert).mockResolvedValue(Buffer.from('jpeg-bytes') as never)
})

describe('评论配图的失败降级', () => {
  it('探测失败时按原图渲染，且不带走同一批的其它评论', async () => {
    getHeadersMock
      .mockRejectedValueOnce(Object.assign(new Error('connect ETIMEDOUT 36.249.93.217:443'), { code: 'ETIMEDOUT' }))
      .mockResolvedValue({ 'content-type': 'image/jpeg' })

    const result = await run([
      withImage('https://p11-sign.douyinpic.com/first.image', 2),
      withImage('https://p11-sign.douyinpic.com/second.image', 1, '第二条')
    ])

    expect(result.CommentsData).toHaveLength(2)
    expect(result.CommentsData.map(comment => comment.commentimage)).toEqual([
      ['https://p11-sign.douyinpic.com/first.image'],
      ['https://p11-sign.douyinpic.com/second.image']
    ])
    // 收集列表也要留住，「评论图片收集」的合并转发读的是它
    expect(result.image_url).toEqual([
      'https://p11-sign.douyinpic.com/first.image',
      'https://p11-sign.douyinpic.com/second.image'
    ])
  })

  it('HEIC 转码失败同样退回原图', async () => {
    // heic-convert 拿到非 HEIC 输入会抛 TypeError，探测判对了也不代表转得动
    getHeadersMock.mockResolvedValue({ 'content-type': 'image/heic' })
    requestMock.mockResolvedValue({ data: Buffer.from('not-really-heic') })
    vi.mocked(convert).mockRejectedValueOnce(new TypeError('input buffer is not a HEIC image'))

    const result = await run([withImage('https://p11-sign.douyinpic.com/broken.heic', 1)])

    expect(result.CommentsData[0]!.commentimage).toEqual(['https://p11-sign.douyinpic.com/broken.heic'])
  })

  it('探测请求不吃默认的 3 秒与 3 次重试', async () => {
    getHeadersMock.mockResolvedValue({ 'content-type': 'image/jpeg' })

    await run([withImage('https://p11-sign.douyinpic.com/first.image', 1)])

    // 默认值最坏 3s × 4 次尝试 + 1/2/3s 退避 ≈ 18 秒，而评论是串行探测的
    expect(networksOptions[0]).toMatchObject({ headersTimeout: 8000, maxRetries: 0 })
  })

  it('真是 HEIC 时照旧转成 data URL', async () => {
    getHeadersMock.mockResolvedValue({ 'content-type': 'image/heic' })
    requestMock.mockResolvedValue({ data: Buffer.from('heic-bytes') })

    const result = await run([withImage('https://p11-sign.douyinpic.com/real.heic', 1)])

    expect(result.CommentsData[0]!.commentimage).toEqual([expect.stringMatching(/^data:image\/jpeg;base64,/)])
    // 收集列表要的是宿主收得下的 base64:// 直链，不是 data URL
    expect(result.image_url[0]).toMatch(/^base64:\/\//)
  })
})

describe('评论 B1/B2 多图数据', () => {
  const urls = {
    mainA: 'https://example.com/A.jpg',
    mainB: 'https://example.com/B.jpg',
    replyC: 'https://example.com/C.jpg',
    replyD: 'https://example.com/D.jpg',
    mainE: 'https://example.com/E.jpg',
    mainSticker: 'https://example.com/S.png',
    replySticker: 'https://example.com/T.png',
    stickerOnly: 'https://example.com/U.png'
  }
  const comment = (cid: string, images: string[] = []): RawDouyinComment => ({
    cid,
    aweme_id: 'work-1',
    user: { nickname: cid, avatar_thumb: { url_list: ['https://example.com/avatar.jpg'] } },
    text: cid,
    create_time: 1_700_000_000,
    digg_count: 1,
    image_list: images.map(url => ({ origin_url: { url_list: [url] } }))
  })
  const mixedComments = (): RawDouyinComment[] => {
    fetchCommentRepliesMock.mockImplementation(async ({ comment_id }: { comment_id: string }) => {
      if (comment_id !== 'first') return { data: { comments: [] } }
      return {
        data: {
          comments: [
            { ...comment('reply-images', [urls.replyC, urls.replyD]), reply_to_reply_id: 'first', sticker: { animate_url: { url_list: [urls.replySticker] } } },
            { ...comment('reply-sticker'), reply_to_reply_id: 'first', sticker: { animate_url: { url_list: [urls.stickerOnly] } } }
          ]
        }
      }
    })
    return [
      { ...comment('first', [urls.mainA, urls.mainB]), sticker: { animate_url: { url_list: [urls.mainSticker] } } },
      { ...comment('second', [urls.mainE]), digg_count: 10 }
    ]
  }

  beforeEach(() => {
    getHeadersMock.mockResolvedValue({ 'content-type': 'image/jpeg' })
  })

  it('B1-T01 混合两楼保留全部图片、回复顺序和原楼层编号', async () => {
    const result = await douyinComments({ data: { comments: mixedComments() } })

    expect(result.CommentsData.map(item => [item.cid, item.id, item.commentimage])).toEqual([
      ['second', 2, [urls.mainE]],
      ['first', 1, [urls.mainA, urls.mainB]]
    ])
    expect(result.CommentsData[1]?.replyComment?.map(reply => [reply.cid, reply.image_list])).toEqual([
      ['reply-images', [urls.replyC, urls.replyD]],
      ['reply-sticker', [urls.stickerOnly]]
    ])
    expect(result.CommentsData[0]?.replyComment).toBeUndefined()
    expect(result.CommentsData[1]?.sticker).toBe(urls.mainSticker)
    expect(result.image_url).toEqual([urls.mainA, urls.mainB, urls.mainSticker, urls.replyC, urls.replyD, urls.stickerOnly, urls.mainE])
    expect(fetchCommentRepliesMock.mock.calls).toEqual([
      [{ aweme_id: 'work-1', comment_id: 'first', number: 3 }, {}],
      [{ aweme_id: 'work-1', comment_id: 'second', number: 3 }, {}]
    ])
  })

  it('B1-T02 每项只取首个非空候选，缺地址不挡后面的主评图和回复图', async () => {
    const root = comment('first')
    root.image_list = [
      {},
      { origin_url: { url_list: ['', urls.mainA, 'https://example.com/A-backup.jpg'] } },
      { origin_url: { url_list: [] } },
      { origin_url: { url_list: ['', ''] } },
      { origin_url: { url_list: [urls.mainB] } }
    ]
    const reply = comment('reply-images')
    reply.image_list = [
      { origin_url: { url_list: ['', ''] } },
      { origin_url: { url_list: ['', urls.replyC, 'https://example.com/C-backup.jpg'] } },
      {},
      { origin_url: { url_list: [] } },
      { origin_url: { url_list: [urls.replyD] } }
    ]
    fetchCommentRepliesMock.mockResolvedValue({ data: { comments: [reply] } })

    const result = await douyinComments({ data: { comments: [root] } })

    expect(result.CommentsData[0]?.commentimage).toEqual([urls.mainA, urls.mainB])
    expect(result.CommentsData[0]?.replyComment?.[0]?.image_list).toEqual([urls.replyC, urls.replyD])
    expect(result.image_url).toEqual([urls.mainA, urls.mainB, urls.replyC, urls.replyD])
    expect(networksOptions.map(options => options.url)).toEqual([urls.mainA, urls.mainB, urls.replyC, urls.replyD])
    expect(getHeadersMock).toHaveBeenCalledTimes(4)
    expect(requestMock).not.toHaveBeenCalled()
  })

  it.each([
    { name: '单图', mainImages: [urls.mainA], replyImages: [urls.replyC], mainSticker: undefined, replySticker: undefined, expectedMain: [urls.mainA], expectedReply: [urls.replyC], collected: [urls.mainA, urls.replyC] },
    { name: '纯文字', mainImages: [], replyImages: [], mainSticker: undefined, replySticker: undefined, expectedMain: undefined, expectedReply: null, collected: [] },
    { name: '纯贴纸', mainImages: [], replyImages: [], mainSticker: urls.mainSticker, replySticker: urls.stickerOnly, expectedMain: undefined, expectedReply: [urls.stickerOnly], collected: [urls.mainSticker, urls.stickerOnly] },
    { name: '图片与贴纸并存', mainImages: [urls.mainA], replyImages: [urls.replyC], mainSticker: urls.mainSticker, replySticker: urls.replySticker, expectedMain: [urls.mainA], expectedReply: [urls.replyC], collected: [urls.mainA, urls.mainSticker, urls.replyC] }
  ])('B1-T03 $name 保留主评和回复各自的图片与贴纸规则', async sample => {
    const root = { ...comment('first', sample.mainImages), sticker: { animate_url: { url_list: sample.mainSticker ? [sample.mainSticker] : [] } } }
    const reply = { ...comment('reply', sample.replyImages), sticker: { animate_url: { url_list: sample.replySticker ? [sample.replySticker] : [] } } }
    fetchCommentRepliesMock.mockResolvedValue({ data: { comments: [reply] } })

    const result = await douyinComments({ data: { comments: [root] } })

    expect(result.CommentsData[0]?.commentimage).toEqual(sample.expectedMain)
    expect(result.CommentsData[0]?.sticker).toBe(sample.mainSticker)
    expect(result.CommentsData[0]?.replyComment?.[0]?.image_list).toEqual(sample.expectedReply)
    expect(result.image_url).toEqual(sample.collected)
  })

  it.each(['拒绝', 'null', '空数组'] as const)('B1-T04 回复 API %s 仍保留主评并处理下一楼', async failure => {
    fetchCommentRepliesMock.mockResolvedValue({ data: { comments: [comment('next-reply', [urls.replyC])] } })
    if (failure === '拒绝') fetchCommentRepliesMock.mockRejectedValueOnce(new Error('reply unavailable'))
    else fetchCommentRepliesMock.mockResolvedValueOnce({ data: { comments: failure === 'null' ? null : [] } })

    const result = await douyinComments({ data: { comments: [comment('first', [urls.mainA]), comment('second', [urls.mainB])] } })

    expect(result.CommentsData.map(item => [item.cid, item.commentimage])).toEqual([
      ['first', [urls.mainA]],
      ['second', [urls.mainB]]
    ])
    expect(result.CommentsData[0]?.replyComment).toBeUndefined()
    expect(result.CommentsData[1]?.replyComment?.[0]?.image_list).toEqual([urls.replyC])
    expect(result.image_url).toEqual([urls.mainA, urls.mainB, urls.replyC])
    expect(fetchCommentRepliesMock).toHaveBeenCalledTimes(2)
  })

  it.each(['aweme_id', 'cid'] as const)('B1-T04 缺 %s 不请求回复，主评仍可用', async field => {
    const root = { ...comment('first', [urls.mainA]), [field]: undefined }

    const result = await douyinComments({ data: { comments: [root] } })

    expect(result.CommentsData[0]?.commentimage).toEqual([urls.mainA])
    expect(result.CommentsData[0]?.replyComment).toBeUndefined()
    expect(result.image_url).toEqual([urls.mainA])
    expect(fetchCommentRepliesMock).not.toHaveBeenCalled()
  })

  it.each([null, []])('B1-T04 根评论为 %j 时返回两组空数组', async comments => {
    expect(await douyinComments({ data: { comments } })).toEqual({ CommentsData: [], image_url: [] })
    expect(fetchCommentRepliesMock).not.toHaveBeenCalled()
    expect(getHeadersMock).not.toHaveBeenCalled()
  })

  it('B1-T05 作者置顶、其余点赞降序，图片收集和原楼层编号不跟着重排', async () => {
    const roots = mixedComments()
    roots.push({ ...comment('author', ['https://example.com/author.jpg']), digg_count: 0, label_type: 1 })

    const result = await douyinComments({ data: { comments: roots } })

    expect(result.CommentsData.map(item => [item.cid, item.id, item.digg_count, item.commentimage])).toEqual([
      ['author', 3, 0, ['https://example.com/author.jpg']],
      ['second', 2, 10, [urls.mainE]],
      ['first', 1, 1, [urls.mainA, urls.mainB]]
    ])
    expect(result.image_url).toEqual([urls.mainA, urls.mainB, urls.mainSticker, urls.replyC, urls.replyD, urls.stickerOnly, urls.mainE, 'https://example.com/author.jpg'])
  })

  it('B2-T01 收集按输入楼序包含主评贴纸，排除有图回复的贴纸', async () => {
    const result = await douyinComments({ data: { comments: mixedComments() } })

    expect(result.image_url).toEqual([urls.mainA, urls.mainB, urls.mainSticker, urls.replyC, urls.replyD, urls.stickerOnly, urls.mainE])
  })

  it('B2-T01 不同图片条目即使地址相同也保留各自位置', async () => {
    fetchCommentRepliesMock.mockResolvedValue({ data: { comments: [comment('reply', [urls.replyC, urls.replyC])] } })

    const result = await douyinComments({ data: { comments: [comment('first', [urls.mainA, urls.mainA])] } })

    expect(result.CommentsData[0]?.commentimage).toEqual([urls.mainA, urls.mainA])
    expect(result.CommentsData[0]?.replyComment?.[0]?.image_list).toEqual([urls.replyC, urls.replyC])
    expect(result.image_url).toEqual([urls.mainA, urls.mainA, urls.replyC, urls.replyC])
    expect(getHeadersMock).toHaveBeenCalledTimes(4)
  })

  for (const location of ['主评', '回复'] as const) {
    it.each(['探测', '下载', '转码'] as const)(`B2-T04 ${location}首图%s失败保留原图，继续处理下一张`, async failure => {
      const broken = 'https://example.com/broken.image'
      const following = 'https://example.com/following.jpg'
      if (failure === '探测') getHeadersMock.mockRejectedValueOnce(new Error('probe unavailable'))
      else getHeadersMock.mockResolvedValueOnce({ 'content-type': 'image/heic' })
      if (failure === '下载') requestMock.mockRejectedValueOnce(new Error('download unavailable'))
      else requestMock.mockResolvedValue({ data: Buffer.from('heic') })
      if (failure === '转码') vi.mocked(convert).mockRejectedValueOnce(new Error('convert unavailable'))
      const root = comment('first', location === '主评' ? [broken, following] : [])
      if (location === '回复') fetchCommentRepliesMock.mockResolvedValue({ data: { comments: [comment('reply', [broken, following])] } })

      const result = await douyinComments({ data: { comments: [root] } })

      const rendered = location === '主评' ? result.CommentsData[0]?.commentimage : result.CommentsData[0]?.replyComment?.[0]?.image_list
      expect(rendered).toEqual([broken, following])
      expect(result.image_url).toEqual([broken, following])
      expect(getHeadersMock).toHaveBeenCalledTimes(2)
      expect(networksOptions.filter(options => options.headersTimeout !== undefined && options.type === undefined)).toEqual([
        expect.objectContaining({ url: broken, headersTimeout: 8000, maxRetries: 0 }),
        expect.objectContaining({ url: following, headersTimeout: 8000, maxRetries: 0 })
      ])
      expect(requestMock).toHaveBeenCalledTimes(failure === '探测' ? 0 : 1)
      expect(convert).toHaveBeenCalledTimes(failure === '转码' ? 1 : 0)
    })

    it(`B2-T04 ${location}HEIC 成功时海报与收集的内容对应且位置不变`, async () => {
      getHeadersMock.mockResolvedValueOnce({ 'content-type': 'image/heic' })
      requestMock.mockResolvedValue({ data: Buffer.from('heic') })
      vi.mocked(convert).mockResolvedValueOnce(Buffer.from('jpeg') as never)
      const images = ['https://example.com/first.image', 'https://example.com/following.jpg']
      const root = comment('first', location === '主评' ? images : [])
      if (location === '回复') fetchCommentRepliesMock.mockResolvedValue({ data: { comments: [comment('reply', images)] } })

      const result = await douyinComments({ data: { comments: [root] } })

      const rendered = location === '主评' ? result.CommentsData[0]?.commentimage : result.CommentsData[0]?.replyComment?.[0]?.image_list
      expect(rendered).toEqual(['data:image/jpeg;base64,anBlZw==', 'https://example.com/following.jpg'])
      expect(result.image_url).toEqual(['base64://anBlZw==', 'https://example.com/following.jpg'])
      expect(getHeadersMock).toHaveBeenCalledTimes(2)
      expect(requestMock).toHaveBeenCalledOnce()
      expect(convert).toHaveBeenCalledExactlyOnceWith({ buffer: Buffer.from('heic'), format: 'JPEG' })
    })

    it(`B2-T05 ${location}首张转码未结束时不探测下一张，最大活动处理数为一`, async () => {
      const firstEntered = Promise.withResolvers<void>()
      const firstRelease = Promise.withResolvers<void>()
      const secondEntered = Promise.withResolvers<void>()
      const secondRelease = Promise.withResolvers<void>()
      let active = 0
      let maxActive = 0
      getHeadersMock.mockImplementation(async () => {
        active++
        maxActive = Math.max(maxActive, active)
        return { 'content-type': 'image/heic' }
      })
      requestMock.mockResolvedValue({ data: Buffer.from('heic') })
      vi.mocked(convert)
        .mockImplementationOnce(async () => {
          firstEntered.resolve()
          await firstRelease.promise
          active--
          return Buffer.from('first') as never
        })
        .mockImplementationOnce(async () => {
          secondEntered.resolve()
          await secondRelease.promise
          active--
          return Buffer.from('second') as never
        })
      const images = ['https://example.com/first.image', 'https://example.com/second.image']
      const root = comment('first', location === '主评' ? images : [])
      if (location === '回复') fetchCommentRepliesMock.mockResolvedValue({ data: { comments: [comment('reply', images)] } })
      const execution = douyinComments({ data: { comments: [root] } })
      const settled = execution.then(() => undefined, () => undefined)
      try {
        await Promise.race([firstEntered.promise, execution])
        expect(getHeadersMock).toHaveBeenCalledTimes(1)
        expect(requestMock).toHaveBeenCalledTimes(1)
        expect(convert).toHaveBeenCalledTimes(1)
        expect(active).toBe(1)
        expect(maxActive).toBe(1)
        firstRelease.resolve()
        await Promise.race([secondEntered.promise, execution])
        expect(getHeadersMock).toHaveBeenCalledTimes(2)
        expect(requestMock).toHaveBeenCalledTimes(2)
        expect(convert).toHaveBeenCalledTimes(2)
        expect(active).toBe(1)
        expect(maxActive).toBe(1)
        secondRelease.resolve()
        const result = await execution
        const rendered = location === '主评' ? result.CommentsData[0]?.commentimage : result.CommentsData[0]?.replyComment?.[0]?.image_list
        expect(rendered).toEqual(['data:image/jpeg;base64,Zmlyc3Q=', 'data:image/jpeg;base64,c2Vjb25k'])
        expect(result.image_url).toEqual(['base64://Zmlyc3Q=', 'base64://c2Vjb25k'])
        expect(active).toBe(0)
        expect(maxActive).toBe(1)
      } finally {
        firstRelease.resolve()
        secondRelease.resolve()
        await settled
      }
    })
  }
})

describe('评论实况标记与 Chromium 图片选址', () => {
  beforeEach(() => {
    getHeadersMock.mockResolvedValue({ 'content-type': 'image/jpeg' })
  })

  it('被动提取主评与子评 image_list.live_video，贴纸不挂实况标且无额外网络请求', async () => {
    fetchCommentRepliesMock.mockResolvedValue({
      data: {
        comments: [
          {
            cid: 'reply-live',
            aweme_id: 'work-live',
            reply_to_reply_id: 'root-live',
            user: { nickname: '子评', avatar_thumb: { url_list: ['https://example.com/a.heic', 'https://example.com/a.jpg'] } },
            text: '子评实况',
            create_time: 1_700_000_100,
            digg_count: 5,
            image_list: [
              { origin_url: { url_list: ['https://example.com/r1.jpg'] } },
              { origin_url: { url_list: ['https://example.com/r2.jpg'] }, live_video: { play_addr: { url_list: ['https://example.com/r2.mp4'] } } }
            ]
          },
          {
            cid: 'reply-sticker',
            aweme_id: 'work-live',
            reply_to_reply_id: 'root-live',
            user: { nickname: '贴纸子评', avatar_thumb: { url_list: ['https://example.com/only.heic'] } },
            text: '贴纸',
            create_time: 1_700_000_200,
            digg_count: 1,
            sticker: { animate_url: { url_list: ['https://example.com/st.webp'] } }
          }
        ]
      }
    })

    const root: RawDouyinComment = {
      cid: 'root-live',
      aweme_id: 'work-live',
      user: { nickname: '主评', avatar_thumb: { url_list: ['https://example.com/u.heic', 'https://example.com/u.jpeg'] } },
      text: '主评实况',
      create_time: 1_700_000_000,
      digg_count: 10,
      image_list: [
        { origin_url: { url_list: ['https://example.com/m1.heic', 'https://example.com/m1.jpeg'] }, live_video: { uri: 'v1' } },
        { origin_url: { url_list: ['https://example.com/m2.jpg'] } }
      ]
    }

    const result = await douyinComments({ data: { comments: [root] } })
    const item = result.CommentsData[0]!

    expect(item.userimageurl).toBe('https://example.com/u.jpeg')
    expect(item.commentimage).toEqual(['https://example.com/m1.jpeg', 'https://example.com/m2.jpg'])
    expect(item.commentImageLivePhotos).toEqual([true, false])
    expect(item.replyComment?.[0]?.userimageurl).toBe('https://example.com/a.jpg')
    expect(item.replyComment?.[0]?.imageLivePhotos).toEqual([false, true])
    expect(item.replyComment?.[1]?.userimageurl).toBe('')
    expect(item.replyComment?.[1]?.imageLivePhotos).toBeUndefined()
    expect(requestMock).not.toHaveBeenCalled()
    expect(getHeadersMock).toHaveBeenCalledTimes(4)
  })
})
