import { createRequire } from 'node:module'
import path from 'node:path'

/** 插件 HTTP 服务的主路由前缀。定义在这个零依赖模块而不是 server/index.ts：反方向 import 会把宿主模块拖进构建链、让 vite build 跑完不退出 */
export const KKK_PREFIX = '/kkk'

/** 字体静态资源挂载前缀。自带 KKK_PREFIX：本仓的 express app 没有整体挂在前缀下、每条路由写的都是全路径，挂载点与页面引用的地址必须逐字一致才不会 404 成系统字体 */
const FONT_ASSETS_PREFIX = `${KKK_PREFIX}/assets/fonts`

/**
 * 模板字体包：包名 + 包内样式表。
 *
 * 字体不能进构建产物，也不能被 ktr 内联成 base64 —— `HtmlWrapper` 每次渲染都会把样式表里的
 * 相对 url() 解析成 file:// 绝对路径（超过 assetsInlineLimit），字体文件因此留在 node_modules
 * 里按需取。换字体只需要动这张表。
 */
const FONT_PACKAGES = [
  { name: '@lobehub/webfont-harmony-sans-sc', stylesheet: 'css/index-full.css' },
  { name: '@lobehub/webfont-geist-mono', stylesheet: 'css/index.css' }
]

/** 单个字体包在运行期的位置 */
export interface TemplateFont {
  /** 字体包名 */
  name: string
  /** 包根绝对路径，静态路由原样挂在这里（包内 ../fonts/* 相对引用才成立） */
  root: string
  /** 包内样式表绝对路径，交给 ktr 的 extraStylePaths 在渲染时注入 */
  stylesheetPath: string
  /** 静态路由挂载前缀 */
  mountPath: string
  /** HTTP 页面（临时预览）引用的同源样式表地址 */
  stylesheetUrl: string
}

/** {@link templateFonts} 的类型：字体包数组，外加解析失败的包名 */
export type TemplateFontList = TemplateFont[] & {
  /** 解析失败的字体包名，交给运行时调用方打告警 */
  missing: string[]
}

/**
 * 解析字体包位置。用包名解析而不是拼插件目录，依赖被提升到上层 node_modules 时同样能找到；
 * 解析失败只收进 `missing` 不抛，让模板回退系统字体而不是整体启动失败。
 *
 * 本模块被构建配置 `karin.template.ts` 共用，所以对宿主框架零依赖：构建进程里碰到宿主模块会
 * 拉起常驻句柄，`vite build` 跑完不退出。改这里也别 import 插件内的其他模块 —— 链条上任意
 * 一环碰到重模块都会把构建挂住。
 */
export const templateFonts: TemplateFontList = (() => {
  const require = createRequire(import.meta.url)
  const fonts: TemplateFont[] = []
  const missing: string[] = []

  for (const item of FONT_PACKAGES) {
    try {
      const root = path.dirname(require.resolve(`${item.name}/package.json`))
      const mountPath = `${FONT_ASSETS_PREFIX}/${item.name.split('/').pop()}`
      fonts.push({
        name: item.name,
        root,
        stylesheetPath: path.join(root, item.stylesheet),
        mountPath,
        stylesheetUrl: `${mountPath}/${item.stylesheet}`
      })
    } catch {
      missing.push(item.name)
    }
  }

  return Object.assign(fonts, { missing })
})()
