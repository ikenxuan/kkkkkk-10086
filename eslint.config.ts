import { existsSync, readdirSync, readFileSync } from 'node:fs'

import type { Linter } from 'eslint'
import globalsPackage from 'globals'
import neostandard from 'neostandard'

const ignores = [
  'lib/**',
  'node_modules/**',
  'data/**',
  'config/config/**',
  // ktr/ 是上游 karin-plugin-kkk 的模板树镜像，必须与上游保持逐字节可比：
  // 排查问题时靠 `diff` 直接和上游同名文件对，能一眼看出哪几行是本仓库的适配
  // （例如 ktr/richtext/react/index.tsx 与上游只差一行 import 路径）。
  // 这里不是漏配：`pnpm lint` 的路径参数本来也没带 ktr，写进来是为了把「不 lint」
  // 变成明确决定。真跑一次会报 4411 条，其中 4336 条是 jsx-quotes / indent /
  // space-before-function-paren 这类纯风格问题，`--fix` 一下就等于把整个镜像
  // 改写成本仓库的风格，此后每次同步上游都是巨型冲突。
  // 模板树的类型安全由 typecheck:template / typecheck:render 两条 tsc 程序保证。
  'ktr/**'
]

const globals: Linter.Globals = {
  ...globalsPackage.node,
  Bot: 'readonly',
  redis: 'readonly',
  plugin: 'readonly',
  segment: 'readonly',
  logger: 'readonly'
}

const standardConfig = neostandard({ ts: true, globals, ignores })

// 下面那个降级区块要的是 standard 规则集里「与 TS 无关的通用部分」。这里按 name 精确点名，
// 不靠 files / ignores 的形状去猜。原来的判据是「files 里没有 .ts 就算通用区块」，
// 而 neostandard 0.14 给每条 config 都补上了显式 files 且都带 .ts 通配，
// 于是一条都挑不中 —— legacyRules 静默变空，降级区块等于没配，
// tests/ 里的 js/mjs 立刻从 warning 变 error（实测多出 no-new-func 那条）。
// name 在 0.13.0 和 0.14.0-next.1 里逐字相同，是这两个版本间唯一稳定的抓手。
const LEGACY_RULE_BLOCK_NAMES = [
  'neostandard/base',
  'neostandard/modernization-since-standard-17',
  'neostandard/style',
  'neostandard/style/modernization-since-standard-17'
]

// 刻意不点名 neostandard/ts（降级它就是自废门禁）与两条 jsx 区块（只配 jsx/tsx，降级区块只覆盖 js/mjs/cjs）。

// 0.14.1 实测逐块 108/2/47/2、并集 155；下限只兜大块，两条的小块掏空由 lint-warning-baseline 契约逐块断言。
const LEGACY_RULE_COUNT_FLOOR = 150

/**
 * 校验上面那份区块名单还挑得中东西，脱靶就让 lint 直接崩。
 *
 * 这个过滤器脱靶是静默的，而且朝危险方向失效：legacyRules 变空只表现为
 * tests/ 的 js/mjs 文件从 warning 升成 error（或者反过来，某天多挑中 neostandard/ts
 * 就把 .ts 的门禁整片降级成 warning，`pnpm lint` 照样退出 0）。
 * 两种都不该等到有人读 lint 输出才发现，所以在加载期就断言。
 *
 * 两道检查：
 * 1. 名单里每个 name 都还在 neostandard 的输出里（区块改名 / 拆分会被抓到）；
 * 2. 挑出来的规则总数不低于 LEGACY_RULE_COUNT_FLOOR（大块被掏空会被抓到；只有 2 条规则的小块
 *    掏空后总数仍过下限，由 lint-warning-baseline 契约逐块断言非空来守）。
 */
