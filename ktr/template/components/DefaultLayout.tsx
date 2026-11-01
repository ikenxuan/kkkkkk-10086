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

/**
 * 默认布局组件
 * @param props 组件属性
 * @returns JSX元素
 */
export const DefaultLayout: React.FC<DefaultLayoutProps> = ({ children, ctx, className = '', style = {} }) => {
  // 明暗只用于内部装饰分支（辉光强度等）；dark 类与 data-theme 由 ktr 外壳统一写在 body 上，唯一事实来源是 ctx.theme.mode
  const useDarkTheme = isDark(ctx)
  const { version } = ctx

  return (
    <div
      className={cn(
        // 圆角/裁剪/relative 都落在模板根元素：根元素当绝对定位包含块，模板里 inset-0 的氛围层才锚在卡片矩形上并被圆角裁掉，而不是锚到视口逃逸出去；圆角外那圈透明像素只有 png 留得住，宿主一见 multiPage 为真就强制转 jpeg（renderers/puppeteer/lib/puppeteer.js:212-215）把它合成成纯白，所以本仓一律单张元素截图、超高再自己用 sharp 切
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
          <div className="flex relative justify-center items-center space-x-8">
            {/* 插件信息 */}
            <div className="flex items-end space-x-8">
              <GlowImage glowStrength={useDarkTheme ? 1 : 0} blurRadius={20}>
                {/* h-16 而不是跟右边 frame-logo 一样的 h-18：KkkLogo 的 viewBox 收窄后 h-N 就是 N px 实墨，而 frame-logo 那张图主体只占 98% 高，两边同写 h-18 反倒是插件这枚更大；64 对 70.6 小 9.3%，是用户要的「略小一点」那一档 */}
                <KkkLogo className="w-auto h-16" />
              </GlowImage>

              <div className="flex flex-col items-start opacity-90">
                <div className="flex items-center mb-1 space-x-2 text-sm font-bold uppercase text-foreground/80">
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
                  {version.hasUpdate ? '有可用更新' : RELEASE_TYPE_LABEL[version.releaseType]}
                </span>
              </div>
              {/* tabular-nums 在当前这两套字体下是零变化（页脚字号字重下数字本就等宽），留着是为了换字体时版本号不会因数字宽度不一而在相邻渲染间左右抖 */}
              <span
                className={cn(
                  'text-4xl font-bold tracking-wide tabular-nums whitespace-nowrap',
                  version.hasUpdate && 'text-success',
                  !version.hasUpdate && version.releaseType === 'Preview' && 'text-warning'
                )}
              >
                v{version.pluginVersion}
                {/* 版本号后接 git describe 风格的构建标识（`-2-g201e9da-dirty`，三段各自可选）。跟在同一行而不是另起一行：另起一行会让版本块变成三层，比左右两侧高出一截、基线也对不上。text-foreground 是显式压掉继承色 —— 版本号在 Preview / 有更新时套了 text-warning / text-success，浅色底上琥珀压在近白背景提多少 alpha 都救不回来，瓶颈是色相。opacity 写 75 而不是 50，因为外层还套着 opacity-90，逐层相乘 */}
                {(version.commitId || version.dirty || (typeof version.commitsAhead === 'number' && version.commitsAhead > 0)) && (
                  <span className="align-baseline font-mono text-lg font-medium text-foreground opacity-75">
                    {typeof version.commitsAhead === 'number' && version.commitsAhead > 0 && `-${version.commitsAhead}`}
                    {version.commitId && `-g${version.commitId}`}
                    {version.dirty && '-dirty'}
                  </span>
                )}
              </span>
            </div>

            <div className="w-1 h-14 opacity-90 bg-foreground/70" />

            {/* 框架信息 */}
            <div className="flex items-end space-x-8">
              <GlowImage
                src="/image/frame-logo.png"
                alt="logo"
                imgClassName="w-auto h-18"
                glowStrength={useDarkTheme ? 1 : 0}
                blurRadius={40}
              />
              <div className="flex flex-col items-start">
                <div className="flex items-center mb-1 space-x-2 text-sm font-bold tracking-widest uppercase text-foreground/80">
                  <Zap strokeWidth={3} className="w-4 h-4 opacity-90" />
                  <span className="opacity-90">Power By</span>
                </div>
                <div className="flex items-end space-x-2">
                  {/* nowrap + 降一档字号是相对上游的必要偏离：这里渲染的是 `TRSS-Yunzai`（11 字），上游那边是 `Karin`（5 字），照上游 text-5xl 在 Stable 档（右边还要挤进署名与构建工具一整块）会顶过 1440 被 flex 压成两行 */}
                  <span className="text-4xl font-bold leading-none whitespace-nowrap opacity-90">{version.poweredBy}</span>
                  {/* tabular-nums 同上，理由见插件版本号那处 */}
                  <span className="pb-1 text-2xl font-bold leading-none tabular-nums opacity-90">v{version.frameworkVersion}</span>
                </div>
              </div>
            </div>

            {/* 设计署名与构建工具：只在正式版出现，署名在前、构建工具并入同一组并按署名的「标签行 + 名字行」分行，小头像跟在 BY 后面，深色下整组发光 */}
            {version.releaseType === 'Stable' && (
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
