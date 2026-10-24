import { defineConfig } from 'oxlint'

// eslint 留着守那 9 条 warning 基线；Rust regex 不支持负向前瞻，扩展名规则必须枚举。

// 共享消息与 eslint.config.js 逐字相同，避免两套 linter 给出相反提示。
const ALIAS_MESSAGE = '不要使用跳出当前目录的相对导入（"./../x.js" 这种等价写法也算）。请使用以 src/ 为根的 "@/" 别名，例如 "@/module/utils/index"，不带扩展名。'

const EXTENSION_MESSAGE = '同目录相对导入一律不带扩展名（"./x"），".js" 与 ".ts" 都不许写。扩展名由构建链末端的 tsc-alias resolveFullPaths（tsconfig.json 的 "tsc-alias" 段）在 lib/ 里补成 .js，`pnpm test:dist` 的契约测试守着这条链（resolveFullPaths 开关与 ./record 说明符）。'

const DESCENDANT_IMPORT_MESSAGE = '跨目录导入不要使用 "./子目录/模块"，请使用以 src/ 为根的 "@/" 别名；同目录仍使用不带扩展名的 "./模块"。'

const STRIP_TYPES_MESSAGE = '该文件由 `node --experimental-strip-types` 运行，无法解析 tsconfig "paths"。请使用带 ".ts" 扩展名的显式相对导入。'

const PLATFORM_BARREL_MESSAGE = 'src/module/platform/** 内部不许引任何平台的 barrel（"@/module/platform/<平台>/index"），自引和跨平台都算。请直接引具体模块。自引会在 lib/ 里绕成环，而且那几个 barrel 被大量单测按字面量整体替身掉：真实现从 barrel 进来的那条路在测试里是死的，替身漏导出一个符号就静默变成 undefined。'

const PLATFORM_LAYER_MESSAGE = 'src/module/platform/<平台>/ 下 parse、push、shared 三层单向依赖：parse 不引 push，push 不引 parse，shared 两边都不引。两边都要的东西放 shared，平台根目录（getid、login 这些）不受此限。'

const PLATFORM_CROSS_IMPORT_MESSAGE = '四个平台之间不许互相导入或转出类型和值；跨平台编排请放在 live/common 等平台外模块。'

const PLATFORM_ROOT_IMPORT_MESSAGE = '平台根目录只有 index.ts 可以导入或转出本平台 parse/push/shared 的模块，type 与值同样受限；公共类型请放在根 types.ts。'

/**
 * 与 eslint.config.js 的 PLATFORMS_WITH_BARREL 必须逐条一致，改一边就要改另一边。
 * 那边有加载期自检（名单与磁盘上真有 index.ts 的平台目录逐条比对），这份副本运行时没有，
 * 漏改只会表现为 oxlint 侧少拦一个平台，由 migration-tooling 契约逐条比对两份名单抓出来。
 */
const PLATFORMS_WITH_BARREL = ['bilibili', 'douyin', 'kuaishou', 'xiaohongshu']

// 不用 `[^/]+` 通配：platform 根目录下还有 supported-links.ts 这类单段路径的普通模块。
const PLATFORM_BARREL_PATTERN = `^@/module/platform/(${PLATFORMS_WITH_BARREL.join('|')})(/index)?$`

/**
 * 某一层禁止引的另外几层。只拦别名写法就够：跳出当前目录的相对导入已被 ALIAS_MESSAGE 拦在前面。
 *
 * @param layers 要拦的层名（parse / push / shared）
 * @returns 匹配 "@/module/platform/<任意平台>/<这些层>/..." 的正则源码
 */
const platformLayerPattern = (layers: string[]) => `^@/module/platform/[^/]+/(${layers.join('|')})/`

/**
 * overrides 对同名规则整条替换，平台专属区块必须完整带上通用护栏。
 */
const SRC_IMPORT_PATTERNS = [
  // group 漏掉 ./../x.js 等等价写法，regex 才能识别任意位置的 .. 段。
  { regex: '(^|/)\\.\\.(/|$)', message: ALIAS_MESSAGE },
  // Rust regex 不支持前瞻；扩展名只能枚举，新增种类时必须与 eslint 一起更新并重跑 fixture。
  { regex: '^\\..*/[^/]*\\.(js|jsx|ts|tsx|mts|cts)$', message: EXTENSION_MESSAGE },
  { regex: '^\\./[^/]+/', message: DESCENDANT_IMPORT_MESSAGE }
]

/**
 * 与 eslint.config.js 的 STRIP_TYPES_ENTRYPOINTS 必须逐条一致，改一边就要改另一边。
 * 那边有加载期自检（文件存在 + package.json 里的 --experimental-strip-types 脚本入口都已登记），
 * 这份副本运行时没有，漏改只会表现为 oxlint 侧门禁方向相反，由 oxlint-guards 契约逐条比对两份名单抓出来。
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
 * override 整条替换规则，每个源平台区块必须同时带上通用与平台护栏。
 * @param platform 当前源平台
 * @param layers 当前层禁止导入的层
 * @param isRoot 是否为排除 index.ts 的根模块
 * @returns 原生导入规则及既有相对动态导入护栏
 */
