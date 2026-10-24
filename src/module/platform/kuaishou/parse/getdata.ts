import type { AmagiSuccess, SuccessKuaishouFetcher } from '@ikenxuan/amagi'
import Config from '@/module/utils/config/Config'
import { type AmagiRequestConfig, buildAmagiRequestConfig, kuaishouFetcher } from '@/module/utils/amagi/amagi-client'
import { kkkLogger } from '@/module/utils/primitives/logger'

export type KuaishouDataType = 'one_work' | '单个作品信息' | '作品评论信息'

export interface KuaishouWorkPayload {
  VideoData: unknown
  /**
   * 评论与表情两跳挪进 `KuaiShou.parse` 的评论支线后，payload 只需要带上作品 ID。
   *
   * 见 {@link fetchKuaishouWorkComments}。
   */
  photoId?: string
}

/**
 * 没配 `Config.cookies.kuaishou` 时用的游客 ck。
 *
 * amagi v7 只在 `comments` / `videoWorkFull` 的 `prepare` 里自造 did（用户 ck 已带 did/didv 时让位），
 * 主路径 `videoWork` 与 `emojiList` 没有 prepare，不兜底就一个 Cookie 头都不发；
 * 这两条不带 ck 是否可用没实测过，所以照旧兜底。
 * （`kpn=KUAISHOU_VISION` 是快手 web 端必需的产品标识。）
 */
const KUAISHOU_GUEST_COOKIE =
  'did=web_50424132d556424eb8fa8d27a612fda9; didv=1720860549000; kpf=PC_WEB; clientid=3; kpn=KUAISHOU_VISION'

/**
 * 用到的 amagi fetcher 方法名，只作日志文案 —— 真正的调用在下面三个导出里按方法具名写出。
 *
 * `satisfies` 把它钉在 fetcher 的键集合上：这三个名字是**跨包契约**，amagi 改名时
 * 这里就是编译期错误，而不是运行时静默取到 `undefined`。
 *
 * amagi 另有 `fetchUserProfile` / `fetchUserWorkList` / `fetchLiveRoomInfo`，
 * 本插件目前不用，属于新功能，另有安排。
 */
const KUAISHOU_METHODS = {
  videoWork: 'fetchVideoWork',
  comments: 'fetchWorkComments',
  emojiList: 'fetchEmojiList'
} as const satisfies Record<string, keyof SuccessKuaishouFetcher>

/**
 * 取一次快手数据并剥掉 amagi 的信封，空响应照旧记一条 error 日志。
 *
 * amagi v7 三个方法走同一条执行管线，成功一律是 `{ success, data, message, meta }`，
 * 所以剥壳是无条件取 `.data`，不再探测 `success` 在不在。
 *
 * **必须剥在这里，不能靠下游多写一层兜底**：接口换成 H5 之后作品与评论真正的字段就在裸响应体的
 * **顶层**（`result` / `photo` / `rootComments`），带壳进去那几个键一个都读不到 ——
 * `parse` 只会拿到 `undefined` 并回一句「不支持解析的视频」，`comments()` 则静默变成空数组，
 * 两边都一句报错都没有。表情表那条是 graphql，剥完信封里面还有一层 `data`，由调用点自己认
 * （见 `kuaishou.ts` 的 `KuaishouEmojiPayload`）。
 *
 * 日志文案沿用迁移前 `GlobalGetData` 的那条。失败信封已在 `wrapAmagiClient` 抛成
 * `AmagiError`，能落进这里的只剩「信封成功但 `data` 为空」。
 *
 * @param method 记进日志的 amagi 方法名
 * @param call 发请求的那一跳，由调用点按方法具名写出
 * @returns 裸响应体；信封里为空时是 `undefined`
 */
const fetchKuaishou = async <T> (
  method: keyof SuccessKuaishouFetcher,
  call: (requestConfig: AmagiRequestConfig) => Promise<AmagiSuccess<T>>
): Promise<T | undefined> => {
  // 游客 ck 只能走 per-call 的 cookie：实例绑的是 `Config.cookies.kuaishou` 本身，没配时是空串
  const { data } = await call(buildAmagiRequestConfig(Config.cookies.kuaishou || KUAISHOU_GUEST_COOKIE))
  if (!data) {
    kkkLogger.error('获取响应数据失败！\n请求类型：' + method)
  }
  return data
}

/**
 * 评论那一跳。给 `KuaiShou.parse` 的评论支线在闭包里自己调。
 *
 * **不能搬回 `GetData` 的 `Promise.all`**：那个 all 一条挂全挂，评论接口一抖
 * `GetData` 就 reject、`parse` 压根不会被调用，视频跟着一起不发 ——
 * `runMediaTasks` 的 allSettled 容错在 `parse` 内部，救不了 `parse` 之前
 * 就抛掉的取数。抖音的 `one_work` 踩过同一个坑（`fix(douyin): 评论取数搬进支线闭包`）。
 */
export const fetchKuaishouWorkComments = async (photoId: string | undefined): Promise<unknown> =>
  await fetchKuaishou(
    KUAISHOU_METHODS.comments,
    // 断言只在 options 上：`photoId` 在 getid 的正则没命中时真是 undefined，原样递进去才会被 amagi 的 zod 当场拒掉
    async requestConfig => await kuaishouFetcher.fetchWorkComments({ photoId: photoId as string }, requestConfig)
  )

/** 表情表那一跳。同 {@link fetchKuaishouWorkComments}，只有评论卡要它 */
export const fetchKuaishouEmojiList = async (): Promise<unknown> =>
  await fetchKuaishou(
    KUAISHOU_METHODS.emojiList,
    async requestConfig => await kuaishouFetcher.fetchEmojiList({}, requestConfig)
  )

export default class KuaishouData {
  type: KuaishouDataType

  constructor (type: KuaishouDataType) {
    this.type = type
  }

  async GetData (data: { photoId?: string }): Promise<KuaishouWorkPayload | unknown> {
    switch (this.type) {
      case 'one_work':
      case '单个作品信息':
        // 评论与表情交给 `parse` 的评论支线：留在这里会让两跳非必需的取数拥有掐死整条解析的权力
        return {
          VideoData: await fetchKuaishou(
            KUAISHOU_METHODS.videoWork,
            // 断言只在 options 上，理由同 {@link fetchKuaishouWorkComments}
            async requestConfig => await kuaishouFetcher.fetchVideoWork({ photoId: data.photoId as string }, requestConfig)
          ),
          photoId: data.photoId
        }

      case '作品评论信息':
        return await fetchKuaishouWorkComments(data.photoId)

      default:
        break
    }
  }
}
