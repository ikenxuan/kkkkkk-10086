import { readFileSync, readdirSync } from 'node:fs'
import { extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const repositoryRoot = fileURLToPath(new URL('../..', import.meta.url))
const excludedDirectories = new Set(['lib', 'node_modules', 'data', 'temp', 'logs', '.git'])

/** 任一层级的产物、依赖、运行数据与真实用户配置都不读；读 git 历史不经遍历，调用方的文件判据要自己再带上它 */
export const isExcluded = (file: string): boolean => file.split('/').some(part => excludedDirectories.has(part)) || /(^|\/)config\/config(?:\/|$)/.test(file)

const sourceExtensions = new Set(['.ts', '.tsx', '.mts', '.cts'])
/** 按 src 全量扫描的门禁共用一份范围，免得一个门禁补了扩展名、另一个静默漏扫 */
export const isSourceFile = (file: string): boolean => file.startsWith('src/') && !isExcluded(file) && sourceExtensions.has(extname(file))

/**
 * 读工作树里的源码（含未跟踪文件）；命中 {@link isExcluded} 的路径不进入、只记账，符号链接既不跟进也不读。
 * @param directory 起点，仓库相对、`/` 分隔；`''` 表示仓库根
 * @param include 收哪些文件，参数是仓库相对的 posix 路径
 * @param descend 进哪些未被排除的目录，缺省全进
 * @returns 按遍历顺序的「路径 → 正文」，以及被排除规则跳过的路径
 */
export const readWorkingSources = (
  directory: string,
  include: (file: string) => boolean,
  descend: (directory: string) => boolean = () => true
): { sources: Map<string, string>, skipped: string[] } => {
  const sources = new Map<string, string>()
  const skipped: string[] = []
  const visit = (current: string): void => {
    for (const entry of readdirSync(join(repositoryRoot, current), { withFileTypes: true })) {
      const file = current ? `${current}/${entry.name}` : entry.name
      if (isExcluded(file)) {
        skipped.push(file)
        continue
      }
      if (entry.isDirectory() && descend(file)) visit(file)
      else if (entry.isFile() && include(file)) sources.set(file, readFileSync(join(repositoryRoot, file), 'utf8'))
    }
  }
  visit(directory)
  return { sources, skipped }
}
