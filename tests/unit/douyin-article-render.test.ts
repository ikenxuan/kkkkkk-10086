import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { createRichTextDocument, setUnicodeEmojiSrcResolver } from '@kkk/richtext'
import React, { type ComponentType } from 'react'
import { prerender } from 'react-dom/static'
import { afterAll, describe, expect, it, vi } from 'vitest'

import '@/module/utils/render/emoji-assets'

import templateConfig from '../../karin.template'
import { AmbientCover } from '../../ktr/template/components/AmbientCover'
import { DouyinArticleWork } from '../../ktr/template/douyin/article-work/components/ArticleWork'
import type { DouyinArticleWorkData } from '../../ktr/template/douyin/article-work/components/types'
import type { DouyinImageWorkData } from '../../ktr/template/douyin/image-work/components/types'
import type { DouyinVideoWorkData } from '../../ktr/template/douyin/video-work/components/types'
import type { PosterContext, PosterProps } from '../../ktr/template/types/ctx'
import {
  APPLE_EMOJI_ASSET_PATH,
  APPLE_EMOJI_MARKER,
  getAppleEmojiAssetUrl,
  isAppleEmojiFilename
} from '../../ktr/utils/appleEmoji'

vi.mock('@kkk/richtext', async (importOriginal) => ({
  ...await importOriginal<Record<string, unknown>>(),
  ...await import('../../ktr/richtext/react/index')
}))

const templateRoot = fileURLToPath(new URL('../../ktr/template', import.meta.url))

const loadTemplateComponent = async <D>(route: string): Promise<ComponentType<PosterProps<D>>> => {
  const mod = await import(pathToFileURL(join(templateRoot, route, 'index.tsx')).href) as {
    default: { component: ComponentType<PosterProps<D>> }
  }
  return mod.default.component
}

const renderToHtml = async (element: React.ReactElement): Promise<string> => {
  const { prelude } = await prerender(element)
  return await new Response(prelude).text()
}

const renderArticle = async (
  markdown: string,
  options: {
    images?: DouyinArticleWorkData['images']
    cover_url?: string
    avater_url?: string
    ctx?: Partial<PosterContext>
  } = {}
): Promise<string> => {
  const data: DouyinArticleWorkData = {
    title: 'Emoji Markdown 测试',
    markdown,
    images: options.images ?? [],
    cover_url: options.cover_url,
    read_time: 1,
    dianzan: '0',
    pinglun: '0',
    shouchang: '0',
    share: '0',
    create_time: '2026-11-26 12:00',
    avater_url: options.avater_url ?? 'https://example.com/avatar.png',
    username: '测试作者',
    抖音号: 'emoji-test',
    获赞: '0',
    关注: '0',
    粉丝: '0',
    share_url: 'https://www.douyin.com/'
  }
  const ctx: PosterContext = {
    scale: 1,
    theme: { mode: 'light' },
    ...options.ctx
  }
  return await renderToHtml(React.createElement(DouyinArticleWork, { data, ctx }))
}

