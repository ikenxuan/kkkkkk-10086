/**
 * 远端标题 -> 本地文件名的统一清洗。名字来自远端作品标题（抖音 preview_title、
 * B站 share_copy / desc、快手 caption、小红书 title），落盘后作为路径交给 ffmpeg。
 *
 * 合并了原来 8 处各写一遍的 `[\\/:*?"<>|\r\n\s]`，那版只挡文件系统非法字符，
 * 放过反引号、`$`、`;`、`&`。这里两类一起挡：文件系统非法字符与控制字符，
 * 加上 shell / cmd 元字符。
 *
 * 元字符不是为了防注入 —— 那已由 `ffmpeg.ts` 的 `execFile` + 参数数组根治，
 * 参数不经过 shell（`tests/unit/ffmpeg-argv.test.ts` 拿真 payload 钉着）。
 * 留着它们是因为文件名会出现在日志、消息文本和群文件名里，且将来若有人
 * 新写一处 shell 调用，这里已经是干净的。
 *
 * 分工：这层管「能否安全落盘、能否安全显示」，`execFile` 管「能否被执行」。
 * 别把任一层当成另一层的替代。
 */

const UNSAFE_FILENAME_CHARS = /[\\/:*?"<>|`$;&()'!^%\r\n\t\v\f\0]/g

/**
 * @param value 原始标题（远端不可信输入）
 * @param maxLength 主干最大长度
 * @param fallback 清洗后为空时的兜底名
 */
export const sanitizeFilenameSegment = (
  value: string | undefined | null,
  maxLength = 50,
  fallback = 'file'
): string => {
  const cleaned = String(value ?? '')
    .replace(UNSAFE_FILENAME_CHARS, ' ')
    // 折叠连续空白：清洗会把一串元字符变成一串空格，留着既难看也没用
    .replace(/\s+/g, ' ')
    .trim()
    .substring(0, maxLength)
    .trim()
  return cleaned || fallback
}

/**
 * 长度限制只作用于主干，扩展名总是完整保留 —— 截断到一半的扩展名会让
 * 后续按后缀判类型的逻辑（ffmpeg 的容器推断、图片扩展名判断）失效。
 */
export const sanitizeFilename = (
  filename: string | undefined | null,
  maxLength = 50,
  fallback = 'file'
): string => {
  const raw = String(filename ?? '')
  const lastDotIndex = raw.lastIndexOf('.')
  const hasExtension = lastDotIndex > 0 && lastDotIndex < raw.length - 1

  if (!hasExtension) return sanitizeFilenameSegment(raw, maxLength, fallback)

  const stem = sanitizeFilenameSegment(raw.substring(0, lastDotIndex), maxLength, fallback)
  // 扩展名同样要清洗：`.mp4;rm -rf /` 这种也是远端能给出的形状
  const extension = sanitizeFilenameSegment(raw.substring(lastDotIndex + 1), 16, 'bin')
  return `${stem}.${extension}`
}
