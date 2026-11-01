/**
 * 模板 payload 契约表：把 `ktr/template/<route>/components/types.ts` 里的真实契约
 * 补充声明进 `src/module/utils/react-template/types.ts` 的 `TemplateDataMap`。
 *
 * 这个文件**只被 `tsconfig.render.json` 收录**，构建用的根 program 看不到它。
 * 原因是根 program 的 `rootDir` 是 `./src`，把 `ktr/**` 的 .ts 拉进去会直接 TS6059；
 * 而契约又不该为了迁就编译配置就从上游模板树里搬出来（`ktr/` 是照搬上游的，搬了以后没法同步）。
 * 所以拆成两个 program：构建时表是空的、`Render()` 退回宽松校验；
 * `pnpm typecheck:render` 时表被填满，`src/` 里每个 `Render()` 调用点按真实契约检查。
 *
 * 每条映射的类型名不是猜的，是各模板自己 `PosterProps<X>` 里的那个 X。
 * 新增模板路由后这里也要加一条，否则那个路由的调用点仍然是宽松校验（不会报错，但也拦不住漏字段）。
 */
import type { BangumiBilibiliData } from '../ktr/template/bilibili/bangumi/components/types'
import type { BilibiliCommentData } from '../ktr/template/bilibili/comment/components/types'
import type { BilibiliArticleDynamicData } from '../ktr/template/bilibili/dynamic/DYNAMIC_TYPE_ARTICLE/components/types'
import type { BilibiliVideoDynamicData } from '../ktr/template/bilibili/dynamic/DYNAMIC_TYPE_AV/components/types'
import type { BilibiliDynamicData } from '../ktr/template/bilibili/dynamic/DYNAMIC_TYPE_DRAW/components/types'
import type { BilibiliForwardDynamicData } from '../ktr/template/bilibili/dynamic/DYNAMIC_TYPE_FORWARD/components/types'
import type { BilibiliLiveDynamicData } from '../ktr/template/bilibili/dynamic/DYNAMIC_TYPE_LIVE_RCMD/components/types'
import type { BilibiliWordDynamicData } from '../ktr/template/bilibili/dynamic/DYNAMIC_TYPE_WORD/components/types'
import type { BilibiliQrcodeImgData } from '../ktr/template/bilibili/qrcodeImg/components/types'
import type { BilibiliUserListData } from '../ktr/template/bilibili/userlist/components/types'
import type { BilibiliVideoInfoData } from '../ktr/template/bilibili/videoInfo/components/types'
import type { DouyinArticleWorkData } from '../ktr/template/douyin/article-work/components/types'
import type { DouyinCommentData } from '../ktr/template/douyin/comment/components/types'
import type { DouyinDynamicData } from '../ktr/template/douyin/dynamic/components/types'
import type { DouyinFavoriteListData } from '../ktr/template/douyin/favorite-list/components/types'
import type { DouyinImageWorkData } from '../ktr/template/douyin/image-work/components/types'
import type { DouyinLiveData } from '../ktr/template/douyin/live/components/types'
import type { DouyinMixData } from '../ktr/template/douyin/mix/components/types'
import type { DouyinMusicInfoData } from '../ktr/template/douyin/musicinfo/components/types'
import type { DouyinQrcodeImgData } from '../ktr/template/douyin/qrcodeImg/components/types'
import type { DouyinRecommendListData } from '../ktr/template/douyin/recommend-list/components/types'
import type { DouyinUserVideoListData } from '../ktr/template/douyin/user_profile/components/types'
import type { DouyinUserListData } from '../ktr/template/douyin/userlist/components/types'
import type { DouyinVideoWorkData } from '../ktr/template/douyin/video-work/components/types'
import type { KuaishouCommentData } from '../ktr/template/kuaishou/comment/components/types'
import type { KuaishouQrcodeImgData } from '../ktr/template/kuaishou/qrcodeImg/components/types'
import type { ChangelogData } from '../ktr/template/other/changelog/components/types'
import type { ApiErrorData } from '../ktr/template/other/handlerError/components/types'
import type { HelpData } from '../ktr/template/other/help/components/types'
import type { LivePhotoTipData } from '../ktr/template/other/live-photo-tip/components/types'
import type { QrLoginData } from '../ktr/template/other/qrlogin/components/types'
import type { RuntimeReportData } from '../ktr/template/other/runtime/components/types'
import type { SettingsData } from '../ktr/template/other/settings/components/types'
import type { UpdateHelpData } from '../ktr/template/other/updateHelp/components/types'
import type { VerifyQrData } from '../ktr/template/other/verifyQr/components/types'
import type { VersionWarningData } from '../ktr/template/other/version_warning/components/types'
import type { GlobalStatisticsData } from '../ktr/template/statistics/global/components/types'
import type { GroupStatisticsData } from '../ktr/template/statistics/group/components/types'
import type { PosterContext } from '../ktr/template/types/ctx'
import type { XiaohongshuCommentData } from '../ktr/template/xiaohongshu/comment/components/types'
import type { XiaohongshuNoteInfoData } from '../ktr/template/xiaohongshu/noteInfo/components/types'
import type { XiaohongshuQrcodeImgData } from '../ktr/template/xiaohongshu/qrcodeImg/components/types'
import type { ReactTemplateRoute, TemplateDataMap } from '@/module/utils/react-template/types'
import type { DataOf } from '@/template-sdk/index'