const assertLegacyBlocksAreCurrent = (config: Linter.Config[], names: string[], rules: Linter.RulesRecord): void => {
  const present = new Set(config.map(entry => entry.name))
  const missing = names.filter(name => !present.has(name))
  if (missing.length > 0) {
    throw new Error(
      'eslint.config.ts: neostandard 里找不到这些区块名（上游改了区块划分？）：\n  ' +
      missing.join('\n  ') + '\n' +
      '当前实际的区块名是：\n  ' +
      config.map(entry => entry.name ?? '(未命名)').join('\n  ') + '\n' +
      '按新名字更新 LEGACY_RULE_BLOCK_NAMES，不要改回按 files 形状过滤。'
    )
  }

  const count = Object.keys(rules).length
  if (count < LEGACY_RULE_COUNT_FLOOR) {
    throw new Error(
      `eslint.config.ts: legacyRules 只挑中 ${count} 条规则，低于下限 ${LEGACY_RULE_COUNT_FLOOR}。\n` +
      '区块名还在但规则被搬走了，降级区块已经形同虚设。逐块核对 neostandard 的输出后再调下限。'
    )
  }
}

const legacyRuleEntries = standardConfig.filter(config => config.name !== undefined && LEGACY_RULE_BLOCK_NAMES.includes(config.name))
const legacyPlugins = Object.assign(
  {},
  ...legacyRuleEntries.map(config => config.plugins ?? {})
)
const legacyRules: Linter.RulesRecord = Object.fromEntries(
  legacyRuleEntries
    .flatMap(config => Object.entries(config.rules ?? {}))
    .map(([name, setting]) => {
      const severity = Array.isArray(setting) ? setting[0] : setting
      if (severity === 0 || severity === 'off') return [name, 'off']
      return [name, ['warn', ...(Array.isArray(setting) ? setting.slice(1) : [])]]
    })
)

assertLegacyBlocksAreCurrent(standardConfig, LEGACY_RULE_BLOCK_NAMES, legacyRules)

// @stylistic/indent 的选项从 neostandard 的输出里原样取出，只追加一条 ignoredNodes 选择器。
// 不手抄一份默认值：flat config 的规则项是整体替换而非合并，手抄就把上游的默认值钉死在这里；
// 而且 2.11.0 与 5.10.0 的 option schema 不同（5.x 多了 StaticBlock / tabLength 等键），
// 照抄任一版都会在另一版上炸 schema 校验。
const stylisticIndentEntry = standardConfig
  .map(config => config.rules?.['@stylistic/indent'])
  .filter(entry => entry !== undefined)
  .at(-1)

if (stylisticIndentEntry === undefined) {
  throw new Error(
    'eslint.config.ts: neostandard 不再配置 @stylistic/indent，下面那条追加 ignoredNodes 的覆盖无从下手。\n' +
    '先确认上游换成了什么规则，再决定这条豁免要不要跟着搬。'
  )
}

// neostandard 的类型只给到 RuleConfig 联合，元组形状要自己认；运行时照旧按下标取，不额外校验
const [indentSeverity, indentSize, indentOptions] = stylisticIndentEntry as [Linter.RuleSeverity, number | 'tab', { ignoredNodes?: string[] }?]

// 追加的选择器放开「带返回类型标注、函数体是表达式（不是 {}）的箭头函数」的体内缩进。
// 这个构造上 @stylistic/indent 两版结论相反且互斥：2.11.0 按参数列表续行算要 4 空格，
// 5.10.0 按箭头函数本体算要 2 空格。代码只能选一边，选哪边另一版都整片报错，
// 所以两版都不管它。:not(BlockStatement) 是必要的限定 —— 少了它会把带返回类型的箭头函数
// 整个 {} 体都放开，等于关掉本仓大半函数体内部的缩进检查；分歧只出在换行写的表达式体上。
const stylisticIndentIgnoringArrowExpressionBody: Linter.RuleEntry = [
  indentSeverity,
  indentSize,
  {
    ...indentOptions,
    ignoredNodes: [
      ...(indentOptions?.ignoredNodes ?? []),
      'ArrowFunctionExpression[returnType] > .body:not(BlockStatement)'
    ]
  }
]

const ALIAS_MESSAGE = '不要使用跳出当前目录的相对导入（"./../x.js" 这种等价写法也算）。请使用以 src/ 为根的 "@/" 别名，例如 "@/module/utils/index"，不带扩展名。'

const EXTENSION_MESSAGE = '同目录相对导入一律不带扩展名（"./x"），".js" 与 ".ts" 都不许写。扩展名由构建链末端的 tsc-alias resolveFullPaths（tsconfig.json 的 "tsc-alias" 段）在 lib/ 里补成 .js，`pnpm test:dist` 的契约测试守着这条链（resolveFullPaths 开关与 ./record 说明符）。'

