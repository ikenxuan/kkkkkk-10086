import { CircleCheck, TriangleAlert } from 'lucide-react'
import React from 'react'
import ReactMarkdown from 'react-markdown'

import { DefaultLayout, RELEASE_TYPE_LABEL } from '../../../components/DefaultLayout'
import type { PosterProps } from '../../../types/ctx'
import { isDark as isDarkMode } from '../../../../utils/theme'
import type { RuntimeReportData } from './types'

/**
 * `#kkk版本` 运行环境诊断海报。
 *
 * 面向手机端看图场景：1440px 画布在手机上约缩小 3.7 倍，字号按「手机直读」校准 ——
 * 数值 60px（屏显 ≈16px）、元信息 32px、正文 44px，不放大图片即可读完。
 *
 * 弥散信息海报 · 技术规格铭牌：纯底色 + 三片弥散光 + 高对比离散噪点，全部元素无边框，
 * 只靠字号、字重与留白分区。超大版本号是唯一视觉中心；各节都是「序号 + 英文小标签 + 数值」
 * 的参数面板，数值全节单字体 sans，mono 只用于序号、机器元信息与主机名；不画进度条，数值即信息。
 * 深色主题为紫罗兰 → 品红 → 琥珀橙弥散；浅色主题为 #271151 / #9754c7 / #deacf5 同色系紫，避免多色对撞。
 *
 * 「配置健康」与「并发与缓存」两节是本仓独有的，数字全部由 core 预先格式化（百分数文本、
 * 中文桶名、档位明细都已拼好），本组件只排版。
 */

/** 两栏参数面板每格的宽度：正文整宽 1264（1440 画布减 main 的 px-22 两侧）按 gap-x-12 均分后取整 */
const SPEC_CELL_WIDTH = 600

/** 参数格数值的基准字号：手机端缩小 3.7 倍后约 16px，正好是主正文下限 */
const SPEC_VALUE_BASE = 60

/** 参数格数值缩到这里就不再缩，剩下的交给 line-clamp-2 */
const SPEC_VALUE_MIN = 32

/** 参数格数值的负字距：同一个常量既写进 `letterSpacing` 又喂给字宽估算，调字距不可能漏调估算 */
const SPEC_VALUE_TRACKING = -0.02

/** 字宽估算：CJK 占满 1em，拉丁按 bold sans 近似 0.55em，`trackingEm` 的字距按每字一份计入 */
const estimateUnits = (text: string, trackingEm: number): number => {
  let units = 0
  for (const ch of text) units += (ch.charCodeAt(0) > 0x2e80 ? 1 : 0.55) + trackingEm
  return units
}

/**
 * 数值字号自适应：估算宽度超出这一格可用宽度就按比例缩小，到 `min` 为止；仍超宽的部分交给调用点的 line-clamp-2。
 *
 * 负字距必须计入，否则刚好放得下的数值会被白缩一截。em 制字距随字号等比缩放，折进 em 字宽后
 * 按比例缩那一步仍精确；字距与 `letterSpacing` 取调用点同一个常量，不在这里写死。
 *
 * @param text 要排的文本，必须和真正渲染出去的那一串逐字一致
 * @param base 排得下时用的基准字号
 * @param min 缩到这里就不再缩，再小手机上直接读不出来
 * @param width 这一格能用的宽度
 * @param trackingEm 这一格的字距（em），必须和同一元素上生效的 `letterSpacing` 同源
 * @returns 可直接写进行内 `fontSize` 的像素数
 */
const fitValueSize = (text: string, base: number, min: number, width: number, trackingEm: number): number => {
  const estimated = estimateUnits(text, trackingEm) * base
  if (estimated <= width) return base
  return Math.max(min, Math.floor((width / estimated) * base))
}
interface SpecRowProps {
  index: string
  label: string
  value: string
  meta?: React.ReactNode
  accentText: string
}

