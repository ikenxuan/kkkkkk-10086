import {
  AudioLines, BellRing, Binary, FileText, Filter, FolderUp, Forward, Gauge, Globe, HardDrive, Hash, ImageUp, Images,
  Layers, LayoutGrid, Link, ListChecks, ListOrdered, MessageCircle, MessageSquareText, MonitorPlay, Network, Power,
  RefreshCw, RotateCcw, ScanLine, ScrollText, Send, Server, ShieldCheck, Shrink, SlidersHorizontal, SmilePlus,
  SunMoon, Timer, ToggleRight, Trash2, TriangleAlert, Type, Video, Zap
} from 'lucide-react'
import React from 'react'

import { DefaultLayout } from '../../../components/DefaultLayout'
import type { PosterProps } from '../../../types/ctx'
import { isDark as isDarkMode } from '../../../../utils/theme'
import type { SettingsData } from './types'

type SettingGroupData = SettingsData['groups'][number]
type SettingRowData = SettingGroupData['items'][number]
type SettingIconComponent = typeof Power

/**
 * 图标键 → 线框图标。键与 `src/module/settings/catalog.ts` 的 `SettingIcon` 一一对应，
 * `tests/unit/kkk-settings.test.ts` 钉住清单里每个键这里都有。
 */
export const SETTING_ICONS: Record<string, SettingIconComponent> = {
  power: Power,
  zap: Zap,
  order: ListOrdered,
  tip: MessageSquareText,
  parallel: Layers,
  emoji: SmilePlus,
  trash: Trash2,
  update: RefreshCw,
  forward: Forward,
  theme: SunMoon,
  scale: ScanLine,
  timer: Timer,
  server: Server,
  port: Network,
  link: Link,
  comment: MessageCircle,
  count: Hash,
  images: Images,
  audio: AudioLines,
  quality: MonitorPlay,
  size: HardDrive,
  text: Type,
  bell: BellRing,
  video: Video,
  log: ScrollText,
  shield: ShieldCheck,
  info: FileText,
  layout: LayoutGrid,
  binary: Binary,
  send: Send,
  'image-send': ImageUp,
  filter: Filter,
  compress: Shrink,
  gauge: Gauge,
  folder: FolderUp,
  globe: Globe
}

/** 查不到图标键时按控件类型回落，payload 里多出一个新键也不至于整行空一块 */
const FALLBACK_ICONS: Record<SettingRowData['kind'], SettingIconComponent> = {
  switch: ToggleRight,
  number: SlidersHorizontal,
  choice: ListChecks
}

/** 单选候选不超过这个数就在右侧画分段胶囊，再多就折行排到说明下面 */
const MAX_SEGMENTS = 3

/** 行首裸图标边长（px），照上游帮助菜单 64px */
const ICON_SIZE = 64
/** 行左右内边距与图标到文字的间距（px），分隔线的起点由它们和 ICON_SIZE 现算 */
const ROW_PADDING_X = 40
const ICON_GAP = 32

/**
 * 截图路径的 flex 度量与面板 iframe 不同，只靠类名和 shrink-0 的图标会被横向压成竖条，
 * 所以 64px 写成内联 px，并把 flex-basis 与 min/max 都钉死。
 * 下移 8px 照上游 pt-2：lucide 四周各留 2/24 空白，64px 时墨迹约 53px、比项名墨迹约 30px 高一截，按首行居中会上下各冒出约 11px，眼睛按「项名 + 说明」两行去对就显得偏上；下移后图标墨迹顶略低于项名墨迹顶。
 */
const ICON_SLOT_STYLE: React.CSSProperties = {
  width: ICON_SIZE,
  height: ICON_SIZE,
  minWidth: ICON_SIZE,
  maxWidth: ICON_SIZE,
  minHeight: ICON_SIZE,
  flex: `0 0 ${ICON_SIZE}px`,
  marginTop: 8
}

interface Palette {
  background: string
  glowPrimary: string
  glowSecondary: string
  glowTertiary: string
  bgWord: string
  noiseOpacity: number
  cardBg: string
  cardShadow: string
  divider: string
  accent: string
  accentSoft: string
  changedBg: string
  trackOn: string
  trackOff: string
  knob: string
  segmentBg: string
  segmentActiveBg: string
  segmentActiveText: string
  chipBg: string
  commandBg: string
  warn: string
  statusDot: string
  dotGlow: string
  groupDotGlow: string
}

