/**
 * 「更新日志」(`other/changelog`) 的开发面板 mock。
 *
 * markdown 照抄 src/apps/update.ts 的 commitsToMarkdown 输出：按 `%F` 日期分组成 `# yyyy-MM-dd`，
 * 每条提交是 `* \`<%h 短哈希>\` <subject>`。生产两处调用都不传 buildTime / share_url，这里同样不填，
 * 免得面板渲染出线上永远见不到的二维码和页脚；lagVersionCount 只有更新提醒卡传（`checkRemoteVersion` 算好）。
 */
import type { ChangelogData } from './components/types'

export const otherChangelogBasic: ChangelogData = {
  markdown: [
    '# 2026-09-24',
    '',
    '* `1387ac71` fix(bilibili): 无音频流稿件走单流下载，不再误报「请配置 CooKie」',
    '* `d9d6c47a` fix(bilibili): 专栏取数失败只跳过这一条，不再中止整批推送',
    '',
    '# 2026-09-23',
    '',
    '* `edf88c61` fix(douyin): 分享二维码改用规范作品页链接，图文作品不再崩',
    '* `1e4fd7ee` refactor(bilibili): 删掉动态文本的 HTML 渲染链',
    '* `b05c01c6` refactor(utils): 同目录导入去掉扩展名，日志走 kkkLogger，压掉冗余注释'
  ].join('\n'),
  // #kkk更新日志 只读本地 git、不联网比对，两个版本号都是 Version.version
  Tip: false,
  localVersion: '2.40.0',
  remoteVersion: '2.40.0'
}

export const otherChangelogUpdateTip: ChangelogData = {
  ...otherChangelogBasic,
  // 定时检查更新的提醒卡：走 Tip 分支；生产由 checkRemoteVersion 算好 lagVersionCount 传入，这里故意不传，覆盖模板的 `?? 0` 兜底
  Tip: true,
  localVersion: '2.39.3',
  remoteVersion: '2.40.0'
}

// 本地版的提醒卡：页脚「更新频道」印本地版；buildTime 生产不传，这里同样不填
export const otherChangelogUpdateTipLocal: ChangelogData = {
  ...otherChangelogUpdateTip,
  channel: 'Local'
}
