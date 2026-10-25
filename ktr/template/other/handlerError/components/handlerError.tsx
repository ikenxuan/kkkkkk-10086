import { Chip } from '@heroui/react'
import { formatDistanceToNow, parse } from 'date-fns'
import { zhCN } from 'date-fns/locale'
import { Braces, CircleAlert, Clock, Cpu, FileText, FileWarning, GitBranch, Network, Puzzle, QrCode, Terminal } from 'lucide-react'
import _ from 'lodash'
import React from 'react'
import { MdSchedule } from 'react-icons/md'

import { DefaultLayout } from '../../../components/DefaultLayout'
import { KkkLogo } from '../../../components/KkkLogo'
import type { PosterProps } from '../../../types/ctx'
import { generateQRCode } from '../../../../utils/QRcode'
import { isDark as isDarkMode } from '../../../../utils/theme'
import { getRandomErrorTitle } from './errorTitles'
import { highlightStack } from './stackHighlight'
import type { AdapterInfo, BusinessError, LogLevel } from './types'
import type { ApiErrorData } from './types'

/**
 * 协议标准的显示名。
 *
 * 存储值一律小写（`qqbot` / `onebot11` …）—— 下面 OneBot 角标的判定写的是
 * `standard.includes('onebot')`，大小写敏感，所以这个值不能为了好看去改。
 * 但 `_.upperFirst(_.camelCase('qqbot'))` 出的是 `Qqbot`：品牌名里的连续大写
 * 被 camelCase 压掉了，卡片上就成了大小写不一的 `Qqbot`。
 * 有正规写法的值在这里显式列出，其余仍走 camelCase 兜底（`milky` → `Milky`）。
 * OneBot 两条带 `v`：`v11` / `v12` 是协议版本的正式写法，也与上游的说法一致。
 */
const STANDARD_DISPLAY_NAMES: Record<string, string> = {
  qqbot: 'QQBot',
  onebot11: 'OneBot v11',
  onebot12: 'OneBot v12'
}

const formatStandard = (standard: unknown): string => {
  const text = String(standard)
  return STANDARD_DISPLAY_NAMES[text.toLowerCase()] || _.upperFirst(_.camelCase(text))
}

/**
 * 把协议标准印成一句话。
 *
 * 出字仍走 `formatStandard`：`ErrorHandler/adapter.ts` 的 `getStandard` 把「出字归模板的
 * formatStandard 管」写进了自己的 JSDoc，这里另起一张表会让那句话失效，也会遮掉上面那张表。
 * @param standard 适配器声明的协议标准，取值一律小写（同上 `getStandard`）
 * @returns 形如「符合 OneBot11 标准」；认不出标准时改说它没声明
 */
const standardSentenceOf = (standard: unknown): string => {
  const key = String(standard ?? '').toLowerCase()
  // `unknown` 是 getStandard 认不出标准时的兜底、`other` 是 Karin 枚举里的同义值，两者都不能印成「符合 Unknown 标准」
  if (key === '' || key === 'unknown' || key === 'other') return '未声明通用标准'
  return `符合 ${formatStandard(standard)} 标准`
}

/**
 * ANSI 颜色代码映射
 */
const ansiColorMap: Record<number, string> = {
  30: 'text-foreground',
  31: 'text-danger',
  32: 'text-success',
  33: 'text-warning',
  34: 'text-accent',
  35: 'text-accent',
  36: 'text-cyan-600',
  37: 'text-muted',
  90: 'text-foreground/70',
  91: 'text-danger',
  92: 'text-success',
  93: 'text-warning',
  94: 'text-accent',
  95: 'text-accent',
  96: 'text-muted',
  97: 'text-background/80'
}

const ansi256ToColor = (colorCode: number): string => {
  const standardColors = [
    '#000000',
    '#800000',
    '#008000',
    '#808000',
    '#000080',
    '#800080',
    '#008080',
    '#c0c0c0',
    '#808080',
    '#ff0000',
    '#00ff00',
    '#ffff00',
    '#0000ff',
    '#ff00ff',
    '#00ffff',
    '#ffffff'
  ]
  if (colorCode < 16) return standardColors[colorCode]
  if (colorCode < 232) {
    const index = colorCode - 16
    const r = Math.floor(index / 36),
      g = Math.floor((index % 36) / 6),
      b = index % 6
    const toHex = (v: number) => (v === 0 ? 0 : 55 + v * 40).toString(16).padStart(2, '0')
    return `#${toHex(r)}${toHex(g)}${toHex(b)}`
  }
  const gray = (colorCode - 232) * 10 + 8
  const hex = gray.toString(16).padStart(2, '0')
  return `#${hex}${hex}${hex}`
}

