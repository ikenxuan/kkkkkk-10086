/**
 * 本模板的数据类型（路由 index.tsx 与 components/ 实现共用）。
 *
 * 两个字段都是可选的：组件对各自有写死的兜底文案，现在唯一的调用方
 * buildLivePhotoTipMessage 一个字段都不传，走的就是兜底。字段留在这里是因为
 * 组件真的读 props.data（`props.data?.title ?? ...`），传了就改得动出图 ——
 * 一旦组件改回写死文案，这两个字段必须跟着删掉，否则又会变成「传进来没人消费」。
 */

export interface LivePhotoTipData {
  /** 提示标题 */
  title?: string
  /** 附加说明 */
  description?: string
}
