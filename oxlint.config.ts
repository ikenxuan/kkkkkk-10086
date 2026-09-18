import { defineConfig } from 'oxlint'

// oxlint 共存过渡期的配置：eslint 没有被替掉（它留着守那 9 条 warning 基线），
// 这里只把本仓那三条导入护栏翻译过来，让 oxlint 也能挡住同样的写法。
//
// 两处必须降级，都是「静默失效」型，改完只能靠 fixture 自检证明还活着：
// 1. oxlint 走 Rust regex，不支持负向前瞻。写了 (?!...) 的 pattern 整条被静默忽略
//    —— 不报错、不生效、EXIT 照样 0。所以下面凡是 eslint 侧用前瞻表达「除了这几个都拦」
//    的地方，都反过来写成「只拦这几个」的枚举。
// 2. oxlint 没有 no-restricted-syntax，「相对动态 import() 一律禁」只能靠 alpha 阶段的
//    jsPlugins（./oxlint-plugins/kkk.js）。

// 三条消息与 eslint.config.js 逐字相同：同一段代码在两个 linter 下必须给出同一句提示。
const ALIAS_MESSAGE = '不要使用跳出当前目录的相对导入（"./../x.js" 这种等价写法也算）。请使用以 src/ 为根的 "@/" 别名，例如 "@/module/utils/index"，不带扩展名。'

const EXTENSION_MESSAGE = '同目录相对导入一律不带扩展名（"./x"），".js" 与 ".ts" 都不许写。扩展名由构建链末端的 tsc-alias resolveFullPaths（tsconfig.json 的 "tsc-alias" 段）在 lib/ 里补成 .js，`pnpm test:dist` 的契约测试守着这条链（resolveFullPaths 开关与 ./record 说明符）。'

const STRIP_TYPES_MESSAGE = '该文件由 `node --experimental-strip-types` 运行，无法解析 tsconfig "paths"。请使用带 ".ts" 扩展名的显式相对导入。'

/**
 * 与 eslint.config.js 的 STRIP_TYPES_ENTRYPOINTS 必须逐条一致，改一边就要改另一边。
 * 那边有加载期自检（文件存在 + package.json 里的 --experimental-strip-types 脚本入口都已登记），
 * 这份副本没有 —— oxlint 的配置求值环境不保证能读文件，漏改只会表现为 oxlint 侧门禁方向相反。
 */
const STRIP_TYPES_ENTRYPOINTS = [
  'src/module/tooling/audit-runtime-deps.ts',
  'src/module/tooling/template-build.ts',
  'src/module/tooling/react-template/registry-cli.ts',
  'src/module/tooling/react-template/build-cleaner-cli.ts',
  'src/module/tooling/react-template/cli-options.ts',
  'src/module/tooling/react-template/build-cleaner.ts',
  'src/module/tooling/react-template/registry-generator.ts',
  'src/module/tooling/react-template/path-safety.ts'
]

export default defineConfig({
  plugins: ['typescript', 'react'],
  jsPlugins: ['./oxlint-plugins/kkk.js'],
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
        'no-restricted-imports': ['error', {
          patterns: [
            // 与 eslint 侧逐字相同：用 regex 不用 group，group 是 gitignore 风格字面量匹配，
            // './../x.js'、'..'、'../' 会从旁边溜过去。
            { regex: '(^|/)\\.\\.(/|$)', message: ALIAS_MESSAGE },
            // eslint 侧是 ^\.(?!.*\.(mjs|cjs|json)$).*/[^/]*\.[^/]*$ —— 「除了这三个扩展名都拦」。
            // 前瞻在这里会让整条规则被静默忽略，所以反过来枚举「要拦的」，
            // .mjs/.cjs/.json 靠不在枚举里自然放行。代价：将来新增一种要拦的扩展名，
            // eslint 侧自动覆盖，这里不会 —— 必须手动加进枚举并重跑 fixture。
            { regex: '^\\..*/[^/]*\\.(js|jsx|ts|tsx|mts|cts)$', message: EXTENSION_MESSAGE }
          ]
        }],
        // 补 no-restricted-syntax 的缺口。oxlint 的 no-restricted-imports 会访问 ImportExpression
        // （eslint 的不会），上面两条 regex 已经顺带覆盖了动态导入里带 .. 和带扩展名的写法，
        // 这条规则真正独占的是 import('./x') 这一种。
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
