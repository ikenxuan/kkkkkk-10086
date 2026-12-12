import type { ConfigType } from '../../../types/config'
import type { NumberValidationRule } from './types'
import { getValue, includesValue, isConfigRecord, toPathKey } from './utils'

const getNumberError = (value: unknown, rule: NumberValidationRule): string => {
  const numberValue = Number(value)

  if (!Number.isFinite(numberValue)) {
    return `${rule.label} 必须是数字`
  }

  if (rule.min !== undefined && numberValue < rule.min) {
    return rule.error || `${rule.label} 不能小于 ${rule.min}`
  }

  if (rule.max !== undefined && numberValue > rule.max) {
    return rule.error || `${rule.label} 不能大于 ${rule.max}`
  }

  return ''
}

const addNumberValidation = (errors: Record<string, string>, config: ConfigType, rule: NumberValidationRule) => {
  if (rule.disabled) return
  const rawValue = getValue<unknown>(config, rule.path, undefined)
  if (rawValue === undefined) return
  const error = getNumberError(rawValue, rule)
  if (error) errors[toPathKey(rule.path)] = error
}

const isValidGroupBinding = (value: unknown): value is string => {
  return typeof value === 'string' && /.+:.+/.test(value)
}

const validatePushList = (errors: Record<string, string>, key: 'douyin' | 'bilibili', items: unknown) => {
  if (!Array.isArray(items)) {
    errors[`pushlist.${key}`] = `${key} 推送列表必须是数组`
    return
  }

  const invalidIndex = items.findIndex((item) => {
    if (!isConfigRecord(item)) return true
    const groupId = item.group_id
    const requiredId = key === 'douyin' ? item.short_id : item.host_mid

    if (requiredId === undefined || requiredId === null || String(requiredId).trim() === '') {
      return true
    }

    // 允许 group_id 为空数组：删掉最后一个推送目标是合法中间状态，不应阻塞整份配置的保存
    return !Array.isArray(groupId) || groupId.some((value) => !isValidGroupBinding(value))
  })

  if (invalidIndex >= 0) {
    errors[`pushlist.${key}`] = `${key} 推送列表第 ${invalidIndex + 1} 项缺少必填 UID/抖音号，或 group_id 未使用「群号:机器人账号」格式`
  }
}

/**
 * 校验配置面板当前值，返回以配置路径为 key 的错误信息。
 *
 * @param config 当前编辑中的完整配置对象。
 */
