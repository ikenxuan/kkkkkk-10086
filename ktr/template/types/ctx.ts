import type { RenderContext } from '@karinjs/template-react'

/**
 * kkk 注入模板的运行时上下文。
 * ktr 的 mergeContext 会把调用方传入的字段原样透传。
 */
export interface PosterContext extends RenderContext {
  /** 智能文章主题由后端从封面整图采样的平均色；其他模式不传。 */
  coverColor?: string
  /** 版本信息（页脚展示；`Render.ts` 一律注入，开发面板与单测可以不传） */
  version?: {
    /** 框架插件 */
    plugin: string
    /** 插件名称 */
    pluginName: string
    /** 插件版本 */
    pluginVersion: string
    /**
     * 构建这份产物时的源码短提交号（不带 `g` 前缀，例如 `f5f8315`）。
     *
     * 本仓库相对上游 DefaultLayout 的本地增量：页脚在版本号后面跟一段淡色哈希，
     * 好让用户报 bug 时一眼说清跑的是哪次提交。
     * 取的是构建时烘进 `lib/build-metadata.json` 的源码提交 ——
     * master / preview 分支上的 git 历史是产物历史，问它拿不到源码提交号。
     */
    commitId?: string
    /**
     * 本地领先远程的提交数（`@{upstream}..HEAD`），大于 0 时页脚状态行追加「本地已修改」，不印数字。
     */
    commitsAhead?: number
    /** 安装目录里已跟踪文件有未提交的改动，页脚状态行追加「本地已修改」 */
    dirty?: boolean
    /** 发布类型：由安装目录跟踪的远程分支推导（release/master→Stable，preview→Preview，其余→Dev）；读不到分支时为 `Local` */
    releaseType: 'Stable' | 'Preview' | 'Dev' | 'Local'
    /** 驱动框架 */
    poweredBy: string
    /** 框架版本 */
    frameworkVersion: string
    /** 是否有可用更新 */
    hasUpdate?: boolean
  }
  /** 封面氛围背景贡献度参数（core 从 app.ambientCover 配置注入，缺省时模板用内置默认值） */
  ambientCover?: {
    /** 模糊封面层不透明度 (0~1) */
    coverOpacity?: number
    /** 压色罩两端（顶/底）不透明度 (0~1) */
    overlayEdgeOpacity?: number
    /** 压色罩中间带不透明度 (0~1) */
    overlayMiddleOpacity?: number
  }
}

/** kkk 模板组件 props：ktr 标准 { data, ctx } 形状，ctx 带 kkk 扩展字段。 */
export type PosterProps<D> = {
  /** 模板数据（路由级 Data 接口裸写，见 types/platforms/） */
  data: D
  /** ktr 注入的运行时上下文（scale/theme + kkk 扩展字段） */
  ctx: PosterContext
}