const DARK: Palette = {
  background: '#0e0f11',
  glowPrimary: 'rgba(138, 145, 153, 0.28)',
  glowSecondary: 'rgba(199, 200, 202, 0.14)',
  glowTertiary: 'rgba(110, 118, 128, 0.18)',
  bgWord: '#c4c8ce',
  noiseOpacity: 0.16,
  cardBg: '#222426',
  cardShadow: '0 24px 60px rgba(0, 0, 0, 0.28)',
  divider: 'rgba(226, 232, 240, 0.08)',
  accent: '#c4c8ce',
  accentSoft: 'rgba(168, 174, 182, 0.22)',
  changedBg: 'rgba(168, 174, 182, 0.10)',
  trackOn: '#a8aeb6',
  trackOff: 'rgba(148, 163, 184, 0.26)',
  knob: '#f8fafc',
  segmentBg: 'rgba(148, 163, 184, 0.10)',
  segmentActiveBg: 'rgba(168, 174, 182, 0.30)',
  segmentActiveText: '#eceef1',
  chipBg: 'rgba(148, 163, 184, 0.10)',
  commandBg: 'rgba(148, 163, 184, 0.10)',
  warn: '#fbbf24',
  statusDot: '#c4c8ce',
  dotGlow: '0 0 24px rgba(168, 174, 182, 0.8)',
  groupDotGlow: '0 0 18px rgba(138, 145, 153, 0.7)'
}

const LIGHT: Palette = {
  background: '#f4f4f5',
  glowPrimary: 'rgba(199, 200, 202, 0.55)',
  glowSecondary: 'rgba(233, 233, 233, 0.70)',
  glowTertiary: 'rgba(138, 145, 153, 0.20)',
  bgWord: '#282c32',
  noiseOpacity: 0.12,
  cardBg: 'rgba(255, 255, 255, 0.72)',
  cardShadow: '0 20px 50px rgba(30, 27, 75, 0.06)',
  divider: 'rgba(30, 27, 75, 0.07)',
  accent: '#4a5058',
  accentSoft: 'rgba(74, 80, 88, 0.14)',
  changedBg: 'rgba(74, 80, 88, 0.06)',
  trackOn: '#4a5058',
  trackOff: 'rgba(30, 27, 75, 0.16)',
  knob: '#ffffff',
  segmentBg: 'rgba(30, 27, 75, 0.05)',
  segmentActiveBg: '#ffffff',
  segmentActiveText: '#282c32',
  chipBg: 'rgba(30, 27, 75, 0.05)',
  commandBg: 'rgba(30, 27, 75, 0.05)',
  warn: '#8a5a06',
  statusDot: '#4a5058',
  dotGlow: '0 0 22px rgba(74, 80, 88, 0.5)',
  groupDotGlow: '0 0 18px rgba(138, 145, 153, 0.7)'
}

interface RowProps {
  row: SettingRowData
  palette: Palette
}

/** 开关：轨道 + 圆钮，旁边印「开 / 关」，色弱或黑白打印下也分得清 */
const SwitchControl = ({ row, palette }: RowProps) => (
  <div className="flex flex-none items-center gap-5">
    <span
      className={`flex-none whitespace-nowrap text-[34px] font-bold ${row.on ? '' : 'text-foreground/40'}`}
      style={row.on ? { color: palette.accent } : undefined}
    >
      {row.on ? '开' : '关'}
    </span>
    <span
      className="relative flex-none rounded-full"
      style={{ width: 88, minWidth: 88, height: 48, background: row.on ? palette.trackOn : palette.trackOff }}
    >
      <span
        className="absolute top-1 rounded-full shadow-md"
        style={{ width: 40, height: 40, left: row.on ? 44 : 4, background: palette.knob }}
      />
    </span>
  </div>
)

const NumberControl = ({ row, palette }: RowProps) => (
  <div className="flex flex-none flex-col items-end gap-1.5">
    <span className="whitespace-nowrap font-mono text-[44px] font-bold leading-none" style={{ color: palette.accent }}>
      {row.value}
    </span>
    <span className="whitespace-nowrap text-[26px] font-medium text-foreground/40">范围 {row.range}</span>
  </div>
)