export const validateConfig = (config: ConfigType | null): Record<string, string> => {
  if (!config) return {}

  const errors: Record<string, string> = {}
  const appLivePhotoMode = getValue<string>(config, ['app', 'livePhotoMode'], 'video_and_livephoto')
  const amagiApiServerMount = getValue<boolean>(config, ['amagi', 'APIServerMount'], false)
  const appVideoSendMode = getValue<string>(config, ['app', 'videoSendMode'], 'file')
  const appUseGroupFile = getValue<boolean>(config, ['app', 'usegroupfile'], false)
  const appUseFileLimit = getValue<boolean>(config, ['app', 'usefilelimit'], false)
  const appCompress = getValue<boolean>(config, ['app', 'compress'], false)
  const appDownloadThrottle = getValue<boolean>(config, ['app', 'downloadThrottle'], false)
  const appDownloadAutoReduce = getValue<boolean>(config, ['app', 'downloadAutoReduce'], false)
  const proxyEnabled = getValue<boolean>(config, ['amagi', 'proxy', 'switch'], false)
  const douyinEnabled = getValue<boolean>(config, ['douyin', 'switch'], false)
  const douyinSendContent = getValue<string[]>(config, ['douyin', 'sendContent'], [])
  const douyinBurnDanmaku = getValue<boolean>(config, ['douyin', 'burnDanmaku'], false)
  const douyinVideoQuality = getValue<string>(config, ['douyin', 'videoQuality'], 'adapt')
  const douyinPushEnabled = getValue<boolean>(config, ['douyin', 'push', 'switch'], false)
  const douyinPushQuality = getValue<string>(config, ['douyin', 'push', 'pushVideoQuality'], 'adapt')
  const bilibiliEnabled = getValue<boolean>(config, ['bilibili', 'switch'], false)
  const bilibiliSendContent = getValue<string[]>(config, ['bilibili', 'sendContent'], [])
  const bilibiliBurnDanmaku = getValue<boolean>(config, ['bilibili', 'burnDanmaku'], false)
  const bilibiliVideoQuality = getValue<number>(config, ['bilibili', 'videoQuality'], 0)
  const bilibiliPushEnabled = getValue<boolean>(config, ['bilibili', 'push', 'switch'], false)
  const bilibiliPushParsedynamic = getValue<boolean>(config, ['bilibili', 'push', 'parsedynamic'], false)
  const bilibiliPushQuality = getValue<number>(config, ['bilibili', 'push', 'pushVideoQuality'], 0)
  const kuaishouEnabled = getValue<boolean>(config, ['kuaishou', 'switch'], false)
  const kuaishouComment = getValue<boolean>(config, ['kuaishou', 'comment'], false)
  const xiaohongshuEnabled = getValue<boolean>(config, ['xiaohongshu', 'switch'], false)
  const xiaohongshuSendContent = getValue<string[]>(config, ['xiaohongshu', 'sendContent'], [])
  const xiaohongshuVideoQuality = getValue<string>(config, ['xiaohongshu', 'videoQuality'], 'adapt')

  const numberRules: NumberValidationRule[] = [
    { path: ['app', 'renderScale'], label: '渲染精度', min: 50, max: 200 },
    { path: ['app', 'ambientCover', 'coverOpacity'], label: '封面氛围强度', min: 0, max: 1 },
    { path: ['app', 'ambientCover', 'overlayEdgeOpacity'], label: '氛围压色（顶部/底部）', min: 0, max: 1 },
    { path: ['app', 'ambientCover', 'overlayMiddleOpacity'], label: '氛围压色（中间带）', min: 0, max: 1 },
    { path: ['app', 'RenderWaitTime'], label: '渲染图片的等待时间', min: 0 },
    {
      path: ['app', 'multiPageHeight'],
      label: '分页渲染时，每页的高度',
      min: 1000,
      max: 20000,
      disabled: !getValue<boolean>(config, ['app', 'multiPageRender'], true),
      error: '请输入一个范围在 1000 到 20000 之间的数字'
    },
    {
      path: ['amagi', 'APIServerPort'],
      label: 'API服务端口',
      min: 1024,
      max: 65535,
      disabled: amagiApiServerMount,
      error: '请输入一个范围在 1024 到 65535 之间的数字'
    },
    {
      path: ['app', 'groupfilevalue'],
      label: '群文件上传阈值',
      min: 1,
      disabled: !appUseGroupFile || appVideoSendMode === 'base64'
    },
    { path: ['app', 'filelimit'], label: '视频拦截阈值', min: 1, disabled: !appUseFileLimit },
    { path: ['app', 'compresstrigger'], label: '压缩触发阈值', min: 1, disabled: !appCompress },
    { path: ['app', 'compressvalue'], label: '压缩后的值', min: 1, disabled: !appCompress },
    {
      path: ['app', 'downloadMaxSpeed'],
      label: '最大下载速度',
      min: 1,
      max: 1000,
      disabled: !appDownloadThrottle,
      error: '请输入一个范围在 1 到 1000 之间的数字'
    },
    {
      path: ['app', 'downloadMinSpeed'],
      label: '最低下载速度',
      min: 0.1,
      max: 100,
      disabled: !appDownloadThrottle || !appDownloadAutoReduce,
      error: '请输入一个范围在 0.1 到 100 之间的数字'
    },
    {
      path: ['amagi', 'timeout'],
      label: '请求超时时间',
      min: 1000,
      max: 300000,
      error: '请输入一个范围在 1000 到 300000 之间的数字'
    },
    {
      path: ['amagi', 'proxy', 'port'],
      label: '代理端口',
      min: 1,
      max: 65535,
      disabled: !proxyEnabled,
      error: '请输入一个范围在 1 到 65535 之间的数字'
    },
    {
      path: ['douyin', 'numcomment'],
      label: '评论解析数量',
      min: 1,
      disabled: !douyinEnabled || !includesValue(douyinSendContent, 'comment')
    },
    {
      path: ['douyin', 'subCommentLimit'],
      label: '次级评论解析数量',
      min: 1,
      max: 20,
      disabled: !douyinEnabled || !includesValue(douyinSendContent, 'comment')
    },
    {
      path: ['douyin', 'maxAutoVideoSize'],
      label: '视频体积上限（MB）',
      min: 1,
      max: 20000,
      disabled: !douyinEnabled || douyinVideoQuality !== 'adapt'
    },
    {
      path: ['douyin', 'danmakuOpacity'],
      label: '弹幕透明度',
      min: 0,
      max: 100,
      disabled: !douyinEnabled || !douyinBurnDanmaku
    },
    {
      path: ['douyin', 'push', 'pushMaxAutoVideoSize'],
      label: '推送视频体积上限（MB）',
      min: 1,
      max: 20000,
      disabled: !douyinPushEnabled || douyinPushQuality !== 'adapt'
    },
    {
      path: ['bilibili', 'numcomment'],
      label: '评论解析数量',
      min: 1,
      disabled: !bilibiliEnabled || !includesValue(bilibiliSendContent, 'comment')
    },
    {
      path: ['bilibili', 'maxAutoVideoSize'],
      label: '视频体积上限（MB）',
      min: 1,
      max: 20000,
      disabled: !bilibiliEnabled || Number(bilibiliVideoQuality) !== 0
    },
    {
      path: ['bilibili', 'danmakuOpacity'],
      label: '弹幕透明度',
      min: 0,
      max: 100,
      disabled: !bilibiliEnabled || !bilibiliBurnDanmaku
    },
    {
      path: ['bilibili', 'push', 'pushMaxAutoVideoSize'],
      label: '视频动态的视频体积上限（MB）',
      min: 1,
      max: 20000,
      disabled: !bilibiliPushEnabled || !bilibiliPushParsedynamic || Number(bilibiliPushQuality) !== 0
    },
    { path: ['kuaishou', 'numcomment'], label: '评论解析数量', min: 1, disabled: !kuaishouEnabled || !kuaishouComment },
    {
      path: ['xiaohongshu', 'numcomment'],
      label: '评论解析数量',
      min: 1,
      disabled: !xiaohongshuEnabled || !includesValue(xiaohongshuSendContent, 'comment')
    },
    {
      path: ['xiaohongshu', 'subCommentLimit'],
      label: '子评论请求数量',
      min: 2,
      max: 20,
      disabled: !xiaohongshuEnabled || !includesValue(xiaohongshuSendContent, 'comment')
    },
    {
      path: ['xiaohongshu', 'maxAutoVideoSize'],
      label: '视频体积上限（MB）',
      min: 1,
      max: 20000,
      disabled: !xiaohongshuEnabled || xiaohongshuVideoQuality !== 'adapt'
    },
    // 本仓独有数值项校验（与锅巴 schema 区间对齐）
    { path: ['local', 'app', 'parseConcurrency'], label: '解析并发数', min: 1, max: 16 },
    { path: ['local', 'app', 'cache', 'orphanHours'], label: '缓存孤儿时限', min: 1, max: 720 },
    { path: ['local', 'app', 'cache', 'legacyHours'], label: '缓存历史时限', min: 1, max: 2160 },
    { path: ['local', 'app', 'cache', 'mediaMinutes'], label: '媒体保留时长', min: 1, max: 1440 },
    { path: ['local', 'app', 'cache', 'maxFiles'], label: '缓存文件上限', min: 10, max: 100000 },
    { path: ['local', 'app', 'cache', 'maxSizeMB'], label: '缓存容量上限', min: 16, max: 10240 },
    { path: ['local', 'app', 'cache', 'sweepMinutes'], label: '缓存清扫间隔', min: 1, max: 1440 },
    { path: ['local', 'app', 'cache', 'debugHours'], label: '调试保留时长', min: 1, max: 168 },
    { path: ['local', 'app', 'cache', 'debugMaxFiles'], label: '调试文件上限', min: 1, max: 1000 },
    { path: ['local', 'app', 'cache', 'debugMaxSizeMB'], label: '调试容量上限', min: 1, max: 1024 },
    { path: ['local', 'upload', 'downloadConcurrency'], label: '下载连接预算', min: 2, max: 16 },
    {
      path: ['local', 'upload', 'downloadSlowSustain'],
      label: '低速持续判定窗口',
      min: 2,
      max: 600,
      disabled: !getValue<boolean>(config, ['local', 'upload', 'downloadSlowRestart'], true)
    },
    {
      path: ['local', 'upload', 'downloadSlowDiskRatio'],
      label: '写盘背压占比阈值',
      min: 0.05,
      max: 0.95,
      disabled: !getValue<boolean>(config, ['local', 'upload', 'downloadSlowRestart'], true)
    },
    {
      path: ['local', 'upload', 'downloadExternalMinSize'],
      label: '外部下载器体积门槛',
      min: 8,
      max: 114514,
      disabled: getValue<string>(config, ['local', 'upload', 'downloadExternalTool'], 'off') === 'off'
    },
    { path: ['local', 'douyin', 'subCommentDepth'], label: '次级评论嵌套深度', min: 0, max: 10 },
    { path: ['local', 'douyin', 'live', 'maxDuration'], label: '单次录制最长时长', min: 1, max: 7200 },
    { path: ['local', 'bilibili', 'live', 'maxDuration'], label: '单次录制时长上限', min: 1, max: 7200 },
    {
      path: ['local', 'kuaishou', 'numcomment'],
      label: '快手评论数量',
      min: 0,
      max: 30,
      disabled: !kuaishouEnabled || !getValue<boolean>(config, ['local', 'kuaishou', 'comment'], false)
    }
  ]

  numberRules.forEach((rule) => addNumberValidation(errors, config, rule))

  if (appLivePhotoMode === 'video_only') {
    delete errors['app.livePhotoSystem']
  }

  validatePushList(errors, 'douyin', config.pushlist?.douyin || [])
  validatePushList(errors, 'bilibili', config.pushlist?.bilibili || [])

  return errors
}
