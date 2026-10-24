import { describe, expect, it } from 'vitest'

import { renderVideoPreviewPage } from '../../src/module/server/video-preview'

describe('video preview page styles', () => {
  it('embeds the layout CSS when no external stylesheet is supplied', () => {
    const html = renderVideoPreviewPage({
      filename: 'demo.mp4',
      filePath: 'demo.mp4',
      videoUrl: '/kkk/v1/stream/demo.mp4',
      removeCache: true,
      createdAt: 1_700_000_000_000,
      expireAt: 1_700_000_060_000,
      fontStylesheetUrls: ['/kkk/assets/fonts/webfont-harmony-sans-sc/css/index-full.css'],
      now: () => 1_700_000_000_000
    })

    expect(html).toContain('.preview-page')
    expect(html).toContain('display: flex')
    expect(html).toContain('preview-video')
    // 字体样式表走同源 <link>，而不是把 @font-face 内联进页面
    expect(html).toContain('<link rel="stylesheet" href="/kkk/assets/fonts/webfont-harmony-sans-sc/css/index-full.css" />')
    // 链接只是把 @font-face 带进来，真正让它生效的是正文字体链里那个族名
    expect(html).toContain('"HarmonyOS Sans SC"')
  })
})
