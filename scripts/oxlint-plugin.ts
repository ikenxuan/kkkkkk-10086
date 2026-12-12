// oxlint 没有 no-restricted-syntax，eslint 那条「相对动态 import 一律禁」只能靠 alpha 的 jsPlugins 自写，oxlint-guards 契约每次都在验。

// oxlint 的 no-restricted-imports 会访问 ImportExpression，ALIAS/EXTENSION/DESCENDANT 三条已顺带拦动态导入；这里补同目录无扩展名的 import('./x')，重复命中比漏报安全。

// oxlint 1.90.0 只导出配置类型与 RuleTester，不导出规则上下文与 visitor 类型，下面几个接口按实测形状手写。

interface StringLiteral { type: 'Literal', value: string }

interface ImportExpressionNode { type: 'ImportExpression', source: StringLiteral | { type: string, value?: unknown } }

interface RuleContext { report: (descriptor: { node: unknown, message: string }) => void }

interface RequireTypeNode {
  type: string
  isTypeOf?: boolean
  exprName?: { type: string }
  objectType?: RequireTypeNode
}

interface RequireAssertionNode {
  expression: { type: string, callee?: { type: string, name?: string } }
  typeAnnotation: RequireTypeNode
}

interface RuleVisitor {
  ImportExpression?: (node: ImportExpressionNode) => void
  TSAsExpression?: (node: RequireAssertionNode) => void
}

const DYNAMIC_IMPORT_MESSAGE = '动态 import() 不要写相对路径，一律用 "@/" 别名（不带扩展名）。tsc-alias 会把动态导入里的别名连相对路径带扩展名一起补好。'

const REQUIRE_TYPE_MESSAGE = 'require() 的类型断言必须直接使用包的 typeof import() 或其索引派生，不要手写对象或使用本地类型别名。'

const plugin = {
  meta: { name: 'kkk' },
  rules: {
    'no-handwritten-require-type': {
      meta: {
        type: 'problem',
        docs: { description: 'require() 断言直接从包的公开类型派生' }
      },
      create (context: RuleContext): RuleVisitor {
        return {
          TSAsExpression (node) {
            const expression = node.expression
            if (expression.type !== 'CallExpression' || expression.callee?.type !== 'Identifier' || expression.callee.name !== 'require') return
            let annotation = node.typeAnnotation
            while (annotation.type === 'TSIndexedAccessType' && annotation.objectType) annotation = annotation.objectType
            if (annotation.type === 'TSImportType' && annotation.isTypeOf) return
            if (annotation.type === 'TSTypeQuery' && annotation.exprName?.type === 'TSImportType') return
            context.report({ node, message: REQUIRE_TYPE_MESSAGE })
          }
        }
      }
    },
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
