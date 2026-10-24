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
 * 面向手机端看图场景：整幅统一底色 + 多色弥散光 + 高对比离散噪点层，内容单列纵向排布、
 * 不使用卡片容器，靠大留白与字号层级分区，超大实心版本号作为第一视觉中心。
 * 深色主题为紫罗兰 → 品红 → 琥珀橙弥散；浅色主题为 #271151 / #9754c7 / #deacf5 同色系紫，避免多色对撞。
 *
 * 「并发与缓存」那一段的数字全部由 core 预先格式化（`hitRate` 已是可直接当 CSS width 用的
 * 百分数文本、桶名已换成中文、档位明细已拼好），本组件只排版。
 */

/**
 * 下载桶占用条的宽度。
 *
 * 额度上限为 0（配置异常）时给 0%，不给 `NaN%` —— 后者会让整根条按 auto 宽度铺满，
 * 看起来像「这个桶满了」，正好和真相相反。
 *
 * @param running 当前占用的额度数
 * @param limit 该桶的额度上限
 */
const bucketWidth = (running: number, limit: number): string => {
  if (!(limit > 0)) return '0%'
  return `${Math.min(100, Math.max(0, (running / limit) * 100))}%`
}

/** 两栏参数面板每格的宽度：正文整宽 1264（1440 画布减 main 的 px-22 两侧）按 gap-x-18 均分 */
const SPEC_CELL_WIDTH = 596

/** 版本号那行留给数字的宽度：正文整宽扣掉前缀 `v` 与它的 mr-4，再留一点余量 */
const HERO_VALUE_WIDTH = 1200

/** 版本号那行的负字距：同一个常量既写进 `letterSpacing` 又喂给字宽估算，调字距不可能漏调估算 */
const HERO_VALUE_TRACKING = -0.08

/** 两栏参数格数值的负字距：与它那格的 `letterSpacing` 同源，理由同 {@link HERO_VALUE_TRACKING} */
const SPEC_VALUE_TRACKING = -0.02

/** 字宽估算：拉丁按 Geist Mono 实测的 0.6em 定宽，CJK 占满 1em，`trackingEm` 的字距按每字一份计入 */
const estimateUnits = (text: string, trackingEm: number): number => {
  let units = 0
  for (const ch of text) units += (ch.charCodeAt(0) > 0x2e80 ? 1 : 0.6) + trackingEm
  return units
}

