import assert from 'node:assert/strict'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import path, { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const repositoryRoot = fileURLToPath(new URL('../..', import.meta.url))

/**
 * 不按字符串前缀比：Windows 上 import.meta.resolve 给大写盘符，import.meta.url 保留启动命令里的大小写，realpathSync 也不统一它。
 * @param {string} root 目录
 * @param {string} target 待判路径
 * @param {typeof path} pathApi 路径语义，默认本机；自测传 path.win32，Linux CI 上也按 Windows 判
 * @returns {boolean} target 在 root 之下（root 本身不算）
 */
export const isInside = (root, target, pathApi = path) => {
  const rest = pathApi.relative(root, target)
  return rest !== '' && !rest.startsWith('..') && !pathApi.isAbsolute(rest)
}

/**
 * 解析插件本地安装的包：宿主根 .bin 与全局副本都可能静默顶替，所以入口必须落在本仓 node_modules 里。
 * @param {string} name 包名
 * @returns {{ entry: string, root: string, manifest: Record<string, any> }} 入口文件、包目录与它的 package.json
 */
export const localPackage = name => {
  const entry = realpathSync(fileURLToPath(import.meta.resolve(name)))
  const localModules = realpathSync(join(repositoryRoot, 'node_modules'))
  assert.ok(isInside(localModules, entry), `${name} 必须解析到插件本地 node_modules，实际是 ${entry}`)
  for (let root = dirname(entry); ; root = dirname(root)) {
    const manifestPath = join(root, 'package.json')
    const manifest = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, 'utf8')) : undefined
    if (manifest?.name === name) return { entry, root, manifest }
    assert.notEqual(dirname(root), root, `找不到 ${name} 自己的 package.json`)
  }
}