const platformImportRules = (platform: string, layers: string[] = [], isRoot = false): NonNullable<Parameters<typeof defineConfig>[0]['rules']> => ({
  'no-restricted-imports': ['error', {
    patterns: [
      ...SRC_IMPORT_PATTERNS,
      { regex: PLATFORM_BARREL_PATTERN, message: PLATFORM_BARREL_MESSAGE },
      {
        regex: `^@/module/platform/(${PLATFORMS_WITH_BARREL.filter(name => name !== platform).join('|')})(/|$)`,
        message: PLATFORM_CROSS_IMPORT_MESSAGE
      },
      ...(layers.length > 0 ? [{ regex: platformLayerPattern(layers), message: PLATFORM_LAYER_MESSAGE }] : []),
      ...(isRoot ? [{ regex: `^@/module/platform/${platform}/(parse|push|shared)(/|$)`, message: PLATFORM_ROOT_IMPORT_MESSAGE }] : [])
    ]
  }],
  'kkk/no-relative-dynamic-import': 'error'
})

export default defineConfig({
  plugins: ['typescript', 'react'],
  jsPlugins: ['./scripts/oxlint-plugin.ts'],
  categories: {
    correctness: 'warn'
  },
  env: {
    builtin: true
  },
  // ktr/ 与 eslint 侧同样全局忽略：那是上游 karin-plugin-kkk 的模板树镜像，要与上游逐字节可比，
  // 真去 lint 会报出几千条纯风格问题，--fix 一下就等于把镜像改写成本仓风格，此后同步上游全是巨型冲突。
  // 模板树的类型安全由 typecheck:template / typecheck:render 兜着。
  // data/、config/config/ 是运行期产物与用户真实配置（含凭据），同 eslint 一并排除。
  ignorePatterns: ['**/node_modules', '**/dist', 'lib/**', 'data/**', 'config/config/**', 'ktr/**'],
  rules: {
    'no-unused-vars': [
      'error',
      {
        argsIgnorePattern: '^_',
        varsIgnorePattern: '^_',
        ignoreRestSiblings: true,
        args: 'after-used'
      }
    ]
  },
  overrides: [
    {
      files: ['src/**/*.ts', 'src/**/*.tsx'],
      excludeFiles: STRIP_TYPES_ENTRYPOINTS,
      rules: {
        'no-restricted-imports': ['error', { patterns: SRC_IMPORT_PATTERNS }],
        // 原生规则的动态访问行为不替代这条相对 import() 护栏。
        'kkk/no-relative-dynamic-import': 'error'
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
        'kkk/no-relative-dynamic-import': 'error'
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
        'kkk/no-relative-dynamic-import': 'error'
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
        'kkk/no-relative-dynamic-import': 'error'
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
        'kkk/no-relative-dynamic-import': 'error'
      }
    },
    ...PLATFORMS_WITH_BARREL.flatMap(platform => [
      {
        files: [`src/module/platform/${platform}/**/*.ts`, `src/module/platform/${platform}/**/*.tsx`],
        rules: platformImportRules(platform)
      },
      {
        files: [`src/module/platform/${platform}/*.ts`],
        excludeFiles: [`src/module/platform/${platform}/index.ts`],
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
      // 反过来的一组：这些文件由 node --experimental-strip-types 直接跑，解析不了 tsconfig 的 paths，
      // 必须写带 .ts 的相对导入。
      files: STRIP_TYPES_ENTRYPOINTS,
      rules: {
        'no-restricted-imports': ['error', {
          patterns: [
            // group 在这里够用：'@/x' 这种字面量前缀正是 gitignore 风格匹配擅长的形状。
            // 而且 oxlint 的 no-restricted-imports 访问 ImportExpression，动态 import('@/x')
            // 一并被这条拦下 —— eslint 侧为此额外挂了一条 no-restricted-syntax，这里不需要。
            { group: ['@/**', '~/**'], message: STRIP_TYPES_MESSAGE },
            // eslint 侧是 ^\.(?!.*\.m?tsx?$) —— 「相对导入但结尾不是 .ts/.tsx/.mts 就拦」。
            // 同样因为前瞻改成枚举，拆成两条：没有扩展名的、以及带了错扩展名的。
            { regex: '^(\\.\\.?|\\..*/[^/.]*)$', message: STRIP_TYPES_MESSAGE },
            { regex: '^\\..*\\.(js|jsx|mjs|cjs|json|cts|ctsx)$', message: STRIP_TYPES_MESSAGE }
          ]
        }]
      }
    }
  ]
})