/**
 * 数值字号自适应：估算宽度超出这一格可用宽度就按比例缩小，到 `min` 为止。
 *
 * 只给 `whitespace-nowrap` 且没有 truncate / line-clamp 的数值位用：那种格子长内容既不
 * 换行也不截断，不缩就会顶出 1440 画布被根元素的 overflow-hidden 剪掉，或压到相邻那一栏上。
 *
 * 负字距必须计入，否则放得下的版本号会被白降一档：11 字的 `2.46.0-rc.1` 在 -0.08em 下实占
 * 1144px，不算字距估成 1320px，1200px 的格子里 200px 就白缩成 181px。em 制字距随字号等比缩放，
 * 折进 em 字宽后按比例缩那一步仍精确；字距与 `letterSpacing` 取调用点同一个常量，不在这里写死。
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

export const RuntimeReport: React.FC<PosterProps<RuntimeReportData>> = React.memo((props) => {
  const { data } = props
  const isDark = isDarkMode(props.ctx)
  const cache = data.concurrency.cache
  const download = data.concurrency.download
  const cdn = data.concurrency.cdn
  const parse = data.concurrency.parse
  const configHealth = data.configHealth
  const releaseLabel = RELEASE_TYPE_LABEL[data.identity.releaseType]
  // 这格印的是宿主名 + 宿主版本，不是单纯一个版本号，所以长度跟着宿主走
  const hostVersion = `v${data.identity.karinVersion}`
  const buildStatus =
    data.build.state === 'matched'
      ? { label: '构建信息一致', icon: <CircleCheck className="h-8 w-8" />, color: '#22c55e' }
      : data.build.state === 'mismatched'
        ? { label: '构建信息不一致', icon: <TriangleAlert className="h-8 w-8" />, color: '#f59e0b' }
        : { label: '未找到构建信息', icon: <TriangleAlert className="h-8 w-8" />, color: '#94a3b8' }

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
        pillBg: 'rgba(139, 92, 246, 0.12)',
        pillBorder: 'rgba(196, 181, 253, 0.35)',
        pillText: '#c4b5fd',
        statusDot: 'linear-gradient(112deg, #c4b5fd 0%, #f0abfc 48%, #fdba74 100%)',
        dotGlow: '0 0 28px rgba(192, 132, 252, 0.85)',
        barAccent: 'linear-gradient(112deg, #c4b5fd 0%, #f0abfc 48%, #fdba74 100%)',
        meterGradient: 'linear-gradient(112deg, #c4b5fd 0%, #f0abfc 48%, #fdba74 100%)',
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
        pillBg: 'rgba(151, 84, 199, 0.10)',
        pillBorder: 'rgba(151, 84, 199, 0.30)',
        pillText: '#7a3db0',
        statusDot: '#9754c7',
        dotGlow: '0 0 26px rgba(151, 84, 199, 0.55)',
        barAccent: 'linear-gradient(90deg, #271151 0%, #9754c7 100%)',
        meterGradient: 'linear-gradient(90deg, #271151 0%, #9754c7 100%)',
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

  return (
    <DefaultLayout ctx={props.ctx} className="relative min-h-455 overflow-hidden" style={{ backgroundColor: palette.background }}>
      <div className="pointer-events-none absolute inset-0 z-0 overflow-hidden">
        <div
          className="absolute -left-130 -top-120 h-337.5 w-375 rounded-full blur-[230px]"
          style={{ background: `radial-gradient(ellipse at center, ${palette.glowPrimary} 0%, transparent 70%)` }}
        />
        <div
          className="absolute -right-130 top-[32%] h-312.5 w-300 rounded-full blur-[240px]"
          style={{ background: `radial-gradient(ellipse at center, ${palette.glowSecondary} 0%, transparent 72%)` }}
        />
        <div
          className="absolute -bottom-120 -left-80 h-287.5 w-337.5 rounded-full blur-[260px]"
          style={{ background: `radial-gradient(ellipse at center, ${palette.glowWarm} 0%, transparent 72%)` }}
        />
        <div
          className="absolute -bottom-90 -right-105 h-225 w-250 rounded-full blur-[240px]"
          style={{ background: `radial-gradient(ellipse at center, ${palette.glowPrimary} 0%, transparent 72%)` }}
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
        <header className="relative">
          <div className="flex items-center justify-between gap-12">
            <div className="flex items-center gap-4">
              <span className="h-3.5 w-3.5 rounded-full" style={{ background: palette.statusDot, boxShadow: palette.dotGlow }} />
              <span className="text-[24px] font-bold tracking-[0.28em] text-foreground/44">运行诊断 · RUNTIME REPORT</span>
            </div>
            <span
              className="whitespace-nowrap rounded-full border px-6 py-2 text-[22px] font-bold tracking-[0.14em]"
              style={{ borderColor: palette.pillBorder, background: palette.pillBg, color: palette.pillText }}
            >
              {releaseLabel}
            </span>
          </div>

          <div className="mt-19">
            <h1 className="whitespace-nowrap text-[136px] font-bold leading-none tracking-[-0.05em] text-foreground">运行环境</h1>
            <p className="mt-8 whitespace-nowrap text-[32px] font-semibold text-foreground/48">插件、框架与本地宿主的精简诊断快照</p>
          </div>

          <div className="relative mt-23">
            <div
              className="pointer-events-none absolute -left-16 -top-24 h-105 w-205 rounded-full blur-[150px]"
              style={{ background: palette.versionGlow }}
            />
            <div className="relative text-[24px] font-bold tracking-[0.2em] text-foreground/36">插件版本</div>
            <div
              className="relative mt-5 whitespace-nowrap font-mono font-bold leading-none"
              style={{
                fontSize: fitValueSize(data.identity.pluginVersion, 200, 80, HERO_VALUE_WIDTH, HERO_VALUE_TRACKING),
                // 字距从 tracking-[] 类名改成行内：真正生效的字距和喂给字宽估算的是同一个常量，分不开
                letterSpacing: `${HERO_VALUE_TRACKING}em`
              }}
            >
              {/* 前缀跟着数字一起缩：写死 64px 的话，长版本号缩到下限时这个 v 会反过来比版本号本身还高 */}
              <span className="mr-4 text-[0.32em]" style={{ color: palette.versionAccent }}>
                v
              </span>
              <span style={{ color: palette.versionInk }}>{data.identity.pluginVersion}</span>
            </div>
            <div className="relative mt-8 flex items-center gap-4">
              <span className="whitespace-nowrap font-mono text-[26px] font-bold text-foreground/46">{data.identity.pluginName}</span>
              <span
                className="flex items-center gap-3 whitespace-nowrap rounded-full border px-5 py-1.5 text-[24px] font-bold"
                style={{ color: buildStatus.color, borderColor: `${buildStatus.color}55`, background: `${buildStatus.color}14` }}
              >
                {buildStatus.icon}
                {buildStatus.label}
              </span>
            </div>
            <div className="relative mt-11 whitespace-nowrap font-mono text-[22px] font-semibold text-foreground/28">
              构建 {data.build.shortCommitHash ?? '未知'} · {data.build.buildTime ?? '时间未知'}
            </div>
          </div>
        </header>

        {/* 配置告警排在环境摘要之前：这是整张卡上唯一一处「你需要动手」的信息，排在后面就等于要用户滚过五屏才看见自己的配置没生效；全部正常时整段不画 */}
        {configHealth.degraded ? (
          <section className="relative mt-25 flex items-start gap-6" style={{ color: palette.warnText }}>
            <TriangleAlert className="mt-2 h-13 w-13 shrink-0" />
            <div className="min-w-0 flex-1">
              <div className="text-[40px] font-bold leading-none">
                {configHealth.files.length} 份配置正在退回默认值
              </div>
              <div className="mt-4 text-[27px] font-semibold leading-[1.55] opacity-70">
                这些文件解析失败，里面写的设置全部没有生效。插件不会自动覆盖它们（覆盖会清掉你写的内容），
                改好或删掉后重启才会恢复。
              </div>
              <div className="mt-9 space-y-6">
                {configHealth.files.map(entry => (
                  <div key={`${entry.origin}/${entry.file}`} className="flex items-start justify-between gap-10">
                    <span className="whitespace-nowrap font-mono text-[26px] font-bold">
                      {entry.file}
                    </span>
                    {/* 原因是 YAML 解析器的英文报错，长度不可控，这一格允许换行而不 truncate：截断后剩下的半句对定位行号毫无用处，而行号往往就在被截掉的那半截里 */}
                    <span className="min-w-0 flex-1 text-right font-mono text-[24px] font-bold leading-[1.4] opacity-70">
                      {entry.origin} · {entry.reason}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </section>
        ) : null}

        <section className="relative mt-30">
          <div className="relative flex items-center gap-5">
            <span className="h-3 w-3 rounded-full" style={{ background: palette.statusDot }} />
            <span className="text-[24px] font-bold tracking-[0.28em]" style={{ color: palette.accentText }}>
              环境摘要
            </span>
            <span className="ml-2 h-2 w-22 rounded-full" style={{ background: palette.barAccent }} />
          </div>

          <div className="relative mt-16 grid grid-cols-2 gap-x-18 gap-y-16">
            <div>
              <div className="text-[22px] font-bold tracking-[0.18em] text-foreground/36">操作系统</div>
              <div className="mt-3 truncate whitespace-nowrap text-[48px] font-bold tracking-[-0.02em] text-foreground">
                {data.runtime.os}
              </div>
              <div className="mt-4 whitespace-nowrap font-mono text-[26px] font-bold text-foreground/42">
                {data.runtime.platform} · {data.runtime.arch}
              </div>
            </div>

            <div>
              <div className="text-[22px] font-bold tracking-[0.18em] text-foreground/36">当前适配器</div>
              <div className="mt-3 truncate whitespace-nowrap text-[48px] font-bold tracking-[-0.02em] text-foreground">
                {data.adapter.name}
              </div>
              <div className="mt-4 whitespace-nowrap font-mono text-[27px] font-bold" style={{ color: palette.accentText }}>
                v{data.adapter.version}
              </div>
            </div>

            <div>
              <div className="text-[22px] font-bold tracking-[0.18em] text-foreground/36">Yunzai 版本</div>
              <div
                className="mt-3 whitespace-nowrap font-mono font-bold leading-none text-foreground"
                style={{
                  fontSize: fitValueSize(hostVersion, 48, 28, SPEC_CELL_WIDTH, SPEC_VALUE_TRACKING),
                  letterSpacing: `${SPEC_VALUE_TRACKING}em`
                }}
              >
                {hostVersion}
              </div>
            </div>

            <div>
              <div className="text-[22px] font-bold tracking-[0.18em] text-foreground/36">Node.js 版本</div>
              <div
                className="mt-3 whitespace-nowrap font-mono font-bold leading-none"
                style={{
                  color: palette.accentText,
                  fontSize: fitValueSize(data.runtime.nodeVersion, 48, 28, SPEC_CELL_WIDTH, SPEC_VALUE_TRACKING),
                  letterSpacing: `${SPEC_VALUE_TRACKING}em`
                }}
              >
                {data.runtime.nodeVersion}
              </div>
            </div>

            <div>
              <div className="text-[22px] font-bold tracking-[0.18em] text-foreground/36">内存占用</div>
              <div className="mt-3 flex items-end gap-5">
                <span className="whitespace-nowrap font-mono text-[72px] font-bold leading-none tracking-[-0.04em] text-foreground">
                  {data.resources.memoryUsagePercent}
                </span>
                <span className="whitespace-nowrap pb-2 font-mono text-[24px] font-bold text-foreground/40">
                  {data.resources.usedMemory} / {data.resources.totalMemory}
                </span>
              </div>
              <div className="mt-5 h-3 w-full max-w-105 overflow-hidden rounded-full bg-foreground/8">
                <div
                  className="h-full rounded-full"
                  style={{ width: data.resources.memoryUsagePercent, background: palette.meterGradient }}
                />
              </div>
            </div>

            <div>
              <div className="text-[22px] font-bold tracking-[0.18em] text-foreground/36">处理器</div>
              <div className="mt-3 line-clamp-2 wrap-break-word text-[32px] font-bold leading-[1.4] text-foreground/78">
                {data.resources.cpuModel}
              </div>
              <div className="mt-4 whitespace-nowrap font-mono text-[24px] font-bold text-foreground/40">
                {data.resources.cpuCores} 核心
              </div>
            </div>
          </div>
        </section>

        <section className="relative mt-32.5">
          <div className="relative flex items-center gap-5">
            <span className="h-3 w-3 rounded-full" style={{ background: palette.statusDot }} />
            <span className="text-[24px] font-bold tracking-[0.28em]" style={{ color: palette.accentText }}>
              并发与缓存
            </span>
            <span className="ml-2 h-2 w-22 rounded-full" style={{ background: palette.barAccent }} />
          </div>

          <div className="relative mt-16 grid grid-cols-2 gap-x-18 gap-y-16">
            <div>
              <div className="text-[22px] font-bold tracking-[0.18em] text-foreground/36">接口缓存命中率</div>
              {cache.enabled && cache.sampled ? (
                <>
                  <div className="mt-3 flex items-end gap-5">
                    <span className="whitespace-nowrap font-mono text-[72px] font-bold leading-none tracking-[-0.04em] text-foreground">
                      {cache.hitRate}
                    </span>
                    <span className="whitespace-nowrap pb-2 font-mono text-[24px] font-bold text-foreground/40">
                      命中 {cache.hits} · 合并 {cache.coalesced} · 未命中 {cache.misses}
                    </span>
                  </div>
                  <div className="mt-5 h-3 w-full max-w-105 overflow-hidden rounded-full bg-foreground/8">
                    <div className="h-full rounded-full" style={{ width: cache.hitRate, background: palette.meterGradient }} />
                  </div>
                </>
              ) : (
                <div className="mt-3 whitespace-nowrap text-[44px] font-bold leading-none text-foreground/48">
                  {cache.enabled ? '尚未产生请求' : '已关闭'}
                </div>
              )}
            </div>

            <div>
              <div className="text-[22px] font-bold tracking-[0.18em] text-foreground/36">缓存条目</div>
              <div className="mt-3 whitespace-nowrap font-mono text-[48px] font-bold leading-none tracking-[-0.02em] text-foreground">
                {cache.entries} / {cache.capacity}
              </div>
              <div className="mt-4 whitespace-nowrap font-mono text-[24px] font-bold text-foreground/40">
                失败缓存 {cache.negativeEntries} · 进行中 {cache.inflight}
              </div>
            </div>
          </div>

          {cache.enabled && cache.sampled ? (
            <div className="relative mt-15 space-y-8">
              {cache.tiers.map(tier => (
                <div key={tier.label} className="flex items-center justify-between gap-12">
                  <span className="whitespace-nowrap text-[30px] font-bold text-foreground/72">{tier.label}</span>
                  <span className="grow truncate whitespace-nowrap text-right font-mono text-[24px] font-bold text-foreground/38">
                    {tier.detail}
                  </span>
                  <span
                    className="w-38 shrink-0 whitespace-nowrap text-right font-mono text-[32px] font-bold"
                    style={{ color: palette.accentText }}
                  >
                    {tier.hitRate}
                  </span>
                </div>
              ))}
            </div>
          ) : null}

          <div className="relative mt-20">
            <div className="text-[22px] font-bold tracking-[0.18em] text-foreground/36">
              解析队列 · 并发上限 {parse.available ? parse.concurrency : '—'}
            </div>
            {parse.available ? (
              <>
                <div className="mt-3 flex items-end gap-5">
                  <span className="whitespace-nowrap font-mono text-[48px] font-bold leading-none tracking-[-0.02em] text-foreground">
                    {parse.running} / {parse.concurrency}
                  </span>
                  <span className="whitespace-nowrap pb-2 font-mono text-[24px] font-bold text-foreground/40">
                    排队 {parse.queued} · 在办 {parse.pending}
                  </span>
                </div>
                <div className="mt-5 h-3 w-full overflow-hidden rounded-full bg-foreground/8">
                  <div
                    className="h-full rounded-full"
                    style={{ width: bucketWidth(parse.running, parse.concurrency), background: palette.meterGradient }}
                  />
                </div>
              </>
            ) : (
              <div className="mt-4 whitespace-nowrap text-[34px] font-bold text-foreground/45">未初始化</div>
            )}
          </div>

          <div className="relative mt-20">
            <div className="text-[22px] font-bold tracking-[0.18em] text-foreground/36">下载额度占用 · 每桶上限 {download.limit}</div>
            {download.buckets.length > 0 ? (
              <div className="mt-9 space-y-9">
                {download.buckets.map(bucket => (
                  <div key={bucket.label}>
                    <div className="flex items-end justify-between gap-10">
                      <span className="whitespace-nowrap text-[30px] font-bold text-foreground/72">{bucket.label}</span>
                      <span className="whitespace-nowrap font-mono text-[24px] font-bold text-foreground/40">
                        占用 {bucket.running} · 排队 {bucket.queued}
                      </span>
                    </div>
                    <div className="mt-4 h-3 w-full overflow-hidden rounded-full bg-foreground/8">
                      <div
                        className="h-full rounded-full"
                        style={{ width: bucketWidth(bucket.running, download.limit), background: palette.meterGradient }}
                      />
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div className="mt-4 whitespace-nowrap text-[34px] font-bold text-foreground/45">暂无下载任务</div>
            )}
          </div>

          <div className="relative mt-20">
            <div className="text-[22px] font-bold tracking-[0.18em] text-foreground/36">
              CDN 地址簿 · 记着 {cdn.resources} 份资源 / {cdn.hosts} 个主机
            </div>
            {/* 两张小表分开判空：地址簿一直在记，而测速缓存只在开了 `bilibiliCdnProbe` 后才有内容；合成一个判空会让「开着测速但还没有节点坏过」画成一整块「暂无异常」，把测速结果一起藏掉 */}
            {cdn.penalized.length > 0 ? (
              <div className="mt-9 space-y-6">
                {cdn.penalized.map(entry => (
                  <div key={entry.host} className="flex items-end justify-between gap-10">
                    <span className="min-w-0 flex-1 truncate font-mono text-[26px] font-bold text-foreground/72">
                      {entry.host}
                    </span>
                    <span className="whitespace-nowrap font-mono text-[24px] font-bold text-foreground/40">
                      {entry.reason} ×{entry.failures} · 还避 {entry.remaining}
                    </span>
                  </div>
                ))}
              </div>
            ) : (
              <div className="mt-4 whitespace-nowrap text-[34px] font-bold text-foreground/45">没有节点在惩罚期</div>
            )}

            {cdn.probes.length > 0 ? (
              <>
                <div className="mt-14 text-[22px] font-bold tracking-[0.18em] text-foreground/36">
                  CDN 测速缓存 · {cdn.probedHosts} 个主机
                </div>
                <div className="mt-9 space-y-6">
                  {cdn.probes.map(probe => (
                    <div key={probe.host} className="flex items-end justify-between gap-10">
                      <span
                        // 打底色写成 class 而不是留空：留空会去继承祖先颜色，和上面惩罚期那张表的 `text-foreground/72` 对不齐
                        className="min-w-0 flex-1 truncate font-mono text-[26px] font-bold text-foreground/72"
                        // 测失败的那行整体压暗：它的 speed 是「不可用」而不是一个数，同样字重会被读成「这个节点很慢」而不是「测不通」
                        style={probe.ok ? undefined : { color: 'rgba(127,127,127,0.55)' }}
                      >
                        {probe.host}
                      </span>
                      <span
                        className="whitespace-nowrap font-mono text-[24px] font-bold"
                        style={{ color: probe.ok ? palette.accentText : 'rgba(127,127,127,0.55)' }}
                      >
                        {probe.speed} · TTFB {probe.ttfb}
                      </span>
                    </div>
                  ))}
                </div>
              </>
            ) : null}
          </div>
        </section>

        <section className="relative mt-32.5">
          <div className="relative flex items-center gap-5">
            <span className="h-3 w-3 rounded-full" style={{ background: palette.statusDot }} />
            <span className="text-[24px] font-bold tracking-[0.28em]" style={{ color: palette.accentText }}>
              仅展示当前版本
            </span>
            <span className="ml-2 h-2 w-22 rounded-full" style={{ background: palette.barAccent }} />
          </div>
          <h2 className="mt-7 text-[76px] font-bold leading-none" style={{ color: palette.noteStrong }}>
            本版变更
          </h2>

          {data.releaseNotes.available ? (
            <div className="runtime-release-notes relative mt-15">
              <ReactMarkdown
                components={{
                  h2: ({ children }) => (
                    <h2 className="mb-11 whitespace-nowrap text-[48px] font-bold leading-tight" style={{ color: palette.noteStrong }}>
                      {children}
                    </h2>
                  ),
                  h3: ({ children }) => (
                    <h3
                      className="mb-5 mt-10 flex items-center gap-5 whitespace-nowrap text-[36px] font-bold leading-tight"
                      style={{ color: palette.noteHeading }}
                    >
                      <span className="h-2.5 w-12 shrink-0 rounded-full" style={{ background: palette.barAccent }} />
                      {children}
                    </h3>
                  ),
                  p: ({ children }) => (
                    <p className="mb-6 text-[32px] leading-[1.7]" style={{ color: palette.noteBody }}>
                      {children}
                    </p>
                  ),
                  ul: ({ children }) => <ul className="mb-8 space-y-5 pl-10">{children}</ul>,
                  ol: ({ children }) => <ol className="mb-8 list-decimal space-y-5 pl-12">{children}</ol>,
                  li: ({ children }) => (
                    <li
                      className={`relative wrap-break-word text-[32px] font-semibold leading-[1.65] before:absolute before:-left-8 before:top-[0.74em] before:h-2.5 before:w-2.5 before:rounded-full ${palette.noteBulletClass}`}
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
                      className="break-all rounded-lg px-3 py-1 font-mono text-[0.88em] font-bold"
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
            <div className="relative mt-15 flex items-start gap-6" style={{ color: palette.warnText }}>
              <TriangleAlert className="mt-1 h-11 w-11 shrink-0" />
              <div>
                <div className="text-[34px] font-bold">当前构建没有可用的变更日志</div>
                <div className="mt-3 text-[27px] font-semibold leading-[1.55] opacity-70">环境摘要仍可正常用于问题定位。</div>
              </div>
            </div>
          )}
        </section>

        <footer className="mt-20 flex items-end justify-between gap-12 whitespace-nowrap text-[22px] font-semibold text-foreground/32">
          <span>仅包含经过脱敏的本地运行信息</span>
          <span className="font-mono">{data.snapshotAt}</span>
        </footer>
      </main>
    </DefaultLayout>
  )
})

RuntimeReport.displayName = 'RuntimeReport'

export default RuntimeReport
