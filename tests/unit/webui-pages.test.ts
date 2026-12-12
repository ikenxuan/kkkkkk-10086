import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@heroui/react', () => {
  const passthrough = ({ children }: { children?: ReactNode }) => createElement('div', null, children)
  const Popover = new Proxy(passthrough, {
    get: (_target, prop) => (typeof prop === 'string' && /^[A-Z]/.test(prop) ? passthrough : undefined)
  })
  return {
    Button: passthrough,
    Chip: passthrough,
    Description: passthrough,
    Label: passthrough,
    Popover,
    Surface: passthrough,
    toast: {
      success: vi.fn(),
      danger: vi.fn()
    }
  }
})

vi.mock('lucide-react', () => {
  const icon = () => createElement('span')
  return {
    AlertTriangle: icon,
    KeyRound: icon,
    RefreshCw: icon,
    SlidersHorizontal: icon
  }
})

import { MOCK_CONFIG } from '../../webadapter/web/dev/fixtures'
import AmagiConfigPage from '../../webadapter/web/src/components/common/config-panel/pages/AmagiConfigPage'
import AppConfigPage from '../../webadapter/web/src/components/common/config-panel/pages/AppConfigPage'
import BilibiliConfigPage from '../../webadapter/web/src/components/common/config-panel/pages/BilibiliConfigPage'
import DouyinConfigPage from '../../webadapter/web/src/components/common/config-panel/pages/DouyinConfigPage'
import KuaishouConfigPage from '../../webadapter/web/src/components/common/config-panel/pages/KuaishouConfigPage'
import XiaohongshuConfigPage from '../../webadapter/web/src/components/common/config-panel/pages/XiaohongshuConfigPage'
import type { ConfigFieldRenderers, ConfigPath, TextFieldOptions } from '../../webadapter/web/src/components/common/config-panel/types'
import type { ConfigPanelLayoutClasses } from '../../webadapter/web/src/styles/desktopConfigPanel'
import type { ConfigType } from '../../webadapter/web/src/types/config'

interface RecordedCall {
  kind: 'switch' | 'text' | 'select' | 'checkbox' | 'slider' | 'cron'
  path: ConfigPath
  label: string
  disabled?: boolean
  options?: TextFieldOptions
}

const createRecorder = () => {
  const calls: RecordedCall[] = []
  const renderers: ConfigFieldRenderers = {
    renderSwitch: (path, label, _help, disabled) => {
      calls.push({ kind: 'switch', path, label, disabled })
      return null
    },
    renderTextField: (path, label, _help, options) => {
      calls.push({ kind: 'text', path, label, disabled: options?.disabled, options })
      return null
    },
    renderSelectField: (path, label, _help, _options, _parser, disabled) => {
      calls.push({ kind: 'select', path, label, disabled })
      return null
    },
    renderCheckboxGroup: (path, label, _help, _options, disabled) => {
      calls.push({ kind: 'checkbox', path, label, disabled })
      return null
    },
    renderSlider: (path, label, _help, options) => {
      calls.push({ kind: 'slider', path, label, disabled: options?.disabled })
      return null
    },
    renderCronField: (path, label, _help, disabled) => {
      calls.push({ kind: 'cron', path, label, disabled })
      return null
    },
    renderPageHeader: () => null,
    renderSubSection: (_title, children) => createElement('section', null, children)
  }
  return { calls, renderers }
}

const createBaseConfig = (): ConfigType => structuredClone(MOCK_CONFIG) as unknown as ConfigType
const emptyClasses = {} as ConfigPanelLayoutClasses

const renderPage = (
  Component: typeof AppConfigPage,
  config: ConfigType
) => {
  const { calls, renderers } = createRecorder()
  const html = renderToStaticMarkup(
    createElement(Component, {
      config,
      renderers,
      classes: emptyClasses,
      device: 'desktop',
      updateConfigValue: vi.fn()
    })
  )
  return { calls, html }
}

