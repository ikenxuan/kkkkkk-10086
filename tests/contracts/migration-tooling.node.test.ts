import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const packageJson = JSON.parse(readFileSync(join(repositoryRoot, 'package.json'), 'utf8'))

// tsconfig 是 JSONC：tsc 允许注释，JSON.parse 不允许。这里剥掉整行 `//` 注释再解析
// （本仓库的 tsconfig 只用这一种注释形式，不做块注释/行尾注释处理，避免误伤字符串里的 `//`）。
const readJson = (path: string) => JSON.parse(
  readFileSync(path, 'utf8')
    .split('\n')
    .filter(line => !line.trim().startsWith('//'))
    .join('\n')
)

const scriptSteps = (name: string): string[] => String(packageJson.scripts?.[name] || '')
  .split('&&')
  .map((step: string) => step.trim())
  .filter(Boolean)

/**
 * 摘出一条 lint 脚本真正受检的路径：跳过 `pnpm exec <bin>`、选项，以及 `-c` 后面那个配置文件。
 * @param step 单条 `pnpm exec eslint|oxlint …` 命令
 * @returns 受检路径，按命令行里的顺序
 */
const lintTargets = (step: string): string[] => {
  const tokens = step.split(/\s+/).slice(3)
  const targets: string[] = []
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index] ?? ''
    if (token.startsWith('-')) {
      // 带值的选项连同值一起跳过，否则 eslint 的 `--flag <名>` 会把 flag 名当成受检路径
      if (token === '-c' || token === '--flag') index++
      continue
    }
    targets.push(token)
  }
  return targets
}

test('default checks run the committed test tree', () => {
  // tsc 按路径直调，不走裸命令：宿主 Yunzai 是 pnpm workspace 根，本插件的
  // node_modules/.bin 一旦缺失，裸命令会穿透到宿主根 .bin 拿到别的版本。
  // 这里只断言「查的是 tsconfig.test.json 且 --noEmit」，不锁 tsc 的调用拼写。
  assert.match(packageJson.scripts?.['typecheck:test'] ?? '', /\btsc\b/)
  assert.match(packageJson.scripts?.['typecheck:test'] ?? '', /-p tsconfig\.test\.json --noEmit$/)
  assert.equal(packageJson.scripts?.['test:baseline'], undefined)
  // test:dist 单独存在的理由：vitest.config.ts 把 tests/contracts/ 下的 *.test.mjs 与 *.node.test.ts
  // 排除给 node --test，没有这个脚本，整批契约测试（含本文件）没有任何
  // 东西会运行——standalone 迁移那次就是这样让四个测试文件悄悄烂掉的。
  assert.equal(packageJson.scripts?.['test:dist'], 'node --test tests/contracts/*.test.mjs tests/contracts/*.node.test.ts')
  // test 不带 --passWithNoTests：tests/ 已经进仓库，「一个测试都没找到」
  // 不再是 CI 的正常状态，而是解析或 glob 出了问题，必须让它红。
  assert.doesNotMatch(packageJson.scripts?.test ?? '', /--passWithNoTests/)
  // 这份清单是冻结基线，作用是让 check 链的增删必须显式改测试、不能悄悄漂移。
  // 改这里之前先确认新步骤真该进默认校验：CI 只跑 pnpm check，进了就是每次 PR 都跑。
  // test 和 test:dist 必须排在 build 之后：react-template-dist.node.test.ts 断言的是
  // lib/react-template/ 里的产物，build 之前那些文件还不存在。
  assert.deepStrictEqual(scriptSteps('check'), [
    'pnpm lint',
    'pnpm typecheck',
    'pnpm typecheck:template',
    'pnpm typecheck:render',
    'pnpm typecheck:test',
    'pnpm build',
    'pnpm audit:runtime-deps',
    'pnpm test',
    'pnpm test:dist'
  ])
})

test('project verification runs standard checks without generated output enforcement', () => {
  assert.equal(packageJson.scripts?.['verify:generated'], undefined)
  assert.deepStrictEqual(scriptSteps('verify'), ['pnpm check'])
})

