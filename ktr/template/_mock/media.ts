/**
 * 开发面板 mock 用的离线占位图。
 *
 * 面板页不下发 referrer 策略，hdslb.com / douyinpic.com / xhscdn.com 这些图床一律回 403；
 * 抖音那批还是带签名的临时 URL，过了有效期连 403 都不给。真填 CDN 链接，面板上就是一片裂图，
 * 而裂图的占位尺寸和真图完全不是一回事，溢出、截断这些本来要靠眼睛看出来的排版问题全被盖掉。
 *
 * 所以这里就地生成 data URI：不联网、不落盘，也没有 Math.random / Date.now，
 * 同样的入参永远得到同一个字符串，面板刷新时图不会跳。
 */

/**
 * 生成一张带标签的渐变占位图 data URI。
 *
 * 整串 SVG 走 encodeURIComponent 而不是直接拼进 data URI：label 基本都是中文，
 * 未编码的非 ASCII data URI 在部分渲染路径上会直接崩。
 *
 * @param label 画在第一行的文字
 * @param width 图片宽度（px）
 * @param height 图片高度（px）
 * @param hue 渐变起始色相（0-360），终点固定取 hue + 40
 * @returns 以 `data:image/svg+xml,` 开头的 data URI
 */
export const mockImage = (label: string, width: number, height: number, hue: number): string => {
  const fontSize = Math.round(Math.min(width, height) / 8)
  // label 里出现 & 或 < 会让整份 SVG 变成非法 XML，浏览器直接拒绝渲染，不是画错而是不画
  const text = label.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    '<defs>',
    '<linearGradient id="g" x1="0" y1="0" x2="1" y2="1">',
    `<stop offset="0" stop-color="hsl(${hue},60%,55%)"/>`,
    `<stop offset="1" stop-color="hsl(${hue + 40},60%,35%)"/>`,
    '</linearGradient>',
    '</defs>',
    `<rect width="${width}" height="${height}" fill="url(#g)"/>`,
    `<text x="50%" y="50%" fill="#ffffff" font-family="sans-serif" font-size="${fontSize}" text-anchor="middle" dominant-baseline="middle">`,
    `<tspan x="50%" dy="-0.2em">${text}</tspan>`,
    `<tspan x="50%" dy="1.3em">${width}×${height}</tspan>`,
    '</text>',
    '</svg>'
  ].join('')
  return `data:image/svg+xml,${encodeURIComponent(svg)}`
}

/**
 * 16:9 封面占位图。
 *
 * @param label 画在第一行的文字
 * @param hue 渐变起始色相，默认 210
 * @returns 1280×720 的占位图 data URI
 */
export const mockCover = (label: string, hue = 210): string => mockImage(label, 1280, 720, hue)

/**
 * 1:1 头像占位图。
 *
 * @param label 画在第一行的文字
 * @param hue 渐变起始色相，默认 280
 * @returns 200×200 的占位图 data URI
 */
export const mockAvatar = (label: string, hue = 280): string => mockImage(label, 200, 200, hue)

/** 二维码中心头像：`loadQRCodeAvatar` 只收 png / jpeg / webp，`mockAvatar` 的 SVG 会被丢掉，二维码退回不嵌 logo */
export const mockQrAvatar = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAKklEQVR42mPo8b9IU8QwasGoBaMWjFowasGoBaMWjFowasGoBaMWDBULAFhUsFso2TXFAAAAAElFTkSuQmCC'
