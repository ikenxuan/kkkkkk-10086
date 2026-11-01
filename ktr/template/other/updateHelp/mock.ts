/**
 * 「更新渠道面板」(`#kkk更新帮助`) 的开发面板 mock。
 *
 * 几条刻意覆盖的是**数据可得性**，而不是几种好看的配色：面板里每个 `null` 都有
 * 自己的兜底文案（`判断不出来` / `探测不到` / `测不出来` / `—`），只给齐全的那一组
 * 就看不出兜底文案排进两列固定宽 grid 之后对不对齐。
 *
 * `checkedAt` 是**已经格式化好的展示文本**（`zh-CN` + `hour12:false` 的 Intl 输出形状），
 * 不是 ISO 串也不是毫秒数：模板拿到就直接排版，不做二次解析。
 *
 * 每条的 `releaseType` 都和 `install.branch` 自洽（`getReleaseChannel` 的映射，分支为 null 时是 `Local`）——
 * 编一个分支叫 master 却标成开发版的组合，面板上看不出异常，却会让人按错的前提读排版。
 *
 * 刻意不用上游的 `defineMock`、导出名带 `otherUpdateHelp` 前缀，原因同
 * `ktr/template/other/runtime/mock.ts`。
 */
import type { UpdateHelpData } from './components/types'

/** 正式线的正常态：master 干净克隆，上一次检查查到了更高的远端版本 */
export const otherUpdateHelpHasUpdate: UpdateHelpData = {
  currentVersion: '2.40.0',
  releaseType: 'Stable',
  install: {
    branch: 'master',
    dirty: false,
    ahead: 0,
    source: 'git'
  },
  remote: {
    status: 'update',
    version: '2.41.0',
    checkedAt: '2026/10/15 09:12:40'
  }
}

/** 预览线：CI 推到 preview 分支的产物，只改通道与分支名，其余照抄上一条 */
export const otherUpdateHelpPreview: UpdateHelpData = {
  ...otherUpdateHelpHasUpdate,
  releaseType: 'Preview',
  install: { ...otherUpdateHelpHasUpdate.install, branch: 'preview' },
  remote: { status: 'latest', version: '2.40.0', checkedAt: '2026/10/14 23:58:01' }
}

/**
 * 开发线：dev 分支本身就是 `Dev`，再叠上工作区脏与未推送的提交。
 *
 * 远端给 `unknown`：这一组要看的正是「从没查过」时右侧那个占位符 `—` 和左边
 * 「尚无检查记录」同时出现的排版。
 */
export const otherUpdateHelpDevDirty: UpdateHelpData = {
  currentVersion: '2.40.0',
  releaseType: 'Dev',
  install: {
    branch: 'dev',
    dirty: true,
    ahead: 12,
    source: 'git'
  },
  remote: {
    status: 'unknown',
    version: null,
    checkedAt: null
  }
}

/**
 * 压缩包安装且没有构建元数据：分支、脏、领先数三样全测不出。
 *
 * `release-channel.ts:131` 在这条路上把 `dirty` / `ahead` 都写成 `null`，分支再读不到
 * 就全线兜底 —— 「安装来源」四行里有三行是占位文案，是这一段排版的最坏情况。
 * 分支读不到时渠道是本地版，远端状态走 `local`，不比对远端版本。
 */
export const otherUpdateHelpArchive: UpdateHelpData = {
  currentVersion: '2.40.0',
  releaseType: 'Local',
  install: {
    branch: null,
    dirty: null,
    ahead: null,
    source: 'metadata'
  },
  remote: {
    status: 'local',
    version: null,
    checkedAt: '2026/10/14 23:58:01'
  }
}

// git 安装但分支读不到（分离 HEAD 且没有 upstream 与构建元数据）：干净度测得出，渠道是本地版
export const otherUpdateHelpChannelUnknown: UpdateHelpData = {
  currentVersion: '2.40.0',
  releaseType: 'Local',
  install: {
    branch: null,
    dirty: false,
    ahead: null,
    source: 'git'
  },
  remote: {
    status: 'local',
    version: null,
    checkedAt: '2026/10/14 23:58:01'
  }
}