declare module '@/module/utils/react-template/types' {
  interface TemplateDataMap {
    'bilibili/bangumi': BangumiBilibiliData
    'bilibili/comment': BilibiliCommentData
    'bilibili/dynamic/DYNAMIC_TYPE_ARTICLE': BilibiliArticleDynamicData
    'bilibili/dynamic/DYNAMIC_TYPE_AV': BilibiliVideoDynamicData
    'bilibili/dynamic/DYNAMIC_TYPE_DRAW': BilibiliDynamicData
    'bilibili/dynamic/DYNAMIC_TYPE_FORWARD': BilibiliForwardDynamicData
    'bilibili/dynamic/DYNAMIC_TYPE_LIVE_RCMD': BilibiliLiveDynamicData
    'bilibili/dynamic/DYNAMIC_TYPE_WORD': BilibiliWordDynamicData
    'bilibili/qrcodeImg': BilibiliQrcodeImgData
    'bilibili/userlist': BilibiliUserListData
    'bilibili/videoInfo': BilibiliVideoInfoData
    'douyin/article-work': DouyinArticleWorkData
    'douyin/comment': DouyinCommentData
    'douyin/dynamic': DouyinDynamicData
    'douyin/favorite-list': DouyinFavoriteListData
    'douyin/image-work': DouyinImageWorkData
    'douyin/live': DouyinLiveData
    'douyin/mix': DouyinMixData
    'douyin/musicinfo': DouyinMusicInfoData
    'douyin/qrcodeImg': DouyinQrcodeImgData
    'douyin/recommend-list': DouyinRecommendListData
    'douyin/user_profile': DouyinUserVideoListData
    'douyin/userlist': DouyinUserListData
    'douyin/video-work': DouyinVideoWorkData
    'kuaishou/comment': KuaishouCommentData
    'kuaishou/qrcodeImg': KuaishouQrcodeImgData
    'other/changelog': ChangelogData
    'other/handlerError': ApiErrorData
    'other/help': HelpData
    'other/live-photo-tip': LivePhotoTipData
    'other/qrlogin': QrLoginData
    'other/runtime': RuntimeReportData
    'other/settings': SettingsData
    'other/updateHelp': UpdateHelpData
    'other/verifyQr': VerifyQrData
    'other/version_warning': VersionWarningData
    'statistics/global': GlobalStatisticsData
    'statistics/group': GroupStatisticsData
    'xiaohongshu/comment': XiaohongshuCommentData
    'xiaohongshu/noteInfo': XiaohongshuNoteInfoData
    'xiaohongshu/qrcodeImg': XiaohongshuQrcodeImgData
  }
}

