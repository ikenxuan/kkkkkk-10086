// oxlint 没有 no-restricted-syntax，eslint.config.js 里那条
// `ImportExpression > Literal[value=/^[.]/]`（相对动态 import 一律禁）在 oxlint 侧没有对应规则，
// 只能靠 jsPlugins 自写。jsPlugins 目前是 alpha，升 oxlint 版本后要重跑 fixture 自检。
//
// 注意 no-restricted-imports 在 oxlint 里是会访问 ImportExpression 的（eslint 的不会），
// 所以「跨目录」「带扩展名」两条 regex 护栏已经顺带覆盖了动态导入，这里只补它们管不到的
// 「同目录、无扩展名」那一种（`import('./x')`）——但规则本身仍然全量拦所有相对动态导入，
// 重复命中的行会同时报两条，这比漏报安全。
//
// oxlint 1.83.0 不导出插件 API 的类型，下面几个接口是按实测形状手写的。

interface StringLiteral { type: 'Literal', value: string }

interface ImportExpressionNode { type: 'ImportExpression', source: StringLiteral | { type: string, value?: unknown } }

interface RuleContext { report: (descriptor: { node: unknown, message: string }) => void }

interface RuleVisitor { ImportExpression?: (node: ImportExpressionNode) => void }

const DYNAMIC_IMPORT_MESSAGE = '动态 import() 不要写相对路径，一律用 "@/" 别名（不带扩展名）。tsc-alias 会把动态导入里的别名连相对路径带扩展名一起补好。'

const plugin = {
  meta: { name: 'kkk' },
  rules: {
    'no-relative-dynamic-import': {
      meta: {
        type: 'problem',
        docs: { description: '动态 import() 必须使用 "@/" 别名，不能写相对路径' }
      },
      /**
       * @param context oxlint 传入的规则上下文
       * @returns visitor 映射
       */
      create (context: RuleContext): RuleVisitor {
        return {
          ImportExpression (node) {
            const src = node.source
            if (src && src.type === 'Literal' && typeof src.value === 'string' && src.value.startsWith('.')) {
              context.report({ node: src, message: DYNAMIC_IMPORT_MESSAGE })
            }
          }
        }
      }
    }
  }
}

export default plugin
