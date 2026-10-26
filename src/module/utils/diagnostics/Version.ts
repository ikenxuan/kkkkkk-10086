import fs from 'node:fs'
import { basename, join } from 'node:path'
import { ClientPath, PluginPath } from '@/dir'
import { isRecord } from '@/module/utils/primitives/record'

interface PackageMetadata {
  version: string
}

const hostPackageJson = readPackageMetadata(join(ClientPath, 'package.json'))

const pluginPath = PluginPath.replace(/\\/g, '/')
const pluginName = basename(pluginPath)

const getBotName = (): 'Miao-Yunzai' | 'TRSS-Yunzai' =>
  typeof Bot !== 'undefined' && Array.isArray(Bot.uin) ? 'TRSS-Yunzai' : 'Miao-Yunzai'

const BotVersion = hostPackageJson.version
const clientPath = ClientPath

export default {
  get version (): string {
    return readPackageMetadata(join(PluginPath, 'package.json')).version
  },
  pluginName,
  pluginPath,
  get BotName (): 'Miao-Yunzai' | 'TRSS-Yunzai' {
    return getBotName()
  },
  BotVersion,
  clientPath
}

function readPackageMetadata (file: string): PackageMetadata {
  const value: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (!isRecord(value) || typeof value.version !== 'string') {
    throw new TypeError(`package.json version is invalid: ${file}`)
  }
  return { version: value.version }
}
