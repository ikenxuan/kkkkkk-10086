import React from 'react'

import { DefaultLayout, RELEASE_TYPE_LABEL } from '../../../components/DefaultLayout'
import type { PosterProps } from '../../../types/ctx'
import { isDark as isDarkMode } from '../../../../utils/theme'
import type { UpdateHelpData } from './types'

/**
 * `#kkk更新帮助` 更新渠道面板。
 *
 * 主情绪色为深青：紫罗兰系已被 `other/runtime` 与 `other/changelog` 占用，换色避开同质化。
 * 构图照上游 `other/updateHelp`：横向 Hero 带（左主标题、右当前安装版本）→ 版本对照 →
 * 安装来源 → 命令用法单行对，氛围光与离散噪点与 `other/runtime` 同源。
 *
 * 上游那四个 npm dist-tag 渠道（正式 / 测试 / 预览 / 金丝雀）在本仓没有对应物 ——
 * 三条发布分支的版本号相同，只有分支能区分安装来源，所以这里展示的是分支与通道本身。
 */

/** 用法清单：与 `src/apps/update.ts` 的 rule[] 一一对应，本仓没有按渠道分叉的更新命令 */
const COMMANDS: Array<{ command: string, description: string }> = [
  { command: '#kkk更新', description: '拉取并安装插件更新' },
  { command: '#kkk强制更新', description: '丢弃本地改动后更新，改过插件文件时用它' },
  { command: '#kkk检查更新', description: '联网比对远端版本，有新版就出更新日志卡' },
  { command: '#kkk更新日志', description: '查看插件目录 git 里最近的提交记录' }
]

