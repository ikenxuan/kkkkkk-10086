import type { RichTextEmojiDefinition } from '@kkk/richtext'

/** filter 保留数组子类，让计数只覆盖本批表情，避免拦截其他模块的排序。 */
export const trackedEmojiTable = () => {
  const counts = { filters: 0, sorts: 0 }
  class EmojiTable extends Array<RichTextEmojiDefinition> {
    override sort (compare?: (a: RichTextEmojiDefinition, b: RichTextEmojiDefinition) => number) {
      counts.sorts++
      return super.sort(compare)
    }
  }
  const table = new EmojiTable(
    { name: '大', url: 'short.png' },
    { name: '大笑', get url () { counts.filters++; return '' } },
    { name: '大笑', url: 'long.png' }
  )
  return { table, counts }
}
