/**
 * 按年龄清缓存目录。
 *
 * 判旧看 `mtimeMs` 不看 `birthtimeMs`：直播长录像一直往同一个文件里写，mtime 跟着走、birthtime 不变，
 * 按 birthtime 会删掉正在录的文件；部分 Linux 文件系统的 birthtime 恒为 0，会让所有文件都算旧。
 *
 * 用 `lstat` 不跟随符号链接：链接本身按文件删，不进它指向的目录，免得一条指到缓存目录外的链接把别处的文件清掉。
 */
import fs from 'node:fs';
import { join } from 'node:path';
import { getErrorCode, getErrorMessage } from '../primitives/error-message.js';
import { kkkLogger } from '../primitives/logger.js';
/**
 * 递归删除 `dir` 下早于阈值的文件，并删掉因此变空、且原本就旧的子目录（`dir` 本身不删）。
 *
 * 逐项失败只计数、不抛：一个被占用的文件不该拦住整轮清理。
 * 空子目录要「递归前的 mtime 也旧」才删：建目录和往里写文件之间有空档（建完目录要先下载、再写文件，中间隔着一次网络请求），
 * 刚建的空目录被扫掉，紧接着的写文件就是 ENOENT；用递归前的值是因为删子项会刷新目录自己的 mtime。
 * @param dir 要清的目录；不存在时什么也不做
 * @param options `olderThanMs` 为保留窗口，mtime 落在窗口内的文件留着；`now` 只供测试注入
 * @returns 删掉的文件数（空目录不计）、因为太新而留下的文件数、删除失败数，以及第一个失败的错误码与路径
 */
export const sweepDirectory = async (dir, options) => {
    const threshold = (options.now ?? Date.now()) - options.olderThanMs;
    const result = { removed: 0, skipped: 0, failed: 0 };
    const fail = (path, error) => {
        result.failed++;
        result.firstFailure ??= { code: getErrorCode(error) ?? 'UNKNOWN', path };
        kkkLogger.debug(`[CacheSweep] 删除失败 ${path}: ${getErrorMessage(error)}`);
    };
    const walk = async (current) => {
        let entries;
        try {
            entries = await fs.promises.readdir(current, { withFileTypes: true });
        }
        catch (error) {
            if (getErrorCode(error) !== 'ENOENT')
                fail(current, error);
            return false;
        }
        let remaining = entries.length;
        for (const entry of entries) {
            const path = join(current, entry.name);
            let stats;
            try {
                stats = await fs.promises.lstat(path);
            }
            catch (error) {
                if (getErrorCode(error) === 'ENOENT')
                    remaining--;
                else
                    fail(path, error);
                continue;
            }
            if (stats.isDirectory()) {
                if (await walk(path) && stats.mtimeMs < threshold) {
                    try {
                        await fs.promises.rmdir(path);
                        remaining--;
                    }
                    catch (error) {
                        // 扫描期间又有文件写进来是正常的，目录留着就行
                        if (getErrorCode(error) === 'ENOENT')
                            remaining--;
                        else if (getErrorCode(error) !== 'ENOTEMPTY')
                            fail(path, error);
                    }
                }
                continue;
            }
            if (stats.mtimeMs >= threshold) {
                result.skipped++;
                continue;
            }
            try {
                await fs.promises.unlink(path);
                result.removed++;
                remaining--;
            }
            catch (error) {
                if (getErrorCode(error) === 'ENOENT')
                    remaining--;
                else
                    fail(path, error);
            }
        }
        return remaining === 0;
    };
    await walk(dir);
    return result;
};