const UnknownValue = ({ row, palette }: RowProps) => (
  <span className="flex flex-none items-center gap-2 whitespace-nowrap text-[26px] font-semibold" style={{ color: palette.warn }}>
    <TriangleAlert className="flex-none" size={28} strokeWidth={2} />
    当前值 {row.unknownValue} 不在可选项内
  </span>
)

/** 候选少的单选：右侧分段胶囊，全部列出、当前项高亮 */
const SegmentControl = ({ row, palette }: RowProps) => (
  <div className="flex flex-none flex-col items-end gap-3">
    <div className="flex flex-none items-center rounded-full p-1.5" style={{ background: palette.segmentBg }}>
      {row.options?.map(option => (
        <span
          key={option.label}
          className={`flex-none whitespace-nowrap rounded-full px-6 py-2 text-[28px] ${option.active ? 'font-bold shadow-sm' : 'font-medium text-foreground/45'}`}
          style={option.active ? { background: palette.segmentActiveBg, color: palette.segmentActiveText } : undefined}
        >
          {option.label}
        </span>
      ))}
    </div>
    {row.unknownValue !== undefined && <UnknownValue row={row} palette={palette} />}
  </div>
)

/** 右侧只印当前项；需要列出全部候选时由中间列排版 */
const CurrentChoice = ({ row, palette }: RowProps) => {
  const active = row.options?.find(option => option.active)
  if (!active) {
    // 没高亮有两种成因：落盘值不在候选里（要告警），或者压根没配（buildRow 不带 unknownValue）
    return row.unknownValue !== undefined
      ? <UnknownValue row={row} palette={palette} />
      : <span className="whitespace-nowrap text-[30px] font-semibold text-foreground/40">未设置</span>
  }
  return (
    <span className="flex-none whitespace-nowrap text-[34px] font-bold" style={{ color: palette.accent }}>
      {active.label}
    </span>
  )
}

const OptionChips = ({ row, palette }: RowProps) => (
  <div className="mt-5 flex flex-wrap gap-2.5">
    {row.options?.map(option => (
      <span
        key={option.label}
        className={`whitespace-nowrap rounded-full px-4 py-1.5 text-[24px] ${option.active ? 'font-bold' : 'font-medium text-foreground/45'}`}
        style={option.active ? { background: palette.accentSoft, color: palette.accent } : { background: palette.chipBg }}
      >
        {option.label}
      </span>
    ))}
  </div>
)

const Control = ({ row, palette }: RowProps) => {
  if (row.kind === 'switch') return <SwitchControl row={row} palette={palette} />
  if (row.kind === 'number') return <NumberControl row={row} palette={palette} />
  return (row.options?.length ?? 0) > MAX_SEGMENTS
    ? <CurrentChoice row={row} palette={palette} />
    : <SegmentControl row={row} palette={palette} />
}

/** 左图标、中项名与说明、右控件；刚改的那一行描底并加左侧强调条 */
const Row = ({ row, palette, first }: RowProps & { first: boolean }) => {
  const Icon = SETTING_ICONS[row.icon] ?? FALLBACK_ICONS[row.kind]
  const manyOptions = row.kind === 'choice' && (row.options?.length ?? 0) > MAX_SEGMENTS
  const isForwardAuthor = row.name === '转发节点署名'

  return (
    <div
      className="relative flex items-start py-8"
      style={{ gap: ICON_GAP, paddingInline: ROW_PADDING_X, ...(row.changed ? { background: palette.changedBg } : {}) }}
    >
      {/* 分隔线从文字列起，不穿过图标 */}
      {!first && (
        <span
          className="absolute top-0 h-px"
          style={{ left: ROW_PADDING_X + ICON_SIZE + ICON_GAP, right: ROW_PADDING_X, background: palette.divider }}
        />
      )}
      <span className="block flex-none" style={ICON_SLOT_STYLE}>
        <Icon className="block flex-none" size={ICON_SIZE} style={{ color: palette.accent }} />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-3">
          <span className="whitespace-nowrap text-[38px] font-bold leading-tight text-foreground/90">{row.name}</span>
          {row.needsRestart && <RotateCcw className="flex-none" size={28} strokeWidth={2.25} style={{ color: palette.warn }} />}
        </div>
        <div className={`mt-2 text-[28px] font-medium leading-normal text-foreground/50 ${isForwardAuthor ? '' : 'line-clamp-2'}`}>{row.description}</div>
        <div className="mt-3">
          <span
            className={`inline-block rounded-lg px-3 py-1 font-mono text-[24px] font-semibold text-foreground/55 ${isForwardAuthor ? 'max-w-full whitespace-normal' : 'whitespace-nowrap'}`}
            style={{ background: palette.commandBg }}
          >
            {row.command}
          </span>
        </div>
        {manyOptions && <OptionChips row={row} palette={palette} />}
      </div>
      <div className="flex flex-none self-center">
        <Control row={row} palette={palette} />
      </div>
    </div>
  )
}

