/**
 * PC端顶部栏组件
 */

import { Button } from '@heroui/react'
import { Menu, Package, PanelLeftClose } from 'lucide-react'

import ThemeSwitch from '../common/ThemeSwitch'

interface TopBarProps {
  onToggleSidebar: () => void
  sidebarCollapsed: boolean
  currentMenuLabel?: string
}

/**
 * 顶部栏组件
 */
const TopBar = ({ onToggleSidebar, sidebarCollapsed, currentMenuLabel }: TopBarProps) => {
  const activeTitle = currentMenuLabel || '配置管理面板'

  return (
    <div className="flex w-full items-center justify-between gap-4">
      {/* 左侧：折叠按钮 + Logo/标题 */}
      <div className="flex min-w-0 items-center gap-2.5">
        {/* 折叠/展开按钮始终显示在左侧 */}
        <Button
          isIconOnly
          size="sm"
          variant="ghost"
          className="kkk-pressable rounded-lg text-muted hover:text-foreground"
          onPress={onToggleSidebar}
          aria-label={sidebarCollapsed ? '展开侧边栏' : '折叠侧边栏'}
          aria-expanded={!sidebarCollapsed}
        >
          {sidebarCollapsed ? <Menu size={18} aria-hidden="true" /> : <PanelLeftClose size={18} aria-hidden="true" />}
        </Button>

        {/* Logo 和标题 */}
        {sidebarCollapsed ? (
          <div className="flex min-w-0 items-center gap-2">
            <span className="flex size-7 shrink-0 items-center justify-center rounded-lg border border-default-200/80 bg-surface text-foreground shadow-2xs">
              <Package size={16} aria-hidden="true" />
            </span>
            <span className="text-sm font-semibold tracking-tight text-muted">KKK Config</span>
            <span className="text-default-300" aria-hidden="true">
              /
            </span>
            <h1 className="truncate text-base font-semibold tracking-tight text-foreground">{activeTitle}</h1>
          </div>
        ) : (
          <h1 className="truncate text-base font-semibold tracking-tight text-foreground">{activeTitle}</h1>
        )}
      </div>

      <ThemeSwitch />
    </div>
  )
}

export default TopBar