/**
 * 二进制的调用方式按「拿错版本」还是「找不到命令」分级，不是一律路径直调。
 *
 * 宿主 Yunzai 是 pnpm workspace 根，`pnpm exec` 把本地 .bin 和宿主根 .bin 依次接到
 * PATH 头部，本地 .bin 一缺就会落到宿主根那一份上。判据是宿主根 .bin 此刻有没有
 * 同名 shim；名单随宿主的依赖变化，宿主动过 install 就要重核。
 *
 * 裸命令不是「同一条查找链上的简写」：`pnpm run` 压根不往 PATH 上接任何
 * node_modules/.bin（实测 PATH 头部全是开发机自己的目录），eslint 会静默落到全局
 * 安装、oxlint 直接找不到，所以一律禁止。
 *
 * - 有同名副本 -> 静默拿到别的版本，报错指向谁都没碰过的文件。prettier 是这一类，
 *   必须路径直调：node 对入口路径参数只做 path.resolve(cwd, arg)，不做
 *   node_modules 向上查找，宿主根装着同名包也不会命中。
 * - 没有同名副本 -> 回落拿不到宿主那一份，放行 `pnpm exec`。本地 .bin 缺失时会继续
 *   落到开发机自己 PATH 上的全局安装，那不在本测试管辖内。
 *
 * npx 和 pnpm dlx 另算：它们会自己去下载解析，版本完全脱离 lockfile，一律禁止。
 */