interface GroupProps {
  group: SettingGroupData
  palette: Palette
}

/** 主色圆点 + 组名 → 无描边组卡 → 卡外一段说明；说明写在卡外，免得读起来像最后一项的注释 */
const Group = ({ group, palette }: GroupProps) => (
  <section className="mt-18">
    <div className="mb-5 flex items-center gap-4 px-4">
      <span className="flex-none rounded-full" style={{ width: 12, height: 12, minWidth: 12, background: palette.accent, boxShadow: palette.groupDotGlow }} />
      <span className="whitespace-nowrap text-[32px] font-bold tracking-[0.28em]" style={{ color: palette.accent }}>{group.title}</span>
      <span className="font-mono text-[22px] font-semibold tracking-[0.18em] text-foreground/30">{group.items.length} ITEMS</span>
    </div>
    <div className={`overflow-hidden rounded-[36px]${palette === LIGHT ? ' backdrop-blur-xl' : ''}`} style={{ background: palette.cardBg, boxShadow: palette.cardShadow }}>
      {group.items.map((item, index) => (
        <Row key={item.name} row={item} palette={palette} first={index === 0} />
      ))}
    </div>
    {group.note && <p className="mt-5 px-4 text-[26px] font-medium leading-relaxed text-foreground/42">{group.note}</p>}
  </section>
)

/**
 * `#kkk设置` 配置总览。
 *
 * 骨架照用户选定的参考图：单列组卡、卡内整行条目（图标 / 项名与说明 / 控件），组卡之间夹说明。
 * 视觉语言照上游海报：页头大标题 + mono 英文小标签、无描边组卡、五团弥散光、右上背景字与离散噪点。
 * 页头刻意收矮，主体让给组卡列表 —— 这张图要读的是六十来项配置，不是一个大数字。
 */
