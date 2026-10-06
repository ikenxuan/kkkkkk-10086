import type { ComponentType } from 'react'

/**
 * 海报源码用到的那一小撮 Karin 模板契约。
 *
 * 故意由本插件自持：海报组件照着上游形状写，但 bot 运行时不能加载 `node-karin`
 * （以及 Karin 的 message / render / database 全局）。
 */
export interface RenderContext {
  scale: number
  theme?: {
    mode?: 'light' | 'dark'
  }
  [key: string]: unknown
}

export interface TemplateProps<Data = unknown> {
  data: Data
  ctx: RenderContext
}

export interface TemplateDefinition<Data = unknown> {
  name: string
  description?: string
  component: ComponentType<TemplateProps<Data>>
  validate?: (data: unknown) => boolean
}

export type TemplateComponent<Data = unknown> = ComponentType<TemplateProps<Data>>

export type DataOf<Definition> = Definition extends TemplateDefinition<infer Data> ? Data : never

export type LoadedRegistry = Record<string, TemplateDefinition>

/** 保留上游的编写 API，但实现上是零运行时开销的包装 */
export const defineTemplate = <Data>(definition: TemplateDefinition<Data>): TemplateDefinition<Data> => definition

/** 构建配置由本仓 Vite config 消费，这里只是对齐上游的编写辅助函数 */
export const defineConfig = <Value>(value: Value): Value => value

export type TemplateRendererResult = {
  success: boolean
  htmlPath: string
  error?: string
}
