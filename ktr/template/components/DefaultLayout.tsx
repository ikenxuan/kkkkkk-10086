import { CircleCheckBig, CircleFadingArrowUp, Info, Laptop, Palette, TriangleAlert, Zap } from 'lucide-react'
import React from 'react'

import type { PosterContext } from '../types/ctx'
import { cn } from '../../utils/cn'
import { isDark } from '../../utils/theme'
import { GlowIcon, GlowImage, GlowText } from './GlowImage'
import { KkkLogo } from './KkkLogo'
import { RolldownLogo } from './RolldownLogo'
import { ViteLogo } from './ViteLogo'

/**
 * 默认布局组件属性接口
 */
interface DefaultLayoutProps {
  /** 子组件 */
  children: React.ReactNode
  /** ktr 注入的运行时上下文（scale/theme + kkk 扩展字段） */
  ctx: PosterContext
  /** 额外的CSS类名 */
  className?: string
  /** 自定义样式 */
  style?: React.CSSProperties
}

/** 发布通道徽章文案，页脚与 `#kkk版本` 共用；键随 ctx 的 releaseType 联合走，漏一个分支就编不过 */
export const RELEASE_TYPE_LABEL: Record<NonNullable<NonNullable<PosterContext['version']>['releaseType']>, string> = {
  Stable: '正式版',
  Preview: '预览版',
  Dev: '开发版',
  Local: '本地版'
}

export const frameworkLogo = (poweredBy: string | undefined) => poweredBy === 'JiuLi' ? '/image/jiuli-logo.gif' : '/image/frame-logo.png'

// HarmonyOS Sans SC Bold 的 hmtx 推进宽度（em）向上取整到 0.001，只估不量：生产 SSR 不跑 effect，三条渲染路径只有查表能一致
const FOOTER_CHAR_EM: Partial<Record<string, number>> = {
  ' ': 0.27, '!': 0.266, '"': 0.445, '#': 0.692, '$': 0.601, '%': 0.855, '&': 0.746, '\'': 0.229, '(': 0.383, ')': 0.383,
  '*': 0.461, '+': 0.601, ',': 0.276, '-': 0.491, '.': 0.263, '/': 0.43, '0': 0.601, '1': 0.601, '2': 0.601, '3': 0.601,
  '4': 0.601, '5': 0.601, '6': 0.601, '7': 0.601, '8': 0.601, '9': 0.601, ':': 0.285, ';': 0.296, '<': 0.601, '=': 0.601,
  '>': 0.601, '?': 0.486, '@': 0.993, 'A': 0.723, 'B': 0.68, 'C': 0.681, 'D': 0.743, 'E': 0.608, 'F': 0.579, 'G': 0.722,
  'H': 0.775, 'I': 0.298, 'J': 0.523, 'K': 0.742, 'L': 0.58, 'M': 0.878, 'N': 0.76, 'O': 0.783, 'P': 0.637, 'Q': 0.785,
  'R': 0.685, 'S': 0.592, 'T': 0.607, 'U': 0.759, 'V': 0.717, 'W': 1.006, 'X': 0.715, 'Y': 0.678, 'Z': 0.591, '[': 0.378,
  '\\': 0.43, ']': 0.378, '^': 0.533, '_': 0.483, '`': 0.345, 'a': 0.564, 'b': 0.63, 'c': 0.502, 'd': 0.629, 'e': 0.557,
  'f': 0.383, 'g': 0.624, 'h': 0.604, 'i': 0.268, 'j': 0.267, 'k': 0.581, 'l': 0.268, 'm': 0.874, 'n': 0.604, 'o': 0.601,
  'p': 0.63, 'q': 0.629, 'r': 0.43, 's': 0.468, 't': 0.423, 'u': 0.604, 'v': 0.566, 'w': 0.822, 'x': 0.539, 'y': 0.569,
  'z': 0.483, '{': 0.414, '|': 0.23, '}': 0.414, '~': 0.601
}
/** 表外字符（CJK、`·`）的推进宽度：取表内最大值与 1em 的较大者，宁可多缩不溢出 */
const FOOTER_FALLBACK_EM = 1.006
/** 提交哈希的 Geist Mono 等宽推进宽度（em） */
const FOOTER_MONO_EM = 0.6
/** 页脚固定宽度（px）：插件按 72 × 230 / 221 + 32、JiuLi 按 76 × 320 / 293 + 32 向上取整到 0.001；云崽 72 + 32，署名沿用实测，slack 兜字偶距，hash 与 `text-[15px]` 同步 */
const FOOTER_PX = { pluginLogo: 106.933, frameLogo: 104, jiuliLogo: 115.004, credits: 320.21, slack: 4, hash: 15 }