describe('SYNC-03 抖音文章 Markdown Apple emoji 与纯 UI 契约', () => {
  afterAll(() => {
    setUnicodeEmojiSrcResolver(null)
  })

  it('S09: appleEmoji 工具校验资源名并生成同源路径', () => {
    expect(APPLE_EMOJI_ASSET_PATH).toBe('/__kkk/apple-emoji')
    expect(APPLE_EMOJI_MARKER).toBe('kkk-apple-emoji')
    expect(getAppleEmojiAssetUrl('1f630')).toBe('/__kkk/apple-emoji/1f630.png')
    expect(isAppleEmojiFilename('1f630')).toBe(true)
    expect(isAppleEmojiFilename('../1f630')).toBe(false)
    expect(isAppleEmojiFilename('nonexistent')).toBe(false)
  })

  it('S09: 生产 SSR 将正文 Unicode emoji 转为 Apple PNG data URL 且跳过代码区域', async () => {
    const html = await renderArticle([
      '正文 😰 后续文字',
      '',
      '行内代码 `😰` 保留文本',
      '',
      '```txt',
      '代码块 😰 保留文本',
      '```'
    ].join('\n'))

    expect(html).toMatch(/<img src="data:image\/png;base64,[a-z0-9+/=]+" alt="😰"/i)
    expect(html).toContain('class="mx-1 inline-block object-contain mb-4"')
    expect(html).toContain('style="height:1.2em;width:1.2em"')
    expect(html).not.toContain(APPLE_EMOJI_MARKER)
    expect(html).toMatch(/<code\b[^>]*>😰<\/code>/)
    expect(html).toContain('代码块 😰 保留文本')
  })

  it('S09: urlTransform 仅对 Apple emoji 放行 data:image/png;base64，拦下普通 Markdown data URI 图片', async () => {
    const dataImg = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    const html = await renderArticle(`正文 😰 ![伪造](${dataImg})`)

    expect(html).toMatch(/<img src="data:image\/png;base64,[a-z0-9+/=]+" alt="😰"/i)
    expect(html).not.toContain('alt="伪造"')
  })

  it('S09: Markdown 正文图片跳过 HEIC 高优先级候选并回退到 Chromium 可显示地址', async () => {
    const markdownUrl = 'https://cdn.example.test/markdown.heic'
    const fallbackUrl = 'https://cdn.example.test/resize.jpeg'
    const html = await renderArticle(`![正文图](${markdownUrl})`, {
      images: [{
        ai_high_image_url: 'https://cdn.example.test/ai.heic',
        high_image_url: 'https://cdn.example.test/high.heif',
        origin_image_url: 'https://cdn.example.test/origin.heic',
        resize_url: fallbackUrl,
        same_url: 'https://cdn.example.test/same.jpeg',
        markdown_url: markdownUrl
      }]
    })

    expect(html).toContain(`src="${fallbackUrl}"`)
    expect(html).not.toContain('.heic')
    expect(html).not.toContain('.heif')
  })

  it('S10: appleEmojiAssetPlugin 仅在 serve 模式挂载，build 模式插件列表为空', () => {
    const viteFactory = templateConfig.vite as (env: { command: 'serve' | 'build' }) => { plugins?: Array<{ name?: string }> }
    const servePlugins = viteFactory({ command: 'serve' }).plugins ?? []
    const buildPlugins = viteFactory({ command: 'build' }).plugins ?? []

    expect(servePlugins.map((plugin) => plugin.name)).toContain('kkk-apple-emoji-assets-plugin')
    expect(buildPlugins).toHaveLength(0)
  })

  it('S11: coverColor 缺省回退 var(--background)，传入时透传至布局与渐进过渡', async () => {
    const defaultHtml = await renderArticle('正文内容', {
      cover_url: 'https://cdn.example.test/cover.jpeg'
    })
    expect(defaultHtml).toContain('var(--background)')
    expect(defaultHtml).toContain('douyinArticleWorkBackgroundNoise')
    expect(defaultHtml).toContain('douyinArticleWorkCoverNoise')
    expect(defaultHtml).toContain('blur(32px)')
    expect(defaultHtml).toContain('blur(72px)')

    const customHtml = await renderArticle('正文内容', {
      cover_url: 'https://cdn.example.test/cover.jpeg',
      ctx: { coverColor: '#1e293b' }
    })
    expect(customHtml).toContain('background-color:#1e293b')
    expect(customHtml).toContain('#1e293b')

    const ambientDefault = await renderToHtml(
      React.createElement(AmbientCover, {
        src: 'https://cdn.example.test/cover.jpeg',
        ctx: { scale: 1, theme: { mode: 'light' } }
      })
    )
    expect(ambientDefault).toContain('var(--background)')

    const ambientCustom = await renderToHtml(
      React.createElement(AmbientCover, {
        src: 'https://cdn.example.test/cover.jpeg',
        ctx: { scale: 1, theme: { mode: 'dark' }, coverColor: '#1e293b' }
      })
    )
    expect(ambientCustom).toContain('#1e293b')
    expect(ambientCustom).not.toContain('var(--background)')
  })

  it('S11: 保留有状态 rehypeArticleLineBreaks（未闭合 pre 隔离后续裸 br）', async () => {
    const html = await renderArticle('甲<pre><br/>乙\n\n丙<br/>丁')
    expect(html).not.toMatch(/<br\b/)
  })

  it('S11: VideoWork 与 ImageWork 模板侧对 HEIC 头像/封面进行过滤防御', async () => {
    const ctx: PosterContext = { scale: 1, theme: { mode: 'light' } }
    const DouyinVideoWork = await loadTemplateComponent<DouyinVideoWorkData>('douyin/video-work')
    const videoData: DouyinVideoWorkData = {
      desc: createRichTextDocument([]),
      image_url: 'https://cdn.example.test/cover.heic',
      dianzan: '10',
      pinglun: '2',
      shouchang: '3',
      share: '1',
      create_time: 1765504800,
      avater_url: 'https://cdn.example.test/avatar.heic',
      username: '测试',
      抖音号: 'v1',
      获赞: '10',
      关注: '1',
      粉丝: '2',
      share_url: 'https://www.douyin.com/video/1'
    }
    const videoHtml = await renderToHtml(React.createElement(DouyinVideoWork, { data: videoData, ctx }))
    expect(videoHtml).not.toContain('cover.heic')
    expect(videoHtml).not.toContain('avatar.heic')

    const DouyinImageWork = await loadTemplateComponent<DouyinImageWorkData>('douyin/image-work')
    const imageData: DouyinImageWorkData = {
      desc: createRichTextDocument([]),
      image_list: {
        total_count: 2,
        images: [
          { url: 'https://cdn.example.test/first.heic', media_type: 'static' },
          { url: 'https://cdn.example.test/second.jpeg', media_type: 'static' }
        ]
      },
      dianzan: '10',
      pinglun: '2',
      shouchang: '3',
      share: '1',
      create_time: 1765504800,
      avater_url: 'https://cdn.example.test/avatar.heic',
      username: '测试',
      抖音号: 'i1',
      获赞: '10',
      关注: '1',
      粉丝: '2',
      share_url: 'https://www.douyin.com/note/1'
    }
    const imageHtml = await renderToHtml(React.createElement(DouyinImageWork, { data: imageData, ctx }))
    expect(imageHtml).not.toContain('first.heic')
    expect(imageHtml).not.toContain('avatar.heic')
    expect(imageHtml).toContain('second.jpeg')
  })

  it('S09: 开发模式解析器可将 Unicode emoji 映射到 /__kkk/apple-emoji 同源路径', async () => {
    setUnicodeEmojiSrcResolver(getAppleEmojiAssetUrl)
    const html = await renderArticle('面板预览 😰')

    expect(html).toContain('src="/__kkk/apple-emoji/1f630.png"')
    expect(html).toContain('alt="😰"')
  })
})
