import { defineConfig } from 'oxlint'

// oxlint 共存过渡期的配置：eslint 没有被替掉（它留着守那 9 条 warning 基线），
// 这里只把本仓那三条导入护栏翻译过来，让 oxlint 也能挡住同样的写法。
//
// 两处必须降级，都是「静默失效」型，改完只能靠 fixture 自检证明还活着：
// 1. oxlint 走 Rust regex，不支持负向前瞻。写了 (?!...) 的 pattern 整条被静默忽略
//    —— 不报错、不生效、EXIT 照样 0。所以下面凡是 eslint 侧用前瞻表达「除了这几个都拦」
//    的地方，都反过来写成「只拦这几个」的枚举。
// 2. oxlint 没有 no-restricted-syntax，「相对动态 import() 一律禁」只能靠 alpha 阶段的
//    jsPlugins（./scripts/oxlint-plugin.ts）。

// 三条消息与 eslint.config.js 逐字相同：同一段代码在两个 linter 下必须给出同一句提示。
const ALIAS_MESSAGE = '不要使用跳出当前目录的相对导入（"./../x.js" 这种等价写法也算）。请使用以 src/ 为根的 "@/" 别名，例如 "@/module/utils/index"，不带扩展名。'

const EXTENSION_MESSAGE = '同目录相对导入一律不带扩展名（"./x"），".js" 与 ".ts" 都不许写。扩展名由构建链末端的 tsc-alias resolveFullPaths（tsconfig.json 的 "tsc-alias" 段）在 lib/ 里补成 .js，`pnpm test:dist` 的契约测试守着这条链（resolveFullPaths 开关与 ./record 说明符）。'

const STRIP_TYPES_MESSAGE = '该文件由 `node --experimental-strip-types` 运行，无法解析 tsconfig "paths"。请使用带 ".ts" 扩展名的显式相对导入。'

const PLATFORM_BARREL_MESSAGE = 'src/module/platform/** 内部不许引任何平台的 barrel（"@/module/platform/<平台>/index"），自引和跨平台都算。请直接引具体模块。自引会在 lib/ 里绕成环，而且那几个 barrel 被大量单测按字面量整体替身掉：真实现从 barrel 进来的那条路在测试里是死的，替身漏导出一个符号就静默变成 undefined。'

const PLATFORM_LAYER_MESSAGE = 'src/module/platform/<平台>/ 下 parse、push、shared 三层单向依赖：parse 不引 push，push 不引 parse，shared 两边都不引。两边都要的东西放 shared，平台根目录（getid、login 这些）不受此限。'

/**
 * 与 eslint.config.js 的 PLATFORMS_WITH_BARREL 必须逐条一致，改一边就要改另一边。
 * 那边有加载期自检（名单与磁盘上真有 index.ts 的平台目录逐条比对），这份副本没有
 * —— oxlint 的配置求值环境不保证能读文件，漏改只会表现为 oxlint 侧少拦一个平台。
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
 * src/ 下通用的两条导入护栏。oxlint 的 overrides 对同名规则是整条替换而不是合并，
 * 所以平台那几个 override 必须把这两条原样带上，否则在平台目录里它们整片消失。
 */
const SRC_IMPORT_PATTERNS = [
  // 与 eslint 侧逐字相同：用 regex 不用 group，group 是 gitignore 风格字面量匹配，
  // './../x.js'、'..'、'../' 会从旁边溜过去。
  { regex: '(^|/)\\.\\.(/|$)', message: ALIAS_MESSAGE },
  // eslint 侧是 ^\.(?!.*\.(mjs|cjs|json)$).*/[^/]*\.[^/]*$ —— 「除了这三个扩展名都拦」。
  // 前瞻在这里会让整条规则被静默忽略，所以反过来枚举「要拦的」，
  // .mjs/.cjs/.json 靠不在枚举里自然放行。代价：将来新增一种要拦的扩展名，
  // eslint 侧自动覆盖，这里不会 —— 必须手动加进枚举并重跑 fixture。
  { regex: '^\\..*/[^/]*\\.(js|jsx|ts|tsx|mts|cts)$', message: EXTENSION_MESSAGE }
]

/**
 * 与 eslint.config.js 的 STRIP_TYPES_ENTRYPOINTS 必须逐条一致，改一边就要改另一边。
 * 那边有加载期自检（文件存在 + package.json 里的 --experimental-strip-types 脚本入口都已登记），
 * 这份副本没有 —— oxlint 的配置求值环境不保证能读文件，漏改只会表现为 oxlint 侧门禁方向相反。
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
        // 补 no-restricted-syntax 的缺口。oxlint 的 no-restricted-imports 会访问 ImportExpression
        // （eslint 的不会），上面两条 regex 已经顺带覆盖了动态导入里带 .. 和带扩展名的写法，
        // 这条规则真正独占的是 import('./x') 这一种。
        'kkk/no-relative-dynamic-import': 'error'
      }
    },
    // 下面四个区块是平台目录的额外护栏，与 eslint.config.js 里那四个一一对应。
    // eslint 侧的 barrel / 分层各要配两条（no-restricted-imports 看不见 ImportExpression，
    // 动态导入得另挂 no-restricted-syntax）；这边 no-restricted-imports 本来就访问
    // ImportExpression，所以一条正则同时管静态和动态两种写法。
    //
    // 顺序有讲究：overrides 对同名规则是后来者整条覆盖，通用的 platform/** 必须排在
    // 三层区块之前，否则它会把分层那条规则冲掉；同理三层区块各自都要把 barrel 那条带上。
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
