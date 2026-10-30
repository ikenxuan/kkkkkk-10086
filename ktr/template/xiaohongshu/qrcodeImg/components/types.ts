/** 本模板的数据类型（路由 index.tsx 与 components/ 实现共用）。 */

/** 小红书二维码登录组件属性 */
export interface XiaohongshuQrcodeImgData {
  /** 二维码内容 */
  share_url: string
  /** 触发登录的用户头像 URL，嵌入二维码中心作为 logo；缺省时生成普通二维码 */
  avatarUrl?: string
  /** 时效整句由调用方按实际等待窗口算好；缺省时印海报原文 */
  expiresHint?: string
}