const convertAnsiToHtml = (text: string): string => {
  // 完全避免在正则字面量中出现任何转义
  const ESC = String.fromCharCode(27)
  const ansiRegex = new RegExp(ESC + '\\[([0-9;]+)m', 'g')
  let result = '',
    lastIndex = 0
  let currentStyles: { classes: string[]; inlineColor?: string } = { classes: [] }
  let match

  const escapeHtml = (str: string) =>
    str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#039;')
  const formatLogContent = (content: string) =>
    escapeHtml(content).replace(
      /([\u3400-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef]+)/g,
      '<span class="font-[HarmonyOS_Sans_SC]">$1</span>'
    )
  const makeSpan = (content: string) => {
    const hasClass = currentStyles.classes.length > 0,
      hasInline = currentStyles.inlineColor
    if (!hasClass && !hasInline) return formatLogContent(content)
    const classAttr = hasClass ? ` class="${currentStyles.classes.join(' ')}"` : ''
    const styleAttr = hasInline ? ` style="color: ${currentStyles.inlineColor}"` : ''
    return `<span${classAttr}${styleAttr}>${formatLogContent(content)}</span>`
  }

  while ((match = ansiRegex.exec(text)) !== null) {
    if (match.index > lastIndex) result += makeSpan(text.substring(lastIndex, match.index))
    const codes = match[1].split(';').map(Number)
    let i = 0
    while (i < codes.length) {
      const code = codes[i]
      if (code === 90 && codes[i + 1] === 2) {
        currentStyles.classes = currentStyles.classes.filter((c) => !c.startsWith('text-'))
        currentStyles.inlineColor = undefined
        currentStyles.classes.push('text-muted')
        i++
      } else if (code === 0 || code === 39 || code === 49) {
        currentStyles.classes = currentStyles.classes.filter(
          (c) => !c.startsWith('text-') && !c.startsWith('bg-') && !c.startsWith('dark:')
        )
        currentStyles.inlineColor = undefined
      } else if (code === 1) {
        if (!currentStyles.classes.includes('font-bold')) currentStyles.classes.push('font-bold')
      } else if (code === 22) {
        currentStyles.classes = currentStyles.classes.filter((c) => c !== 'font-bold')
      } else if (code === 38 && codes[i + 1] === 5) {
        const colorCode = codes[i + 2]
        if (colorCode !== undefined) {
          currentStyles.classes = currentStyles.classes.filter((c) => !c.startsWith('text-') && !c.startsWith('dark:'))
          currentStyles.inlineColor = ansi256ToColor(colorCode)
          i += 2
        }
      } else if (ansiColorMap[code]) {
        currentStyles.classes = currentStyles.classes.filter((c) => !c.startsWith('text-') && !c.startsWith('dark:'))
        currentStyles.inlineColor = undefined
        currentStyles.classes.push(ansiColorMap[code])
      }
      i++
    }
    lastIndex = ansiRegex.lastIndex
  }
  if (lastIndex < text.length) result += makeSpan(text.substring(lastIndex))
  return result
}

/**
 * 取最后一个 `node_modules/` 之后的那一段（包名），供调用栈归属判定。
 * 只看路径里有没有 `node_modules` 不够：装在 `node_modules` 里跑的本插件每一帧都会被压暗，所以改比「和本模块是不是同一个包」。
 * 只做字符串切分、不引 `node:*`：模板按浏览器代码打包，`node:url` 会被 externalize 成空壳，模块求值期就抛。
 * @param input 模块 URL 或帧里的路径原文
 * @returns 包名；不在 `node_modules` 里时为 `undefined`
 */
const packageSegmentOf = (input: string): string | undefined => {
  const path = input.replace(/\\/g, '/')
  const marker = '/node_modules/'
  const at = path.lastIndexOf(marker)
  if (at < 0) return undefined
  return path.slice(at + marker.length).split('/')[0]
}

/** 本模块所在的包名；从 Yunzai 的 `plugins/` 目录或源码树加载时为 `undefined` */
const selfPackageSegment = packageSegmentOf(import.meta.url)

/**
 * 判断调用帧是否属于本插件自己的代码。
 * @param location 帧里的位置原文，形如 `路径:行:列` 或 `node:internal/…`
 * @returns 是否属于本插件自己的代码
 */
