import { Common, Config, Render, UploadRecord } from '@/module/utils/index'
import { buildAmagiRequestConfig, douyinFetcher } from '@/module/utils/amagi/amagi-client'
import { runWithRiskChallengeHandler } from '@/module/utils/amagi/soft-error'
import { getDouyinMusicId, getDouyinMusicUrl, getDouyinMusicUrlCandidates, pickReachableMusicUrl } from '@/module/platform/douyin/shared/music-url'
import { fetchDouyinMusicDetail, fetchDouyinMusicPlayUrl, getDouyinMusicianName, resolveDouyinMusicInfo } from './music-info'
import { getUploadRecordEvent, narrowApiResponse } from './content-guard'
import { type ParseAttempt, parseUnresolved } from '@/module/utils/parse/parse-outcome'
import { firstUrl } from '@/module/utils/primitives/record'
import type { AmagiFetchers } from '@/module/utils/primitives/types'
import type { DouyinConstructorData, DouyinRuntimeEvent, MusicResponse, UserInfoResponse } from '@/module/platform/douyin/types'

/** 原声支线从 DouYin 实例借走的能力，只传这几样，免得 douyin.ts 与本模块互相 import */
export interface DouyinMusicWorkIo {
  amagi: AmagiFetchers
  e: DouyinRuntimeEvent
  send: (...args: Parameters<DouyinRuntimeEvent['reply']>) => Promise<unknown>
  mkMsg: (msg: unknown, btns?: unknown[]) => unknown[]
  finish: <T> (value?: T) => ParseAttempt<T | undefined>
}

/**
 * 原声支线：取原声信息、渲染卡片、上传 mp3。
 * @param data - getid 的解析结果，这里只读 music_id
 * @param io - 发送与收口用的宿主能力
 * @returns 与 parse() 其余支线同形状的解析结果
 */
export const runDouyinMusicWork = async (
  data: DouyinConstructorData,
  io: DouyinMusicWorkIo
): Promise<ParseAttempt<undefined>> => {
  const musicId = data.music_id ?? ''
  // 取数三段式按数据质量排：music/detail → 游客接口兜底 → amagi 撞墙出错误卡；细节见 musicInfo.ts
  const resolved = (await fetchDouyinMusicDetail(musicId, {
    // 失败就退游客接口；在这里等 110 秒超时会让后面的主请求撞进冷却、失去过码机会
    fetchMusicInfo: async (id) => await runWithRiskChallengeHandler(undefined, () => douyinFetcher.fetchMusicInfo({ music_id: id }, buildAmagiRequestConfig()))
  })) ?? (await resolveDouyinMusicInfo(musicId, {
    parseWork: async (awemeId) => await douyinFetcher.parseWork({ aweme_id: awemeId }, buildAmagiRequestConfig())
  }))
  let music = resolved?.music_info
  if (!music) {
    const MusicData = narrowApiResponse<MusicResponse>(await io.amagi.douyin.fetchMusicInfo({
      music_id: musicId
    }, buildAmagiRequestConfig()), '音乐数据')
    music = MusicData.data.music_info
  }
  if (!music) throw new Error('音乐数据缺少 music_info')
  // 前两条腿都可能交出没有 play_url 的本体，那时整条原声会静默消失；细节见 musicInfo.ts
  if (getDouyinMusicUrlCandidates(music).length === 0) {
    const play_url = await fetchDouyinMusicPlayUrl(getDouyinMusicId(music) || musicId)
    if (play_url) music = { ...music, play_url }
  }
  const sec_uid = music.sec_uid
  const UserData = narrowApiResponse<UserInfoResponse>(await io.amagi.douyin.fetchUserProfile({ sec_uid }, buildAmagiRequestConfig()), '用户主页数据')
  // 探活先于渲染：卡片上那个「音乐文件」按钮和后面真正上传的必须是同一条，否则按钮可能指向一个已经打不开的镜像
  const musicInfoUrl = (await pickReachableMusicUrl(getDouyinMusicUrlCandidates(music))) || getDouyinMusicUrl(music)
  const musicianName = getDouyinMusicianName(music)
  const img = await Render('douyin/musicinfo',
    {
      image_url: firstUrl(music.cover_hd),
      desc: music.title,
      // 不能用 music_info.id，19 位 id 过 JSON 必丢精度；真值在 mid / id_str 上
      music_id: getDouyinMusicId(music),
      create_time: Time(0),
      user_count: Common.count(music.user_count),
      avater_url: firstUrl(music.avatar_large) || firstUrl(UserData.data.user.avatar_larger),
      // 契约里下面这几项必填、接口对应字段却都可选，模板又是直接印（`粉丝: {fans}`），漏出来就是 undefined
      fans: Number(UserData.data.user.mplatform_followers_count || UserData.data.user.follower_count) || 0,
      following_count: Number(UserData.data.user.following_count) || 0,
      total_favorited: Number(UserData.data.user.total_favorited) || 0,
      user_shortid: (UserData.data.user.unique_id || UserData.data.user.short_id) ?? '',
      // 模板拿 share_url 当二维码内容，空串会让二维码抛错、整张卡片渲不出来，所以没拿到 mp3 时退回原声主页
      share_url: musicInfoUrl || `https://www.douyin.com/music/${getDouyinMusicId(music) || musicId}`,
      username: musicianName
    }
  )
  if (!img) return parseUnresolved(`原声卡片渲染失败，什么都没发出去: BGM_Id=${musicId}, music_id=${getDouyinMusicId(music)}`)
  await io.send(
    io.mkMsg(
      [
        ...img,
        musicInfoUrl ? `\n正在上传 ${music.title}\n` : `\n${music.title}\n`,
        `作曲: ${musicianName}\n`,
        `music_id: ${getDouyinMusicId(music)}\n`,
        `BGM_Id: ${musicId}`
      ],
      musicInfoUrl ? [{ text: '音乐文件', link: musicInfoUrl }] : []
    )
  )
  if (!musicInfoUrl) {
    // 原声本体拿到了、mp3 没拿到。卡片已经发出去了，只补一句说明
    await io.send('该原声抖音未提供可下载的音频，已只发送原声信息', { reply: true })
    return io.finish()
  }
  await io.send(await UploadRecord(getUploadRecordEvent(io.e), musicInfoUrl, 0, !Config.douyin.sendHDrecord))
  return io.finish()
}

/**
 * @param delay - 延迟的小时数
 * @returns 格式化后的时间字符串
 */
function Time (delay: number): string {
  const currentDate = new Date()
  currentDate.setHours(currentDate.getHours() + delay)

  const year = currentDate.getFullYear().toString()
  const month = (currentDate.getMonth() + 1).toString()
  const day = String(currentDate.getDate()).padStart(2, '0')
  const hours = String(currentDate.getHours()).padStart(2, '0')
  const minutes = String(currentDate.getMinutes()).padStart(2, '0')
  const seconds = String(currentDate.getSeconds()).padStart(2, '0')

  return `${year}/${month}/${day} ${hours}:${minutes}:${seconds}`
}