/** 规格铭牌行：序号（accent mono）+ 英文标签 + 自适应数值（全节单字体 sans）+ 机器元信息（mono 32px） */
const SpecRow = ({ index, label, value, meta, accentText }: SpecRowProps) => (
  <div className="min-w-0">
    <div className="flex items-baseline gap-5">
      <span className="font-mono text-[26px] font-bold" style={{ color: accentText }}>
        {index}
      </span>
      <span className="text-[30px] font-bold tracking-[0.24em] text-foreground/40">{label}</span>
    </div>
    <div
      className="mt-2 line-clamp-2 wrap-break-word font-bold leading-[1.2] text-foreground"
      style={{
        fontSize: fitValueSize(value, SPEC_VALUE_BASE, SPEC_VALUE_MIN, SPEC_CELL_WIDTH, SPEC_VALUE_TRACKING),
        letterSpacing: `${SPEC_VALUE_TRACKING}em`
      }}
    >
      {value}
    </div>
    {/* 本仓并发计数随运行时长涨位数，nowrap 会顶进相邻一栏，所以 meta 允许按 `·` 处换行 */}
    {meta !== undefined && <div className="mt-2 wrap-break-word font-mono text-[32px] font-semibold text-foreground/40">{meta}</div>}
  </div>
)

interface SpecItem {
  index: string
  label: string
  value: string
  meta?: string
}

interface ListRowProps {
  name: string
  detail: string
  value?: string
  /** 主机名走 mono 并承担截断；其余行名字短而明细长，截断落在明细上 */
  host?: boolean
  /** 测失败的那行整体压暗：它的 speed 是「不可用」而不是一个数，同样颜色会被读成「这个节点很慢」而不是「测不通」 */
  dim?: boolean
  accentText: string
}

/** 测速失败行的压暗色，深浅主题都读得出是「灰掉了」 */
const DIM_TEXT = 'rgba(127,127,127,0.55)'

/** 明细清单行：名字 + 机器明细 + 右端数值，占用直接写成数字 */
const ListRow = ({ name, detail, value, host, dim, accentText }: ListRowProps) => (
  <div className="flex items-baseline justify-between gap-10">
    <span
      // 打底色写成 class 而不是留空：留空会去继承祖先颜色，和别的清单行的 `text-foreground/72` 对不齐
      className={`${host ? 'min-w-0 flex-1 truncate font-mono text-[32px]' : 'shrink-0 whitespace-nowrap text-[36px]'} font-bold text-foreground/72`}
      style={dim ? { color: DIM_TEXT } : undefined}
    >
      {name}
    </span>
    <span
      className={`${host ? 'shrink-0' : 'min-w-0 flex-1 truncate text-right'} whitespace-nowrap font-mono text-[30px] font-semibold text-foreground/40`}
      style={dim ? { color: DIM_TEXT } : undefined}
    >
      {detail}
    </span>
    {value !== undefined && (
      <span className="shrink-0 whitespace-nowrap text-right text-[40px] font-bold" style={{ color: dim ? DIM_TEXT : accentText }}>
        {value}
      </span>
    )}
  </div>
)

/** 清单小节的标签：与 SpecRow 的英文标签同字号同字距，只是不带序号 */
const LIST_LABEL_CLASS = 'text-[30px] font-bold tracking-[0.24em] text-foreground/40'

/** 清单为空时的占位文案 */
const LIST_EMPTY_CLASS = 'mt-6 whitespace-nowrap text-[40px] font-bold text-foreground/45'