const isOwnFrameLocation = (location: string): boolean => {
  const path = location.replace(/\\/g, '/')
  if (/^node:|\(node:/.test(path)) return false
  if (!path.includes('/node_modules/')) return true
  return packageSegmentOf(path) === selfPackageSegment
}

/**
 * 不直接全换成 `highlightStack` 是为了不倒退：`stack` 的类型只是 string，
 * 将来若有人塞进一段已上色的转储，结构高亮不认识转义序列，会把 `ESC[31m`
 * escape 进 HTML —— 卡片上多出一串 `[31m` 残渣。
 *
 * @param text 调用栈原文
 * @param isDark 是否深色模式
 * @returns 可交给 dangerouslySetInnerHTML 的 HTML
 */
const renderStack = (text: string, isDark: boolean): string =>
  text.includes(String.fromCharCode(27)) ? convertAnsiToHtml(text) : highlightStack(text, isDark, { isOwnFrame: isOwnFrameLocation })

const getLogLevelTheme = (level: LogLevel, isDark: boolean) => {
  const themeMap: Record<
    LogLevel,
    {
      bgClass: string
      borderClass: string
      textClass: string
      iconClass: string
      levelClass: string
      dotClass: string
    }
  > = {
    TRAC: {
      bgClass: isDark ? 'bg-muted/10' : 'bg-muted/5',
      borderClass: 'border-muted/20',
      textClass: 'text-muted',
      iconClass: 'text-muted',
      levelClass: isDark ? 'text-muted/10' : 'text-muted/10',
      dotClass: 'bg-muted/40'
    },
    DEBU: {
      bgClass: isDark ? 'bg-cyan-400/10' : 'bg-cyan-500/5',
      borderClass: isDark ? 'border-cyan-400/20' : 'border-cyan-500/20',
      textClass: isDark ? 'text-cyan-400' : 'text-cyan-600',
      iconClass: isDark ? 'text-cyan-400' : 'text-cyan-600',
      levelClass: isDark ? 'text-cyan-400/10' : 'text-cyan-600/10',
      dotClass: isDark ? 'bg-cyan-400/40' : 'bg-cyan-500/40'
    },
    MARK: {
      bgClass: isDark ? 'bg-muted/10' : 'bg-muted/5',
      borderClass: 'border-muted/20',
      textClass: 'text-muted',
      iconClass: 'text-muted',
      levelClass: isDark ? 'text-muted/10' : 'text-muted/10',
      dotClass: 'bg-muted/40'
    },
    INFO: {
      bgClass: 'bg-success-soft',
      borderClass: 'border-success/25',
      textClass: 'text-success',
      iconClass: 'text-success',
      levelClass: isDark ? 'text-success/10' : 'text-success/10',
      dotClass: 'bg-success/40'
    },
    WARN: {
      bgClass: 'bg-warning-soft',
      borderClass: 'border-warning/25',
      textClass: 'text-warning',
      iconClass: 'text-warning',
      levelClass: isDark ? 'text-warning/10' : 'text-warning-soft',
      dotClass: 'bg-warning/40'
    },
    ERRO: {
      bgClass: 'bg-danger-soft',
      borderClass: 'border-danger/25',
      textClass: 'text-danger',
      iconClass: 'text-danger',
      levelClass: isDark ? 'text-danger/10' : 'text-danger/10',
      dotClass: 'bg-danger/40'
    },
    FATA: {
      bgClass: isDark ? 'bg-pink-400/10' : 'bg-pink-500/5',
      borderClass: isDark ? 'border-pink-400/25' : 'border-pink-500/25',
      textClass: isDark ? 'text-pink-400' : 'text-pink-500',
      iconClass: isDark ? 'text-pink-400' : 'text-pink-500',
      levelClass: isDark ? 'text-pink-400/10' : 'text-pink-500/10',
      dotClass: isDark ? 'bg-pink-400/40' : 'bg-pink-500/40'
    }
  }
  return themeMap[level] || themeMap['TRAC']
}

// src/module/utils/ErrorHandler/adapter.ts 里有一份等价副本（那边还带单元测试），因为 ktr/ 是独立模板树不导入 src/；改这里必须同步改那一份
const ADAPTER_LOGO_RULES: Array<{ pattern: RegExp; path: string }> = [
  { pattern: /napcat/i, path: '/image/other/handlerError/napcat.webp' },
  { pattern: /lagrange/i, path: '/image/other/handlerError/lagrange.webp' },
  { pattern: /chronocat/i, path: '/image/other/handlerError/chronocat.svg' },
  { pattern: /llonebot|lltwo(bot)?/i, path: '/image/other/handlerError/llonebot.webp' },
  // 资源名沿用 Karin 的 conwechat 拼写，但宿主适配器自称 ComWeChat（plugins/adapter/ComWeChat.js），只写 conwechat 在 Yunzai 上一次都命中不到
  { pattern: /co[mn]wechat/i, path: '/image/other/handlerError/conwechat.webp' },
  { pattern: /go[-_ ]?cq|gocq[-_ ]?http/i, path: '/image/other/handlerError/gocq-http.webp' },
  { pattern: /milky/i, path: '/image/other/handlerError/Milky.png' },
  { pattern: /satori/i, path: '/image/other/handlerError/satori.png' },
  { pattern: /onebot|ob11/i, path: '/image/other/handlerError/onebot.png' },
  // QQBot 排在 OneBot 系之后：官方 Bot 的字段里不会出现 napcat/onebot 标识，而某些 OneBot 实现的 apk 信息里可能带 "QQ" 字样
  { pattern: /qq[-_ ]?bot/i, path: '/image/other/handlerError/QQBot.svg' }
]

const getAdapterLogoPath = (adapterInfo: AdapterInfo): string | undefined => {
  const values = Object.values(adapterInfo).filter((value): value is string | number => typeof value === 'string' || typeof value === 'number')
  return ADAPTER_LOGO_RULES.find(rule => rule.pattern.test(values.join(' ')))?.path
}

/**
 * 协议标准那一格的徽标，只按 standard 挑；按名字挑的是协议实现那一格。
 * @param standard 适配器声明的协议标准，取值一律小写（OneBot 那条照旧大小写敏感，见 STANDARD_DISPLAY_NAMES）
 * @returns 徽标路径；不是 Milky / Satori / OneBot 时为 undefined
 */
const standardLogoOf = (standard: unknown): string | undefined => {
  const text = String(standard)
  if (text.toLowerCase() === 'milky') return '/image/other/handlerError/Milky.png'
  if (text.toLowerCase() === 'satori') return '/image/other/handlerError/satori.png'
  if (text.includes('onebot')) return '/image/other/handlerError/onebot.png'
  return undefined
}

/** 徽标的透明度渐变：右上角全不透明，往左下收到一半。 */
const LOGO_MASK = 'linear-gradient(to bottom left, rgba(0,0,0,1) 0%, rgba(0,0,0,0.5) 100%)'

/**
 * 适配器卡片格内的徽标，作为文字块的 flex 兄弟节点排版。
 *
 * 只定高不定宽：徽标长宽比由调用点决定（napcat 是竖图、onebot 是方图），定宽会把非方图压扁。
 * 高度 64px 照上游，但两行文字块按本仓 class 只有 56px（text-sm 20 + mb-1 4 + text-2xl 32），
 * 带徽标的格子因此高出 8px，网格行 stretch 后同行没徽标的格子底部跟着空出 8px；徽标再高还会继续撑高整行。
 * 不能换成 `h-full`：高度会先喂给宽度、再反过来撑开行高，格子直接涨到 600px。
 * @param src 徽标资源路径，为空时整块不渲染、文字区照常铺满
 * @param alt 徽标替代文本
 */
const CardLogo: React.FC<{ src?: string; alt: string }> = ({ src, alt }) => {
  if (!src) return null
  return (
    <img
      src={src}
      alt={alt}
      className="h-16 w-auto object-contain shrink-0 self-center rounded-xl"
      style={{ WebkitMaskImage: LOGO_MASK, maskImage: LOGO_MASK }}
    />
  )
}

const SectionTitle: React.FC<{ icon: React.ReactNode; en: string; zh: string; color: string }> = ({ icon, en, zh, color }) => (
  <div className="flex items-center gap-5 mb-6">
    {icon}
    <div className="flex flex-col leading-tight">
      <span className="text-xl font-semibold tracking-[0.2em] uppercase" style={{ color }}>
        {en}
      </span>
      <span className="text-base font-medium tracking-[0.08em] opacity-80" style={{ color }}>
        {zh}
      </span>
    </div>
  </div>
)

/**
 * 把已经格式化过的构建时间换算成「多久以前」。
 * 格式对不上就返回空串，让调用方退化成只显示绝对时间——绝不能让它在 SSR 阶段抛异常。
 */
const formatBuildTimeAgo = (buildTime?: string): string => {
  if (!buildTime) return ''
  const parsed = parse(buildTime, 'yyyy年MM月dd日 HH:mm', new Date())
  if (Number.isNaN(parsed.getTime())) return ''
  try {
    return formatDistanceToNow(parsed, { locale: zhCN })
  } catch {
    return ''
  }
}

/**
 * API错误显示组件 - 手机端 Apple 风格
 */
export const handlerError: React.FC<PosterProps<ApiErrorData>> = (props) => {
  const { data } = props
  const isDark = isDarkMode(props.ctx)
  const isBusinessError = data.type === 'business_error'
  const businessError = isBusinessError ? (data.error as BusinessError) : null
  const displayMethod = businessError?.businessName || data.method
  // 接口类错误没有 JS 调用栈，此时改用结构化诊断字段填充该区块；两者都为空时整块不渲染，避免出现空盒子
  const stackText = String(businessError?.stack || data.error?.stack || '')
  const diagnostics = businessError?.diagnostics ?? []
  const hasFailureDetail = stackText !== '' || diagnostics.length > 0
  // name/message 单独渲染、不依赖 stack：render.ts:15 的 normalizeError 对 `throw '字符串'` 这类非对象抛出只给得出 message，stack 为空会让整块被跳过，卡片上一个字的错误原因都没有
  const errorName = String(data.error?.name || '')
  const errorMessage = String(data.error?.message || '')
  const errorSummary = [errorName === 'Error' ? '' : errorName, errorMessage]
    .filter(Boolean)
    .join(': ')
  const buildTimeAgo = formatBuildTimeAgo(data.buildTime)

  // 631 配色 - 红/珊瑚色系
  const bgColor = isDark ? '#0f0a0a' : '#faf5f5'
  const primaryColor = isDark ? '#f87171' : '#dc2626'
  const secondaryColor = isDark ? '#fca5a5' : '#b91c1c'
  const mutedColor = isDark ? 'rgba(248,113,113,0.7)' : '#991b1b'
  const accentColor = isDark ? '#fecaca' : '#7f1d1d'

  return (
    <DefaultLayout
      ctx={props.ctx}
      className="relative overflow-hidden"
      style={{ backgroundColor: bgColor, width: '1440px' }}
    >
      {/* 弥散光背景 - 深浅模式完全适配 */}
      <div className="absolute inset-0 pointer-events-none">
        {/* 左上主光斑 */}
        <div
          className="absolute rounded-full w-300 h-350 -top-75 -left-50 blur-[120px] -rotate-15"
          style={{
            background: isDark
              ? 'radial-gradient(ellipse at 40% 40%, rgba(220,38,38,0.35) 0%, rgba(185,28,28,0.18) 50%, transparent 100%)'
              : 'radial-gradient(ellipse at 40% 40%, rgba(248,113,113,0.45) 0%, rgba(252,165,165,0.22) 50%, transparent 100%)'
          }}
        />
        {/* 右侧光斑 */}
        <div
          className="absolute rounded-full w-225 h-250 top-100 -right-25 blur-[100px] rotate-20"
          style={{
            background: isDark
              ? 'radial-gradient(ellipse at 50% 50%, rgba(127,29,29,0.3) 0%, rgba(69,10,10,0.15) 50%, transparent 100%)'
              : 'radial-gradient(ellipse at 50% 50%, rgba(254,202,202,0.4) 0%, rgba(254,226,226,0.2) 50%, transparent 100%)'
          }}
        />
        {/* 底部光斑 */}
        <div
          className="absolute rounded-full w-250 h-200 -bottom-50 left-50 blur-[140px] -rotate-10"
          style={{
            background: isDark
              ? 'radial-gradient(ellipse at 50% 60%, rgba(153,27,27,0.3) 0%, rgba(127,29,29,0.15) 50%, transparent 100%)'
              : 'radial-gradient(ellipse at 50% 60%, rgba(252,165,165,0.35) 0%, rgba(254,202,202,0.18) 50%, transparent 100%)'
          }}
        />
      </div>

      {/* 单色噪点层 - 明显颗粒感 */}
      <div className="absolute inset-0 pointer-events-none" style={{ opacity: isDark ? 0.12 : 0.18 }}>
        <svg className="w-full h-full" xmlns="http://www.w3.org/2000/svg">
          <filter id="errorPixelNoise" x="0%" y="0%" width="100%" height="100%">
            <feTurbulence type="fractalNoise" baseFrequency="0.8" numOctaves="1" stitchTiles="stitch" result="noise" />
            <feColorMatrix type="saturate" values="0" result="gray" />
            <feComponentTransfer>
              <feFuncR type="discrete" tableValues="0 1" />
              <feFuncG type="discrete" tableValues="0 1" />
              <feFuncB type="discrete" tableValues="0 1" />
            </feComponentTransfer>
          </filter>
          <rect width="100%" height="100%" filter="url(#errorPixelNoise)" />
        </svg>
      </div>

      {/* 背景大字装饰：置于页首区域之后，避免与页脚重叠 */}
      <div className="absolute top-40 right-16 pointer-events-none select-none opacity-[0.03]">
        <span
          className="text-[180px] font-bold tracking-tighter leading-none block text-right"
          style={{ color: isDark ? '#fff' : '#7f1d1d' }}
        >
          ERROR
        </span>
      </div>

      {/* 四周装饰性图形点缀。页脚在画布内且背景透明，装饰层铺到 inset-0 会从页脚文字下面透出来，所以下边界留出页脚高度 */}
      <div className="absolute inset-x-0 top-0 bottom-72 pointer-events-none overflow-hidden z-0">
        {/* 右上角：实心方块阵列 */}
        <div className="absolute top-10 right-10 grid grid-cols-2 gap-3 opacity-20">
          <div className="w-4 h-4" style={{ backgroundColor: primaryColor }} />
          <div className="w-4 h-4" style={{ backgroundColor: secondaryColor }} />
          <div className="w-4 h-4" style={{ backgroundColor: secondaryColor }} />
          <div className="w-4 h-4" style={{ backgroundColor: primaryColor }} />
        </div>

        {/* 左下角：对角线条纹 */}
        <div
          className="absolute bottom-0 left-0 w-125 h-125 opacity-[0.06] pointer-events-none"
          style={{
            backgroundImage: `repeating-linear-gradient(45deg, ${primaryColor}, ${primaryColor} 4px, transparent 2px, transparent 12px)`,
            maskImage: 'linear-gradient(to top right, black, transparent 70%)',
            WebkitMaskImage: 'linear-gradient(to top right, black, transparent 70%)'
          }}
        />

        {/* 右侧：同心圆弧。垂直居中浮在内容场里，只让右边缘裁它 —— 贴装饰层下边界会被那条看不见的线横切成两截弧，像渲染坏了 */}
        <div className="absolute top-1/2 -translate-y-1/2 -right-40 w-150 h-150 opacity-10 pointer-events-none">
          <div className="absolute bottom-0 right-0 w-full h-full border-40 rounded-full" style={{ borderColor: primaryColor }} />
          <div
            className="absolute bottom-20 right-20 w-[calc(100%-160px)] h-[calc(100%-160px)] border-20 rounded-full"
            style={{ borderColor: secondaryColor }}
          />
          <div
            className="absolute bottom-35 right-35 w-[calc(100%-280px)] h-[calc(100%-280px)] border-10 rounded-full"
            style={{ borderColor: mutedColor }}
          />
        </div>
      </div>

      {/* 内容层：高度由信息量决定，不用 h-full + mt-auto 撑出空白带 */}
      <div className="relative z-10 flex flex-col p-16">
        {/* 顶部状态栏 */}
        <div className="flex items-center justify-between mb-14">
          {/* 优化后的左侧状态标签 */}
          <div className="flex items-center">
            {/* 左侧装饰竖条 */}
            <div
              className="h-16 w-3 mr-4 opacity-80"
              style={{
                backgroundColor: primaryColor,
                backgroundImage: 'repeating-linear-gradient(45deg, transparent, transparent 2px, rgba(0,0,0,0.2) 2px, rgba(0,0,0,0.2) 4px)'
              }}
            />

            {/* 主标签容器 */}
            <div
              className="relative px-8 py-3 backdrop-blur-md"
              style={{
                backgroundColor: isDark ? 'rgba(255,255,255,0.03)' : 'rgba(0,0,0,0.02)',
                border: `1px solid ${isDark ? 'rgba(255,255,255,0.1)' : 'rgba(0,0,0,0.05)'}`
              }}
            >
              {/* 四角装饰钉 */}
              <div className="absolute top-0 left-0 w-2 h-2 border-t-2 border-l-2" style={{ borderColor: primaryColor }} />
              <div className="absolute top-0 right-0 w-2 h-2 border-t-2 border-r-2" style={{ borderColor: primaryColor }} />
              <div className="absolute bottom-0 left-0 w-2 h-2 border-b-2 border-l-2" style={{ borderColor: primaryColor }} />
              <div className="absolute bottom-0 right-0 w-2 h-2 border-b-2 border-r-2" style={{ borderColor: primaryColor }} />

              <div className="flex items-center gap-6">
                {/* 状态指示器 */}
                <div
                  className="flex flex-col items-center justify-center border-r pr-6"
                  style={{ borderColor: isDark ? 'rgba(255,255,255,0.1)' : 'rgba(0,0,0,0.1)' }}
                >
                  <div
                    className="w-4 h-4 rounded-full shadow-[0_0_15px_currentColor] animate-pulse"
                    style={{ backgroundColor: primaryColor, color: primaryColor }}
                  />
                  <span className="text-[10px] font-mono mt-2 tracking-wider opacity-50" style={{ color: mutedColor }}>
                    ERR.01
                  </span>
                </div>

                {/* 文字信息 */}
                <div className="flex flex-col">
                  <span
                    className="text-xs font-mono font-bold tracking-[0.4em] uppercase mb-1 opacity-50"
                    style={{ color: secondaryColor }}
                  >
                    System Alert
                  </span>
                  <span className="text-2xl font-bold tracking-[0.25em] uppercase" style={{ color: primaryColor }}>
                    Runtime Exception
                  </span>
                </div>
              </div>
            </div>
          </div>
          {/* 优化后的时间显示模块 */}
          <div className="flex items-center gap-8 pr-12">
            {/* 装饰线条组 */}
            <div className="flex flex-col gap-1 items-end opacity-40">
              <div className="w-16 h-0.5" style={{ backgroundColor: primaryColor }} />
              <div className="w-8 h-0.5" style={{ backgroundColor: secondaryColor }} />
            </div>

            {/* 时间数字显示 */}
            <div className="text-right">
              <div className="flex items-center justify-end gap-3 mb-1">
                <span className="text-xs font-bold tracking-[0.3em] uppercase opacity-60" style={{ color: mutedColor }}>
                  System Time
                </span>
                <span className="w-2 h-2 rounded-full animate-pulse" style={{ backgroundColor: primaryColor }} />
              </div>
              <div className="font-mono text-5xl font-bold tracking-widest leading-none" style={{ color: mutedColor }}>
                {new Date(data.timestamp).toLocaleTimeString('en-GB', { hour12: false })}
              </div>
            </div>

            {/* 分割线 */}
            <div className="h-12 w-0.5 opacity-20" style={{ backgroundColor: mutedColor }} />

            {/* 日期显示 */}
            <div className="text-right">
              <div className="text-xs font-bold tracking-[0.3em] uppercase opacity-60 mb-1" style={{ color: mutedColor }}>
                Date
              </div>
              <div className="font-mono text-3xl font-bold tracking-[0.2em]" style={{ color: secondaryColor }}>
                {new Date(data.timestamp)
                  .toLocaleDateString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' })
                  .replaceAll('/', '-')}
              </div>
            </div>
          </div>
        </div>

        {/* 主标题 */}
        <div className="mb-20">
          <h1 className="text-[120px] font-bold leading-none tracking-tight mb-10" style={{ color: accentColor }}>
            {getRandomErrorTitle()}
          </h1>
          <p className="text-5xl font-semibold" style={{ color: primaryColor }}>
            {displayMethod}
          </p>
          {errorSummary && (
            <p
              className="text-4xl font-medium leading-snug mt-8 break-all"
              style={{ color: secondaryColor }}
            >
              {errorSummary}
            </p>
          )}
        </div>

        {/* 验证二维码 */}
        {data.isVerification && data.verificationUrl && (
          <div className="mb-16 p-12 rounded-[40px]" style={{ backgroundColor: isDark ? 'rgba(0,0,0,0.25)' : 'rgba(255,255,255,0.6)' }}>
            <div className="flex items-center gap-6 mb-10">
              <QrCode size={40} className="text-warning" />
              <span className="text-3xl font-semibold" style={{ color: accentColor }}>
                人机验证
              </span>
            </div>
            <div className="flex gap-16 items-center">
              <img src={generateQRCode(data.verificationUrl, isDark)} alt="验证二维码" className="w-64 h-64 rounded-3xl" />
              <div className="space-y-6">
                <p className="text-3xl" style={{ color: secondaryColor }}>
                  请在 120 秒内完成验证
                </p>
                <ol className="space-y-4 text-2xl" style={{ color: mutedColor }}>
                  <li>1. 使用手机扫描二维码</li>
                  <li>2. 在网页中完成人机验证</li>
                  <li>3. 将验证结果发送至此对话</li>
                </ol>
                {data.verificationUrl && (
                  <p className="text-xl break-all mt-8" style={{ color: mutedColor }}>
                    {data.verificationUrl}
                  </p>
                )}
              </div>
            </div>
          </div>
        )}

        {/* 触发命令 */}
        {data.triggerCommand && (
          <div className="mb-14">
            <SectionTitle
              icon={<Terminal size={36} style={{ color: mutedColor }} />}
              en="Trigger Command"
              zh="触发命令"
              color={mutedColor}
            />
            <div className="p-10 rounded-[36px]" style={{ backgroundColor: isDark ? 'rgba(0,0,0,0.2)' : 'rgba(255,255,255,0.5)' }}>
              <pre
                className="text-3xl leading-relaxed whitespace-pre-wrap break-all font-mono"
                style={{ color: accentColor }}
                dangerouslySetInnerHTML={{ __html: convertAnsiToHtml(data.triggerCommand) }}
              />
            </div>
          </div>
        )}

        {/* 错误堆栈 / 结构化诊断 */}
        {hasFailureDetail && (
          <div className="mb-14">
            <SectionTitle
              icon={<CircleAlert size={36} style={{ color: mutedColor }} />}
              en={diagnostics.length > 0 ? 'Failure Details' : 'Stack Trace'}
              zh={diagnostics.length > 0 ? '故障详情' : businessError?.dump ? '调用栈（对象转储见下）' : '错误堆栈'}
              color={mutedColor}
            />
            <div
              className="p-10 rounded-[36px]"
              style={{
                backgroundColor: isDark ? 'rgba(220,38,38,0.1)' : 'rgba(254,202,202,0.4)',
                border: `1px solid ${isDark ? 'rgba(248,113,113,0.2)' : 'rgba(252,165,165,0.5)'}`
              }}
            >
              {/* 结构化字段用分隔线与间距分区，不嵌套小卡片 */}
              {diagnostics.length > 0 && (
                <dl className="flex flex-col">
                  {diagnostics.map((item, index) => (
                    <div
                      key={item.label}
                      className="flex gap-8 py-5"
                      style={{
                        borderTop: index === 0
                          ? undefined
                          : `1px solid ${isDark ? 'rgba(248,113,113,0.14)' : 'rgba(220,38,38,0.1)'}`
                      }}
                    >
                      <dt className="text-2xl font-medium shrink-0 w-56" style={{ color: mutedColor }}>
                        {item.label}
                      </dt>
                      <dd
                        className="text-2xl font-mono leading-relaxed break-all min-w-0 flex-1"
                        style={{ color: isDark ? 'rgba(255,255,255,0.85)' : 'rgba(127,29,29,0.9)' }}
                      >
                        {item.value}
                      </dd>
                    </div>
                  ))}
                </dl>
              )}

              {stackText && (
                <>
                  {diagnostics.length > 0 && (
                    <p
                      className="text-xl font-semibold tracking-[0.18em] uppercase mt-8 mb-4 pt-6"
                      style={{
                        color: mutedColor,
                        borderTop: `1px solid ${isDark ? 'rgba(248,113,113,0.2)' : 'rgba(220,38,38,0.14)'}`
                      }}
                    >
                      Call Stack / 调用栈
                    </p>
                  )}
                  <pre
                    className="text-2xl leading-relaxed whitespace-pre-wrap break-all font-mono"
                    style={{ color: isDark ? 'rgba(255,255,255,0.85)' : 'rgba(127,29,29,0.9)' }}
                    dangerouslySetInnerHTML={{ __html: renderStack(stackText, isDark) }}
                  />
                </>
              )}
            </div>
          </div>
        )}

        {/* 对象转储：非 amagi 异常的自有属性，帧已在上面单独高亮 */}
        {businessError?.dump && (
          <div className="mb-14">
            <SectionTitle
              icon={<Braces size={36} style={{ color: mutedColor }} />}
              en="Object Dump"
              zh="对象转储"
              color={mutedColor}
            />
            <div
              className="p-10 rounded-[36px]"
              style={{ backgroundColor: isDark ? 'rgba(0,0,0,0.2)' : 'rgba(255,255,255,0.5)' }}
            >
              <pre
                className="text-2xl leading-relaxed whitespace-pre-wrap break-all font-mono"
                style={{ color: isDark ? 'rgba(255,255,255,0.85)' : 'rgba(127,29,29,0.9)' }}
                dangerouslySetInnerHTML={{ __html: convertAnsiToHtml(businessError.dump) }}
              />
            </div>
          </div>
        )}

        {/* 响应体原文：只有反爬页 / 拦截文本那一类才有，诊断区那句「错误描述」在这种响应下是 amagi 的兜底句 */}
        {businessError?.rawBody && (
          <div className="mb-14">
            <SectionTitle
              icon={<FileWarning size={36} style={{ color: mutedColor }} />}
              en="Response Body"
              zh="响应体原文"
              color={mutedColor}
            />
            <div
              className="p-10 rounded-[36px]"
              style={{ backgroundColor: isDark ? 'rgba(0,0,0,0.2)' : 'rgba(255,255,255,0.5)' }}
            >
              <pre
                className="text-2xl leading-relaxed whitespace-pre-wrap break-all font-mono"
                style={{ color: isDark ? 'rgba(255,255,255,0.85)' : 'rgba(127,29,29,0.9)' }}
              >
                {businessError.rawBody}
              </pre>
            </div>
          </div>
        )}

        {/* 执行日志 */}
        {data.logs && data.logs.length > 0 && (
          <div className="mb-14">
            <SectionTitle
              icon={<FileText size={36} style={{ color: mutedColor }} />}
              en="Execution Logs"
              zh="执行日志"
              color={mutedColor}
            />
            <div className="space-y-6">
              {data.logs.map((log, index) => {
                const theme = getLogLevelTheme(log.level, isDark)
                return (
                  <fieldset key={index} className={`relative rounded-3xl ${theme.bgClass} border-2 ${theme.borderClass} p-6`}>
                    {/* 时间戳：群/用户这类合成条目没有时间，此时整条 legend 不渲染，避免空胶囊 */}
                    {log.timestamp
                      ? (
                        <legend className="flex items-center gap-2 ml-4">
                          {/* 左侧圆角装饰 */}
                          <span className={`w-2 h-6 rounded-full -mr-1.5 ${theme.dotClass}`} />
                          <span className="flex items-center gap-2 px-3">
                            <Clock size={18} className={theme.iconClass} />
                            <span className={`text-xl font-mono font-medium ${theme.textClass}`}>{log.timestamp}</span>
                          </span>
                          {/* 右侧圆角装饰 */}
                          <span className={`w-2 h-6 rounded-full -ml-1.5 ${theme.dotClass}`} />
                        </legend>
                        )
                      : null}

                    {/* 日志等级 */}
                    <div className="absolute bottom-2 right-6 pointer-events-none">
                      <span className={`text-6xl font-bold uppercase leading-none tracking-tight ${theme.levelClass}`}>{log.level}」</span>
                    </div>

                    {/* 日志内容 */}
                    <div
                      className="relative z-1 text-2xl font-mono whitespace-pre-wrap break-all leading-relaxed"
                      style={{ color: isDark ? 'rgba(255,255,255,0.88)' : 'rgba(0,0,0,0.82)' }}
                      dangerouslySetInnerHTML={{ __html: convertAnsiToHtml(log.message) }}
                    />
                  </fieldset>
                )
              })}
            </div>
          </div>
        )}

        {/* 底部版本信息 */}
        <div className="pt-12" style={{ borderTop: `2px solid ${isDark ? 'rgba(248,113,113,0.15)' : 'rgba(252,165,165,0.3)'}` }}>
          {/* 和页脚各一份版本信息不是重复：这份是出错环境的框架/插件版本（截图报 bug 最先要读的），页脚那份是全模板统一的品牌带；适配器信息页脚没有 */}
          <div className="grid grid-cols-2 gap-10 mb-12">
            <div className="flex items-center gap-6">
              {/* 本仓这张 Yunzai 图没有透明边，按上游 frame-logo.png 的边距比例（648 宽、墨迹 x 64–640）内缩，文字列起点与上游一致 */}
              <img src="/image/frame-logo.png" className="h-16 w-16 object-contain pl-[6.32px] pr-[0.79px]" alt="Framework" />
              <div>
                <p className="text-xl" style={{ color: mutedColor }}>
                  Framework / 框架版本
                </p>
                <p className="text-3xl font-bold" style={{ color: accentColor }}>
                  {data.frameworkVersion}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-6">
              {/* 路径数据全仓只此一份，内联第二份会被 tests/contracts/react-template-branding.test.ts 拦住 */}
              <KkkLogo className="h-16 w-auto" color={accentColor} viewBox="0 0 230 221" />
              <div>
                <p className="text-xl" style={{ color: mutedColor }}>
                  Plugin / 插件版本
                </p>
                <p className="text-3xl font-bold" style={{ color: accentColor }}>
                  {data.pluginVersion}
                </p>
              </div>
            </div>

            {data.adapterInfo && (
              <div
                className="col-span-2 p-8 rounded-3xl"
                style={{
                  backgroundColor: isDark ? 'rgba(0,0,0,0.18)' : 'rgba(255,255,255,0.52)',
                  border: `1px solid ${isDark ? 'rgba(248,113,113,0.22)' : 'rgba(220,38,38,0.14)'}`
                }}
              >
                <div className="flex items-start justify-between gap-8 mb-6">
                  <div className="flex items-center gap-6 min-w-0">
                    <Network size={64} className="text-danger/80 shrink-0" />
                    <div className="min-w-0">
                      <p className="text-xl mb-1" style={{ color: mutedColor }}>
                        Adapter / 适配器
                      </p>
                      {/* 卡头这句和协议实现格的适配器名都用 break-all 换行不裁（上游是 truncate）：`truncate` 在 min-w-0 压窄 + 截图亚像素取整下会把末尾字母从中间切掉且不画省略号 */}
                      <p className="text-3xl font-bold break-all min-w-0" style={{ color: accentColor }}>
                        {standardSentenceOf(data.adapterInfo.standard)}
                      </p>
                    </div>
                  </div>
                  <p className="text-xl font-medium mb-4" style={{ color: mutedColor }}>
                    事件信息来源
                  </p>
                </div>
                {/* 两列两行：协议实现那一格要装实现名与版本号，四列挤不开 */}
                <div className="grid grid-cols-2 gap-4 text-lg" style={{ color: secondaryColor }}>
                  <div
                    className="rounded-2xl px-4 py-3"
                    style={{ backgroundColor: isDark ? 'rgba(248,113,113,0.08)' : 'rgba(220,38,38,0.05)' }}
                  >
                    <p className="text-sm mb-1 opacity-75">Platform / 对接平台</p>
                    <p className="font-semibold break-all text-2xl">{String(data.adapterInfo.platform)}</p>
                  </div>
                  <div
                    className="rounded-2xl px-4 py-3 flex items-stretch gap-4"
                    style={{ backgroundColor: isDark ? 'rgba(248,113,113,0.08)' : 'rgba(220,38,38,0.05)' }}
                  >
                    <div className="min-w-0 flex-1">
                      <p className="text-sm mb-1 opacity-75">Standard / 协议标准</p>
                      <p className="font-semibold break-all text-2xl">{formatStandard(data.adapterInfo.standard)}</p>
                    </div>
                    <CardLogo src={standardLogoOf(data.adapterInfo.standard)} alt="协议标准徽标" />
                  </div>
                  <div
                    className="rounded-2xl px-4 py-3 flex items-stretch gap-4"
                    style={{ backgroundColor: isDark ? 'rgba(248,113,113,0.08)' : 'rgba(220,38,38,0.05)' }}
                  >
                    <div className="min-w-0 flex-1">
                      <p className="text-sm mb-1 opacity-75">Protocol / 协议实现</p>
                      {/* 实现名与版本号跟 protocol 挤一行，这格才和另外三格同为两行；名字与 protocol 同字（llonebot 这类）时只印一次，名字过长换行撑高整行是不裁字的代价 */}
                      <div className="flex items-center gap-3">
                        <p className="font-semibold text-2xl shrink-0">{String(data.adapterInfo.protocol)}</p>
                        {data.adapterInfo.name.toLowerCase() !== String(data.adapterInfo.protocol).toLowerCase() && (
                          <p className="text-xl opacity-80 break-all min-w-0">{data.adapterInfo.name}</p>
                        )}
                        <Chip size="lg" variant="soft" color="danger" className="h-7 text-base shrink-0">
                          {data.adapterInfo.version.startsWith('v') ? data.adapterInfo.version : `v${data.adapterInfo.version}`}
                        </Chip>
                      </div>
                    </div>
                    <CardLogo
                      src={(typeof data.adapterInfo.logo === 'string' ? data.adapterInfo.logo : undefined) || getAdapterLogoPath(data.adapterInfo)}
                      alt="协议实现徽标"
                    />
                  </div>
                  <div
                    className="rounded-2xl px-4 py-3"
                    style={{ backgroundColor: isDark ? 'rgba(248,113,113,0.08)' : 'rgba(220,38,38,0.05)' }}
                  >
                    <p className="text-sm mb-1 opacity-75">Communication / 通信方式</p>
                    <p className="font-semibold break-all text-2xl">{String(data.adapterInfo.communication)}</p>
                  </div>
                </div>
              </div>
            )}
          </div>
          {/* 次要信息 */}
          <div className="flex items-center gap-10 text-xl mb-12" style={{ color: mutedColor }}>
            {data.buildTime && (
              <div className="flex items-center gap-3">
                <MdSchedule size={24} />
                <span>
                  Built Time: {data.buildTime}
                  {/* buildTime 已经格式化过，这里 parse 回去纯粹为了算「多久以前」；格式对不上会得到 Invalid Date，formatDistanceToNow 在 SSR 阶段抛 RangeError 会让整张错误卡片发不出去，所以算不出来就只显示绝对时间 */}
                  {buildTimeAgo ? ` 于 ${buildTimeAgo}前` : ''}
                </span>
              </div>
            )}
            {data.commitHash && (
              <div className="flex items-center gap-3">
                <GitBranch size={24} />
                <span>Commit Hash: {data.commitHash}</span>
              </div>
            )}
            {/* 页脚缺席时在这里补一份纯文字版本号：这张图的用途正是拿去报 bug，版本号不能少。`Render.ts` 一律传 ctx.version，这一支只有开发面板和单测走得到 */}
            {!props.ctx?.version && (
              <>
                {data.pluginVersion && (
                  <div className="flex items-center gap-3">
                    <Puzzle size={24} />
                    <span>Plugin: {data.pluginVersion}</span>
                  </div>
                )}
                {data.frameworkVersion && (
                  <div className="flex items-center gap-3">
                    <Cpu size={24} />
                    <span>Framework: {data.frameworkVersion}</span>
                  </div>
                )}
              </>
            )}
          </div>

          {/* 帮助提示 */}
          <div className="p-10 rounded-[36px]" style={{ backgroundColor: isDark ? 'rgba(0,0,0,0.2)' : 'rgba(255,255,255,0.5)' }}>
            <div className="flex items-end justify-between mb-6">
              <div>
                <p className="text-3xl font-semibold mb-2" style={{ color: accentColor }}>
                  Need Help? / 需要帮助？
                </p>
                <p className="text-2xl" style={{ color: secondaryColor }}>
                  提交问题时请附上完整报错截图、复现步骤和环境版本信息。
                </p>
              </div>
              <span
                className="text-xs font-bold tracking-[0.2em] uppercase px-3 py-1 rounded-full"
                style={{
                  color: primaryColor,
                  backgroundColor: isDark ? 'rgba(248,113,113,0.12)' : 'rgba(220,38,38,0.08)'
                }}
              >
                Support
              </span>
            </div>
            <div
              className="grid grid-cols-2 gap-x-6 gap-y-6 text-2xl leading-relaxed py-6"
              style={{
                borderTop: `1px solid ${isDark ? 'rgba(248,113,113,0.2)' : 'rgba(220,38,38,0.12)'}`,
                borderBottom: `1px solid ${isDark ? 'rgba(248,113,113,0.2)' : 'rgba(220,38,38,0.12)'}`
              }}
            >
              <div>
                <p className="font-semibold mb-1" style={{ color: accentColor }}>
                  GitHub Issue
                </p>
                <p className="text-xl break-all" style={{ color: secondaryColor }}>
                  https://github.com/ikenxuan/kkkkkk-10086/issues/new/choose
                </p>
              </div>
              <div>
                <p className="font-semibold mb-1" style={{ color: accentColor }}>
                  GitHub Repository
                </p>
                <p className="text-xl break-all" style={{ color: secondaryColor }}>
                  https://github.com/ikenxuan/kkkkkk-10086
                </p>
              </div>
              <div>
                <p className="font-semibold mb-1" style={{ color: accentColor }}>
                  QQ 群
                </p>
                <p className="text-xl" style={{ color: secondaryColor }}>
                  795874649
                </p>
              </div>
              <div>
                <p className="font-semibold mb-1" style={{ color: accentColor }}>
                  附带信息
                </p>
                <p className="text-xl" style={{ color: secondaryColor }}>
                  此图片 + 触发命令 + 对应配置（自行脱敏处理）
                </p>
              </div>
            </div>
            <div className="flex items-center gap-4 mt-6 text-xl" style={{ color: mutedColor }}>
              <span className="font-mono">Tips:</span>
              <span>信息越完整，定位越快。</span>
            </div>
          </div>
        </div>
      </div>
    </DefaultLayout>
  )
}

handlerError.displayName = 'handlerError'

export default handlerError
