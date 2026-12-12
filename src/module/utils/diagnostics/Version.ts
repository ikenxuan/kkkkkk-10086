import fs from 'node:fs'
import { basename, join } from 'node:path'
import { ClientPath, PluginPath } from '@/dir'
import { isRecord } from '@/module/utils/primitives/record'

interface PackageMetadata {
  name: unknown
  version: string
  /** `repository` 字段的地址，接受字符串或 `{ url }` 两种写法；缺席或形状不对时为 `null` */
  repository: string | null
}

const hostPackageJson = readPackageMetadata(join(ClientPath, 'package.json'))

const pluginPath = PluginPath.replace(/\\/g, '/')
const pluginName = basename(pluginPath)

const getBotName = (): 'Miao-Yunzai' | 'TRSS-Yunzai' =>
  typeof Bot !== 'undefined' && Array.isArray(Bot.uin) ? 'TRSS-Yunzai' : 'Miao-Yunzai'

const BotVersion = hostPackageJson.version

export default {
  get version (): string {
    return readPackageMetadata(join(PluginPath, 'package.json')).version
  },
  /** 每次都重读 `package.json`，与 `version` 同理 */
  get repository (): string | null {
    return readPackageMetadata(join(PluginPath, 'package.json')).repository
  },
  pluginName,
  pluginPath,
  get BotName (): 'Miao-Yunzai' | 'TRSS-Yunzai' {
    return getBotName()
  },
  get hostDisplayName (): string {
    return hostPackageJson.name === 'jiuli' || process.env.JIULI_PID === String(process.pid) ? 'JiuLi' : getBotName()
  },
  BotVersion
}

function readPackageMetadata (file: string): PackageMetadata {
  const value: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (!isRecord(value) || typeof value.version !== 'string') {
    throw new TypeError(`package.json version is invalid: ${file}`)
  }
  const repo = isRecord(value.repository) ? value.repository.url : value.repository
  return { name: value.name, version: value.version, repository: typeof repo === 'string' && repo ? repo : null }
}
