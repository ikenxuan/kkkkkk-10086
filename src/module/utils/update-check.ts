/**
 * 插件更新检测。
 *
 * 上游 karin-plugin-kkk 靠 `checkPkgUpdate` + karin 的 kv `db` 做这件事，云崽这边两样都没有：
 * 本仓是 git 克隆安装（不是 npm 包），而本仓的 db 是 sqlite 表。所以远端版本靠 `git fetch`
 * 加读远端 `package.json` 拿，状态和提醒锁一起落在 `data/update-check/state.json`。
 *
 * 判据是版本号而不是提交数：`release-channel.ts` 的 countAhead 已经记了浅克隆下提交数不可信
 * （graft 截断会把「落后」报成「领先」），而 `git clone --depth=1` 正是文档里的标准安装方式。
 *
 * 拆成同步读状态与异步查远端两半是硬要求：{@link getUpdateState} 跑在渲染热路径上
 * （`Render.ts` 每出一张图都调它喂页脚），那里不能走网络、也不能碰 db 层。
 */

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

import { DataPath, PluginPath } from '@/dir'
import { getInstallState } from '@/module/tooling/release-channel'

import { kkkLogger } from './logger'
import { isRecord } from './record'
import Version from './Version'

/** 本地 git 查询的超时，和 `release-channel.ts` 的 GIT_TIMEOUT_MS 取同一个量级 */
const GIT_TIMEOUT_MS = 2000

/**
 * `git fetch` 的超时。
 *
 * 2000ms 是给纯本地查询定的，走网络够不上：国内连 GitHub 光 TLS 握手就常常几秒，
 * 按 2s 掐会让检查几乎永远失败、页脚永远不亮。上限由调用方的定时间隔决定 ——
 * 上游那条任务每 3 分钟（180s）一轮，30s 留足余量，两轮不会叠在一起。
 */
const FETCH_TIMEOUT_MS = 30_000

const stateFile = (): string => path.join(DataPath, 'update-check', 'state.json')

/** 状态文件的落盘形状。字段全部可选：旧文件缺字段时只降级，不作废整份状态。 */
interface UpdateStateFile {
  /** 最后一次查到的远端 `package.json` 版本号 */
  remoteVersion?: string
  /** 查的那一刻本地是哪个版本，只用于排查 */
  localVersion?: string
  /** 查询时刻（毫秒纪元） */
  checkedAt?: number
  /**
   * 提醒锁：已经就这个远端版本提醒过主人。
   * 和状态放同一份 JSON 而不是新建 sqlite 表 —— 它就是一个字符串，
   * 而 `db/` 那层是解析分支才动态 import 的重依赖。
   */
  lockedVersion?: string | null
}

/** 页脚要的那三样 */
export interface UpdateState {
  /** 远端版本严格大于当前 `package.json` 的版本 */
  hasUpdate: boolean
  /** 最后一次查到的远端版本；从没查过或状态读不出来时为 `null` */
  remoteVersion: string | null
  /** 最后一次查询时刻（毫秒纪元）；同上，测不出来时为 `null` */
  checkedAt: number | null
}

/**
 * - `update`：有新版本且这一轮该提醒
 * - `locked`：有新版本，但这个版本已经提醒过
 * - `latest`：远端不比本地新
 * - `unknown`：测不出来（压缩包安装、没配 upstream、fetch 失败……）
 */
export type UpdateCheckStatus = 'update' | 'locked' | 'latest' | 'unknown'

/** {@link checkRemoteVersion} 的结论 */
export interface UpdateCheckResult {
  status: UpdateCheckStatus
  localVersion: string
  /** `unknown` 时为 `null` */
  remoteVersion: string | null
  /** `unknown` 的原因，供调用方打日志 */
  reason?: string
}

/**
 * 语义化版本比较，行为对齐上游 `packages/core/src/module/utils/semver.ts`。
 *
 * 没有复用 `yunzaiVersion.ts` 的 parseVersion：那边只取三段数字、刻意丢掉预发布号
 * （`v3.1.3-beta.1` 归一成 `[3,1,3]`），比宿主发行版号是对的，但用在「有没有新版本」上
 * 会把 `2.43.0-beta.1` 和 `2.43.0` 判成相等，预览通道用户于是永远收不到正式版提醒。
 *
 * @param remote 远端版本号
 * @param local 本地版本号
 * @returns 远端严格大于本地时为 `true`；任意一边为空串时为 `false`
 */
