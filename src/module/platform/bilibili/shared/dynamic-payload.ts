import Common from '@/module/utils/host/Common'
import { generateDecorationCard, replacetext } from './dynamic-card'
import { getUsernameMetadata } from './dynamic-text'
import type { buildDynamicAuthorFields } from './dynamic-info'
import type { DynamicDecoration } from '@/module/platform/bilibili/types'

/**
 * 直播动态卡的模板载荷。
 *
 * 不写返回类型：两个 `Render('bilibili/dynamic/DYNAMIC_TYPE_LIVE_RCMD')` 调用点靠推断拿模板契约校验。
 *
 * 入参只声明真正读到的字段：直播卡与用户卡在解析侧是 `LiveCardData`/`UserProfileResponse`、
 * 推送侧是 `BilibiliLiveCard`/`BiliUserProfile`，逐字段相同却不同名，只能靠结构兼容各自传进来。
 *
 * `bilibili.ts` 的 `live_room_detail` 分支渲染同一个模板但每个值的来源和算法都不同，不走这里。
 *
 * @param input.liveInfo - 直播卡的 `live_play_info`
 * @param input.card - UP 主名片，出用户名元数据与头像
 * @param input.follower - 粉丝数
 * @param input.moduleAuthor - 动态本体的作者块，出头像框与发布时间
 * @param input.dynamicTYPE - 卡片右下角的动态类型文案
 */
export const buildLiveRcmdPayload = (input: {
  liveInfo: { area_name: string, cover: string, online: number, room_id: number | string, title: string }
  card: Parameters<typeof getUsernameMetadata>[0] & { face: string }
  follower: number
  moduleAuthor: { pendant: { image?: string }, pub_ts: number }
  dynamicTYPE: string
}) => ({
  // 契约是单张封面字符串，不是数组
  image_url: input.liveInfo.cover,
  text: replacetext(input.liveInfo.title, []),
  liveinf: `${input.liveInfo.area_name} | 房间号: ${input.liveInfo.room_id}`,
  online: Common.count(input.liveInfo.online),
  usernameMeta: getUsernameMetadata(input.card),
  avatar_url: input.card.face,
  frame: input.moduleAuthor.pendant.image,
  fans: Common.count(input.follower),
  create_time: Common.convertTimestampToDateTime(input.moduleAuthor.pub_ts),
  now_time: Common.getCurrentTime(),
  share_url: 'https://live.bilibili.com/' + input.liveInfo.room_id,
  dynamicTYPE: input.dynamicTYPE
})

interface ForwardPayloadInput<T> {
  text: ReturnType<typeof replacetext>
  dynamicId: string | number
  moduleAuthor: { decorate?: DynamicDecoration, decoration_card?: DynamicDecoration }
  stat: { comment: { count: number }, forward: { count: number }, like: { count: number } }
  author: ReturnType<typeof buildDynamicAuthorFields>
  originalContent: T
}

/**
 * 转发动态卡的模板载荷。不写返回类型的理由同 `buildLiveRcmdPayload`；入参提成具名接口是为了绕开
 * `@stylistic/indent` 对「泛型 + 多行内联入参类型」判 4 空格缩进的结论。
 *
 * `originalContent` 必须泛型原样透传：它是调用点那个 IIFE 的隐式联合类型，在这里标注任何具名类型
 * 都等于做一次断言，「IIFE 某个分支漏了必填字段」就不会再在 `Render()` 调用点炸出来。
 *
 * @param input.text - 转发者自己写的正文，调用方已 `replacetext` 过
 * @param input.dynamicId - 转发动态的 `id_str`
 * @param input.moduleAuthor - 动态本体的作者块，只用来取装扮卡
 * @param input.stat - 动态本体的 `module_stat`
 * @param input.author - `buildDynamicAuthorFields` 的结果，含 `dynamicTYPE` 这类两条链路各异的文案
 * @param input.originalContent - 原动态卡，按调用点推断出的类型透传
 */
export const buildForwardPayload = <T>(input: ForwardPayloadInput<T>) => ({
  text: input.text,
  // 转发动态本身不带图，模板用 `props.imgList &&` 短路；契约要求这个键存在
  imgList: null,
  dianzan: Common.count(input.stat.like.count),
  pinglun: Common.count(input.stat.comment.count),
  share: Common.count(input.stat.forward.count),
  dynamic_id: String(input.dynamicId),
  // amagi 只声明 decoration_card，实际响应里两个名字都出现过；两名在 types.ts 里都可选，读超集才不会因上游改名静默丢装扮卡
  decoration_card: generateDecorationCard(input.moduleAuthor.decorate ?? input.moduleAuthor.decoration_card),
  ...input.author,
  original_content: input.originalContent
})
