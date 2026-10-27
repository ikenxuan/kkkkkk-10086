import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { PluginPath } from '@/dir'

export interface BuildMetadata {
  version: string
  buildTime: string
  buildTimestamp: number
  name: string
  description: string
  homepage: string
  commitHash: string
  shortCommitHash: string
  /**
   * 构建时所在分支，供无 .git 的压缩包安装判断发布通道。
   *
   * 可选：旧版本构建出的 build-metadata.json 没有这个字段，校验函数不强求它，
   * 否则老文件会整体失效，连 buildTime / commitHash 一起丢掉。
   */
  branch?: string
}

let cachedMetadata: BuildMetadata | null | undefined

const metadataPath = resolve(PluginPath, 'lib', 'build-metadata.json')

export const getBuildMetadata = (): BuildMetadata | null => {
  if (cachedMetadata !== undefined) return cachedMetadata

  try {
    if (fs.existsSync(metadataPath)) {
      const value: unknown = JSON.parse(fs.readFileSync(metadataPath, 'utf8'))
      if (isBuildMetadata(value)) {
        cachedMetadata = value
        return value
      }
    }
  } catch {
    // 元数据文件缺失或只写了一半，不能拖垮错误处理链。
  }

  cachedMetadata = null
  return null
}

export const formatBuildTime = (isoString: string): string => {
  const date = new Date(isoString)
  if (!Number.isFinite(date.getTime())) return isoString
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}年${pad(date.getMonth() + 1)}月${pad(date.getDate())}日 ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** 生成 lib/build-metadata.json，必须在 TypeScript 产物落地之后调用。 */
export const generateBuildMetadata = (): BuildMetadata => {
  const packagePath = resolve(PluginPath, 'package.json')
  const packageJson = JSON.parse(fs.readFileSync(packagePath, 'utf8')) as Record<string, unknown>
  const buildTime = new Date().toISOString()
  const commitHash = readGitValue(['rev-parse', 'HEAD'])
  const shortCommitHash = readGitValue(['rev-parse', '--short', 'HEAD'])
  const metadata: BuildMetadata = {
    // preview 的 -rc.N 只盖在推送产物的 package.json 上，源码树里没有，只能由 CI 经 env 传进来
    version: text(process.env.KKK_PUBLISH_VERSION).trim() || text(packageJson.version) || '0.0.0',
    buildTime,
    buildTimestamp: Date.now(),
    name: text(packageJson.name) || 'kkkkkk-10086',
    description: text(packageJson.description),
    homepage: text(packageJson.homepage) || 'https://github.com/ikenxuan/kkkkkk-10086',
    commitHash,
    shortCommitHash,
    branch: readBuildBranch()
  }

  fs.mkdirSync(resolve(PluginPath, 'lib'), { recursive: true })
  fs.writeFileSync(metadataPath, `${JSON.stringify(metadata, null, 2)}\n`, 'utf8')
  cachedMetadata = metadata
  return metadata
}

function readGitValue (args: string[]): string {
  try {
    return execFileSync('git', args, { cwd: PluginPath, encoding: 'utf8' }).trim()
  } catch {
    return 'unknown'
  }
}

/**
 * 构建时所在分支。
 *
 * 优先级从高到低：
 *
 * 1. `KKK_PUBLISH_BRANCH`：产物要被推到哪条分支。发布工作流一律从 dev 构建，再把产物
 *    推到 master / preview，所以「从哪构建」和「装的是哪条线」根本不是一回事。只看
 *    GITHUB_REF_NAME 的话，master 上的产物会被烘成 dev，压缩包安装（没有 .git、
 *    只能靠这份元数据判断）的用户在稳定版上看到的通道全是 Dev。
 * 2. `GITHUB_REF_NAME`：非发布场景下的 CI 构建。actions/checkout 默认留下分离 HEAD，
 *    `--abbrev-ref HEAD` 只会返回字面量 `HEAD`，所以不能靠 git 问。
 * 3. 本地 git 分支。
 */
function readBuildBranch (): string {
  const publishBranch = text(process.env.KKK_PUBLISH_BRANCH).trim()
  if (publishBranch) return publishBranch
  const ciBranch = text(process.env.GITHUB_REF_NAME).trim()
  if (ciBranch) return ciBranch
  const local = readGitValue(['rev-parse', '--abbrev-ref', 'HEAD'])
  return local && local !== 'HEAD' ? local : 'unknown'
}

function text (value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function isBuildMetadata (value: unknown): value is BuildMetadata {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return typeof record.version === 'string' &&
    typeof record.buildTime === 'string' &&
    typeof record.buildTimestamp === 'number' &&
    typeof record.name === 'string' &&
    typeof record.commitHash === 'string' &&
    typeof record.shortCommitHash === 'string'
}

const entryPath = process.argv[1] ? resolve(process.argv[1]) : ''
if (entryPath && entryPath === fileURLToPath(import.meta.url)) {
  const metadata = generateBuildMetadata()
  console.log(`[build-metadata] ${metadata.shortCommitHash} ${metadata.buildTime}`)
}
