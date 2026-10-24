/**
 * 生成 richtext 的 Apple emoji 图源文件清单。
 *
 * 清单来自 `emoji-datasource-apple` 包内 `img/apple/64/` 的实际文件名，分词器用它判断
 * 某个 emoji 序列是否有图可查 —— 命不中就回退纯文本，宁可不上图也不出死图。
 *
 * 只记文件名、不拷文件：PNG 随 `node_modules` 装，渲染时由
 * `src/module/utils/render/emoji-assets.ts` 从包内直读。整套 103 MB，进插件产物不现实。
 *
 * 换数据集版本（`pnpm add --ignore-workspace emoji-datasource-apple@<版本>`）后重跑 `pnpm gen:emoji`。
 */
import { readdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join, relative, resolve } from 'node:path'

const require = createRequire(import.meta.url)
const repoRoot = resolve(import.meta.dirname, '..')

const packageRoot = dirname(require.resolve('emoji-datasource-apple/package.json'))
const sourceDirectory = join(packageRoot, 'img', 'apple', '64')
// 文件名里不能再带点：eslint 的同目录禁扩展名规则会把 `./x.generated` 的 `.generated` 当扩展名拦掉
const generatedFile = join(repoRoot, 'src', 'richtext', 'parse', 'appleEmojiFiles.ts')

const stems = readdirSync(sourceDirectory)
  .filter(file => file.endsWith('.png'))
  .map(file => basename(file, '.png'))
  .sort()

if (stems.length === 0) {
  throw new Error(`[gen:emoji] ${sourceDirectory} 下一个 png 都没有，数据集布局可能变了`)
}

const header = `/**
 * Apple emoji 64px 图源文件清单（生成文件，勿手改）。
 *
 * 由 \`scripts/gen-emoji-assets.ts\` 从 emoji-datasource-apple 的 \`img/apple/64/\` 目录清单生成，
 * 与包内实际文件一一对应（图源随 node_modules 安装，不进插件产物）；分词器用它在渲染前
 * 判断某个 emoji 序列是否有图可查，未命中的序列回退为纯文本，避免出现死图。
 */
export const APPLE_EMOJI_64_FILES: ReadonlySet<string> = new Set([
`

const body = stems.map(stem => `  '${stem}'`).join(',\n')
writeFileSync(generatedFile, `${header}${body}\n])\n`, 'utf8')

console.log(`[gen:emoji] ${stems.length} 个文件名已写入 ${relative(repoRoot, generatedFile)}`)