/** 各路由 `index.tsx` 默认导出的类型；import 路径必须是字面量，所以没法从路由名派生，只能逐条列 */
interface TemplateDefinitionMap {
  'bilibili/bangumi': typeof import('../ktr/template/bilibili/bangumi/index').default
  'bilibili/comment': typeof import('../ktr/template/bilibili/comment/index').default
  'bilibili/dynamic/DYNAMIC_TYPE_ARTICLE': typeof import('../ktr/template/bilibili/dynamic/DYNAMIC_TYPE_ARTICLE/index').default
  'bilibili/dynamic/DYNAMIC_TYPE_AV': typeof import('../ktr/template/bilibili/dynamic/DYNAMIC_TYPE_AV/index').default
  'bilibili/dynamic/DYNAMIC_TYPE_DRAW': typeof import('../ktr/template/bilibili/dynamic/DYNAMIC_TYPE_DRAW/index').default
  'bilibili/dynamic/DYNAMIC_TYPE_FORWARD': typeof import('../ktr/template/bilibili/dynamic/DYNAMIC_TYPE_FORWARD/index').default
  'bilibili/dynamic/DYNAMIC_TYPE_LIVE_RCMD': typeof import('../ktr/template/bilibili/dynamic/DYNAMIC_TYPE_LIVE_RCMD/index').default
  'bilibili/dynamic/DYNAMIC_TYPE_WORD': typeof import('../ktr/template/bilibili/dynamic/DYNAMIC_TYPE_WORD/index').default
  'bilibili/qrcodeImg': typeof import('../ktr/template/bilibili/qrcodeImg/index').default
  'bilibili/userlist': typeof import('../ktr/template/bilibili/userlist/index').default
  'bilibili/videoInfo': typeof import('../ktr/template/bilibili/videoInfo/index').default
  'douyin/article-work': typeof import('../ktr/template/douyin/article-work/index').default
  'douyin/comment': typeof import('../ktr/template/douyin/comment/index').default
  'douyin/dynamic': typeof import('../ktr/template/douyin/dynamic/index').default
  'douyin/favorite-list': typeof import('../ktr/template/douyin/favorite-list/index').default
  'douyin/image-work': typeof import('../ktr/template/douyin/image-work/index').default
  'douyin/live': typeof import('../ktr/template/douyin/live/index').default
  'douyin/mix': typeof import('../ktr/template/douyin/mix/index').default
  'douyin/musicinfo': typeof import('../ktr/template/douyin/musicinfo/index').default
  'douyin/qrcodeImg': typeof import('../ktr/template/douyin/qrcodeImg/index').default
  'douyin/recommend-list': typeof import('../ktr/template/douyin/recommend-list/index').default
  'douyin/user_profile': typeof import('../ktr/template/douyin/user_profile/index').default
  'douyin/userlist': typeof import('../ktr/template/douyin/userlist/index').default
  'douyin/video-work': typeof import('../ktr/template/douyin/video-work/index').default
  'kuaishou/comment': typeof import('../ktr/template/kuaishou/comment/index').default
  'kuaishou/qrcodeImg': typeof import('../ktr/template/kuaishou/qrcodeImg/index').default
  'other/changelog': typeof import('../ktr/template/other/changelog/index').default
  'other/handlerError': typeof import('../ktr/template/other/handlerError/index').default
  'other/help': typeof import('../ktr/template/other/help/index').default
  'other/live-photo-tip': typeof import('../ktr/template/other/live-photo-tip/index').default
  'other/qrlogin': typeof import('../ktr/template/other/qrlogin/index').default
  'other/runtime': typeof import('../ktr/template/other/runtime/index').default
  'other/settings': typeof import('../ktr/template/other/settings/index').default
  'other/updateHelp': typeof import('../ktr/template/other/updateHelp/index').default
  'other/verifyQr': typeof import('../ktr/template/other/verifyQr/index').default
  'other/version_warning': typeof import('../ktr/template/other/version_warning/index').default
  'statistics/global': typeof import('../ktr/template/statistics/global/index').default
  'statistics/group': typeof import('../ktr/template/statistics/group/index').default
  'xiaohongshu/comment': typeof import('../ktr/template/xiaohongshu/comment/index').default
  'xiaohongshu/noteInfo': typeof import('../ktr/template/xiaohongshu/noteInfo/index').default
  'xiaohongshu/qrcodeImg': typeof import('../ktr/template/xiaohongshu/qrcodeImg/index').default
}

/** 结构同一性而非互相可赋值：后者对 any、readonly 都会放行 */
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false

/** 约束成 never：违约时报错原文里直接带出是哪条路由 / 哪个键 */
type ExpectNever<T extends never> = T

type DriftedRoutes = {
  [R in ReactTemplateRoute]: R extends keyof TemplateDataMap & keyof TemplateDefinitionMap
    ? Equal<DataOf<TemplateDefinitionMap[R]>, TemplateDataMap[R]> extends true ? never : R
    : never
}[ReactTemplateRoute]

/**
 * 路由名的权威来源是 `REACT_TEMPLATE_ROUTES`（`Render()` 收窄用的就是它），不取自上面两张表自身。
 * `additional` 刻意写成必填可空，放宽成可选不会触发任何调用点诊断，只能靠这里钉住；releaseType 同理（channel-local）。
 */
export type TemplateDataMapChecks = [
  ExpectNever<Exclude<ReactTemplateRoute, keyof TemplateDataMap>>,
  ExpectNever<Exclude<keyof TemplateDataMap, ReactTemplateRoute>>,
  ExpectNever<Exclude<ReactTemplateRoute, keyof TemplateDefinitionMap>>,
  ExpectNever<Exclude<keyof TemplateDefinitionMap, ReactTemplateRoute>>,
  ExpectNever<DriftedRoutes>,
  ExpectNever<{} extends Pick<BilibiliDynamicData, 'additional'> ? 'additional' : never>,
  ExpectNever<{} extends Pick<NonNullable<PosterContext['version']>, 'releaseType'> ? 'ctx.releaseType' : never>,
  ExpectNever<{} extends Pick<RuntimeReportData['identity'], 'releaseType'> ? 'runtime.releaseType' : never>,
  ExpectNever<{} extends Pick<UpdateHelpData, 'releaseType'> ? 'updateHelp.releaseType' : never>
]
