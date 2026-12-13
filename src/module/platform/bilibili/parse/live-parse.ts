import Common from '@/module/utils/host/Common'
import Config from '@/module/utils/config/Config'
import { Render } from '@/module/utils/render/Render'
import { buildAmagiRequestConfig } from '@/module/utils/amagi/amagi-client'
import { getUsernameMetadata } from '@/module/platform/bilibili/shared/dynamic-text'
import { replacetext } from '@/module/platform/bilibili/shared/dynamic-card'
import { listBilibiliLiveStreams } from './live-stream'
import { hasBilibiliContent } from './content-guard'
import { buildLiveStreamForward } from '@/module/platform/common/live-stream-forward'
import { type ParseAttempt, parseUnresolved } from '@/module/utils/parse/parse-outcome'
import type { AmagiFetchers } from '@/module/utils/primitives/types'
import type { BilibiliEvent, BilibiliResourceIdData as BilibiliIdData, LiveInfoResponse, RoomInitResponse, UserProfileResponse } from '@/module/platform/bilibili/types'

/** `parse()` 搬出来的直播间分支要用到的那两个实例成员，`Bilibili` 靠结构兼容直接当参数传 */
export interface LiveParseContext {
  e: BilibiliEvent
  amagi: AmagiFetchers
}

/**
 * `parse()` 原来的 `case 'live_room_detail'`。
 *
 * 不回传 `sentContent`：`parse()` 给 `this.e.reply` 包了一层记账壳，拿到同一个 `ctx.e` 就自动置位。
 *
 * @param ctx - 调用点直接传 `this`
 * @param iddata - getid 提取的资源 ID 数据
 * @returns `ParseAttempt` 等价于原来的提前 return；`undefined` 等价于原来的 `break`，调用点继续走 `sentContent` 收口
 */
export const parseLiveRoomDetail = async (ctx: LiveParseContext, iddata: BilibiliIdData): Promise<ParseAttempt | undefined> => {
  if (!hasBilibiliContent('live', 'live')) return parseUnresolved('B站直播解析已关闭')
  // getid 只用 includes('live.bilibili.com') 判型，没有房间号的分区页也会走到这里
  if (!iddata.room_id) {
    await ctx.e.reply('该直播间链接缺少房间号，无法解析')
    return parseUnresolved(`live_room_detail 链接提不出房间号: ${JSON.stringify(iddata)}`)
  }
  const liveInfo = await ctx.amagi.bilibili.fetchLiveRoomInfo({ room_id: iddata.room_id }, buildAmagiRequestConfig()) as LiveInfoResponse
  const roomInitInfo = await ctx.amagi.bilibili.fetchLiveRoomInitInfo({ room_id: iddata.room_id }, buildAmagiRequestConfig()) as RoomInitResponse
  const userProfileData = await ctx.amagi.bilibili.fetchUserCard({ host_mid: Number(roomInitInfo.data.data.uid) }, buildAmagiRequestConfig()) as UserProfileResponse

  if (roomInitInfo.data.data.live_status === 0) {
    await ctx.e.reply(`「${userProfileData.data.data.card.name}」\n未开播，正在休息中~`)
    return undefined
  }
  const img = await Render('bilibili/dynamic/DYNAMIC_TYPE_LIVE_RCMD',
    {
      image_url: liveInfo.data.data.user_cover,
      text: replacetext(liveInfo.data.data.title, []),
      liveinf: `${liveInfo.data.data.area_name} | 房间号: ${liveInfo.data.data.room_id}`,
      usernameMeta: getUsernameMetadata(userProfileData.data.data.card),
      avatar_url: userProfileData.data.data.card.face,
      frame: userProfileData.data.data.card.pendant.image,
      fans: Common.count(userProfileData.data.data.card.fans),
      online: Common.count(liveInfo.data.data.online),
      create_time: liveInfo.data.data.live_time === '-62170012800' ? '获取失败' : liveInfo.data.data.live_time,
      now_time: Common.getCurrentTime(),
      share_url: 'https://live.bilibili.com/' + liveInfo.data.data.room_id,
      dynamicTYPE: '直播'
    }
  )
  await ctx.e.reply(img)

  // 卡片装不下地址清单，另发一条；房间号沿用 iddata.room_id，与录制路径同源
  if (Config.bilibili.liveStreamForward === true) {
    const streamForward = await buildLiveStreamForward(
      ctx.e,
      {
        imageUrl: liveInfo.data.data.user_cover || userProfileData.data.data.card.face,
        title: liveInfo.data.data.title,
        author: userProfileData.data.data.card.name,
        online: `${Common.count(liveInfo.data.data.online)}人正在观看`,
        // live-activity-player 是内嵌播放器页，不像 live.bilibili.com/<room_id> 那样要求登录；enterTheRoom=0 只播不进房
        shareUrl: `https://www.bilibili.com/blackboard/live/live-activity-player.html?enterTheRoom=0&cid=${liveInfo.data.data.room_id}`
      },
      (await listBilibiliLiveStreams(iddata.room_id)).map(entry => ({
        quality: entry.qn,
        qualityName: entry.qualityName,
        protocol: entry.protocol,
        url: entry.url
      }))
    )
    if (streamForward) await ctx.e.reply(streamForward)
  }

  // 15 秒预览排进独立队列；动态 import 是因为 livePreview 静态引的 FFmpeg 求值期会经 host/Common 去 await 宿主 lib/config，静态引入会炸掉没 mock 这条链的单测
  const { enqueueLivePreview } = await import('@/module/platform/live/preview')
  await enqueueLivePreview(
    ctx.e,
    'bilibili',
    iddata.room_id,
    `https://live.bilibili.com/${iddata.room_id}`
  )
}
