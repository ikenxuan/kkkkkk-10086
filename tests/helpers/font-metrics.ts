import { closeSync, openSync, readSync } from 'node:fs'
import { inflateSync } from 'node:zlib'

const NEEDED_TABLES = new Set(['head', 'hhea', 'cmap', 'hmtx'])

/**
 * 读字体文件的 upem 与指定码点的推进宽度，只解 head/hhea/cmap/hmtx 四张表。
 *
 * 读 woff 不读 woff2：两者 hmtx、cmap 逐字节相同，woff 只要 zlib，不用解 Brotli。
 * 按偏移只读表目录与这四张表，不碰 glyf：整文件全表 inflate 要几十 MB。
 * @param file 字体文件绝对路径（woff 或 sfnt）
 * @param codePoints 要查的码点
 * @returns upem 与码点到推进宽度（字体单位）的表；cmap 里没有的码点不出现在表里
 * @throws 容器不认识、缺四张表之一，或 cmap 里既没有 (3,1) 格式 4 也没有 (3,10) 格式 12
 */
export function readAdvances (file: string, codePoints: readonly number[]): { upem: number, advances: Map<number, number> } {
  const fd = openSync(file, 'r')
  const tables = new Map<string, Buffer>()
  try {
    const read = (position: number, length: number): Buffer => {
      const buffer = Buffer.alloc(length)
      readSync(fd, buffer, 0, length, position)
      return buffer
    }
    const header = read(0, 44)
    const signature = header.toString('latin1', 0, 4)
    const woff = signature === 'wOFF'
    if (!woff && signature !== 'OTTO' && header.readUInt32BE(0) !== 0x00010000) throw new Error(`不认识的字体容器 ${JSON.stringify(signature)}：${file}`)
    const count = header.readUInt16BE(woff ? 12 : 4)
    const recordSize = woff ? 20 : 16
    const directory = read(woff ? 44 : 12, count * recordSize)
    for (let index = 0; index < count; index++) {
      const record = index * recordSize
      const tag = directory.toString('latin1', record, record + 4)
      if (!NEEDED_TABLES.has(tag)) continue
      const offset = directory.readUInt32BE(record + (woff ? 4 : 8))
      const length = directory.readUInt32BE(record + (woff ? 8 : 12))
      const originalLength = woff ? directory.readUInt32BE(record + 12) : length
      const raw = read(offset, length)
      // woff 规范：压缩后不比原表短的表原样存放，只有变短的才是 zlib 流
      tables.set(tag, woff && length < originalLength ? inflateSync(raw) : raw)
    }
  } finally {
    closeSync(fd)
  }

  const table = (tag: string): Buffer => {
    const buffer = tables.get(tag)
    if (!buffer) throw new Error(`字体缺表 ${tag}：${file}`)
    return buffer
  }
  const head = table('head')
  const hhea = table('hhea')
  const cmap = table('cmap')
  const hmtx = table('hmtx')
  const upem = head.readUInt16BE(18)
  const horizontalMetrics = hhea.readUInt16BE(34)

  let format12: number | undefined
  let format4: number | undefined
  for (let index = 0; index < cmap.readUInt16BE(2); index++) {
    const record = 4 + index * 8
    const platform = cmap.readUInt16BE(record)
    const encoding = cmap.readUInt16BE(record + 2)
    const offset = cmap.readUInt32BE(record + 4)
    const format = cmap.readUInt16BE(offset)
    if (platform === 3 && encoding === 10 && format === 12) format12 ??= offset
    if (platform === 3 && encoding === 1 && format === 4) format4 ??= offset
  }
  if (format12 === undefined && format4 === undefined) throw new Error(`cmap 里没有 (3,1) 格式 4 或 (3,10) 格式 12 子表：${file}`)

  const glyphOf = (codePoint: number): number => {
    if (format12 !== undefined) {
      const groups = cmap.readUInt32BE(format12 + 12)
      for (let index = 0; index < groups; index++) {
        const group = format12 + 16 + index * 12
        const start = cmap.readUInt32BE(group)
        if (codePoint >= start && codePoint <= cmap.readUInt32BE(group + 4)) return cmap.readUInt32BE(group + 8) + codePoint - start
      }
      return 0
    }
    const offset = format4 as number
    const segmentsX2 = cmap.readUInt16BE(offset + 6)
    const ends = offset + 14
    const starts = ends + segmentsX2 + 2
    const deltas = starts + segmentsX2
    const ranges = deltas + segmentsX2
    for (let index = 0; index < segmentsX2 / 2; index++) {
      if (codePoint > cmap.readUInt16BE(ends + index * 2)) continue
      const start = cmap.readUInt16BE(starts + index * 2)
      if (codePoint < start) return 0
      const delta = cmap.readInt16BE(deltas + index * 2)
      const rangeOffset = cmap.readUInt16BE(ranges + index * 2)
      if (rangeOffset === 0) return (codePoint + delta) & 0xffff
      const glyph = cmap.readUInt16BE(ranges + index * 2 + rangeOffset + (codePoint - start) * 2)
      return glyph === 0 ? 0 : (glyph + delta) & 0xffff
    }
    return 0
  }

  const advances = new Map<number, number>()
  for (const codePoint of codePoints) {
    const glyph = glyphOf(codePoint)
    if (glyph === 0) continue
    // numberOfHMetrics 之后的字形共用最后一条推进宽度（OpenType hmtx 规范）
    advances.set(codePoint, hmtx.readUInt16BE(4 * Math.min(glyph, horizontalMetrics - 1)))
  }
  return { upem, advances }
}
