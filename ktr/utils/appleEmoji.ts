import { APPLE_EMOJI_64_FILES } from '../../src/richtext/parse/appleEmojiFiles'

/** KTR 开发面板提供 Apple emoji PNG 的同源路径前缀。 */
export const APPLE_EMOJI_ASSET_PATH = '/__kkk/apple-emoji'

/** Markdown rehype 阶段标记 Apple emoji 节点的类名，最终 DOM 渲染时会移除。 */
export const APPLE_EMOJI_MARKER = 'kkk-apple-emoji'

/** 拼接开发面板使用的 Apple emoji 同源 PNG URL。 */
export const getAppleEmojiAssetUrl = (filename: string): string => `${APPLE_EMOJI_ASSET_PATH}/${filename}.png`

/** 校验文件名是否为合法的 Apple emoji 64px 资源名。 */
export const isAppleEmojiFilename = (filename: string): boolean =>
  /^[0-9a-f]+(?:-[0-9a-f]+)*$/.test(filename) && APPLE_EMOJI_64_FILES.has(filename)
