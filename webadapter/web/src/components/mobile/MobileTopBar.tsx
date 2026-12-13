/**
 * 移动端顶部栏组件
 */

import { Button } from '@heroui/react'
import { Menu, Package } from 'lucide-react'

import ThemeSwitch from '../common/ThemeSwitch'

interface MobileTopBarProps {
  onOpenDrawer: () => void
}

/**
 * 移动端顶部栏
 */
const MobileTopBar = ({ onOpenDrawer }: MobileTopBarProps) => {
  return (
    <div className="flex h-full items-center justify-between px-3.5">
      <ThemeSwitch className="shrink-0" />

      {/* 中间：标题 */}
      <div className="flex min-w-0 flex-1 items-center justify-center gap-2 px-2">
        <span className="flex size-7 shrink-0 items-center justify-center rounded-lg border border-default-200/80 bg-surface text-foreground shadow-2xs">
          <Package size={16} aria-hidden="true" />
        </span>
        <h1 className="truncate text-[15px] font-semibold tracking-tight text-foreground">KKK Config</h1>
      </div>

      {/* 右侧：菜单按钮 */}
      <Button
        isIconOnly
        size="sm"
        className="kkk-pressable shrink-0 rounded-lg"
        variant="ghost"
        onPress={onOpenDrawer}
        aria-label="打开菜单"
        aria-expanded={false}
      >
        <Menu size={20} aria-hidden="true" />
      </Button>
    </div>
  )
}

export default MobileTopBar
