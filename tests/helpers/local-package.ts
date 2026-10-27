import assert from 'node:assert/strict'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import path, { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const repositoryRoot = fileURLToPath(new URL('../..', import.meta.url))

/** 契约只读这几个键；其余字段照原样留着，不在这里逐个声明 */
export interface PackageManifest {
  name?: string
  version: string
  bin?: string | Record<string, string>
  [key: string]: unknown
}

/** 本地 oxlint `--format json` 的输出里契约读到的部分；两份契约共用，免得各抄一份对不上 */
export interface OxlintReport {
  number_of_files: number
  number_of_rules: number
  diagnostics: {
    filename: string
    code: string
    severity: string
    labels?: { span?: { line?: number } }[]
  }[]
}

/**
 * 不按字符串前缀比：Windows 上 import.meta.resolve 给大写盘符，import.meta.url 保留启动命令里的大小写，realpathSync 也不统一它。
 * @param root 目录
 * @param target 待判路径
 * @param pathApi 路径语义，默认本机；自测传 path.win32，Linux CI 上也按 Windows 判
 * @returns target 在 root 之下（root 本身不算）
 */
export const isInside = (root: string, target: string, pathApi: typeof path = path): boolean => {
  const rest = pathApi.relative(root, target)
  return rest !== '' && !rest.startsWith('..') && !pathApi.isAbsolute(rest)
}

/**
 * 解析插件本地安装的包：宿主根 .bin 与全局副本都可能静默顶替，所以入口必须落在本仓 node_modules 里。
 * @param name 包名
 * @returns 入口文件、包目录与它的 package.json
 */
export const localPackage = (name: string): { entry: string, root: string, manifest: PackageManifest } => {
  const entry = realpathSync(fileURLToPath(import.meta.resolve(name)))
  const localModules = realpathSync(join(repositoryRoot, 'node_modules'))
  assert.ok(isInside(localModules, entry), `${name} 必须解析到插件本地 node_modules，实际是 ${entry}`)
  for (let root = dirname(entry); ; root = dirname(root)) {
    const manifestPath = join(root, 'package.json')
    const manifest: PackageManifest | undefined = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, 'utf8')) : undefined
    if (manifest?.name === name) return { entry, root, manifest }
    assert.notEqual(dirname(root), root, `找不到 ${name} 自己的 package.json`)
  }
}