test('工具链脚本按风险分级调用本地二进制，不穿透到宿主根', () => {
  // 宿主根 .bin 里有同名副本，穿透后是静默换版本
  const hostShadowedBinaries = [
    'prettier'
  ]
  // 宿主根没有同名副本，穿透后是「命令不存在」
  const locallyResolvedBinaries = [
    'eslint',
    'oxlint',
    'tsc',
    'tsc-alias',
    'vitest',
    'rimraf',
    'concurrently',
    'ktr'
  ]
  const guardedBinaries = [...hostShadowedBinaries, ...locallyResolvedBinaries]

  for (const [scriptName, rawScript] of Object.entries(packageJson.scripts ?? {})) {
    const script = String(rawScript)

    assert.doesNotMatch(
      script,
      /\bnpx\s/,
      `${scriptName}: 不许用 npx，它自己解析版本，脱离 lockfile`
    )
    assert.doesNotMatch(
      script,
      /\bpnpm\s+dlx\s/,
      `${scriptName}: 不许用 pnpm dlx，它自己下载版本，脱离 lockfile`
    )

    // 单独一条：下面那个循环遇到 `pnpm ...` 会整步跳过，指望不上它兜住
    for (const binary of hostShadowedBinaries) {
      assert.doesNotMatch(
        script,
        new RegExp(`\\bpnpm\\s+exec\\s+${binary}\\b`),
        `${scriptName}: "${binary}" 不许走 pnpm exec，宿主根有同名副本，` +
        `本地 .bin 一缺就静默换版本。改成 node node_modules/${binary}/...`
      )
    }

    for (const step of script.split('&&').map(part => part.trim()).filter(Boolean)) {
      // `pnpm <script>` 是脚本引用而不是二进制调用，跳过
      if (/^pnpm\s/.test(step)) continue

      const firstToken = step.split(/\s+/)[0]
      assert.ok(
        !guardedBinaries.includes(firstToken),
        `${scriptName}: "${firstToken}" 是裸命令，连 pnpm exec 那层 lockfile 校验都没有。` +
        '改成 pnpm exec <bin> 或 node node_modules/<pkg>/<entry>'
      )
    }
  }

  // lint 在 check 链的最前面，拿到错版本会让后面所有步骤的失败都指向错误的方向。
  // ox 排在 eslint 前面：导入护栏在它那边几百毫秒就报出来，不用等 eslint 跑完全量
  assert.deepStrictEqual(
    scriptSteps('lint').map(step => step.split(/\s+/).slice(0, 3).join(' ')),
    ['pnpm lint:ox', 'pnpm exec eslint'],
    'lint 必须先跑 oxlint 再跑本地 eslint'
  )
  assert.match(
    packageJson.scripts?.fix ?? '',
    /^pnpm exec eslint\s/,
    'fix 必须和 lint 用同一个 eslint'
  )
  // eslint.config.ts 只许走 Node 原生类型擦除：不带 flag 时 eslint 会静默改用 jiti，而 jiti 只是别的包顺带装进来的
  for (const name of ['lint', 'fix']) {
    assert.match(
      scriptSteps(name).find(step => step.startsWith('pnpm exec eslint ')) ?? '',
      /\s--flag unstable_native_nodejs_ts_config\s/,
      `${name} 的 eslint 必须带 --flag unstable_native_nodejs_ts_config`
    )
  }
  // 两条 lint 的受检路径必须逐字一致：给 eslint 加了目录却忘了 oxlint，那批文件会静默漏掉三条导入护栏
  assert.deepStrictEqual(
    lintTargets(scriptSteps('lint').find(step => step.includes(' eslint ')) ?? ''),
    lintTargets(packageJson.scripts?.['lint:ox'] ?? ''),
    'lint 与 lint:ox 必须检查同一批路径'
  )
  // tsc 的拼写不锁，钉住查的是哪份 tsconfig 就够了
  assert.match(
    packageJson.scripts?.typecheck ?? '',
    /\btsc\b/,
    'typecheck 必须调 tsc'
  )
  assert.match(
    packageJson.scripts?.typecheck ?? '',
    /-p tsconfig\.json --noEmit$/,
    'typecheck 必须查 tsconfig.json 且 --noEmit'
  )

  // 主版本必须钉在 10（升级前那 33 条已在 eslint.config.ts 里解掉，见下面 neostandard 那条）。
  // 补丁位放开无碍，但不许放行 latest / * / 跨大版本范围。
  assert.match(
    packageJson.devDependencies?.eslint ?? '',
    /^[~^]?10\.\d+\.\d+$/,
    'eslint 主版本必须钉在 10，不许 latest / * / 跨大版本范围'
  )

  // neostandard 必须是不带范围符的精确版本：0.14.0-next.1 是唯一 peer 支持 eslint 10 的版本，
  // 而它是预发布 —— 带 ^ 会漂到上游随后推的任意 next 版本上。
  //
  // 升 eslint 10 顺带解掉的两处（都在 eslint.config.ts，别改回去）：
  //   - 0.14 给每条 config 都写了显式 files 且都带 .ts 通配，原先「files 里没有 .ts 就算通用区块」
  //     的 legacyRuleEntries 过滤器因此全部脱靶、legacyRules 静默变空，js 测试文件不再被降级成
  //     warn（表现为多一条 no-new-func error）。改成按 config.name 点名 + 加载期自检。
  //   - @stylistic/indent 追加了一条 ignoredNodes 选择器，放开「带返回类型标注、体是表达式的
  //     箭头函数」的体内缩进。这个构造上 2.11.0 与 5.10.0 结论互斥（前者按参数列表续行算要 4
  //     空格，后者按箭头函数本体算要 2），代码选哪边另一版都整片报错，所以两版都不管它。
  assert.match(
    packageJson.devDependencies?.neostandard ?? '',
    /^\d+\.\d+\.\d+(-[\w.]+)?$/,
    'neostandard 必须钉精确版本（不带 ^ / ~），当前唯一支持 eslint 10 的是预发布版'
  )
})

test('test TypeScript project covers source, tests, and Vitest configuration', () => {
  const configPath = join(repositoryRoot, 'tsconfig.test.json')
  assert.equal(existsSync(configPath), true, 'tsconfig.test.json must exist')

  const config = readJson(configPath)
  assert.equal(config.extends, './tsconfig.json')
  assert.equal(config.compilerOptions?.rootDir, '.')
  assert.equal(config.compilerOptions?.noEmit, true)
  assert.deepStrictEqual(config.include, [
    'src/**/*.ts',
    'tests/**/*.ts',
    'vitest.config.ts',
    // strip-types 构建脚本在根 tsconfig 的 include 之外，这里不纳进来就没有任何 tsc 看着它们
    'scripts/**/*.ts',
    // 仓库根的 karin.template.ts 没有别的 tsconfig 覆盖，编辑器打开它会报假错
    'karin.template.ts',
    // 这份配置承载导入护栏，不能游离于类型检查之外。
    'oxlint.config.ts',
    // eslint 配置靠原生类型擦除加载，类型错误只有这套 tsc 看得到
    'eslint.config.ts'
  ])
  assert.deepStrictEqual(config.exclude, [
    'node_modules',
    'lib'
  ])
})

