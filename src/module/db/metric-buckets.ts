/**
 * `ParseMetricStats` 表的分桶定义与归档函数。
 *
 * 独占一个文件而不是并进 `./statistics`：聚合层和单测都要直接 import 这套桶定义，
 * 而 `@/module/db/index` 里有三个顶层 await，测试一旦静态 import 到它就会连锁炸十个
 * 无关单测（全挂在宿主 `lib/config/config.js`）。所以这里刻意保持**零 import**，
 * 任何层都能安全引用它而不会把 db 单例的初始化拖进来。
 */

/**
 * 解析过程里采到的量化指标。
 *
 * 只收「解析耗时」：作品时长、点赞数是内容属性而不是解析服务本身的表现，
 * 而且各平台单位并不统一（抖音毫秒、B站秒、快手/小红书拿不到），口径站不住。
 */
export type ParseMetric = 'duration'

/** 一个分桶，区间是左闭右开 */
export interface MetricBucket {
  /** 区间口径的标签，回答「这一档是什么范围」 */
  label: string
  /** 累计口径的标签，画累计曲线时用它 —— 「≤5s」可以直接读成「5 秒内跑完的占多少」 */
  upper: string
  /** 上界，本档收 `value < max` */
  max: number
}

/**
 * 各指标的分桶边界。`duration` 单位毫秒。
 *
 * 档位刻意拉到 `10min+`：只到 `30s+` 时，部署环境整体偏慢就会让所有数据掉进最后一格，
 * 累计曲线退化成「左边一长条 0%、右边直接 100%」，整张图作废。加密到 12 档是因为
 * 累计曲线要有足够折点，档太少那条线会变成几段直线；读侧会把两端没数据的档裁掉，
 * 所以档多不会让图变挤。
 */
export const METRIC_BUCKETS: Record<ParseMetric, MetricBucket[]> = {
  duration: [
    { label: '<0.5s', upper: '≤0.5s', max: 500 },
    { label: '0.5-1s', upper: '≤1s', max: 1000 },
    { label: '1-2s', upper: '≤2s', max: 2000 },
    { label: '2-3s', upper: '≤3s', max: 3000 },
    { label: '3-5s', upper: '≤5s', max: 5000 },
    { label: '5-10s', upper: '≤10s', max: 10000 },
    { label: '10-20s', upper: '≤20s', max: 20000 },
    { label: '20-30s', upper: '≤30s', max: 30000 },
    { label: '30-60s', upper: '≤60s', max: 60000 },
    { label: '1-3min', upper: '≤3min', max: 180000 },
    { label: '3-10min', upper: '≤10min', max: 600000 },
    // 兜底档没有上界，累计口径写「>10min」会被读成「100% 都超过 10 分钟」，所以写「全部」
    { label: '10min+', upper: '全部', max: Number.MAX_SAFE_INTEGER }
  ]
}

/**
 * 取数值落在哪个桶。
 * @param metric 指标名
 * @param value 原始数值
 * @returns 命中桶的 `label`；桶表被改空时返回空串
 */
export const resolveMetricBucket = (metric: ParseMetric, value: number): string => {
  const buckets = METRIC_BUCKETS[metric]
  const hit = buckets.find(bucket => value < bucket.max)
  if (hit) return hit.label

  // 落不进任何区间只有两种：超过最后一档上界，或 NaN / Infinity 这类脏数据（归第一档，宁可低估也不抛错）
  const fallback = Number.isFinite(value) ? buckets[buckets.length - 1] : buckets[0]
  // 桶表是本模块的常量，取不到桶只可能是它被误改空；返回空串让读侧裁掉，不让统计写入抛错
  return fallback?.label ?? ''
}

/** 指标分布的一行，群卡片与全局卡片共用 */
export interface ParseMetricBucketRow {
  /** 指标名 */
  metric: ParseMetric
  /** 分桶标签 */
  bucket: string
  /** 次数 */
  count: number
}
