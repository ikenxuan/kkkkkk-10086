/**
 * API 响应类型定义（复用后端共享契约）
 */
export type {
  ConfigChange,
  ConfigPatchError,
  ConfigPatchFileResult,
  ConfigPatchPartialFailureResponse,
  ConfigPatchResponse,
  ConfigPatchSuccessResponse,
  ConfigPatchValidationErrorResponse
} from '@/types/webui'

export interface ApiResponse<T = unknown> {
  ok: boolean
  code?: string
  data?: T
  message?: string
  written?: string[]
  failed?: Array<{ path: string; reason: string }>
  invalid?: Array<{ path: string; reason: string }>
}