describe('WebUI 配置页字段映射与边界', () => {
  it('AppConfigPage 覆盖 app.cache 全部 9 个子项', () => {
    const { calls } = renderPage(AppConfigPage, createBaseConfig())
    const cacheKeys = calls
      .filter((c) => c.path[0] === 'local' && c.path[1] === 'app' && c.path[2] === 'cache')
      .map((c) => String(c.path[3]))

    expect(cacheKeys).toEqual([
      'orphanHours',
      'legacyHours',
      'mediaMinutes',
      'maxFiles',
      'maxSizeMB',
      'sweepMinutes',
      'debugHours',
      'debugMaxFiles',
      'debugMaxSizeMB'
    ])
  })

  it('AppConfigPage 根据 forwardAuthorMode 控制账号与昵称禁用态', () => {
    const managerConfig = createBaseConfig()
    ;(managerConfig as unknown as Record<string, unknown>).local = {
      app: { forwardAuthorMode: 'manager' }
    }
    const managerCalls = renderPage(AppConfigPage, managerConfig).calls
    const accountWhenManager = managerCalls.find((c) => c.path.join('.') === 'local.app.forwardAuthorAccount')
    const nicknameWhenManager = managerCalls.find((c) => c.path.join('.') === 'local.app.forwardAuthorNickname')
    expect(accountWhenManager?.disabled).toBe(true)
    expect(nicknameWhenManager?.disabled).toBe(true)

    const customConfig = createBaseConfig()
    ;(customConfig as unknown as Record<string, unknown>).local = {
      app: { forwardAuthorMode: 'custom' }
    }
    const customCalls = renderPage(AppConfigPage, customConfig).calls
    const accountWhenCustom = customCalls.find((c) => c.path.join('.') === 'local.app.forwardAuthorAccount')
    const nicknameWhenCustom = customCalls.find((c) => c.path.join('.') === 'local.app.forwardAuthorNickname')
    expect(accountWhenCustom?.disabled).toBe(false)
    expect(nicknameWhenCustom?.disabled).toBe(false)
  })

  it('AppConfigPage 关闭低速自动换地址重下时禁用下限与持续窗口', () => {
    const config = createBaseConfig()
    ;(config as unknown as Record<string, unknown>).local = {
      upload: { downloadSlowRestart: false }
    }
    const { calls } = renderPage(AppConfigPage, config)
    const floor = calls.find((c) => c.path.join('.') === 'local.upload.downloadSlowFloor')
    const sustain = calls.find((c) => c.path.join('.') === 'local.upload.downloadSlowSustain')
    expect(floor?.disabled).toBe(true)
    expect(sustain?.disabled).toBe(true)
  })

  it('AmagiConfigPage 不提供 APIServerAuthKey 明文输入框，且敏感凭证走 password 类型', () => {
    const { calls, html } = renderPage(AmagiConfigPage, createBaseConfig())
    const authKeyField = calls.find((c) => c.path.includes('APIServerAuthKey'))
    expect(authKeyField).toBeUndefined()
    expect(html).toContain('APIServerAuthKey')

    const passwordPaths = [
      'amagi.cookies.douyin',
      'amagi.cookies.bilibili',
      'amagi.cookies.kuaishou',
      'amagi.cookies.xiaohongshu',
      'amagi.proxy.auth.password'
    ]
    for (const p of passwordPaths) {
      const field = calls.find((c) => c.path.join('.') === p)
      expect(field?.kind).toBe('text')
      expect(field?.options?.type).toBe('password')
    }
  })

  it('四大平台配置页均可正常渲染并映射各自总开关', () => {
    const pages = [
      { Component: DouyinConfigPage, switchPath: 'douyin.switch' },
      { Component: BilibiliConfigPage, switchPath: 'bilibili.switch' },
      { Component: KuaishouConfigPage, switchPath: 'kuaishou.switch' },
      { Component: XiaohongshuConfigPage, switchPath: 'xiaohongshu.switch' }
    ] as const

    for (const { Component, switchPath } of pages) {
      const { calls } = renderPage(Component, createBaseConfig())
      expect(calls.length).toBeGreaterThan(0)
      expect(calls.some((c) => c.kind === 'switch' && c.path.join('.') === switchPath)).toBe(true)
    }
  })

  it('AppConfigPage 渲染 local.upload.sendbase64 且 BilibiliConfigPage 仅使用 local.bilibili.showDanmakuInVideoInfo', () => {
    const appBase = renderPage(AppConfigPage, createBaseConfig())
    const sendBase64 = appBase.calls.find((c) => c.path.join('.') === 'local.upload.sendbase64')
    expect(sendBase64?.kind).toBe('switch')
    expect(sendBase64?.disabled).toBe(false)

    const appGroupFile = createBaseConfig()
    appGroupFile.app.usegroupfile = true
    const appDisabled = renderPage(AppConfigPage, appGroupFile)
    expect(appDisabled.calls.find((c) => c.path.join('.') === 'local.upload.sendbase64')?.disabled).toBe(true)

    const bili = renderPage(BilibiliConfigPage, createBaseConfig())
    expect(bili.calls.some((c) => c.path.join('.') === 'bilibili.showDanmakuInVideoInfo')).toBe(false)
    expect(bili.calls.filter((c) => c.path.join('.') === 'local.bilibili.showDanmakuInVideoInfo')).toHaveLength(1)
  })
})
