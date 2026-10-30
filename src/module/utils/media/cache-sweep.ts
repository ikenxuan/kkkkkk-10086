/**
 * 按年龄清缓存目录。
 *
 * 判旧看 `mtimeMs` 不看 `birthtimeMs`：直播长录像一直往同一个文件里写，mtime 跟着走、birthtime 不变，
 * 按 birthtime 会删掉正在录的文件；部分 Linux 文件系统的 birthtime 恒为 0，会让所有文件都算旧。
 *
 * 用 `lstat` 不跟随符号链接：链接本身按文件删，不进它指向的目录，免得一条指到缓存目录外的链接把别处的文件清掉。
 */
import fs from 'node:fs'
import { join } from 'node:path'

import { getErrorMessage } from '@/module/utils/primitives/error-message'
import { kkkLogger } from '@/module/utils/primitives/logger'
import { isRecord } from '@/module/utils/primitives/record'

interface SweepResult { removed: number, skipped: number, failed: number, firstFailure?: { code: string, path: string } }

/**
 * @param error catch 到的任意值
 * @returns Node 文件系统错误的 `code`（`ENOENT`、`EBUSY` 这类），没有时为 `'UNKNOWN'`
 */
export const errorCode = (error: unknown): string => isRecord(error) && typeof error.code === 'string' ? error.code : 'UNKNOWN'

/**
 * 递归删除 `dir` 下早于阈值的文件，并删掉因此变空、且原本就旧的子目录（`dir` 本身不删）。
 *
 * 逐项失败只计数、不抛：一个被占用的文件不该拦住整轮清理。
 * 空子目录要「递归前的 mtime 也旧」才删：建目录和往里写文件之间有空档（抖音图集的 `Common.mkdir` 没 await），
 * 刚建的空目录被扫掉，紧接着的写文件就是 ENOENT；用递归前的值是因为删子项会刷新目录自己的 mtime。
 * @param dir 要清的目录；不存在时什么也不做
 * @param options `olderThanMs` 为保留窗口，mtime 落在窗口内的文件留着；`now` 只供测试注入
 * @returns 删掉的文件数（空目录不计）、因为太新而留下的文件数、删除失败数，以及第一个失败的错误码与路径
 */
export const sweepDirectory = async (
  dir: string,
  options: { olderThanMs: number, now?: number }
): Promise<SweepResult> => {
  const threshold = (options.now ?? Date.now()) - options.olderThanMs
  const result: SweepResult = { removed: 0, skipped: 0, failed: 0 }

  const fail = (path: string, error: unknown): void => {
    result.failed++
    result.firstFailure ??= { code: errorCode(error), path }
    kkkLogger.debug(`[CacheSweep] 删除失败 ${path}: ${getErrorMessage(error)}`)
  }

  const walk = async (current: string): Promise<boolean> => {
    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(current, { withFileTypes: true })
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') fail(current, error)
      return false
    }

    let remaining = entries.length
    for (const entry of entries) {
      const path = join(current, entry.name)
      let stats: fs.Stats
      try {
        stats = await fs.promises.lstat(path)
      } catch (error) {
        if (errorCode(error) === 'ENOENT') remaining--
        else fail(path, error)
        continue
      }

      if (stats.isDirectory()) {
        if (await walk(path) && stats.mtimeMs < threshold) {
          try {
            await fs.promises.rmdir(path)
            remaining--
          } catch (error) {
            // 扫描期间又有文件写进来是正常的，目录留着就行
            if (errorCode(error) === 'ENOENT') remaining--
            else if (errorCode(error) !== 'ENOTEMPTY') fail(path, error)
          }
        }
        continue
      }

      if (stats.mtimeMs >= threshold) {
        result.skipped++
        continue
      }
      try {
        await fs.promises.unlink(path)
        result.removed++
        remaining--
      } catch (error) {
        if (errorCode(error) === 'ENOENT') remaining--
        else fail(path, error)
      }
    }
    return remaining === 0
  }

  await walk(dir)
  return result
}
