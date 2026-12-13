import type { ConfigPanelLayoutClasses } from './desktopConfigPanel'

/**
 * 手机端配置面板布局类。
 * 只放布局、间距和尺寸，不覆盖 HeroUI 组件视觉。
 */
export const mobileConfigPanelClasses: ConfigPanelLayoutClasses = {
  root: 'relative flex min-w-0 max-w-full flex-col gap-4',
  loading: 'flex min-h-80 items-center justify-center gap-3',
  form: 'flex min-w-0 max-w-full flex-col gap-3',
  toolbar:
    'sticky top-14 z-20 -mx-3 flex min-w-0 flex-col gap-2 border-b border-default-200/60 bg-background/90 px-3 py-2 backdrop-blur-md',
  tabsRoot: 'kkk-config-tabs w-full min-w-0 max-w-full',
  toolbarMeta: 'flex min-w-0 items-center gap-2 text-xs font-medium text-muted',
  actionControls:
    'flex w-fit shrink-0 items-center gap-1 rounded-xl border border-default-200/80 bg-surface/90 p-1 shadow-2xs',
  sectionHeader: 'p-1',
  sectionContent: 'p-0',
  fields: 'grid grid-cols-1 gap-5',
  field: 'flex min-w-0 flex-col gap-2',
  choiceGrid: 'grid grid-cols-1 gap-3',
  divider: 'col-span-full flex min-w-0 flex-col gap-2 pt-3',
  tabsListContainer: 'w-full min-w-0 max-w-full',
  tabsList: 'w-fit min-w-max gap-0.5 *:w-fit *:min-w-fit *:flex-none *:shrink-0 *:whitespace-nowrap',
  topLevelFields: 'mb-4 space-y-4 px-4'
}
