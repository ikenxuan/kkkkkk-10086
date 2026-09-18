// 从 utils barrel 取 Config 而不直连 './Config.js'：调用方和单测 mock 都走这个入口，运行时同一单例且不成环
import { Config } from '@/module/utils/index'

/** 与 `config/default_config/*.yaml` 里新旧键的默认值一致；取 0 会让用户手动删键后静默变成「不出评论图」 */
const DEFAULT_COMMENT_LIMIT = 5

/**
 * 用 `??` 而不是 `||`：锅巴把两个键都注册成最小值 0，0 是用户选得出来、语义明确（不发评论图）的值，不等于「没配置」；只有键不存在才回落到旧键。
 * @returns 有效评论数量；0 表示不需要评论
 * @param preferred 新项目配置名 `numcomment` 的值
 * @param legacy 旧配置名的值，仅当新键为 null/undefined 时兜底
 */
export const resolveCommentLimit = (
  preferred: number | undefined,
  legacy: number | undefined
): number => preferred ?? legacy ?? DEFAULT_COMMENT_LIMIT

/** 写成函数：`Config.douyin` 是 getter，每次访问重新读配置，热改后不用重启 */
export const douyinCommentLimit = (): number =>
  resolveCommentLimit(Config.douyin.numcomment, Config.douyin.numcomments)

/** 同上，保持 getter 的惰性读取语义 */
export const bilibiliCommentLimit = (): number =>
  resolveCommentLimit(Config.bilibili.numcomment, Config.bilibili.bilibilinumcomments)

/** 同上。快手原先就地写 `numcomment || kuaishounumcomments || 5`，面板设 0 会掉到 5 照发评论图，正是这个 helper 存在的理由 */
export const kuaishouCommentLimit = (): number =>
  resolveCommentLimit(Config.kuaishou.numcomment, Config.kuaishou.kuaishounumcomments)