export const RuntimeReport: React.FC<PosterProps<RuntimeReportData>> = React.memo((props) => {
  const { data } = props
  const isDark = isDarkMode(props.ctx)
  const cache = data.concurrency.cache
  const download = data.concurrency.download
  const cdn = data.concurrency.cdn
  const parse = data.concurrency.parse
  const configHealth = data.configHealth
  const releaseType = data.identity.releaseType
  const releaseLabel = releaseType && (RELEASE_TYPE_LABEL[releaseType] ?? releaseType)
  // 本仓 karinVersion 是「宿主名 + 宿主版本」而非纯版本号（上游 Karin 是），前缀 v 会粘成 vTRSS-Yunzai，所以原样印
  const hostVersion = data.identity.karinVersion
  const buildStatus =
    data.build.state === 'matched'
      ? { label: '构建信息一致', icon: <CircleCheck className="h-10 w-10" />, color: '#22c55e' }
      : data.build.state === 'mismatched'
        ? { label: '构建信息不一致', icon: <TriangleAlert className="h-10 w-10" />, color: '#f59e0b' }
        : { label: '未找到构建信息', icon: <TriangleAlert className="h-10 w-10" />, color: '#94a3b8' }

  const palette = isDark
    ? {
        background: '#0d0a1c',
        glowPrimary: 'rgba(139, 92, 246, 0.34)',
        glowSecondary: 'rgba(217, 70, 239, 0.22)',
        glowWarm: 'rgba(251, 146, 60, 0.20)',
        versionGlow: 'radial-gradient(ellipse at center, rgba(167, 139, 250, 0.30) 0%, rgba(240, 171, 252, 0.15) 50%, transparent 75%)',
        versionInk: '#f6f3ff',
        versionAccent: '#fdba74',
        accentText: '#c4b5fd',
        tagBg: 'rgba(139, 92, 246, 0.12)',
        tagText: '#c4b5fd',
        statusDot: '#c4b5fd',
        dotGlow: '0 0 28px rgba(192, 132, 252, 0.85)',
        bgWord: '#ede9fe',
        noteHeading: '#f5f3ff',
        noteBody: 'rgba(240, 237, 255, 0.72)',
        noteStrong: '#ffffff',
        noteCodeBg: 'rgba(139, 92, 246, 0.16)',
        noteCodeText: '#c4b5fd',
        noteLink: '#c4b5fd',
        noteBulletClass: 'before:bg-violet-400/70',
        warnText: '#fbbf24',
        noiseOpacity: 0.16
      }
    : {
        background: '#f7f1fe',
        glowPrimary: 'rgba(151, 84, 199, 0.30)',
        glowSecondary: 'rgba(222, 172, 245, 0.55)',
        glowWarm: 'rgba(250, 211, 22, 0.38)',
        versionGlow: 'radial-gradient(ellipse at center, rgba(222, 172, 245, 0.50) 0%, rgba(250, 211, 22, 0.16) 55%, transparent 78%)',
        versionInk: '#271151',
        versionAccent: '#9754c7',
        accentText: '#9754c7',
        tagBg: 'rgba(151, 84, 199, 0.10)',
        tagText: '#7a3db0',
        statusDot: '#9754c7',
        dotGlow: '0 0 26px rgba(151, 84, 199, 0.55)',
        bgWord: '#271151',
        noteHeading: '#271151',
        noteBody: 'rgba(39, 17, 81, 0.70)',
        noteStrong: '#271151',
        noteCodeBg: 'rgba(151, 84, 199, 0.10)',
        noteCodeText: '#7a3db0',
        noteLink: '#7a3db0',
        noteBulletClass: 'before:bg-[#9754c7]/70',
        warnText: '#8a5a06',
        noiseOpacity: 0.12
      }

  const pluginVersion = data.identity.pluginVersion
  // 版本号长度自适应字号：金丝雀长版本（26+ 字符）在 1440 画布内不破版
  const heroSize = pluginVersion.length <= 9 ? 200 : pluginVersion.length <= 14 ? 152 : pluginVersion.length <= 20 ? 112 : 80

  const specs: SpecItem[] = [
    { index: '01', label: 'OS', value: data.runtime.os, meta: `${data.runtime.platform} · ${data.runtime.arch}` },
    { index: '02', label: 'ADAPTER', value: data.adapter.name, meta: `v${data.adapter.version}` },
    { index: '03', label: 'Yunzai 版本', value: hostVersion },
    { index: '04', label: 'NODE', value: data.runtime.nodeVersion },
    { index: '05', label: 'CPU', value: data.resources.cpuModel, meta: `${data.resources.cpuCores} 核心` },
    { index: '06', label: 'MEMORY', value: data.resources.memoryUsagePercent, meta: `${data.resources.usedMemory} / ${data.resources.totalMemory}` }
  ]

  const concurrencySpecs: SpecItem[] = [
    {
      index: '01',
      label: 'CACHE HIT',
      value: cache.enabled && cache.sampled ? cache.hitRate : cache.enabled ? '尚未产生请求' : '已关闭',
      meta: cache.enabled && cache.sampled ? `命中 ${cache.hits} · 合并 ${cache.coalesced} · 未命中 ${cache.misses}` : undefined
    },
    {
      index: '02',
      label: 'CACHE ENTRIES',
      value: `${cache.entries} / ${cache.capacity}`,
      meta: `失败缓存 ${cache.negativeEntries} · 进行中 ${cache.inflight}`
    },
    {
      index: '03',
      label: 'PARSE QUEUE',
      // 分母就是并发上限；未登记时四个数全是 0，画 0 / 0 会被读成「上限为零」
      value: parse.available ? `${parse.running} / ${parse.concurrency}` : '未初始化',
      meta: parse.available ? `排队 ${parse.queued} · 在办 ${parse.pending}` : '并发上限 —'
    },
    {
      index: '04',
      label: 'CDN',
      value: `${cdn.hosts} 个主机`,
      meta: `地址簿记着 ${cdn.resources} 份资源`
    }
  ]

  return (
    <DefaultLayout ctx={props.ctx} className="relative min-h-455 overflow-hidden" style={{ backgroundColor: palette.background }}>
      <div className="pointer-events-none absolute inset-0 z-0 overflow-hidden">
        <div
          className="absolute -left-130 -top-120 h-337.5 w-375 rounded-full blur-[230px]"
          style={{ background: `radial-gradient(ellipse at center, ${palette.glowPrimary} 0%, transparent 70%)` }}
        />
        <div
          className="absolute -right-130 top-[30%] h-312.5 w-300 rounded-full blur-[240px]"
          style={{ background: `radial-gradient(ellipse at center, ${palette.glowSecondary} 0%, transparent 72%)` }}
        />
        <div
          className="absolute -bottom-120 -left-80 h-287.5 w-337.5 rounded-full blur-[260px]"
          style={{ background: `radial-gradient(ellipse at center, ${palette.glowWarm} 0%, transparent 72%)` }}
        />
        <div
          className="absolute left-115 top-200 select-none text-[400px] -rotate-90 font-bold leading-none tracking-[-0.06em] opacity-[0.03]"
          style={{ color: palette.bgWord }}
        >
          RUNTIME
        </div>
      </div>

      {/* 高对比离散噪点层（与 Help 模板同源：feComponentTransfer 离散化为纯黑白颗粒） */}
      <div className="pointer-events-none absolute inset-0 z-0" style={{ opacity: palette.noiseOpacity }}>
        <svg className="h-full w-full" xmlns="http://www.w3.org/2000/svg">
          <filter id="runtimeReportNoise" x="0%" y="0%" width="100%" height="100%">
            <feTurbulence type="fractalNoise" baseFrequency="0.8" numOctaves="1" stitchTiles="stitch" result="noise" />
            <feColorMatrix type="saturate" values="0" result="gray" />
            <feComponentTransfer>
              <feFuncR type="discrete" tableValues="0 1" />
              <feFuncG type="discrete" tableValues="0 1" />
              <feFuncB type="discrete" tableValues="0 1" />
            </feComponentTransfer>
          </filter>
          <rect width="100%" height="100%" filter="url(#runtimeReportNoise)" />
        </svg>
      </div>

      <main className="relative z-10 px-22 pb-16 pt-20">
        <header className="flex items-center justify-between gap-12">
          <div className="flex items-center gap-4">
            <span className="h-4 w-4 rounded-full" style={{ background: palette.statusDot, boxShadow: palette.dotGlow }} />
            {/* 列宽按内容收缩，截图克隆舍入宽度后会折行，所以禁止换行 */}
            <span className="whitespace-nowrap text-[30px] font-bold tracking-[0.28em] text-foreground/44">运行诊断 · RUNTIME REPORT</span>
          </div>
          {releaseLabel && (
            <span
              className="whitespace-nowrap rounded-full px-7 py-2.5 text-[28px] font-bold tracking-[0.14em]"
              style={{ background: palette.tagBg, color: palette.tagText }}
            >
              {releaseLabel}
            </span>
          )}
        </header>

        <section className="relative mt-24">
          <div
            className="pointer-events-none absolute -left-16 -top-24 h-105 w-205 rounded-full blur-[150px]"
            style={{ background: palette.versionGlow }}
          />
          <div className="relative whitespace-nowrap font-mono text-[34px] font-bold text-foreground/46">{data.identity.pluginName}</div>
          <div
            className="relative mt-5 whitespace-nowrap font-mono font-bold leading-none tracking-[-0.08em]"
            style={{ color: palette.versionInk, fontSize: heroSize }}
          >
            {/* 前缀跟着数字一起缩：写死像素的话，长版本号落到小档时这个 v 会反过来比版本号本身还高 */}
            <span className="mr-4 text-[0.32em]" style={{ color: palette.versionAccent }}>
              v
            </span>
            {pluginVersion}
          </div>
          <div className="relative mt-10 flex flex-wrap items-center gap-x-7 gap-y-3">
            <span className="flex items-center gap-3 whitespace-nowrap text-[30px] font-bold" style={{ color: buildStatus.color }}>
              {buildStatus.icon}
              {buildStatus.label}
            </span>
            <span className="whitespace-nowrap font-mono text-[30px] font-semibold text-foreground/30">
              构建 {data.build.shortCommitHash ?? '未知'} · {data.build.buildTime ?? '时间未知'}
            </span>
          </div>
        </section>

        {/* 配置告警排在环境摘要之前：这是整张卡上唯一一处「你需要动手」的信息，排在后面就等于要用户滚过五屏才看见自己的配置没生效；全部正常时整段不画 */}
        {configHealth.degraded ? (
          <section className="relative mt-40" style={{ color: palette.warnText }}>
            <div className="text-[32px] font-bold tracking-[0.28em]">配置健康 · CONFIG HEALTH</div>
            <div className="mt-10 flex items-start gap-7">
              <TriangleAlert className="mt-2 h-14 w-14 shrink-0" />
              <div className="min-w-0 flex-1">
                <div className="text-[44px] font-bold leading-tight">{configHealth.files.length} 份配置正在退回默认值</div>
                <div className="mt-3 text-[34px] font-semibold leading-[1.55] opacity-70">
                  这些文件解析失败，里面写的设置全部没有生效。插件不会自动覆盖它们（覆盖会清掉你写的内容），
                  改好或删掉后重启才会恢复。
                </div>
              </div>
            </div>
            <div className="mt-14 space-y-12">
              {configHealth.files.map((entry, i) => (
                <div key={`${entry.origin}/${entry.file}`} className="min-w-0">
                  <div className="flex items-baseline gap-5">
                    <span className="font-mono text-[26px] font-bold">{String(i + 1).padStart(2, '0')}</span>
                    <span className="text-[30px] font-bold tracking-[0.24em] opacity-70">{entry.origin}</span>
                  </div>
                  <div className="mt-2 wrap-break-word text-[60px] font-bold leading-[1.2] tracking-[-0.02em]">{entry.file}</div>
                  {/* 原因是 YAML 解析器的英文报错，长度不可控，这一格允许换行而不 truncate：截断后剩下的半句对定位行号毫无用处，而行号往往就在被截掉的那半截里 */}
                  <div className="mt-2 wrap-break-word font-mono text-[32px] font-semibold leading-[1.45] opacity-70">{entry.reason}</div>
                </div>
              ))}
            </div>
          </section>
        ) : null}

        <section className="relative mt-40">
          <div className="text-[32px] font-bold tracking-[0.28em]" style={{ color: palette.accentText }}>
            环境摘要 · SNAPSHOT
          </div>

          <div className="mt-16 grid grid-cols-2 gap-x-12 gap-y-16">
            {specs.map(spec => (
              <SpecRow key={spec.index} {...spec} accentText={palette.accentText} />
            ))}
          </div>
        </section>

        <section className="relative mt-40">
          <div className="text-[32px] font-bold tracking-[0.28em]" style={{ color: palette.accentText }}>
            并发与缓存 · CONCURRENCY
          </div>

          <div className="mt-16 grid grid-cols-2 gap-x-12 gap-y-16">
            {concurrencySpecs.map(spec => (
              <SpecRow key={spec.index} {...spec} accentText={palette.accentText} />
            ))}
          </div>

          {cache.enabled && cache.sampled ? (
            <div className="mt-20">
              <div className={LIST_LABEL_CLASS}>缓存档位</div>
              <div className="mt-8 space-y-7">
                {cache.tiers.map(tier => (
                  <ListRow key={tier.label} name={tier.label} detail={tier.detail} value={tier.hitRate} accentText={palette.accentText} />
                ))}
              </div>
            </div>
          ) : null}

          <div className="mt-20">
            <div className={LIST_LABEL_CLASS}>下载额度占用 · 每桶上限 {download.limit}</div>
            {download.buckets.length > 0 ? (
              <div className="mt-8 space-y-7">
                {download.buckets.map(bucket => (
                  <ListRow
                    key={bucket.label}
                    name={bucket.label}
                    detail={`排队 ${bucket.queued}`}
                    value={`${bucket.running} / ${download.limit}`}
                    accentText={palette.accentText}
                  />
                ))}
              </div>
            ) : (
              <div className={LIST_EMPTY_CLASS}>暂无下载任务</div>
            )}
          </div>

          <div className="mt-20">
            <div className={LIST_LABEL_CLASS}>CDN 惩罚期</div>
            {/* 两张小表分开判空：地址簿一直在记，而测速缓存只在开了 `bilibiliCdnProbe` 后才有内容；合成一个判空会让「开着测速但还没有节点坏过」画成一整块「暂无异常」，把测速结果一起藏掉 */}
            {cdn.penalized.length > 0 ? (
              <div className="mt-8 space-y-7">
                {cdn.penalized.map(entry => (
                  <ListRow
                    key={entry.host}
                    host
                    name={entry.host}
                    detail={`${entry.reason} ×${entry.failures} · 还避 ${entry.remaining}`}
                    accentText={palette.accentText}
                  />
                ))}
              </div>
            ) : (
              <div className={LIST_EMPTY_CLASS}>没有节点在惩罚期</div>
            )}

            {cdn.probes.length > 0 ? (
              <>
                <div className={`mt-16 ${LIST_LABEL_CLASS}`}>CDN 测速缓存 · {cdn.probedHosts} 个主机</div>
                <div className="mt-8 space-y-7">
                  {cdn.probes.map(probe => (
                    <ListRow
                      key={probe.host}
                      host
                      dim={!probe.ok}
                      name={probe.host}
                      detail={`TTFB ${probe.ttfb}`}
                      value={probe.speed}
                      accentText={palette.accentText}
                    />
                  ))}
                </div>
              </>
            ) : null}
          </div>
        </section>

        <section className="relative mt-40">
          <div className="flex flex-wrap items-baseline gap-x-8 gap-y-3">
            <div className="text-[32px] font-bold tracking-[0.28em]" style={{ color: palette.accentText }}>
              本版变更 · RELEASE NOTES
            </div>
            <div className="text-[28px] font-semibold text-foreground/30">仅展示当前版本</div>
          </div>

          {data.releaseNotes.available ? (
            <div className="runtime-release-notes relative mt-14">
              <ReactMarkdown
                components={{
                  h2: ({ children }) => (
                    <h2 className="mb-12 whitespace-nowrap text-[56px] font-bold leading-tight" style={{ color: palette.noteStrong }}>
                      {children}
                    </h2>
                  ),
                  h3: ({ children }) => (
                    <h3
                      className="mb-6 mt-12 flex items-center gap-6 whitespace-nowrap text-[44px] font-bold leading-tight"
                      style={{ color: palette.noteHeading }}
                    >
                      <span className="h-3 w-14 shrink-0 rounded-full" style={{ background: palette.accentText }} />
                      {children}
                    </h3>
                  ),
                  p: ({ children }) => (
                    <p className="mb-7 text-[44px] leading-[1.7]" style={{ color: palette.noteBody }}>
                      {children}
                    </p>
                  ),
                  ul: ({ children }) => <ul className="mb-9 space-y-6 pl-12">{children}</ul>,
                  ol: ({ children }) => <ol className="mb-9 list-decimal space-y-6 pl-14">{children}</ol>,
                  li: ({ children }) => (
                    <li
                      className={`relative wrap-break-word text-[44px] font-semibold leading-[1.65] before:absolute before:-left-10 before:top-[0.72em] before:h-3 before:w-3 before:rounded-full ${palette.noteBulletClass}`}
                      style={{ color: palette.noteBody }}
                    >
                      {children}
                    </li>
                  ),
                  strong: ({ children }) => (
                    <strong className="font-bold" style={{ color: palette.noteStrong }}>
                      {children}
                    </strong>
                  ),
                  code: ({ children }) => (
                    <code
                      className="break-all rounded-xl px-4 py-1 font-mono text-[0.9em] font-bold"
                      style={{ background: palette.noteCodeBg, color: palette.noteCodeText }}
                    >
                      {children}
                    </code>
                  ),
                  a: ({ children }) => (
                    <span className="font-bold" style={{ color: palette.noteLink }}>
                      {children}
                    </span>
                  )
                }}
              >
                {data.releaseNotes.markdown}
              </ReactMarkdown>
            </div>
          ) : (
            <div className="relative mt-14 flex items-start gap-7" style={{ color: palette.warnText }}>
              <TriangleAlert className="mt-2 h-14 w-14 shrink-0" />
              <div>
                <div className="text-[44px] font-bold">当前构建没有可用的变更日志</div>
                <div className="mt-3 text-[34px] font-semibold leading-[1.55] opacity-70">环境摘要仍可正常用于问题定位。</div>
              </div>
            </div>
          )}
        </section>

        <footer className="mt-24 flex items-end justify-between gap-12 whitespace-nowrap text-[28px] font-semibold text-foreground/32">
          <span>仅包含经过脱敏的本地运行信息</span>
          <span className="font-mono">{data.snapshotAt}</span>
        </footer>
      </main>
    </DefaultLayout>
  )
})

RuntimeReport.displayName = 'RuntimeReport'

export default RuntimeReport
