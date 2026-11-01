/** 本模板的数据类型（路由 index.tsx 与 components/ 实现共用）。 */

/**
 * 远端版本的比对结论。
 *
 * - `update`：远端版本高于当前安装版本
 * - `latest`：远端不比本地新
 * - `unknown`：从没查过远端，或状态文件读不出来
 * - `local`：本地版没有对应的发布渠道，不比对远端版本
 */
export type UpdateRemoteStatus = 'update' | 'latest' | 'unknown' | 'local'

/**
 * 更新渠道面板数据。
 *
 * 全部来自本地 git 探测与上一次 `#kkk检查更新` 落盘的状态，这张卡自己不联网 ——
 * 本仓三条发布分支的版本号相同，npm dist-tag 那套（上游的正式/测试/预览/金丝雀四渠道）
 * 在这里没有对应物，只移植显示层。
 */
export interface UpdateHelpData {
  /** 当前安装的版本号 */
  currentVersion: string
  /** 发布通道，取值与 core 的 `ReleaseChannel` 一致；显示名由 `RELEASE_TYPE_LABEL` 映射；读不到分支时为 `Local` */
  releaseType: 'Stable' | 'Preview' | 'Dev' | 'Local'
  /** 安装目录的 git 状态，说明通道是怎么判出来的 */
  install: {
    /** 跟踪的远程分支名；判断不出来时为 `null` */
    branch: string | null
    /** 已跟踪文件是否有本地改动；探测不了或探测失败时为 `null` */
    dirty: boolean | null
    /** 本地领先远程的提交数；测不准或测不了时为 `null` */
    ahead: number | null
    /** 状态是从插件自己的 git 仓库读出来的，还是只能靠构建时烘进去的元数据 */
    source: 'git' | 'metadata'
  }
  /** 远端版本 */
  remote: {
    /** 比对结论 */
    status: UpdateRemoteStatus
    /** 远端版本号；从没查过时为 `null` */
    version: string | null
    /** 上次检查时刻，已在 core 格式化成展示文本；从没查过时为 `null` */
    checkedAt: string | null
  }
}
