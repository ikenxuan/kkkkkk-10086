/**
 * PC 端配置面板布局类。
 * 只放布局、间距和尺寸，不覆盖 HeroUI 组件视觉。
 */
export interface ConfigPanelLayoutClasses {
  root: string
  loading: string
  form: string
  toolbar: string
  tabsRoot: string
  toolbarMeta: string
  actionControls: string
  sectionHeader: string
  sectionContent: string
  fields: string
  field: string
  choiceGrid: string
  divider: string
  tabsListContainer: string
  tabsList: string
  topLevelFields: string
}

/**
 * PC 端配置面板布局类。
 */
export const desktopConfigPanelClasses: ConfigPanelLayoutClasses = {
  root: 'relative flex min-w-0 max-w-full flex-col gap-6',
  loading: 'flex min-h-80 items-center justify-center gap-3',
  form: 'flex min-w-0 max-w-full flex-col gap-5',
  toolbar:
    'sticky -top-4 z-20 -mx-2 flex min-w-0 items-center justify-between gap-4 border-b border-default-200/60 bg-background/88 px-2 py-2.5 backdrop-blur-md',
  tabsRoot: 'kkk-config-tabs min-w-0 max-w-full flex-initial',
  toolbarMeta: 'hidden',
  actionControls:
    'flex shrink-0 items-center gap-1.5 rounded-xl border border-default-200/80 bg-surface/90 p-1 shadow-2xs backdrop-blur-md',
  sectionHeader: 'p-2',
  sectionContent: 'p-6',
  fields: 'grid grid-cols-2 gap-x-6 gap-y-5',
  field: 'flex min-w-0 flex-col gap-2',
  choiceGrid: 'grid grid-cols-2 gap-3',
  divider: 'col-span-full flex min-w-0 flex-col gap-2 pt-3',
  tabsListContainer: 'w-fit min-w-0 max-w-full',
  tabsList: 'w-fit min-w-max gap-0.5 *:w-fit *:min-w-fit *:flex-none *:shrink-0 *:whitespace-nowrap',
  topLevelFields: 'mb-4 space-y-4 px-2'
}
