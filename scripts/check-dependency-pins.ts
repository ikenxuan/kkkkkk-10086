import { readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 拦住要发给用户的非 registry 依赖写法。
 *
 * URL / git / tarball 形式的 pin 随 package.json 原样发出去：lockfile 把它记成 `resolution: {tarball: …}`、没有 integrity，
 * pkg.pr.new 的预览包还会过期，过期后用户的全新安装直接失败；`pnpm install --frozen-lockfile` 对它照样 EXIT=0。
 * 默认硬模式，给发布 workflow 用，不看放行名单；`--soft` 只给本地契约用。不读环境变量，没有开关能把硬模式降成软模式。
 */
const TAG = '[dependency-pins]'
const repositoryRoot = resolve(fileURLToPath(new URL('.', import.meta.url)), '..')

/** 用户安装时会解析的字段；devDependencies 在发布 workflow 推送前已被 `pnpm pkg delete` 删掉，不在产物里。 */
const SHIPPED_FIELDS = ['dependencies', 'optionalDependencies', 'peerDependencies']

/**
 * 软模式的临时放行：包名与 pin 逐字相同才放；依赖换掉后条目判为失效，软模式也跟着红，逼着把它删掉。
 * 硬模式不读这份名单。
 */
export const SOFT_ALLOWLIST: AllowlistEntry[] = []

/** remote 是 URL / git / tarball / 托管仓库简写，local 是本地路径 */
type SpecKind = 'registry' | 'remote' | 'local' | 'malformed'

/** 软模式放行条目；字段逐字匹配，缺任何一项都判不合格 */
interface AllowlistEntry {
  name: string
  spec: string
  reason: string
  since: string
}

/** 一处不能发给用户的写法；kind 除了 SpecKind 还有字段 / 名单本身出错的几类 */
interface PinViolation {
  field: string
  // 不合格的放行条目原样回显它的 name，可能不是字符串
  name: unknown
  spec: unknown
  kind: Exclude<SpecKind, 'registry'> | 'invalid-field' | 'invalid-allowlist' | 'stale-allowlist'
  message: string
}

/** 被软模式名单放过的一条依赖 */
interface AllowedPin {
  field: string
  name: string
  spec: unknown
  entry: AllowlistEntry
}

const PACKAGE_NAME = /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/
// semver 版本、范围与 dist-tag 用得到的全部字符；出现 `:` `/` `#` `@` 就不是 registry 写法
const REGISTRY_RANGE = /^[\w.*+<>=~^| -]+$/
// npm 把 `.`、`~/`、`/`、盘符开头都当本地路径，所以 `..` 这种也能落进上面字符集的写法要先在这里截住
const LOCAL_SPEC = /^(?:(?:file|link|workspace|portal):|\.|~\/|\/|\\|[a-z]:)/i

const KIND_MESSAGES: Record<Exclude<SpecKind, 'registry'>, string> = {
  remote: 'URL / git / tarball / 托管仓库简写不经 registry：lockfile 里没有 integrity，预览包还会过期',
  local: '本地路径在用户机器上不存在',
  malformed: '写法认不出来，按非 registry 处理'
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * 判一条依赖写法是不是 registry 版本。只认 semver 版本 / 范围、dist-tag，以及指向它们的 `npm:` 别名。
 * @param spec package.json 里的依赖值
 * @returns remote 是 URL / git / tarball / 托管仓库简写，local 是本地路径
 */
export const classifySpec = (spec: unknown): SpecKind => {
  if (typeof spec !== 'string' || spec === '' || spec !== spec.trim()) return 'malformed'
  if (spec.startsWith('npm:')) {
    const body = spec.slice('npm:'.length)
    // 从第二个字符起找 @，跳过 scope 自带的那个
    const at = body.indexOf('@', 1)
    const name = at === -1 ? body : body.slice(0, at)
    const range = at === -1 ? 'latest' : body.slice(at + 1)
    return PACKAGE_NAME.test(name) && !LOCAL_SPEC.test(range) && REGISTRY_RANGE.test(range) ? 'registry' : 'malformed'
  }
  if (LOCAL_SPEC.test(spec)) return 'local'
  if (REGISTRY_RANGE.test(spec)) return 'registry'
  return /[:/]/.test(spec) ? 'remote' : 'malformed'
}

/**
 * 放行条目必须写全「包名 + 精确远端 pin + 理由 + 日期」，一个包只许一条；registry 与本地路径都不该靠放行过。
 * @param entry 放行条目
 * @param allowlist 整份放行名单，用来查重
 * @returns 不合格的原因，合格时为 undefined
 */
const allowlistProblem = (entry: unknown, allowlist: readonly unknown[]): string | undefined => {
  if (!isPlainObject(entry)) return '放行条目不是对象'
  const blank = ['name', 'spec', 'reason'].find(key => typeof entry[key] !== 'string' || (entry[key] as string).trim() === '')
  if (blank) return `放行条目缺 ${blank}`
  if (typeof entry.since !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(entry.since)) return '放行条目的 since 必须是 YYYY-MM-DD'
  if (classifySpec(entry.spec) !== 'remote') return '只能放行远端 pin：registry 写法本来就过，本地路径与认不出的写法不许放行'
  if (allowlist.filter(other => isPlainObject(other) && other.name === entry.name).length > 1) return '同一个包只能有一条放行'
}

/**
 * 找出 package.json 里不能发给用户的依赖写法。不传放行名单就是硬模式。
 * @param manifest 解析后的 package.json
 * @param allowlist 软模式的放行名单，条目逐字匹配包名与 pin
 * @returns 查过的依赖条数、被放行的条目与违规项
 */
export const findPinViolations = (
  manifest: unknown,
  allowlist: readonly unknown[] = []
): { checked: number, allowed: AllowedPin[], violations: PinViolation[] } => {
  const violations: PinViolation[] = []
  const allowed: AllowedPin[] = []
  let checked = 0
  if (!isPlainObject(manifest)) {
    violations.push({ field: '(root)', name: '', spec: manifest, kind: 'invalid-field', message: 'package.json 顶层不是对象' })
    return { checked, allowed, violations }
  }

  const usable: AllowlistEntry[] = []
  for (const entry of allowlist) {
    const problem = allowlistProblem(entry, allowlist)
    const fields: Record<string, unknown> = isPlainObject(entry) ? entry : {}
    if (problem) violations.push({ field: 'allowlist', name: fields.name ?? '', spec: fields.spec, kind: 'invalid-allowlist', message: problem })
    else usable.push(entry as AllowlistEntry)
  }

  const matched = new Set<AllowlistEntry>()
  for (const field of SHIPPED_FIELDS) {
    const dependencies = manifest[field]
    if (dependencies === undefined) continue
    if (!isPlainObject(dependencies)) {
      violations.push({ field, name: '', spec: dependencies, kind: 'invalid-field', message: `${field} 不是对象` })
      continue
    }
    for (const [name, spec] of Object.entries(dependencies)) {
      checked++
      const kind = classifySpec(spec)
      if (kind === 'registry') continue
      const entry = usable.find(item => item.name === name && item.spec === spec)
      if (!entry) {
        violations.push({ field, name, spec, kind, message: KIND_MESSAGES[kind] })
        continue
      }
      matched.add(entry)
      allowed.push({ field, name, spec, entry })
    }
  }

  for (const entry of usable) {
    if (!matched.has(entry)) {
      violations.push({ field: 'allowlist', name: entry.name, spec: entry.spec, kind: 'stale-allowlist', message: '放行条目已经没有对应的依赖（换成了 registry 版本或换了 pin），删掉这条' })
    }
  }
  return { checked, allowed, violations }
}

/**
 * 命令行入口：`node scripts/check-dependency-pins.ts [--soft] [package.json 路径]`，路径默认是仓库根那份。
 * @param args 命令行实参
 * @returns 退出码：0 通过，1 有违规，2 参数不对或读不了文件
 */
const main = (args: string[]): number => {
  const unknown = args.filter(arg => arg.startsWith('-') && arg !== '--soft')
  const paths = args.filter(arg => !arg.startsWith('-'))
  if (unknown.length > 0 || paths.length > 1) {
    console.error(`${TAG} 参数不对：${args.join(' ')}\n  用法：node scripts/check-dependency-pins.ts [--soft] [package.json 路径]`)
    return 2
  }

  const soft = args.includes('--soft')
  const manifestPath = paths.length > 0 ? resolve(paths[0]) : join(repositoryRoot, 'package.json')
  let manifest: unknown
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch (error) {
    console.error(`${TAG} 读不了 ${manifestPath}：${error instanceof Error ? error.message : String(error)}`)
    return 2
  }

  const mode = soft ? '软模式（只给本地契约用）' : '硬模式'
  const { checked, allowed, violations } = findPinViolations(manifest, soft ? SOFT_ALLOWLIST : [])
  for (const item of allowed) {
    console.warn(`${TAG} 临时放行 ${item.field}.${item.name} = ${item.spec}（${item.entry.since} 起：${item.entry.reason}）`)
  }
  if (violations.length === 0) {
    console.log(`${TAG} ${mode}：${manifestPath} 的 ${SHIPPED_FIELDS.join(' / ')} 共 ${checked} 条，没有要拦的写法`)
    return 0
  }

  console.error(`${TAG} ${mode}：${manifestPath} 里有 ${violations.length} 处不能发给用户的依赖写法：`)
  for (const item of violations) {
    console.error(`  ${item.field}.${item.name || '-'} = ${JSON.stringify(item.spec)}\n    ${item.message}`)
  }
  if (!soft) console.error('  硬模式不认任何放行名单：要发版，先把这些依赖换成 registry 版本。')
  return 1
}

// 被测试 import 时不跑；两边都取真实路径，符号链接和 Windows 盘符大小写不会让守卫静默失配
if (process.argv[1] && realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2))
}