const DESCENDANT_IMPORT_MESSAGE = '跨目录导入不要使用 "./子目录/模块"，请使用以 src/ 为根的 "@/" 别名；同目录仍使用不带扩展名的 "./模块"。'

const DYNAMIC_IMPORT_MESSAGE = '动态 import() 不要写相对路径，一律用 "@/" 别名（不带扩展名）。tsc-alias 会把动态导入里的别名连相对路径带扩展名一起补好。'

const STRIP_TYPES_MESSAGE = '该文件由 `node --experimental-strip-types` 运行，无法解析 tsconfig "paths"。请使用带 ".ts" 扩展名的显式相对导入。'

/**
 * 这些文件由 `node --experimental-strip-types` 直接执行（package.json 里带这个开关的脚本，
 * 名单由下面的 assertStripTypesListIsCurrent 逐条核对，这里不再抄脚本名）。
 * Node 不解析 tsconfig 的 "paths"，所以它们必须保留带 ".ts" 扩展名的显式相对导入。
 *
 * 名单里既有脚本入口，也有它们导入的模块——被 strip-types 入口拖进来的文件同样跑在
 * 没有 "paths" 的 node 里，所以传染整条导入链。
 */
const STRIP_TYPES_ENTRYPOINTS = [
  'scripts/audit-runtime-deps.ts',
  'scripts/gen-emoji-assets.ts',
  'scripts/template-build.ts',
  'scripts/react-template/registry-cli.ts',
  'scripts/react-template/build-cleaner-cli.ts',
  'scripts/react-template/cli-options.ts',
  'scripts/react-template/build-cleaner.ts',
  'scripts/react-template/registry-generator.ts',
  'scripts/react-template/path-safety.ts'
]

/**
 * 校验上面那份手工名单没有和现实脱节，脱节就让 lint 直接崩。
 *
 * flat config 对「匹配不到任何文件的 files/ignores」一声不吭，所以名单漂移是静默失效，
 * 而且朝危险方向失效：新增的 strip-types 脚本落在名单外，就会被下面的别名规则要求改成
 * "@/"，改完 lint 过、tsc 过，运行时 ERR_MODULE_NOT_FOUND。
 *
 * 两道检查：
 * 1. 名单里的文件都还在（改名/删除会被抓到）；
 * 2. package.json 里每个 `--experimental-strip-types` 脚本的入口都在名单里
 *    （以脚本为唯一事实来源，新增入口漏登记会被抓到）。
 *
 * 检查不到的部分：入口 *传递导入* 的模块仍然靠手工维护，脚本里读不出来。
 */
const assertStripTypesListIsCurrent = (entrypoints: string[]): void => {
  const missing = entrypoints.filter(file => !existsSync(new URL(file, import.meta.url)))
  if (missing.length > 0) {
    throw new Error(
      'eslint.config.ts: STRIP_TYPES_ENTRYPOINTS 里的文件不存在（改名或删除了？）：\n  ' +
      missing.join('\n  ')
    )
  }

  const scripts: Record<string, string> = JSON.parse(readFileSync(new URL('package.json', import.meta.url), 'utf8')).scripts ?? {}
  const declared = new Set(entrypoints)
  const unlisted = Object.entries(scripts)
    .filter(([, command]) => command.includes('--experimental-strip-types'))
    .flatMap(([name, command]) => (command.match(/[\w./-]+\.ts\b/g) ?? []).map(file => `${name} -> ${file}`))
    .filter(entry => !declared.has(entry.split(' -> ')[1]))

  if (unlisted.length > 0) {
    throw new Error(
      'eslint.config.ts: 这些脚本用 --experimental-strip-types 直接跑 .ts，但入口没登记进 STRIP_TYPES_ENTRYPOINTS。\n' +
      '别名规则会误伤它们（lint 过、tsc 过，运行时 ERR_MODULE_NOT_FOUND）：\n  ' +
      unlisted.join('\n  ')
    )
  }
}

assertStripTypesListIsCurrent(STRIP_TYPES_ENTRYPOINTS)