/**
 * 从配置文件源码里抠出 `const PLATFORMS_WITH_BARREL = [...]` 的成员。
 * @param path 相对仓库根的配置文件路径
 * @returns 名单里的平台目录名，保持源码里的顺序
 */
const readPlatformBarrelList = (path: string): (string | undefined)[] => {
  const declaration = readFileSync(join(repositoryRoot, path), 'utf8')
    .match(/const PLATFORMS_WITH_BARREL = \[([^\]]*)\]/)
  assert.ok(declaration, `${path}: 找不到 PLATFORMS_WITH_BARREL 声明`)
  const names = [...declaration[1].matchAll(/'([^']+)'/g)].map(match => match[1])
  // 解析空了会让两边「空数组对空数组」照样通过，等于门禁整条失效
  assert.ok(names.length > 0, `${path}: PLATFORMS_WITH_BARREL 解析出空名单`)
  return names
}

test('eslint 与 oxlint 各持一份的 PLATFORMS_WITH_BARREL 必须逐条一致', () => {
  // oxlint 侧没有 eslint 那样的加载期自检：漏改只会表现为少拦一个平台的 barrel，不会有任何东西报错
  assert.deepStrictEqual(
    readPlatformBarrelList('oxlint.config.ts'),
    readPlatformBarrelList('eslint.config.ts'),
    'oxlint.config.ts 的 PLATFORMS_WITH_BARREL 与 eslint.config.ts 那份脱节了，改一边就要改另一边'
  )
})

/**
 * git 的 text 自动检测只看内容里有没有 NUL 字节，本仓这两个真文本文件恰好含 NUL（缓存键拿 \0 当分隔符），
 * 于是也被标成 -text。跳过名单必须把它们摘回来：ripgrep 同样会静默跳过它们，本仓「全仓共 N 处」的统计
 * 长期少这两个文件。路径一旦改名或搬走，下面的断言会直接红，不会退化成静默少扫两个文件。
 */
const NUL_BEARING_TEXT_FILES = [
  'src/module/utils/Network/api-cache.ts',
  'tests/unit/douyin-danmaku.test.ts'
]

test('全仓没有写坏的中文（U+FFFD 替换符）', () => {
  // 只列索引会漏掉未暂存的新路径、又会读到已从工作树删除的旧路径；--others 补进未跟踪文件（它单独出现会顶掉默认的 --cached，两个都要写）
  const records = execFileSync('git', ['ls-files', '--eol', '-z', '--cached', '--others', '--exclude-standard'], { cwd: repositoryRoot })
    .toString('utf8')
    .split('\0')
    .filter(Boolean)

  const tracked = []
  const binary = new Set()
  for (const record of records) {
    const [meta, path] = record.split('\t')
    tracked.push(path)
    if (meta.split(/\s+/).some(field => field.endsWith('/-text'))) binary.add(path)
  }

  for (const path of NUL_BEARING_TEXT_FILES) {
    assert.ok(binary.has(path), `${path}: 已不在 git 的 -text 名单里，NUL_BEARING_TEXT_FILES 该更新了`)
  }

  const replacementCharacter = Buffer.from([0xEF, 0xBF, 0xBD])
  const broken = tracked
    .filter(path => !binary.has(path) || NUL_BEARING_TEXT_FILES.includes(path))
    // 索引里的旧路径在工作树已不存在（未暂存的重命名），跳过；内容由新路径那份覆盖
    .filter(path => existsSync(join(repositoryRoot, path)))
    .filter(path => readFileSync(join(repositoryRoot, path)).includes(replacementCharacter))

  assert.deepStrictEqual(
    broken,
    [],
    '这些文件里的中文被写坏了：一个汉字被切在流式分块边界上，两半各自解码成 2 或 3 个 U+FFFD'
  )
})
