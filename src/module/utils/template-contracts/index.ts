/**
 * `src/` 与 `ktr/` 共用的模板载荷类型，唯一声明处。
 *
 * 声明留在 `src/` 是因为 `rootDir` 是 `./src`，从 `src/` import `ktr/**` 的 .ts 会 TS6059；
 * 只能反过来让模板侧引它。两侧都写 `@/module/utils/template-contracts`。
 *
 * 本目录必须零运行时 import：ktr 的 vite 只配了 `@kkk/richtext` 别名、没有 `@/`，
 * 全是类型时 esbuild 会把整条 import 擦掉，一旦引入值导出模板构建立刻解析失败。
 */
import type { RichTextDocument } from '@kkk/richtext'

/**
 * 装饰卡片数据
 */
export interface DecorationCardData {
  /** 卡片背景图片URL */
  card_url: string
  /** 渐变色标 */
  colors: string[]
  /** 卡片显示文字 */
  text: string
}

/** 评论里的搜索词扩展 */
export interface ExtraSearchText {
  /** 搜索文本内容 */
  search_text: string
  /** 搜索查询ID */
  search_query_id: string
}

/** 评论正文 `text_extra` 的原始项，模板侧只透传 */
export interface RawTextExtra {
  start?: number
  end?: number
  sec_uid?: string
  search_text?: string
  search_query_id?: string
}

/** 渲染用的评论项，也就是 `douyin/comment` 模板 `CommentsData` 的元素 */
export interface DouyinComment {
  /** 楼层序号，从 1 开始 */
  id?: number
  /** 评论 CID */
  cid?: string
  /** 作品 ID */
  aweme_id?: string
  /** 用户头像 URL */
  userimageurl: string
  /** 用户昵称 */
  nickname: string
  /** 标签类型（1 = 作者） */
  label_type?: number
  /** 状态标签 */
  status_label?: string
  /** 评论正文富文本 */
  text: RichTextDocument
  /** 评论图片 */
  commentimage?: string
  /** 贴纸 */
  sticker?: string
  /** 创建时间戳（秒） */
  create_time: number
  /** IP 标签 */
  ip_label: string
  /** 点赞数 */
  digg_count: number
  /** 搜索词 */
  search_text?: ExtraSearchText[] | null
  /** 正文里 @ 到的用户 sec_uid 列表，不是布尔值 */
  is_At_user_id?: string[] | null
  /** 子评论 */
  replyComment?: DouyinSubComment[]
  /** 作者是否点赞过这条评论 */
  is_author_digged?: boolean
}

/** 渲染用的子评论项 */
export interface DouyinSubComment {
  /** 创建时间戳（秒） */
  create_time: number
  /** 用户昵称 */
  nickname: string
  /** 用户头像 URL */
  userimageurl: string
  /** 评论正文富文本 */
  text: RichTextDocument
  /** 点赞数 */
  digg_count: number
  /** IP 标签 */
  ip_label: string
  /** 原始 text_extra，模板侧目前只透传 */
  text_extra: RawTextExtra[]
  /** 标签文本 */
  label_text: string
  /** 评论图片 */
  image_list: string[] | null
  /** 评论 CID */
  cid: string
  /** 回复的评论 ID */
  reply_to_reply_id: string
  /** 回复的用户昵称 */
  reply_to_username: string
}

/** 单选项的一个候选 */
interface SettingOptionView {
  /** 候选项的中文名 */
  label: string
  /** 是不是当前生效的那一项 */
  active: boolean
}

/**
 * `other/settings` 的一条配置项，由 `src/module/settings/command.ts` 的 `buildRow` 构造。
 *
 * 用 `kind` + 各控件自己的可选字段而不是判别联合：`buildRow` 先拼公共字段、那时 `item.kind` 还没收窄。
 */
export interface SettingRowData {
  /** 命令里用的项名 */
  name: string
  /** 这一行按哪种控件排版 */
  kind: 'switch' | 'number' | 'choice'
  /** 一句说明，两行以内 */
  description: string
  /** 行首图标键，模板里查不到就按 kind 回落 */
  icon: string
  /** 照着发就能生效的一条示例命令 */
  command: string
  /** 开关项的当前状态 */
  on?: boolean
  /** 数值项的当前值，已拼好单位 */
  value?: string
  /** 数值项的合法区间 */
  range?: string
  /** 单选项的全部候选 */
  options?: SettingOptionView[]
  /** 落盘值不在候选表里时的原值 */
  unknownValue?: string
  /** 改完要重启才生效 */
  needsRestart?: boolean
  /** 本次刚改的那一项 */
  changed?: boolean
}