/**
 * flat config 对同名规则整条替换，平台专属区块必须完整带上通用护栏。
 * ALIAS 用 regex 识别任意位置的 .. 段，避免 group 漏掉 ./../x.js 等等价写法。
 */
const SRC_IMPORT_PATTERNS = [
  { regex: '(^|/)\\.\\.(/|$)', message: ALIAS_MESSAGE },
  // 拦「末段带了扩展名」的相对导入（.js 也拦），只放行 .mjs/.cjs/.json；扩展名由 tsc-alias resolveFullPaths 补。
  { regex: '^\\.(?!.*\\.(mjs|cjs|json)$).*/[^/]*\\.[^/]*$', message: EXTENSION_MESSAGE },
  { regex: '^\\./[^/]+/', message: DESCENDANT_IMPORT_MESSAGE }
]

/**
 * no-restricted-imports 的 visitor 只有 Import/ExportNamed/ExportAllDeclaration，
 * 不访问 ImportExpression，动态 import() 得单独拦。同样要抽出来让 platform 区块带上。
 *
 * esquery 的属性正则里塞不进裸 '/'：它会先把 / 还原成真正的斜杠，把正则字面量
 * 提前截断（实测报 "Unterminated group"）。绕法是写成 \x2f——源码里没有真正的
 * 斜杠字符，逃过分词，new RegExp 又会把它解回 '/'（见下面 strip-types 那条）。
 * 这里仍然选择「禁掉一切相对动态导入」而不是只拦含 .. 段的：一律走 "@/"，
 * tsc-alias 会把动态导入里的别名连相对路径带扩展名一起补好
 * （已在 lib/module/platform/douyin/parse/danmaku.js 里核对过）。
 * 点号写成 [.] 是为了绕开 esquery 对反斜杠转义的处理。
 */
const RELATIVE_DYNAMIC_IMPORT_RESTRICTION = {
  selector: 'ImportExpression > Literal[value=/^[.]/]',
  message: DYNAMIC_IMPORT_MESSAGE
}

const PLATFORM_BARREL_MESSAGE = 'src/module/platform/** 内部不许引任何平台的 barrel（"@/module/platform/<平台>/index"），自引和跨平台都算。请直接引具体模块。自引会在 lib/ 里绕成环，而且那几个 barrel 被大量单测按字面量整体替身掉：真实现从 barrel 进来的那条路在测试里是死的，替身漏导出一个符号就静默变成 undefined。'

const PLATFORM_LAYER_MESSAGE = 'src/module/platform/<平台>/ 下 parse、push、shared 三层单向依赖：parse 不引 push，push 不引 parse，shared 两边都不引。两边都要的东西放 shared，平台根目录（getid、login 这些）不受此限。'

const PLATFORM_CROSS_IMPORT_MESSAGE = '四个平台之间不许互相导入或转出类型和值；跨平台编排请放在 live/common 等平台外模块。'

const PLATFORM_ROOT_IMPORT_MESSAGE = '平台根目录只有 index.ts 可以导入或转出本平台 parse/push/shared 的模块，type 与值同样受限；公共类型请放在根 types.ts。'

/**
 * 有 barrel 的平台目录名，barrel、跨平台与根目录护栏都按这份名单枚举。
 *
 * 不写成 `@/module/platform/[^/]+` 那种通配：platform 根目录下还有 supported-links.ts
 * 这类单段路径的普通模块，通配会把它一起拦掉；而「单段路径」本身分不出是目录 barrel
 * 还是根目录文件，只能靠名单。oxlint 侧必须有一份逐字相同的副本（那边运行时没有下面这道自检，
 * 两份名单由 migration-tooling 契约逐条比对）。
 */
const PLATFORMS_WITH_BARREL = ['bilibili', 'douyin', 'kuaishou', 'xiaohongshu']

/**
 * 校验上面那份名单与磁盘上真有 index.ts 的平台目录一致，不一致就让 lint 直接崩。
 *
 * 漏登记是静默失效：新平台加了 barrel 却不在名单里，platform/** 内部引它的 barrel
 * 不会被拦，于是新平台从第一天起就带着这条已经被清掉的写法。
 * 反方向（名单里的平台没了 barrel）会让正则空转，也一并抓出来。
 *
 * @param names 名单里登记的平台目录名
 */