export const isSemverGreater = (remote: string, local: string): boolean => {
  if (!remote || !local) return false

  const r = parseSemver(remote)
  const l = parseSemver(local)

  if (r.major !== l.major) return r.major > l.major
  if (r.minor !== l.minor) return r.minor > l.minor
  if (r.patch !== l.patch) return r.patch > l.patch

  // 正式版大于任何预发布版（SemVer §11）—— 这正是上一段说的、被三段数字解析丢掉的信息
  if (!r.prerelease.length || !l.prerelease.length) {
    return !r.prerelease.length && l.prerelease.length > 0
  }

  const shared = Math.min(r.prerelease.length, l.prerelease.length)
  for (let i = 0; i < shared; i++) {
    const diff = compareIdentifier(r.prerelease[i] ?? '', l.prerelease[i] ?? '')
    if (diff !== 0) return diff > 0
  }
  // 前缀相同时标识符多的更大：beta.1.2 > beta.1
  return r.prerelease.length > l.prerelease.length
}

interface ParsedSemver {
  major: number
  minor: number
  patch: number
  prerelease: string[]
}

/** 用 indexOf 切而不是 `split('-', 2)`：后者会把 `1.0.0-beta-x` 的尾巴丢掉 */
const parseSemver = (value: string): ParsedSemver => {
  let text = value.trim().replace(/^[vV]/, '')
  const plus = text.indexOf('+')
  if (plus >= 0) text = text.slice(0, plus)

  const dash = text.indexOf('-')
  const core = dash >= 0 ? text.slice(0, dash) : text
  const pre = dash >= 0 ? text.slice(dash + 1) : ''
  const parts = core.split('.')

  return {
    major: toNumber(parts[0]),
    minor: toNumber(parts[1]),
    patch: toNumber(parts[2]),
    prerelease: pre ? pre.split('.') : []
  }
}

const toNumber = (raw: string | undefined): number => {
  const parsed = Number.parseInt(raw ?? '', 10)
  return Number.isFinite(parsed) ? parsed : 0
}

/**
 * @param a 左侧预发布标识符
 * @param b 右侧预发布标识符
 * @returns 负数表示 a 小于 b，0 表示相等，正数表示 a 大于 b
 */
const compareIdentifier = (a: string, b: string): number => {
  const aNumeric = /^\d+$/.test(a)
  const bNumeric = /^\d+$/.test(b)
  if (aNumeric && bNumeric) return Number(a) - Number(b)
  // 纯数字标识符排在字母数字标识符之前（SemVer §11）
  if (aNumeric !== bNumeric) return aNumeric ? -1 : 1
  if (a === b) return 0
  return a > b ? 1 : -1
}

let cachedState: UpdateStateFile | null | undefined

/** 读状态文件。文件不存在、半截 JSON、权限问题一律归一成「没有状态」，不抛。 */
const readStateFile = (): UpdateStateFile | null => {
  if (cachedState !== undefined) return cachedState

  cachedState = null
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(stateFile(), 'utf8'))
    if (isRecord(raw)) {
      cachedState = {
        remoteVersion: typeof raw.remoteVersion === 'string' ? raw.remoteVersion : undefined,
        localVersion: typeof raw.localVersion === 'string' ? raw.localVersion : undefined,
        checkedAt: typeof raw.checkedAt === 'number' && Number.isFinite(raw.checkedAt) ? raw.checkedAt : undefined,
        lockedVersion: typeof raw.lockedVersion === 'string' ? raw.lockedVersion : null
      }
    }
  } catch {
    // 页脚宁可不亮，不能因为一份坏状态文件把出图整条路径带崩
  }
  return cachedState
}

const writeStateFile = (state: UpdateStateFile): void => {
  // 先更新缓存：落盘失败时这一轮的结论至少在本进程内是对的
  cachedState = state
  const file = stateFile()
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(state), 'utf8')
  } catch (error) {
    kkkLogger.warn('[更新检测] 状态文件写入失败，本轮结论只在内存里生效', error)
  }
}

/**
 * 页脚用的同步状态。只读状态文件，绝不走网络、绝不建目录。
 *
 * `hasUpdate` 是拿 remoteVersion 和当前 `package.json` 现算的，不是读落盘的布尔值：
 * `Version.version` 每次都重读 `package.json`，所以用户更新完提示立刻熄灭，
 * 不用等下一轮检查。上游那边是拿提醒锁算的，只因为它没有别处存远端版本。
 *
 * @returns 页脚三字段；状态缺失或读坏时为「不亮」
 */
export const getUpdateState = (): UpdateState => {
  const state = readStateFile()
  const remoteVersion = state?.remoteVersion ?? null
  if (!remoteVersion) return { hasUpdate: false, remoteVersion: null, checkedAt: null }

  return {
    hasUpdate: isSemverGreater(remoteVersion, Version.version),
    remoteVersion,
    checkedAt: state?.checkedAt ?? null
  }
}

/**
 * 跑一条 git 命令，失败返回 `null`。
 *
 * 返回 `null` 而不是空串和 `release-channel.ts` 的 readGit 同一个理由：调用方必须能区分
 * 「命令失败」和「命令成功但输出为空」——`fetch --quiet` 成功时输出就是空串。
 *
 * 用异步 `execFile` 而不是 readGit 的 `execFileSync`：`git fetch` 走网络，execFileSync
 * 会把整个事件循环按住 FETCH_TIMEOUT_MS 那么久，等于定时任务每轮都可能把 bot 冻半分钟。
 * 本函数不在渲染路径上（渲染只调 {@link getUpdateState}），没有必须同步的理由。
 *
 * @param args git 参数
 * @param timeout 超时毫秒数
 * @returns 去掉首尾空白的 stdout；命令失败或超时时为 `null`
 */