export const UpdateHelp: React.FC<PosterProps<UpdateHelpData>> = (props) => {
  const { data } = props
  const dark = isDarkMode(props.ctx)

  const palette = dark
    ? {
        background: '#081416',
        glowPrimary: 'rgba(45, 212, 191, 0.28)',
        glowSecondary: 'rgba(56, 130, 246, 0.14)',
        glowWarm: 'rgba(250, 204, 21, 0.12)',
        bgWord: '#99f6e4',
        ink: '#effefd',
        muted: 'rgba(239, 254, 253, 0.62)',
        faint: 'rgba(239, 254, 253, 0.36)',
        pillBg: 'rgba(45, 212, 191, 0.12)',
        pillBorder: 'rgba(94, 234, 212, 0.32)',
        pillText: '#5eead4',
        accentText: '#5eead4',
        success: '#4ade80',
        noiseOpacity: 0.16
      }
    : {
        background: '#effaf8',
        glowPrimary: 'rgba(20, 184, 166, 0.26)',
        glowSecondary: 'rgba(125, 211, 252, 0.40)',
        glowWarm: 'rgba(250, 204, 21, 0.26)',
        bgWord: '#0c3b38',
        ink: '#0c3b38',
        muted: 'rgba(12, 59, 56, 0.68)',
        faint: 'rgba(12, 59, 56, 0.42)',
        pillBg: 'rgba(20, 184, 166, 0.10)',
        pillBorder: 'rgba(20, 184, 166, 0.30)',
        pillText: '#0f766e',
        accentText: '#0d9488',
        success: '#15803d',
        noiseOpacity: 0.12
      }

  // 版本号按「可用宽 1180px ÷ 等宽字宽 0.6em」收字号：手搓安装可能带很长的预发布号，nowrap 下不收就顶出 1440 被根元素裁掉
  const heroSize = Math.max(72, Math.min(150, Math.floor(1180 / (Math.max(data.currentVersion.length, 1) * 0.6))))

  // 颜色只分两档：可升级给 success，其余一律置灰，不引导用户去做没有意义的动作
  const remoteView = {
    update: { dot: palette.success, text: '有新版本可更新' },
    latest: { dot: palette.faint, text: '已是最新' },
    unknown: { dot: palette.faint, text: '尚未检查过远端' },
    local: { dot: palette.faint, text: '本地版不比对远端版本' }
  }[data.remote.status]

  // null 不等于「干净 / 与远端一致」，三种取值各自成行：把探测失败并进「干净」会把本地改动说成稳定版
  const dirtyText = data.install.dirty === null
    ? '探测不到'
    : data.install.dirty ? '有未提交的改动' : '干净'
  const aheadText = data.install.ahead === null
    ? '测不出来'
    : data.install.ahead > 0 ? `${data.install.ahead} 个未推送的提交` : '与远端一致'

  const installRows: Array<{ label: string, value: string }> = [
    { label: '跟踪分支', value: data.install.branch ?? '判断不出来' },
    { label: '工作区', value: dirtyText },
    { label: '领先远程', value: aheadText },
    {
      label: '状态来源',
      value: data.install.source === 'git' ? '插件目录自己的 git 仓库' : '构建时烘进产物的元数据'
    }
  ]

  return (
    <DefaultLayout ctx={props.ctx} className="relative min-h-440 overflow-hidden" style={{ backgroundColor: palette.background }}>
      {/* 氛围层：三片弥散光 + 横排背景字 */}
      <div className="pointer-events-none absolute inset-0 z-0 overflow-hidden">
        <div
          className="absolute -left-130 -top-120 h-337.5 w-375 rounded-full blur-[230px]"
          style={{ background: `radial-gradient(ellipse at center, ${palette.glowPrimary} 0%, transparent 70%)` }}
        />
        <div
          className="absolute -right-130 top-[36%] h-312.5 w-300 rounded-full blur-[240px]"
          style={{ background: `radial-gradient(ellipse at center, ${palette.glowSecondary} 0%, transparent 72%)` }}
        />
        <div
          className="absolute -bottom-120 -left-80 h-287.5 w-337.5 rounded-full blur-[260px]"
          style={{ background: `radial-gradient(ellipse at center, ${palette.glowWarm} 0%, transparent 72%)` }}
        />
        <div
          className="pointer-events-none absolute right-14 top-8 select-none font-bold leading-none tracking-[-0.02em]"
          style={{ fontSize: '220px', opacity: 0.04, color: palette.bgWord }}
        >
          UPDATE
        </div>
      </div>

      {/* 高对比离散噪点层（与 other/runtime 同源数值：离散纯黑白颗粒，深 0.16 / 浅 0.12） */}
      <div className="pointer-events-none absolute inset-0 z-0" style={{ opacity: palette.noiseOpacity }}>
        <svg className="h-full w-full" xmlns="http://www.w3.org/2000/svg">
          <filter id="updateHelpNoise" x="0%" y="0%" width="100%" height="100%">
            <feTurbulence type="fractalNoise" baseFrequency="0.8" numOctaves="1" stitchTiles="stitch" result="noise" />
            <feColorMatrix type="saturate" values="0" result="gray" />
            <feComponentTransfer>
              <feFuncR type="discrete" tableValues="0 1" />
              <feFuncG type="discrete" tableValues="0 1" />
              <feFuncB type="discrete" tableValues="0 1" />
            </feComponentTransfer>
          </filter>
          <rect width="100%" height="100%" filter="url(#updateHelpNoise)" />
        </svg>
      </div>

      <main className="relative z-10 px-22 pb-16 pt-20">
        {/* 顶带：小节标签 + 当前通道 */}
        <header className="relative flex items-center justify-between gap-12">
          <div className="flex items-center gap-4">
            <span className="h-3 w-3 rounded-full" style={{ background: palette.accentText }} />
            <span className="whitespace-nowrap text-[24px] font-bold tracking-[0.28em] text-foreground/44">更新面板 · UPDATE PANEL</span>
          </div>
          <span
            className="whitespace-nowrap rounded-full border px-6 py-2 text-[22px] font-bold tracking-[0.14em]"
            style={{ borderColor: palette.pillBorder, background: palette.pillBg, color: palette.pillText }}
          >
            {RELEASE_TYPE_LABEL[data.releaseType]}
          </span>
        </header>

        {/* Hero：左主标题、右当前安装版本 */}
        <div className="relative mt-14 flex items-end justify-between gap-12">
          <div>
            <h1 className="whitespace-nowrap text-[96px] font-bold leading-[1.04] tracking-[-0.02em] text-foreground">更新渠道</h1>
            <p className="mt-6 whitespace-nowrap text-[30px] font-semibold text-foreground/48">
              当前安装来源与 #kkk更新 用法一览
            </p>
          </div>
          <div className="flex shrink-0 flex-col items-end">
            <div className="text-[22px] font-bold uppercase tracking-[0.22em] text-foreground/36">当前安装 · INSTALLED</div>
            <div
              className="mt-4 whitespace-nowrap font-mono font-bold leading-none tracking-[-0.05em] tabular-nums text-foreground"
              style={{ fontSize: `${heroSize}px` }}
            >
              <span className="mr-3 align-top text-[0.42em] font-bold text-foreground/40">v</span>
              {data.currentVersion}
            </div>
          </div>
        </div>

        {/* 版本对照：本地 vs 远端 */}
        <section className="relative mt-24">
          <div className="flex items-center gap-4">
            <span className="h-3 w-3 rounded-full" style={{ background: palette.accentText }} />
            <span className="text-[24px] font-bold tracking-[0.28em] text-foreground/44">版本 · VERSIONS</span>
          </div>

          <div className="mt-12 flex flex-col gap-12">
            <div className="grid grid-cols-[14rem_1fr_auto] items-center gap-8">
              <span className="whitespace-nowrap text-[30px] font-semibold" style={{ color: palette.muted }}>本地版本</span>
              <span className="whitespace-nowrap font-mono text-[24px] font-semibold" style={{ color: palette.faint }}>
                package.json
              </span>
              <div className="flex flex-col items-end gap-2.5 whitespace-nowrap">
                <span
                  className="font-mono text-[56px] font-bold leading-none tracking-[-0.02em] tabular-nums"
                  style={{ color: palette.ink }}
                >
                  v{data.currentVersion}
                </span>
                <span className="flex items-center gap-3 text-[24px] font-semibold" style={{ color: palette.faint }}>
                  <span className="h-2.5 w-2.5 rounded-full" style={{ background: palette.faint }} />
                  正在运行
                </span>
              </div>
            </div>

            <div className="grid grid-cols-[14rem_1fr_auto] items-center gap-8">
              <span className="whitespace-nowrap text-[30px] font-semibold" style={{ color: palette.muted }}>远端版本</span>
              <span className="whitespace-nowrap font-mono text-[24px] font-semibold" style={{ color: palette.faint }}>
                {data.remote.checkedAt === null ? '尚无检查记录' : `检查于 ${data.remote.checkedAt}`}
              </span>
              <div className="flex flex-col items-end gap-2.5 whitespace-nowrap">
                <span
                  className="font-mono text-[56px] font-bold leading-none tracking-[-0.02em] tabular-nums"
                  style={{ color: data.remote.version === null ? palette.faint : palette.ink }}
                >
                  {data.remote.version === null ? '—' : `v${data.remote.version}`}
                </span>
                <span className="flex items-center gap-3 text-[24px] font-semibold" style={{ color: remoteView.dot }}>
                  <span className="h-2.5 w-2.5 rounded-full" style={{ background: remoteView.dot }} />
                  {remoteView.text}
                </span>
              </div>
            </div>
          </div>
        </section>

        {/* 安装来源：通道是怎么判出来的 */}
        <section className="relative mt-20">
          <div className="flex items-center gap-4">
            <span className="h-3 w-3 rounded-full" style={{ background: palette.accentText }} />
            <span className="text-[24px] font-bold tracking-[0.28em] text-foreground/44">安装来源 · INSTALL</span>
          </div>

          <div className="mt-12 flex flex-col gap-6">
            {installRows.map((row) => (
              <div key={row.label} className="grid grid-cols-[14rem_1fr] items-baseline gap-8">
                <span className="whitespace-nowrap text-[28px] font-semibold" style={{ color: palette.muted }}>{row.label}</span>
                <span className="whitespace-nowrap font-mono text-[28px] font-semibold" style={{ color: palette.ink }}>
                  {row.value}
                </span>
              </div>
            ))}
          </div>
        </section>

        {/* 用法：命令 → 说明 单行对 */}
        <section className="relative mt-20">
          <div className="flex items-center gap-4">
            <span className="h-3 w-3 rounded-full" style={{ background: palette.accentText }} />
            <span className="text-[24px] font-bold tracking-[0.28em] text-foreground/44">用法 · COMMANDS</span>
          </div>

          <div className="mt-12 flex flex-col gap-10">
            {COMMANDS.map((item) => (
              <div key={item.command} className="grid grid-cols-[20rem_1fr] items-baseline gap-8">
                <span className="whitespace-nowrap font-mono text-[34px] font-bold text-foreground">{item.command}</span>
                <span className="whitespace-nowrap text-[26px] font-semibold text-foreground/48">{item.description}</span>
              </div>
            ))}
          </div>

          <div className="mt-16 flex flex-col gap-2 whitespace-nowrap font-mono text-[22px] font-semibold text-foreground/28">
            <span>本面板不联网，远端版本取自上一次 #kkk检查更新 的结果</span>
            <span>发布通道只看跟踪分支，读不到分支时为本地版；工作区改动与未推送的提交记在页脚版本号的后缀上</span>
          </div>
        </section>
      </main>
    </DefaultLayout>
  )
}