const assertPlatformBarrelListIsCurrent = (names: string[]): void => {
  const platformDir = new URL('src/module/platform/', import.meta.url)
  const actual = readdirSync(platformDir, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && existsSync(new URL(`${entry.name}/index.ts`, platformDir)))
    .map(entry => entry.name)
    .sort()
  const declared = [...names].sort()

  if (actual.join(',') !== declared.join(',')) {
    throw new Error(
      'eslint.config.ts: PLATFORMS_WITH_BARREL 与磁盘脱节了。\n' +
      `名单：${declared.join(', ') || '(空)'}\n` +
      `实际有 index.ts 的平台目录：${actual.join(', ') || '(空)'}\n` +
      '按实际情况更新名单，并同步 oxlint.config.ts 里那份副本。'
    )
  }
}

assertPlatformBarrelListIsCurrent(PLATFORMS_WITH_BARREL)

const PLATFORM_BARREL_PATTERN = `^@/module/platform/(${PLATFORMS_WITH_BARREL.join('|')})(/index)?$`

// esquery 的属性正则里塞不进裸 '/'（会把正则字面量提前截断），所以选择器里的斜杠一律写 \x2f。
const PLATFORM_BARREL_SELECTOR_PATTERN = PLATFORM_BARREL_PATTERN.replaceAll('/', '\\x2f')

/**
 * 某一层禁止引的另外几层，拼成 no-restricted-imports 的 regex。
 *
 * 只拦别名写法就够：跳出当前目录的相对导入（`../push/x`）已经被 ALIAS_MESSAGE 那条拦在前面，
 * 同目录的 `./x` 压根跨不了层。
 *
 * @param layers 要拦的层名（parse / push / shared）
 * @returns 匹配 "@/module/platform/<任意平台>/<这些层>/..." 的正则源码
 */
const platformLayerPattern = (layers: string[]): string => `^@/module/platform/[^/]+/(${layers.join('|')})/`

/**
 * override 整条替换规则，每个源平台区块必须同时带上通用与平台护栏。
 * @param platform 当前源平台
 * @param layers 当前层禁止导入的层
 * @param isRoot 是否为排除 index.ts 的根模块
 * @returns 静态与动态导入的完整规则
 */
const platformImportRules = (platform: string, layers: string[] = [], isRoot = false): Linter.RulesRecord => {
  const platformPatterns = [
    { regex: PLATFORM_BARREL_PATTERN, message: PLATFORM_BARREL_MESSAGE },
    {
      regex: `^@/module/platform/(${PLATFORMS_WITH_BARREL.filter(name => name !== platform).join('|')})(/|$)`,
      message: PLATFORM_CROSS_IMPORT_MESSAGE
    },
    ...(layers.length > 0 ? [{ regex: platformLayerPattern(layers), message: PLATFORM_LAYER_MESSAGE }] : []),
    ...(isRoot ? [{ regex: `^@/module/platform/${platform}/(parse|push|shared)(/|$)`, message: PLATFORM_ROOT_IMPORT_MESSAGE }] : [])
  ]

  return {
    'no-restricted-imports': ['error', { patterns: [...SRC_IMPORT_PATTERNS, ...platformPatterns] }],
    'no-restricted-syntax': ['error',
      RELATIVE_DYNAMIC_IMPORT_RESTRICTION,
      ...platformPatterns.map(({ regex, message }) => ({
        selector: `ImportExpression > Literal[value=/${regex.replaceAll('/', '\\x2f')}/]`,
        message
      }))
    ]
  }
}