const runGit = (args: string[], timeout: number): Promise<string | null> =>
  new Promise(resolve => {
    execFile(
      'git',
      args,
      { cwd: PluginPath, encoding: 'utf8', timeout, maxBuffer: 1024 * 1024 },
      (error, stdout) => { resolve(error ? null : stdout.trim()) }
    )
  })

const readRemoteVersion = (raw: string): string | null => {
  try {
    const value: unknown = JSON.parse(raw)
    return isRecord(value) && typeof value.version === 'string' && value.version ? value.version : null
  } catch {
    return null
  }
}

let checking = false

/**
 * 查远端版本并把结论写进状态文件。定时任务和 `#kkk检查更新` 都走它。
 *
 * 提醒锁语义照上游 `packages/core/src/apps/update.ts`：同一个远端版本只提醒一次，
 * 更新的远端版本会重新提醒，本地版本追上或超过锁定版本就解锁。
 *
 * @returns 这一轮的结论；`unknown` 的 reason 里带着测不出来的原因
 */
export const checkRemoteVersion = async (): Promise<UpdateCheckResult> => {
  const localVersion = Version.version
  const unknown = (reason: string): UpdateCheckResult =>
    ({ status: 'unknown', localVersion, remoteVersion: null, reason })

  // 网络那一跳最长 FETCH_TIMEOUT_MS，定时任务撞上没跑完的一轮时不要再叠一次 fetch
  if (checking) return unknown('上一轮更新检测还没结束')
  checking = true

  try {
    // 插件目录不是自己的 git 仓库（压缩包安装）时，所有 git 探测都会去回答宿主 Yunzai 仓库的
    // 状态，那跟插件装的是哪个版本毫无关系，只能报测不出来。判据借 getInstallState 的 source
    // ——它为 'metadata' 正是 release-channel 里 ownsGitRepo() 为 false，而那个函数没有导出。
    if (getInstallState().source !== 'git') return unknown('不是 git 安装，测不出远端版本')

    const upstream = await runGit(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], GIT_TIMEOUT_MS)
    if (!upstream) return unknown('当前分支没有配 upstream，无从取远端版本')
    const slash = upstream.indexOf('/')
    if (slash <= 0) return unknown(`认不出 upstream 的形状：${upstream}`)
    const remote = upstream.slice(0, slash)
    const branch = upstream.slice(slash + 1)

    // 只 fetch 跟踪的那一条分支，且绝不带 --depth：在完整克隆上传 --depth 会把仓库改成浅克隆，
    // 连 `#更新日志` 依赖的 git log 一起废掉。fetch 本身不动 HEAD、不动工作区。
    if (await runGit(['fetch', '--quiet', remote, branch], FETCH_TIMEOUT_MS) === null) {
      return unknown('git fetch 失败（网络或凭据问题）')
    }

    const raw = await runGit(['show', `${upstream}:package.json`], GIT_TIMEOUT_MS)
    if (!raw) return unknown('读不到远端 package.json')
    const remoteVersion = readRemoteVersion(raw)
    if (!remoteVersion) return unknown('远端 package.json 里没有 version')

    const hasUpdate = isSemverGreater(remoteVersion, localVersion)
    let locked = readStateFile()?.lockedVersion ?? null
    // 本地版本追上或超过锁定版本就解锁（上游的 db.del(UPDATE_LOCK_KEY)）
    if (locked && !isSemverGreater(locked, localVersion)) locked = null

    let status: UpdateCheckStatus
    if (!hasUpdate) {
      status = 'latest'
    } else if (locked && !isSemverGreater(remoteVersion, locked)) {
      status = 'locked'
    } else {
      status = 'update'
      locked = remoteVersion
    }

    writeStateFile({ remoteVersion, localVersion, checkedAt: Date.now(), lockedVersion: locked })
    return { status, localVersion, remoteVersion }
  } finally {
    checking = false
  }
}

/**
 * 清掉提醒锁。更新装完之后调它，别让下一个版本的提醒被上一次的锁挡住。
 *
 * 只动锁不动 remoteVersion：页脚的 hasUpdate 是现算的，更新完 `Version.version`
 * 立刻变新，提示自己就熄了。
 */
export const clearUpdateLock = (): void => {
  const previous = readStateFile()
  if (!previous?.lockedVersion) return
  writeStateFile({ ...previous, lockedVersion: null })
}

/** 仅供测试：清掉状态缓存和「正在检查」标记 */
export const resetUpdateStateCache = (): void => {
  cachedState = undefined
  checking = false
}
