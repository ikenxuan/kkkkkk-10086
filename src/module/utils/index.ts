// ==================== 核心功能模块 ====================
export { default as Version } from '@/module/utils/diagnostics/Version'
export { Render } from '@/module/utils/render/Render'
export { default as Config } from '@/module/utils/config/Config'
export { default as Common } from '@/module/utils/host/Common'

// ==================== 网络相关模块 ====================
export { Networks, baseHeaders } from '@/module/utils/Network/index'

// ==================== 工具函数 ====================
export { mergeFile, getMediaDuration, getMediaFrameRate, loopVideoWithTransition, transcodeVideoToH264 } from '@/module/utils/media/ffmpeg'
export { default as UploadRecord } from '@/module/utils/media/UploadRecord'
export { sanitizeFilename, sanitizeFilenameSegment } from '@/module/utils/media/filename'
export { processImageUrl, processImageUrls } from '@/module/utils/media/image-helper'
export { withMediaScope, currentMediaDirectories, beginMediaUse } from '@/module/utils/cache/media-scope'
export type { ImageProcessingContext } from '@/module/utils/media/image-helper'
export type { ParseExecutionContext } from '@/module/utils/parse/ParseScheduler'
export { beginTaskResponsibility, withVideoWait, getVideoBudgetRemainingMs } from '@/module/utils/parse/ParseScheduler'
export { getSharedParseCoordinator } from '@/module/utils/parse/ParseCoordinator'
export { EmojiReactionManager, getEmojiId, setEmojiReaction } from '@/module/utils/host/emoji-reaction'
export type { EmojiType } from '@/module/utils/host/emoji-reaction'
export { sendEventForward } from '@/module/utils/host/event-forward'
export {
  buildErrorMessage,
  createLogContext,
  getAdapterInfo,
  getAdapterLogoPath,
  getStrategies,
  handleBusinessError,
  normalizeError,
  parseLogsToStructured,
  registerErrorStrategy,
  renderErrorReport,
  sendErrorToAllMasters,
  sendErrorToMaster,
  sendErrorToTrigger,
  wrapWithErrorHandler
} from '@/module/utils/ErrorHandler/index'
export type {
  CapturedLogEntry,
  CapturedLogLevel,
  ErrorAdapterInfo,
  ErrorHandlerContext,
  ErrorHandlerOptions,
  ErrorHandlerPlugin,
  ErrorStrategy,
  ErrorStrategyResult
} from '@/module/utils/ErrorHandler/index'

// ==================== 基础类 ====================
export type {
  AmagiDependencies,
  AmagiFetchers,
  ApiErrorRecord,
  BaseEvent,
  DownloadFileOptions,
  MessageTarget,
  UploadFileDependencies,
  UploadFileOptions,
  VideoDownloadOptions
} from '@/module/utils/primitives/types'
export { Base } from '@/module/utils/host/Base'
export { downloadFile, downloadVideo, formatVideoLimitMessage, isRemoteVideoTooLargeForUrlSend, readMessageId, uploadFile, withVideoSend } from '@/module/utils/host/upload'
export { wasMessageSent } from '@/module/utils/primitives/send-result'
export { toSegments } from '@/module/utils/statistics/statistics-aggregate'
// statBotId 住在 host/master-message.ts，这里显式转口是为了保持 `utils/index.js` 的导出面不变（约 20 个测试的 mock 工厂逐项列举导出，少一项就在 import 期直接炸）
export { statBotId } from '@/module/utils/host/master-message'