export const Settings: React.FC<PosterProps<SettingsData>> = React.memo((props) => {
  const { data } = props
  const palette = isDarkMode(props.ctx) ? DARK : LIGHT
  const changed = data.changed
  // 「已将 X 设为 Y」最长约 20 字，1264px 正文宽按 88px 一行放得下 14 字，再长就降一档
  const headlineSize = changed && changed.name.length + changed.display.length > 10 ? 72 : 88

  return (
    <DefaultLayout ctx={props.ctx} className="relative overflow-hidden" style={{ backgroundColor: palette.background }}>
      <div className="pointer-events-none absolute inset-0 z-0 overflow-hidden">
        <div
          className="absolute -left-130 -top-120 h-337.5 w-375 rounded-full blur-[230px]"
          style={{ background: `radial-gradient(ellipse at center, ${palette.glowPrimary} 0%, transparent 72%)` }}
        />
        <div
          className="absolute -right-130 top-225 h-312.5 w-300 rounded-full blur-[240px]"
          style={{ background: `radial-gradient(ellipse at center, ${palette.glowSecondary} 0%, transparent 72%)` }}
        />
        <div
          className="absolute -left-90 h-312.5 w-325 rounded-full blur-[250px]"
          style={{ top: '38%', background: `radial-gradient(ellipse at center, ${palette.glowTertiary} 0%, transparent 72%)` }}
        />
        <div
          className="absolute -right-105 h-312.5 w-312.5 rounded-full blur-[250px]"
          style={{ top: '66%', background: `radial-gradient(ellipse at center, ${palette.glowPrimary} 0%, transparent 72%)` }}
        />
        <div
          className="absolute -bottom-120 -left-80 h-287.5 w-337.5 rounded-full blur-[260px]"
          style={{ background: `radial-gradient(ellipse at center, ${palette.glowSecondary} 0%, transparent 72%)` }}
        />
        <div
          className="pointer-events-none absolute right-14 top-8 select-none whitespace-nowrap font-bold leading-none tracking-[-0.02em]"
          style={{ fontSize: '220px', opacity: 0.04, color: palette.bgWord }}
        >
          SETTINGS
        </div>
      </div>

      {/* 高对比离散噪点层（与 other/runtime 同源数值：离散纯黑白颗粒，深 0.16 / 浅 0.12） */}
      <div className="pointer-events-none absolute inset-0 z-0" style={{ opacity: palette.noiseOpacity }}>
        <svg className="h-full w-full" xmlns="http://www.w3.org/2000/svg">
          <filter id="settingsOverviewNoise" x="0%" y="0%" width="100%" height="100%">
            <feTurbulence type="fractalNoise" baseFrequency="0.8" numOctaves="1" stitchTiles="stitch" result="noise" />
            <feColorMatrix type="saturate" values="0" result="gray" />
            <feComponentTransfer>
              <feFuncR type="discrete" tableValues="0 1" />
              <feFuncG type="discrete" tableValues="0 1" />
              <feFuncB type="discrete" tableValues="0 1" />
            </feComponentTransfer>
          </filter>
          <rect width="100%" height="100%" filter="url(#settingsOverviewNoise)" />
        </svg>
      </div>

      <main className="relative z-10 px-22 pb-16 pt-18">
        <header className="px-4">
          <div className="flex items-center justify-between gap-12">
            <div className="flex items-center gap-4">
              <span
                className="flex-none rounded-full"
                style={{ width: 16, height: 16, minWidth: 16, background: palette.statusDot, boxShadow: palette.dotGlow }}
              />
              <span className="whitespace-nowrap font-mono text-[26px] font-bold tracking-[0.28em] text-foreground/44">
                {changed ? 'SETTING SAVED' : 'KKK SETTINGS'}
              </span>
            </div>
            <span
              className="whitespace-nowrap rounded-full px-6 py-2 font-mono text-[24px] font-bold tracking-[0.12em]"
              style={{ background: palette.accentSoft, color: palette.accent }}
            >
              {data.total} ITEMS
            </span>
          </div>

          <h1 className="mt-8 font-bold leading-[1.1] tracking-[-0.02em]" style={{ fontSize: headlineSize }}>
            {changed ? (
              <>
                <span className="text-foreground/50">已将</span>
                <span style={{ color: palette.accent }}>「{changed.name}」</span>
                <span className="text-foreground/50">设为</span>
                <span style={{ color: palette.accent }}>{changed.display}</span>
              </>
            ) : (
              <span className="text-foreground/90">配置总览</span>
            )}
          </h1>
          {changed?.needsRestart && (
            <div className="mt-5 flex items-center gap-3 text-[32px] font-bold" style={{ color: palette.warn }}>
              <RotateCcw className="flex-none" size={32} strokeWidth={2.25} />
              这一项要重启 Bot 才生效
            </div>
          )}
          <div className="mt-6 flex flex-wrap items-center gap-x-8 gap-y-2 font-mono text-[26px] font-semibold text-foreground/38">
            <span className="whitespace-nowrap">#kkk设置 项名 开启 / 关闭</span>
            <span className="whitespace-nowrap">#kkk设置 项名 数值</span>
            <span className="whitespace-nowrap">#kkk设置 项名 选项</span>
          </div>
        </header>

        {data.groups.map(group => (
          <Group key={group.title} group={group} palette={palette} />
        ))}

        <footer className="mt-18 flex items-end justify-between gap-12 whitespace-nowrap px-4 text-[26px] font-semibold text-foreground/34">
          <span>完整配置项请在锅巴面板调整</span>
          <span className="flex items-center gap-3">
            <RotateCcw className="flex-none" size={24} strokeWidth={2.25} style={{ color: palette.warn }} />
            标记的项改完要重启
          </span>
        </footer>
      </main>
    </DefaultLayout>
  )
})

Settings.displayName = 'Settings'

export default Settings
