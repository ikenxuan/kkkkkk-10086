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
import { getInstallState, type ReleaseChannel, resolveChannel } from '@/module/tooling/release-channel'

import { UPDATE_NOTIFY_CHANNELS } from '@/module/utils/config/app-config'
import { kkkLogger } from '@/module/utils/primitives/logger'
import { isRecord } from '@/module/utils/primitives/record'
import type { UpdateNotifyChannel } from '@/types/config'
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

/** 每个渠道一把提醒锁，值是该渠道已经提醒过主人的版本号 */
type UpdateLocks = Partial<Record<UpdateNotifyChannel, string>>

/** 状态文件的落盘形状。字段全部可选：旧文件缺字段时只降级，不作废整份状态。 */
interface UpdateStateFile {
  /** 最后一次查到的自家跟踪分支 `package.json` 版本号 */
  remoteVersion?: string
  /** 查的那一刻本地是哪个版本，只用于排查 */
  localVersion?: string
  /** 查询时刻（毫秒纪元） */
  checkedAt?: number
  /**
   * 各渠道的提醒锁：该渠道已经就这个版本提醒过主人。
   * 和状态放同一份 JSON 而不是新建 sqlite 表 —— 它就是几个字符串，
   * 而 `db/` 那层是解析分支才动态 import 的重依赖。
   */
  locks?: UpdateLocks
  /** 旧版的单把锁，只读；{@link checkRemoteVersion} 把它迁到当前渠道，Local 时原样写回，留给回到正式渠道时迁移 */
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

/** 额外订阅的渠道上比本地与自家远端都新的版本 */
export interface CrossChannelUpdate {
  channel: UpdateNotifyChannel
  version: string
  /** 锁的语义与自家渠道相同：`locked` 是这个版本已经提醒过 */
  status: 'update' | 'locked'
}

/** {@link checkRemoteVersion} 的结论 */
export interface UpdateCheckResult {
  status: UpdateCheckStatus
  localVersion: string
  /** `unknown` 时为 `null` */
  remoteVersion: string | null
  /** `unknown` 的原因，供调用方打日志 */
  reason?: string
  /** 自家那条线上落在 (local, remote] 的版本数，remote 自己保底算 1；`latest` / `unknown` 时为 0 */
  lagVersionCount: number
  /** 按 {@link UPDATE_NOTIFY_CHANNELS} 的顺序排列 */
  crossChannel: CrossChannelUpdate[]
  /** 有额外订阅、但 tag 查询失败时的原因 */
  crossChannelError?: string
  /** 本轮判出的自家渠道；读不到安装分支时为 `Local` */
  channel: ReleaseChannel
}

/** 发布渠道 → 订阅键：preview 产物盖 `-rc.N`，dev 的预发布号是 `-beta.N`；Local 没有自家渠道，不补假键 */
const OWN_KEY: Record<Exclude<ReleaseChannel, 'Local'>, UpdateNotifyChannel> = { Stable: 'stable', Preview: 'rc', Dev: 'beta' }

/** ls-remote 失败时给调用方的原因，git remote 与仓库地址两种查法共用 */
const LS_REMOTE_FAILED = 'git ls-remote 失败，网络或凭据问题'

/**
 * 算 lag 时每条线认哪几组 tag。
 *
 * dev 线要并上 stable：dev 的 package.json 在 beta 与正式号之间交替，只数 beta 会漏掉中间发过的正式版。
 */
const LAG_LINE: Record<UpdateNotifyChannel, readonly UpdateNotifyChannel[]> = {
  stable: ['stable'],
  rc: ['rc'],
  beta: ['beta', 'stable']
}

/** 只认 workflow 打出来的三种 tag：`vX.Y.Z`、`vX.Y.Z-rc.N`、`vX.Y.Z-beta.N`，canary 和残缺号一律丢弃 */
const RELEASE_TAG = /^refs\/tags\/v(\d+\.\d+\.\d+(?:-(rc|beta)\.\d+)?)$/

/**
 * 把 `git ls-remote --tags --refs` 的输出按渠道分组。
 *
 * @param raw ls-remote 的 stdout，每行 `<sha>\t<ref>`
 * @returns 三组版本号（不带 `v`），组内不排序
 */
const groupTags = (raw: string): Record<UpdateNotifyChannel, string[]> => {
  const groups: Record<UpdateNotifyChannel, string[]> = { stable: [], rc: [], beta: [] }
  for (const line of raw.split('\n')) {
    const match = RELEASE_TAG.exec(line.slice(line.indexOf('\t') + 1).trim())
    if (match?.[1]) groups[match[2] === 'rc' || match[2] === 'beta' ? match[2] : 'stable'].push(match[1])
  }
  return groups
}

/**
 * 语义化版本比较，行为对齐上游 `packages/core/src/module/utils/semver.ts`。
 *
 * 没有复用 `yunzai-version.ts` 的 parseVersion：那边只取三段数字、刻意丢掉预发布号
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

/** 只收三个渠道键上的非空字符串；数组、数字值、未知键（如 `canary`）都丢掉，写回时自然消失 */
const readLocks = (raw: unknown): UpdateLocks => {
  const locks: UpdateLocks = {}
  if (!isRecord(raw)) return locks
  for (const channel of UPDATE_NOTIFY_CHANNELS) {
    const value = raw[channel]
    if (typeof value === 'string' && value) locks[channel] = value
  }
  return locks
}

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
        locks: readLocks(raw.locks),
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
 * @param env 合并到 `process.env` 上的额外环境变量（不是替换，否则 PATH 一丢 git 就找不到）；不传时继承父进程
 * @returns 去掉首尾空白的 stdout；命令失败或超时时为 `null`
 */
const runGit = (args: string[], timeout: number, env?: NodeJS.ProcessEnv): Promise<string | null> =>
  new Promise(resolve => {
    execFile(
      'git',
      args,
      { cwd: PluginPath, encoding: 'utf8', timeout, maxBuffer: 1024 * 1024, ...(env ? { env: { ...process.env, ...env } } : {}) },
      (error, stdout) => { resolve(error ? null : stdout.trim()) }
    )
  })

/**
 * 一组 tag 里最新、且严格比 `floor` 新的那个。
 *
 * @param versions 同一渠道的版本号
 * @param floor 下限版本
 * @returns 找不到时为 `null`
 */
const newestAbove = (versions: readonly string[], floor: string): string | null => {
  const newest = versions.reduce<string | null>((max, version) => (max === null || isSemverGreater(version, max) ? version : max), null)
  return newest && isSemverGreater(newest, floor) ? newest : null
}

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
 * 判这个版本这一轮该不该提醒，该提醒就上锁。
 *
 * @param locks 本轮的锁，原地修改
 * @param channel 渠道
 * @param version 该渠道上查到的新版本
 * @returns 锁住的版本不比它旧时为 `locked`
 */
const settleLock = (locks: UpdateLocks, channel: UpdateNotifyChannel, version: string): 'update' | 'locked' => {
  const lockedVersion = locks[channel]
  if (lockedVersion && !isSemverGreater(version, lockedVersion)) return 'locked'
  locks[channel] = version
  return 'update'
}

/**
 * 本地版（读不到安装分支）的检查：没有自家渠道可比，只看额外订阅的渠道的 tag。
 *
 * 订阅为空时不发任何请求，但照样写状态文件：页脚的 hasUpdate 只拿文件里的 remoteVersion 现算，
 * 不清掉的话，换成本地版之前留下的远端版本会让页脚一直亮「有可用更新」。
 * lag 恒为 0：没有自家那条线，`LAG_LINE` 无从取。
 *
 * @param localVersion 当前 `package.json` 的版本
 * @param subscribed 额外订阅的渠道
 * @param source 安装来源：git 安装查 git remote，压缩包查 `package.json` 的 repository
 * @returns 这一轮的结论，status 恒为 `latest`
 */
const checkLocal = async (localVersion: string, subscribed: readonly UpdateNotifyChannel[], source: 'git' | 'metadata'): Promise<UpdateCheckResult> => {
  let rawTags: string | null = null
  let crossChannelError: string | undefined
  if (subscribed.length > 0) {
    if (source === 'git') {
      const remotes = (await runGit(['remote'], GIT_TIMEOUT_MS))?.split('\n').map(line => line.trim()).filter(Boolean) ?? []
      const remote = remotes.includes('origin') ? 'origin' : remotes[0]
      if (!remote) crossChannelError = '没有可查询的远端'
      else rawTags = await runGit(['ls-remote', '--tags', '--refs', remote], FETCH_TIMEOUT_MS)
    } else {
      const url = Version.repository
      if (!url?.startsWith('https://')) crossChannelError = 'package.json 里没有可用的 https 仓库地址'
      // 地址来自随包文件而不是用户配的 remote：清掉凭据助手并禁止终端提问，私有或失效的仓库只会失败，不会弹窗或挂起
      else rawTags = await runGit(['-c', 'credential.helper=', 'ls-remote', '--tags', '--refs', url], FETCH_TIMEOUT_MS, { GIT_TERMINAL_PROMPT: '0' })
    }
    if (!crossChannelError && rawTags === null) crossChannelError = LS_REMOTE_FAILED
  }
  const tags = rawTags === null ? null : groupTags(rawTags)

  const previous = readStateFile()
  const locks: UpdateLocks = { ...previous?.locks }
  const crossChannel: CrossChannelUpdate[] = []
  for (const channel of UPDATE_NOTIFY_CHANNELS) {
    if (!tags || !subscribed.includes(channel)) continue
    const newest = newestAbove(tags[channel], localVersion)
    if (newest) crossChannel.push({ channel, version: newest, status: settleLock(locks, channel, newest) })
  }

  // remoteVersion 显式不写：清掉正式渠道年代的旧值；旧单锁原样写回，回到正式渠道时还能迁移
  writeStateFile({ remoteVersion: undefined, localVersion, checkedAt: Date.now(), locks, lockedVersion: previous?.lockedVersion ?? null })
  return {
    status: 'latest',
    localVersion,
    remoteVersion: null,
    lagVersionCount: 0,
    crossChannel,
    ...(crossChannelError ? { crossChannelError } : {}),
    channel: 'Local'
  }
}

/**
 * 查远端版本并把结论写进状态文件。定时任务和 `#kkk检查更新` 都走它。
 *
 * 提醒锁语义照上游 `packages/core/src/apps/update.ts`：同一个远端版本只提醒一次，
 * 更新的远端版本会重新提醒，本地版本追上或超过锁定版本就解锁。每个渠道各一把锁。
 *
 * 自家渠道比跟踪分支的 `package.json`，那就是 `#kkk更新` 实际会拉到的东西；
 * 额外订阅的渠道比远端 tag，只有比本地和自家远端都新才算，自家分支能拿到的就不劝人换分支。
 *
 * 读不到安装分支（本地版）时没有自家渠道，转给 {@link checkLocal} 只查额外订阅。
 *
 * @param subscribed 额外订阅的渠道；自家渠道总会检查，列进来也只算一次
 * @returns 这一轮的结论；`unknown` 的 reason 里带着测不出来的原因
 */
export const checkRemoteVersion = async (subscribed: readonly UpdateNotifyChannel[] = []): Promise<UpdateCheckResult> => {
  const localVersion = Version.version
  const unknown = (reason: string, channel: ReleaseChannel): UpdateCheckResult =>
    ({ status: 'unknown', localVersion, remoteVersion: null, reason, lagVersionCount: 0, crossChannel: [], channel })

  // 网络那一跳最长 FETCH_TIMEOUT_MS，定时任务撞上没跑完的一轮时不要再叠一次 fetch
  if (checking) return unknown('上一轮更新检测还没结束', resolveChannel(getInstallState().branch))
  checking = true

  try {
    const install = getInstallState()
    // 压缩包安装时 git 探测回答的是宿主 Yunzai 仓库的状态，跟插件版本无关；判据借 getInstallState 的 source，它为 'metadata' 正是 release-channel 里没导出的 ownsGitRepo() 为 false
    if (install.source !== 'git') {
      return install.branch === null
        ? await checkLocal(localVersion, subscribed, install.source)
        : unknown('不是 git 安装，测不出远端版本', resolveChannel(install.branch))
    }

    const upstream = await runGit(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], GIT_TIMEOUT_MS)
    if (!upstream) {
      // install.branch 是缓存，切分支后到重启前会判错一轮，可以接受
      return install.branch === null
        ? await checkLocal(localVersion, subscribed, install.source)
        : unknown('当前分支没有配 upstream，无从取远端版本', resolveChannel(install.branch))
    }
    const slash = upstream.indexOf('/')
    if (slash <= 0) return unknown(`认不出 upstream 的形状：${upstream}`, resolveChannel(install.branch))
    const remote = upstream.slice(0, slash)
    const branch = upstream.slice(slash + 1)
    // 自家渠道按当轮的 upstream 判，不读 install.branch 的缓存：切过分支没重启时缓存是旧的
    const channel = resolveChannel(branch)
    // 非空分支名永远判不出 Local，只有 `origin/` 这种空分支名会进来；同时把 channel 收窄成 OWN_KEY 的键
    if (channel === 'Local') return unknown(`认不出 upstream 的形状：${upstream}`, channel)
    const own = OWN_KEY[channel]

    // 只 fetch 跟踪的那一条分支且绝不带 --depth：在完整克隆上传 --depth 会把仓库改成浅克隆，连 `#更新日志` 依赖的 git log 一起废掉；fetch 本身不动 HEAD、不动工作区
    if (await runGit(['fetch', '--quiet', remote, branch], FETCH_TIMEOUT_MS) === null) {
      return unknown('git fetch 失败（网络或凭据问题）', channel)
    }

    const raw = await runGit(['show', `${upstream}:package.json`], GIT_TIMEOUT_MS)
    if (!raw) return unknown('读不到远端 package.json', channel)
    const remoteVersion = readRemoteVersion(raw)
    if (!remoteVersion) return unknown('远端 package.json 里没有 version', channel)

    const hasUpdate = isSemverGreater(remoteVersion, localVersion)
    const extras = subscribed.filter(channel => channel !== own)

    // 订阅为空且已是最新的默认用户不多发任何网络请求；ls-remote 只读远端 ref，不动对象库，上面禁浅克隆那条约束不受影响
    const rawTags = extras.length > 0 || hasUpdate
      ? await runGit(['ls-remote', '--tags', '--refs', remote], FETCH_TIMEOUT_MS)
      : null
    const tags = rawTags === null ? null : groupTags(rawTags)

    const previous = readStateFile()
    const locks: UpdateLocks = { ...previous?.locks }
    // 旧锁只可能来自「preview 与 master 同号」的年代，归给当前渠道不会挡住任何真提醒
    if (locks[own] === undefined && previous?.lockedVersion) locks[own] = previous.lockedVersion
    for (const channel of UPDATE_NOTIFY_CHANNELS) {
      const lockedVersion = locks[channel]
      // 本地版本追上或超过锁定版本就解锁（上游的 db.del(UPDATE_LOCK_KEY)）
      if (lockedVersion && !isSemverGreater(lockedVersion, localVersion)) delete locks[channel]
    }

    const status: UpdateCheckStatus = hasUpdate ? settleLock(locks, own, remoteVersion) : 'latest'

    const crossChannel: CrossChannelUpdate[] = []
    for (const channel of UPDATE_NOTIFY_CHANNELS) {
      if (!tags || !extras.includes(channel)) continue
      const newest = newestAbove(tags[channel], localVersion)
      if (newest && isSemverGreater(newest, remoteVersion)) {
        crossChannel.push({ channel, version: newest, status: settleLock(locks, channel, newest) })
      }
    }

    const pool = new Set([remoteVersion, ...(tags ? LAG_LINE[own].flatMap(line => tags[line]) : [])])
    const lagVersionCount = hasUpdate
      ? [...pool].filter(version => isSemverGreater(version, localVersion) && !isSemverGreater(version, remoteVersion)).length
      : 0

    // 先写锁再交给调用方发消息（与上游一致）：渲染或发送失败时，下一轮不会重推同一个版本
    writeStateFile({ remoteVersion, localVersion, checkedAt: Date.now(), locks })
    return {
      status,
      localVersion,
      remoteVersion,
      lagVersionCount,
      crossChannel,
      ...(extras.length > 0 && tags === null ? { crossChannelError: LS_REMOTE_FAILED } : {}),
      channel
    }
  } finally {
    checking = false
  }
}

/**
 * 清掉所有渠道的提醒锁。更新装完之后调它，别让下一个版本的提醒被上一次的锁挡住。
 *
 * 只动锁不动 remoteVersion：页脚的 hasUpdate 是现算的，更新完 `Version.version`
 * 立刻变新，提示自己就熄了。
 */
export const clearUpdateLock = (): void => {
  const previous = readStateFile()
  if (!previous || (!previous.lockedVersion && !Object.keys(previous.locks ?? {}).length)) return
  // 逐个列字段而不是展开 previous：展开会把旧的 lockedVersion 带回文件
  writeStateFile({
    remoteVersion: previous.remoteVersion,
    localVersion: previous.localVersion,
    checkedAt: previous.checkedAt,
    locks: {}
  })
}

/** 仅供测试：清掉状态缓存和「正在检查」标记 */
export const resetUpdateStateCache = (): void => {
  cachedState = undefined
  checking = false
}
