import { generateSync } from '@ikenxuan/qrcode'

/**
 * 把文本生成成 base64 二维码图片。
 *
 * @param text - 要编码进二维码的文本
 * @param useDarkTheme - 是否用深色主题配色
 * @param image - 可选的中心 logo 二进制图像
 * @returns base64 编码的二维码图片
 */
export const generateQRCode = (text: string, useDarkTheme: boolean = false, image?: Uint8Array) => {
  const hasImage = Boolean(image?.byteLength)
  const base64 = generateSync(
    {
      data: text,
      size: 1000,
      dotsOptions: {
        dotType: 'extra-rounded',
        color: useDarkTheme ? 'rgba(255, 255, 255, 0.9)' : 'rgba(0, 0, 0, 0.8)'
      },
      cornersSquareOptions: {
        cornerType: 'dot',
        color: useDarkTheme ? 'rgba(255, 255, 255, 0.9)' : 'rgba(0, 0, 0, 0.8)'
      },
      cornersDotOptions: {
        cornerType: 'dot',
        color: useDarkTheme ? 'rgba(255, 255, 255, 0.9)' : 'rgba(0, 0, 0, 0.8)'
      },
      backgroundOptions: {
        transparent: true
      },
      image: hasImage ? image : undefined,
      imageOptions: hasImage
        ? {
            imageSize: 0.2,
            margin: 24,
            round: 0.2,
            hideBackgroundDots: true
          }
        : undefined
    },
    'webp',
    'base64'
  )

  return `data:image/webp;base64,${base64}`
}