/**
 * 按 payload 估页脚整行宽，换算成缩放档 k（实际比例 k / 20）。
 *
 * 宽度按 DefaultLayout 自己的类名折算：`text-xs` 12、`text-sm` 14 配 `tracking-widest` 0.1em、`text-5xl` 48、`text-4xl` 36、
 * `text-2xl` 24、`tracking-wide` 0.025em、哈希 `text-[15px]`、`space-x-8` 32、`space-x-2` 8、分隔线 `w-1` 4。
 * 改了这些类名要同步改这里的常量与 default-layout-footer.test.ts 的 E 组断言。
 * @param footer 渲染页脚时已算好的局部值，估宽不另算一遍
 * @returns 17–20 的整数档；20 表示不缩
 */
const footerScaleTier = (footer: {
  version: NonNullable<PosterContext['version']>
  showCredits: boolean
  channelLabel: string
  localModified: boolean
  hostMark: string
  hostName: string
}): number => {
  const { version, showCredits, channelLabel, localModified, hostMark, hostName } = footer
  const width = (text: string, px: number, letterSpacing = 0) => [...text].reduce((sum, char) => sum + (FOOTER_CHAR_EM[char] ?? FOOTER_FALLBACK_EM) * px + letterSpacing, 0)
  const label = (text: string) => width(text.toUpperCase(), 14, 1.4)
  const plugin = FOOTER_PX.pluginLogo + Math.max(width(version.plugin.toUpperCase(), 12), width(version.pluginName, 48))
  const status = 16 + 8 + label(channelLabel) + (localModified ? 8 + label('·') + 8 + label('本地已修改') : 0)
  const versionLine = width(`v${version.pluginVersion}`, 48, 1.2) + (version.commitId ? 8 + version.commitId.length * FOOTER_MONO_EM * FOOTER_PX.hash : 0)
  const poweredByRow = 16 + 8 + label('Power By') + (hostMark !== '' ? 8 + label('·') + 8 + label(hostMark) : 0)
  const mainRow = width(hostName, hostMark !== '' ? 48 : 36) + 8 + width(`v${version.frameworkVersion}`, 24)
  const frameLogo = version.poweredBy === 'JiuLi' ? FOOTER_PX.jiuliLogo : FOOTER_PX.frameLogo
  const total = plugin + Math.max(status, versionLine) + frameLogo + Math.max(poweredByRow, mainRow) + 3 * 32 + 4 +
    (showCredits ? 4 + 2 * 32 + FOOTER_PX.credits : 0) + FOOTER_PX.slack
  return Math.min(20, Math.max(17, Math.floor(1344 * 20 / total)))
}

/**
 * 默认布局组件
 * @param props 组件属性
 * @returns JSX元素
 */
