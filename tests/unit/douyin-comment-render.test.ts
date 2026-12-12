import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import React, { type ComponentType } from 'react'
import { prerender } from 'react-dom/static'
import { describe, expect, it, vi } from 'vitest'
import { createRichTextDocument, createTextNode } from '@kkk/richtext'
import { douyinCommentBasic, douyinCommentLivePhotoGrid } from '../../ktr/template/douyin/comment/mock'
import type { DouyinCommentData } from '../../ktr/template/douyin/comment/components/types'
import type { PosterProps } from '../../ktr/template/types/ctx'

vi.mock('@kkk/richtext', async (importOriginal) => ({
  ...await importOriginal<Record<string, unknown>>(),
  ...await import('../../ktr/richtext/react/index')
}))

const templateRoot = fileURLToPath(new URL('../../ktr/template', import.meta.url))

const renderCommentHtml = async (data: DouyinCommentData, mode: 'light' | 'dark' = 'light'): Promise<string> => {
  const mod = await import(pathToFileURL(join(templateRoot, 'douyin/comment/index.tsx')).href) as {
    default: { component: ComponentType<PosterProps<DouyinCommentData>> }
  }
  const { prelude } = await prerender(
    React.createElement(mod.default.component, {
      data,
      ctx: {
        scale: 1,
        theme: { mode }
      }
    })
  )
  return await new Response(prelude).text()
}

const buildCommentData = (comments: DouyinCommentData['CommentsData']): DouyinCommentData => ({
  ...douyinCommentBasic,
  CommentLength: comments.length,
  suggestWrod: [],
  CommentsData: comments
})

describe('抖音评论模板：宫格折叠、实况标对齐、贴纸与空头像兜底', () => {
  it('多图宫格按深度折列并在超出上限时显示 +N 折叠', async () => {
    const html = await renderCommentHtml(douyinCommentLivePhotoGrid, 'light')

    expect(html).toContain('grid grid-cols-3 gap-3 my-6 w-full')
    expect(html).toContain('+2')
    expect(html.match(/aria-label="Live Photo"/g) ?? []).toHaveLength(4)
    expect(html).not.toMatch(/<img\b[^>]*\ssrc=""/)
  })

  it('中间空 URL 成对过滤后，实况标仍对齐原索引图片且不错位', async () => {
    const data = buildCommentData([
      {
        id: 1,
        cid: 'pair-filter',
        aweme_id: 'work-1',
        userimageurl: '',
        nickname: '测试者',
        text: createRichTextDocument([createTextNode('成对过滤')], { platform: 'douyin' }),
        commentimage: ['https://mock.invalid/a.jpg', '', 'https://mock.invalid/c.jpg'],
        commentImageLivePhotos: [false, false, true],
        create_time: 1789700000,
        ip_label: '北京',
        digg_count: 1
      }
    ])

    const html = await renderCommentHtml(data, 'dark')

    const blocks = html.match(/<div class="relative overflow-hidden aspect-square rounded-xl shadow-sm">[\s\S]*?<\/div>/g) ?? []
    expect(blocks).toHaveLength(2)
    expect(blocks[0]).toContain('https://mock.invalid/a.jpg')
    expect(blocks[0]).not.toContain('Live Photo')
    expect(blocks[1]).toContain('https://mock.invalid/c.jpg')
    expect(blocks[1]).toContain('Live Photo')
    expect(html).not.toMatch(/<img\b[^>]*\ssrc=""/)
  })

  it('贴纸不进宫格且不挂实况标', async () => {
    const data = buildCommentData([
      {
        id: 1,
        cid: 'sticker-only',
        aweme_id: 'work-1',
        userimageurl: 'https://mock.invalid/avatar.jpg',
        nickname: '贴纸用户',
        text: createRichTextDocument([createTextNode('只有贴纸')], { platform: 'douyin' }),
        sticker: 'https://mock.invalid/sticker.webp',
        commentImageLivePhotos: [true],
        create_time: 1789700000,
        ip_label: '上海',
        digg_count: 1
      }
    ])

    const html = await renderCommentHtml(data, 'light')

    expect(html).toContain('https://mock.invalid/sticker.webp')
    expect(html).not.toContain('aspect-square')
    expect(html).not.toContain('Live Photo')
  })
})