// 不接入 eslint-plugin-oxlint：它的 all/style 预设会关掉 no-new-func，那条正是证明降级区块生效的 warning。
const config: Linter.Config[] = [
  ...neostandard({ ts: true, globals, ignores }),
  {
    files: ['**/*.{js,mjs,cjs,ts}'],
    rules: {
      camelcase: 'off',
      eqeqeq: 'off',
      'prefer-const': 'off',
      'comma-dangle': ['warn', 'never'],
      'arrow-body-style': 'off',
      indent: ['warn', 2, { SwitchCase: 1 }],
      '@stylistic/indent': stylisticIndentIgnoringArrowExpressionBody,
      'space-before-function-paren': 'warn',
      semi: ['warn', 'never'],
      'no-trailing-spaces': 'warn',
      'object-curly-spacing': ['warn', 'always']
    }
  },
  {
    // 只覆盖纯 JS：neostandard 的 ts 配置已经给 .ts 上了同一批规则且是 error 级，
    // 而 legacyRules 把每条规则都压成 'warn'。把 .ts 并进来等于自废门禁——
    // 实测 tests/*.ts 生效的 135 条 error 级规则有 127 条降成 warn，`pnpm lint` 照样退出 0。
    // 另外还会把主区块特意关掉的 camelcase 重新打开（测试 fixture 照抄接口字段，
    // 一开就是 64 条噪声），并让基础 no-unused-vars 和 TS 版在同一位置各报一次。
    files: [
      'tests/**/*.{js,mjs,cjs}',
      '*.{js,mjs,cjs}'
    ],
    plugins: legacyPlugins,
    rules: legacyRules
  },
  {
    // 强制 src/ 内部用 "@/" 别名而不是 "../" 相对导入。
    // 必须是 'error'：两套 linter 遇到 warning 都仍退出 0，起不到门禁作用。
    // 注意：若以后引入 eslint-plugin-import-x / perfectionist 或打开 n/no-missing-import，
    // 需要额外给它们配置能解析 "@/" 的 resolver（eslint-import-resolver-typescript）。
    files: ['src/**/*.{ts,tsx}'],
    ignores: STRIP_TYPES_ENTRYPOINTS,
    rules: {
      // 用 regex 而不是 group。group 走的是 gitignore 风格的字面量匹配，'../*' / '../**'
      // 只认「以 ../ 开头」的字符串，于是 './../x.js'、'..'、'../' 全都从旁边溜过去——
      // 而 './../x.js' 归一化之后和 '../x.js' 完全等价，是一条能正常工作的绕过写法。
      'no-restricted-imports': ['error', { patterns: SRC_IMPORT_PATTERNS }],
      'no-restricted-syntax': ['error', RELATIVE_DYNAMIC_IMPORT_RESTRICTION]
    }
  },
  // 通用 platform 与三层规则继续覆盖名单外目录；后面的四平台区块必须带齐这些规则。
  {
    files: ['src/module/platform/**/*.ts'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [
          ...SRC_IMPORT_PATTERNS,
          { regex: PLATFORM_BARREL_PATTERN, message: PLATFORM_BARREL_MESSAGE }
        ]
      }],
      'no-restricted-syntax': ['error',
        RELATIVE_DYNAMIC_IMPORT_RESTRICTION,
        // 动态导入是绕开 barrel 禁令最顺手的写法（「反正 import() 不成环」），所以同款规则要配一条。
        {
          selector: `ImportExpression > Literal[value=/${PLATFORM_BARREL_SELECTOR_PATTERN}/]`,
          message: PLATFORM_BARREL_MESSAGE
        }
      ]
    }
  },
  {
    files: ['src/module/platform/*/parse/**/*.ts'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [
          ...SRC_IMPORT_PATTERNS,
          { regex: PLATFORM_BARREL_PATTERN, message: PLATFORM_BARREL_MESSAGE },
          { regex: platformLayerPattern(['push']), message: PLATFORM_LAYER_MESSAGE }
        ]
      }],
      'no-restricted-syntax': ['error',
        RELATIVE_DYNAMIC_IMPORT_RESTRICTION,
        {
          selector: `ImportExpression > Literal[value=/${PLATFORM_BARREL_SELECTOR_PATTERN}/]`,
          message: PLATFORM_BARREL_MESSAGE
        },
        {
          selector: `ImportExpression > Literal[value=/${platformLayerPattern(['push']).replaceAll('/', '\\x2f')}/]`,
          message: PLATFORM_LAYER_MESSAGE
        }
      ]
    }
  },
  {
    files: ['src/module/platform/*/push/**/*.ts'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [
          ...SRC_IMPORT_PATTERNS,
          { regex: PLATFORM_BARREL_PATTERN, message: PLATFORM_BARREL_MESSAGE },
          { regex: platformLayerPattern(['parse']), message: PLATFORM_LAYER_MESSAGE }
        ]
      }],
      'no-restricted-syntax': ['error',
        RELATIVE_DYNAMIC_IMPORT_RESTRICTION,
        {
          selector: `ImportExpression > Literal[value=/${PLATFORM_BARREL_SELECTOR_PATTERN}/]`,
          message: PLATFORM_BARREL_MESSAGE
        },
        {
          selector: `ImportExpression > Literal[value=/${platformLayerPattern(['parse']).replaceAll('/', '\\x2f')}/]`,
          message: PLATFORM_LAYER_MESSAGE
        }
      ]
    }
  },
  {
    files: ['src/module/platform/*/shared/**/*.ts'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [
          ...SRC_IMPORT_PATTERNS,
          { regex: PLATFORM_BARREL_PATTERN, message: PLATFORM_BARREL_MESSAGE },
          { regex: platformLayerPattern(['parse', 'push']), message: PLATFORM_LAYER_MESSAGE }
        ]
      }],
      'no-restricted-syntax': ['error',
        RELATIVE_DYNAMIC_IMPORT_RESTRICTION,
        {
          selector: `ImportExpression > Literal[value=/${PLATFORM_BARREL_SELECTOR_PATTERN}/]`,
          message: PLATFORM_BARREL_MESSAGE
        },
        {
          selector: `ImportExpression > Literal[value=/${platformLayerPattern(['parse', 'push']).replaceAll('/', '\\x2f')}/]`,
          message: PLATFORM_LAYER_MESSAGE
        }
      ]
    }
  },
  ...PLATFORMS_WITH_BARREL.flatMap(platform => [
    {
      files: [`src/module/platform/${platform}/**/*.{ts,tsx}`],
      rules: platformImportRules(platform)
    },
    {
      files: [`src/module/platform/${platform}/*.ts`],
      ignores: [`src/module/platform/${platform}/index.ts`],
      rules: platformImportRules(platform, [], true)
    },
    {
      files: [`src/module/platform/${platform}/parse/**/*.ts`],
      rules: platformImportRules(platform, ['push'])
    },
    {
      files: [`src/module/platform/${platform}/push/**/*.ts`],
      rules: platformImportRules(platform, ['parse'])
    },
    {
      files: [`src/module/platform/${platform}/shared/**/*.ts`],
      rules: platformImportRules(platform, ['parse', 'push'])
    }
  ]),
  {
    files: STRIP_TYPES_ENTRYPOINTS,
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [
          { group: ['@/**', '~/**'], message: STRIP_TYPES_MESSAGE },
          // 上面那条只禁掉别名，并不保证换回来的相对导入带对扩展名。
          // './x' 和 './x.js' 在 moduleResolution: "Bundler" 下都能过 tsc（后者甚至会
          // 解析到磁盘上的 x.ts），但 node 直接跑这些文件时两种都是 ERR_MODULE_NOT_FOUND。
          // 所以把提示里承诺的 ".ts" 真正管起来，别让消息描述一条并不存在的规则。
          { regex: '^\\.(?!.*\\.m?tsx?$)', message: STRIP_TYPES_MESSAGE }
        ]
      }],
      // 上面那条 no-restricted-imports 不访问 ImportExpression，所以动态 import('@/x')
      // 会从两条规则之间穿过去：主区块的 no-restricted-syntax 被 files/ignores 排除在
      // 这些文件之外，这里又没有同名规则接手（flat config 是整条替换而不是合并）。
      // 结果就是这份名单存在的意义所在的那个故障——lint 过、tsc 过、node 跑时
      // ERR_MODULE_NOT_FOUND——在动态导入这条路径上完全没人看着。
      // \x2f 是「以 @/ 开头」的唯一写法：裸 '/' 会截断 esquery 的正则字面量，
      // 而只匹配 '^@' 会把 @ikenxuan/amagi 这类正常 scoped 包一起误伤。
      'no-restricted-syntax': ['error', {
        selector: 'ImportExpression > Literal[value=/^@\\x2f/]',
        message: STRIP_TYPES_MESSAGE
      }]
    }
  }
]

export default config