export const DefaultLayout: React.FC<DefaultLayoutProps> = ({ children, ctx, className = '', style = {} }) => {
  // 明暗只用于内部装饰分支（辉光强度等）；dark 类与 data-theme 由 ktr 外壳统一写在 body 上，唯一事实来源是 ctx.theme.mode
  const useDarkTheme = isDark(ctx)
  const { version } = ctx
  // 主名固定认 Yunzai，标识可在前（TRSS-Yunzai）也可在后（Yunzai-NG）；前后都有或不含 Yunzai 时整串照印，免得静默丢掉一段
  const nameParts = version ? /^(?:(.+)-)?(yunzai)(?:-(.+))?$/i.exec(version.poweredBy) : null
  const hostMark = nameParts && !(nameParts[1] && nameParts[3]) ? nameParts[1] ?? nameParts[3] ?? '' : ''
  const hostName = nameParts && hostMark !== '' ? nameParts[2] : version?.poweredBy
  const showCredits = version?.releaseType === 'Stable'
  const localModified = (typeof version?.commitsAhead === 'number' && version.commitsAhead > 0) || version?.dirty === true
  const channelLabel = version && (version.hasUpdate ? '有可用更新' : RELEASE_TYPE_LABEL[version.releaseType])
  const tier = version && channelLabel && hostName ? footerScaleTier({ version, showCredits, channelLabel, localModified, hostMark, hostName }) : 20

  return (
    <div
      className={cn(
        // 圆角/裁剪/relative 都落在模板根元素：根元素当绝对定位包含块，模板里 inset-0 的氛围层才锚在卡片矩形上并被圆角裁掉，而不是锚到视口逃逸出去；圆角外那圈透明像素只有 png 留得住，宿主一见 multiPage 为真就强制转 jpeg（renderers/puppeteer/lib/puppeteer.js:212-215）把它合成成纯白，所以本仓一律单张元素截图、超高再自己用 zlib 切
        'relative w-360 shrink-0 overflow-hidden rounded-[5rem] bg-background bg-clip-padding text-foreground',
        className
      )}
      style={{
        // renderScale 由 ktr 外壳的 #container 统一施加，模板根元素再加 zoom/transform 会叠成 scale²；层叠上下文由外壳的 isolation: isolate 补回，模板里的负 z-index 元素不会逃逸到 <html> 层被外层背景盖住
        width: '1440px',
        minWidth: '1440px',
        maxWidth: '1440px',
        ...style
      }}
    >
      {children}
      {version ? (
        <div className="relative z-50 pt-32 pb-20 text-foreground/80">
          {/* 版本信息：插件、框架、构建工具 */}
          {/* *:shrink-0：超宽时 flex 会先压窄插件列让 YUNZAI-PLUGIN 折行，再缩放也救不回错位；超宽只交给 scale 与根元素的 overflow-hidden */}
          <div
            className="flex relative justify-center items-center space-x-8 *:shrink-0"
            style={tier < 20 ? { transform: `scale(${tier / 20})`, transformOrigin: 'center top', marginBottom: `${-(72 * (20 - tier)) / 20}px` } : undefined}
          >
            {/* 插件信息 */}
            <div className="flex items-end space-x-8">
              <GlowImage className="top-0.5" glowStrength={useDarkTheme ? 1 : 0} blurRadius={20}>
                <KkkLogo className="w-auto h-18" viewBox="0 0 230 221" />
              </GlowImage>

              <div className="flex flex-col items-start opacity-90">
                {/* 比上游 text-sm 小一档：本仓印的是 `YUNZAI-PLUGIN`，比下面的插件名宽出一截（用户 2026-11-02 要求） */}
                <div className="flex items-center mb-1 space-x-2 text-xs leading-5 font-bold uppercase text-foreground/80">
                  <span>{version.plugin}</span>
                </div>
                <span className="text-5xl font-bold">{version.pluginName}</span>
              </div>
            </div>

            <div className="flex flex-col items-start opacity-90">
              <div className="flex items-center mb-1 space-x-2 text-sm font-bold tracking-widest uppercase text-foreground/80">
                {version.hasUpdate && <CircleFadingArrowUp strokeWidth={3} className="w-4 h-4 text-success" />}
                {!version.hasUpdate && version.releaseType === 'Stable' && <CircleCheckBig strokeWidth={3} className="w-4 h-4" />}
                {!version.hasUpdate && version.releaseType === 'Preview' && (
                  <TriangleAlert strokeWidth={3} className="w-4 h-4 text-warning" />
                )}
                {!version.hasUpdate && version.releaseType === 'Dev' && <Info strokeWidth={3} className="w-4 h-4" />}
                {!version.hasUpdate && version.releaseType === 'Local' && <Laptop strokeWidth={3} className="w-4 h-4" />}
                <span
                  className={cn(
                    version.hasUpdate && 'text-success',
                    !version.hasUpdate && version.releaseType === 'Preview' && 'text-warning'
                  )}
                >
                  {channelLabel}
                </span>
                {/* ahead 与 dirty 合成一句不印数字：用户看不懂 +2 / +12，要的只是「这份被本地改过」的提醒 */}
                {localModified && (
                  <>
                    <span className="opacity-90">·</span>
                    <span className="text-warning">本地已修改</span>
                  </>
                )}
              </div>
              {/* tabular-nums 在当前这两套字体下是零变化（页脚字号字重下数字本就等宽），留着是为了换字体时版本号不会因数字宽度不一而在相邻渲染间左右抖 */}
              <span
                className={cn(
                  'text-5xl font-bold tracking-wide tabular-nums whitespace-nowrap',
                  version.hasUpdate && 'text-success',
                  !version.hasUpdate && version.releaseType === 'Preview' && 'text-warning'
                )}
              >
                v{version.pluginVersion}
                {/* 哈希跟在同一行：另起一行版本块会比左右两侧高一截；text-foreground/80 压掉 Preview / 有更新时继承的琥珀与绿（浅底上琥珀提 alpha 也看不清），与标签行同档：再叠 opacity-60 的细笔画在设置页浅色噪点上只有 3.8:1，tracking-normal 压掉外层 tracking-wide */}
                {version.commitId && (
                  <span className="ml-2 align-baseline font-mono text-[15px] font-bold tracking-normal text-foreground/80">{version.commitId}</span>
                )}
              </span>
            </div>

            <div className="w-1 h-14 opacity-90 bg-foreground/70" />

            {/* 框架信息 */}
            <div className="flex items-end h-18 space-x-8">
              <GlowImage
                src={frameworkLogo(version.poweredBy)}
                alt="logo"
                imgClassName={version.poweredBy === 'JiuLi' ? 'w-auto h-19' : 'w-auto h-18 rounded-[16px]'}
                glowStrength={useDarkTheme ? 1 : 0}
                blurRadius={40}
              />
              <div className="flex flex-col items-start">
                <div className="flex items-center mb-1 space-x-2 text-sm font-bold tracking-widest uppercase text-foreground/80">
                  <Zap strokeWidth={3} className="w-4 h-4 opacity-90" />
                  <span className="opacity-90">Power By</span>
                  {/* 照上游 updateHelp「当前安装 · INSTALLED」同一行圆点隔两段，标识只比标签行实一档，不加色不加框 */}
                  {hostMark !== '' && (
                    <>
                      <span className="opacity-90">·</span>
                      <span className="text-foreground">{hostMark}</span>
                    </>
                  )}
                </div>
                <div className="flex items-end h-12 space-x-2">
                  {/* 拆出标识后主名只剩 6 字，回到上游 text-5xl；整串照印降一档省宽度，h-12 让两种字号的列高同为 72、标签行齐平 */}
                  <span className={`${hostMark !== '' ? 'text-5xl' : 'text-4xl'} font-bold leading-none whitespace-nowrap opacity-90`}>{hostName}</span>
                  {/* tabular-nums 同上，理由见插件版本号那处 */}
                  <span className="pb-1 text-2xl font-bold leading-none tabular-nums opacity-90">v{version.frameworkVersion}</span>
                </div>
              </div>
            </div>

            {/* 设计署名与构建工具：只在正式版出现，署名在前、构建工具并入同一组并按署名的「标签行 + 名字行」分行，小头像跟在 BY 后面，深色下整组发光 */}
            {showCredits && (
              <>
                <div className="w-1 h-14 opacity-90 bg-foreground/70" />

                <div className="flex items-center space-x-6">
                  <div className="flex flex-col items-start">
                    <div className="flex items-center mb-4 space-x-2 text-sm font-bold tracking-widest uppercase text-foreground/80">
                      <GlowIcon
                        Icon={Palette}
                        iconProps={{ strokeWidth: 3, className: 'w-4 h-4 opacity-90' }}
                        glowRadius={8}
                        glowStrength={useDarkTheme ? 0.7 : 0}
                      />
                      <GlowText className="opacity-90" blurRadius={8} glowStrength={useDarkTheme ? 0.55 : 0}>
                        Design By
                      </GlowText>
                      <GlowImage
                        blurRadius={12}
                        glowStrength={useDarkTheme ? 1 : 0}
                        imgClassName="object-cover rounded-full w-5 h-5"
                      >
                        <img src="https://unavatar.io/github/ikenxuan" alt="ikenxuan" className="object-cover rounded-full w-5 h-5" />
                      </GlowImage>
                    </div>
                    <GlowText
                      className="text-4xl font-bold leading-none opacity-90"
                      blurRadius={14}
                      glowStrength={useDarkTheme ? 0.6 : 0}
                    >
                      ikenxuan
                    </GlowText>
                  </div>

                  {/* 行高与署名两行一一对应：h-5 对齐标签行（20），h-9 对齐名字行（36），中间同用 mb-4 */}
                  <div className="flex flex-col items-start opacity-90">
                    <div className="flex items-center h-5 mb-4">
                      <GlowImage glowStrength={useDarkTheme ? 1 : 0} blurRadius={6}>
                        <RolldownLogo className="w-auto h-3" />
                      </GlowImage>
                    </div>
                    <div className="flex items-center h-9">
                      <GlowImage glowStrength={useDarkTheme ? 1 : 0} blurRadius={12}>
                        <ViteLogo className="w-auto h-6" />
                      </GlowImage>
                    </div>
                  </div>
                </div>
              </>
            )}
          </div>
        </div>
      ) : (
        <div className="h-24" />
      )}
    </div>
  )
}
