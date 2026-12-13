// 从 utils barrel 取 Config 而不直连 './Config.js'：调用方和单测 mock 都走这个入口，运行时同一单例且不成环
import Config from '@/module/utils/config/Config'

/**
 * 键不存在时的回落条数；取 0 会让用户手动删键后静默变成「不出评论图」。
 *
 * 与抖音 / B站 / 快手 yaml 里新旧键的默认值一致。小红书 yaml 给的是 10，这里仍回落 5 ——
 * 它原先那句 `numcomment || 5` 的兜底就是 5，跟着改成 10 等于顺手动了行为。
 */
const DEFAULT_COMMENT_LIMIT = 5

/**
 * 用 `??` 而不是 `||`：锅巴把两个键都注册成最小值 0，0 是用户选得出来、语义明确（不发评论图）的值，不等于「没配置」；只有键不存在才回落到旧键。
 *
 * 向下取整：锅巴的 InputNumber 不设 precision，小数填得进去，而 amagi 四个平台评论端点的 `number` 都是 `int()`，小数原样发过去就是 PARAM_INVALID。
 * 取整只能套在整条 `??` 链外面 —— 套在 `preferred` 上会把 undefined 变成 NaN，NaN 不是 nullish，旧键与默认值就再也回落不到了。
 * @returns 取整后的评论数量；调用方仅接受 `> 0`，0、负数与 NaN（`NaN > 0` 为 false）均跳过评论
 * @param preferred 新项目配置名 `numcomment` 的值
 * @param legacy 旧配置名的值，仅当新键为 null/undefined 时兜底
 */
export const resolveCommentLimit = (
  preferred: number | undefined,
  legacy: number | undefined
): number => Math.floor(preferred ?? legacy ?? DEFAULT_COMMENT_LIMIT)

/** 写成函数：`Config.douyin` 是 getter，每次访问重新读配置，热改后不用重启 */
export const douyinCommentLimit = (): number =>
  resolveCommentLimit(Config.douyin.numcomment, Config.douyin.numcomments)

/** 同上，保持 getter 的惰性读取语义 */
export const bilibiliCommentLimit = (): number =>
  resolveCommentLimit(Config.bilibili.numcomment, Config.bilibili.bilibilinumcomments)

/** 同上。就地写 `numcomment || kuaishounumcomments || 5` 会让面板设的 0 掉回 5 照发评论图，正是这个 helper 存在的理由 */
export const kuaishouCommentLimit = (): number =>
  resolveCommentLimit(Config.kuaishou.numcomment, Config.kuaishou.kuaishounumcomments)

/** 小红书只有 `numcomment` 这一个键，没有要兜的旧键，所以 legacy 位固定给 undefined */
export const xiaohongshuCommentLimit = (): number =>
  resolveCommentLimit(Config.xiaohongshu.numcomment, undefined)

/** 缺键回落 2 而不走 resolveCommentLimit 的 5：一级评论响应自带的预览每条最多 2 条，≤2 就不发子评论请求，手删键不该变成每条多打一次接口 */
export const xiaohongshuSubCommentLimit = (): number =>
  Math.floor(Config.xiaohongshu.subCommentLimit ?? 2)
