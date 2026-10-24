// ==================== 核心功能模块 ====================
export { default as Version } from './diagnostics/Version'
export { Render } from './render/Render'
export { default as Config } from './config/Config'
export { default as Common } from './host/Common'

// ==================== 网络相关模块 ====================
export { Networks, baseHeaders } from './Network/index'

// ==================== 工具函数 ====================
export { mergeFile, getMediaDuration, getMediaFrameRate, loopVideoWithTransition } from './media/ffmpeg'
export { default as UploadRecord } from './media/UploadRecord'
export { sanitizeFilename, sanitizeFilenameSegment } from './media/filename'
export { processImageUrl, processImageUrls } from './media/image-helper'
export { EmojiReactionManager, getEmojiId, setEmojiReaction } from './host/emoji-reaction'
export type { EmojiType } from './host/emoji-reaction'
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
} from './ErrorHandler/index'
export type {
  CapturedLogEntry,
  CapturedLogLevel,
  ErrorAdapterInfo,
  ErrorHandlerContext,
  ErrorHandlerOptions,
  ErrorHandlerPlugin,
  ErrorStrategy,
  ErrorStrategyResult
} from './ErrorHandler/index'

// ==================== 基础类 ====================
export type {
  AmagiDependencies,
  AmagiFetchers,
  AmagiModule,
  ApiErrorRecord,
  BaseEvent,
  DownloadFileOptions,
  MessageTarget,
  UploadFileDependencies,
  UploadFileOptions,
  VideoDownloadOptions
} from './primitives/types'
export { Base } from './host/Base'
export { downloadFile, downloadVideo, isRemoteVideoTooLargeForUrlSend, uploadFile, wasMessageSent } from './host/upload'
// statBotId 住在 host/master-message.ts，这里显式转口是为了保持 `utils/index.js` 的导出面不变（约 20 个测试的 mock 工厂逐项列举导出，少一项就在 import 期直接炸）
export { statBotId } from './host/master-message'
