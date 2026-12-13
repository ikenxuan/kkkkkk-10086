var __rewriteRelativeImportExtension = (this && this.__rewriteRelativeImportExtension) || function (path, preserveJsx) {
    if (typeof path === "string" && /^\.\.?\//.test(path)) {
        return path.replace(/\.(tsx)$|((?:\.d)?)((?:\.[^./]+?)?)\.([cm]?)ts$/i, function (m, tsx, d, ext, cm) {
            return tsx ? preserveJsx ? ".jsx" : ".js" : d && (!ext || !cm) ? m : (d + ext + "." + cm.toLowerCase() + "js");
        });
    }
    return path;
};
import { durationProbeArgs, ffmpeg, ffprobe } from './ffmpeg.js';
import { fromSeconds, reportMedia } from '../statistics/media-metrics.js';
import { Networks } from '../Network/index.js';
import querystring from 'querystring';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { kkkLogger } from '../primitives/logger.js';
import { currentMediaDirectories } from '../cache/media-scope.js';
import { importHost } from '../../../runtime/import-host.js';
const isCommandResult = (value) => typeof value === 'object' && value !== null &&
    'status' in value && typeof value.status === 'boolean';
let core = {
    pb: { encode: () => undefined, decode: () => ({}) },
    ApiRejection: Error
};
/**
 * 说明符刻意标注成 `string` 而不是留字面量：icqq 由**宿主**提供（喵崽本体自带；
 * TRSS 走下面那条 `plugins/ICQQ-Plugin` 兜底），本插件不把它列进 dependencies。
 * 留字面量的话，icqq 没装时 `tsc` 会报 TS2307，`audit:runtime-deps` 也会判成未声明依赖。
 * 两条都取不到时 `core` 保持上面那个空实现，语音上传降级而不是崩。
 */
const ICQQ_SPECIFIER = 'icqq';
try {
    const icqq = await import(__rewriteRelativeImportExtension(ICQQ_SPECIFIER));
    core = icqq.core;
}
catch {
    try {
        const icqq = await importHost('plugins', 'ICQQ-Plugin', 'node_modules', 'icqq', 'lib', 'index.js');
        core = icqq.core;
    }
    catch { }
}
const TMP_DIR = os.tmpdir();
const IS_WIN = os.platform() === 'win32';
/**
 * `file://` 地址还原成本地路径，照 icqq `lib/message/image.js:229-230` 的剥法：只剥 `file://` 这 7 个字符。
 * Windows 上剥完若是 `/X:` 再砍一个斜杠（`file:///E:/a` → `E:/a`）；POSIX 上那个斜杠就是根目录，必须留着。
 * 与 icqq 不同的两处：只认 `/X:` 而不是任意前导 `/`，否则 Windows 上 `file:///tmp/a` 会被砍成相对路径；
 * 不把 `%20` 还原成空格，与宿主 `lib/util.js` 的 `Buffer()` 一致（它也只剥前缀），免得同一个地址两条路径解析出两个文件。
 * @param file 调用方传入的地址；不带 `file://` 的原样返回
 * @param isWin 是否按 Windows 路径处理，缺省取运行平台
 * @returns 可直接交给 `fs` 的本地路径
 */
export function stripFileScheme(file, isWin = IS_WIN) {
    if (!file.startsWith('file://'))
        return file;
    const local = file.slice('file://'.length);
    return isWin && /^\/[A-Za-z]:/.test(local) ? local.slice(1) : local;
}
/**
 * 不用 `startsWith(tmpDir)`：`os.tmpdir()` 原样返回环境变量，`C:/Temp`、`/tmp//kkk`、`./tmp` 这类没规范化的值
 * 与 `join` 的产物对不上前缀，判假就漏删；`C:/TempOther/x` 这种同前缀的兄弟目录又会被误认进来。
 * @param filePath 待判断的路径
 * @param tmpDir 临时目录，缺省取系统临时目录
 * @returns 路径落在临时目录之内（不含目录本身）时为 true
 */
export function isInsideTmpDir(filePath, tmpDir = TMP_DIR) {
    const rel = relative(tmpDir, filePath);
    return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}
const md5 = (data) => crypto.createHash('md5').update(data).digest();
const uuid = () => crypto.randomUUID();
const errors = {};
errors.ErrorCode = {
    /** 客户端离线 */
    ClientNotOnline: -1,
    /** 发包超时未收到服务器回应 */
    PacketTimeout: -2,
    /** 用户不存在 */
    UserNotExists: -10,
    /** 群不存在(未加入) */
    GroupNotJoined: -20,
    /** 群员不存在 */
    MemberNotExists: -30,
    /** 发消息时传入的参数不正确 */
    MessageBuilderError: -60,
    /** 群消息被风控发送失败 */
    RiskMessageError: -70,
    /** 群消息有敏感词发送失败 */
    SensitiveWordsError: -80,
    /** 上传图片/文件/视频等数据超时 */
    HighwayTimeout: -110,
    /** 上传图片/文件/视频等数据遇到网络错误 */
    HighwayNetworkError: -120,
    /** 没有上传通道 */
    NoUploadChannel: -130,
    /** 不支持的file类型(没有流) */
    HighwayFileTypeError: -140,
    /** 文件安全校验未通过不存在 */
    UnsafeFile: -150,
    /** 离线(私聊)文件不存在 */
    OfflineFileNotExists: -160,
    /** 群文件不存在(无法转发) */
    GroupFileNotExists: -170,
    /** 获取视频中的图片失败 */
    FFmpegVideoThumbError: -210,
    /** 音频转换失败 */
    FFmpegPttTransError: -220
};
const ErrorMessage = {
    [errors.ErrorCode.UserNotExists]: '查无此人',
    [errors.ErrorCode.GroupNotJoined]: '未加入的群',
    [errors.ErrorCode.MemberNotExists]: '幽灵群员',
    [errors.ErrorCode.RiskMessageError]: '群消息发送失败，可能被风控',
    [errors.ErrorCode.SensitiveWordsError]: '群消息发送失败，请检查消息内容',
    10: '消息过长',
    34: '消息过长',
    120: '在该群被禁言',
    121: 'AT全体剩余次数不足'
};
/**
 * @param code 错误代码
 * @param [message] 错误信息
 * @throws API错误异常
 */
errors.drop = function (code, message) {
    if (!message || !message.length) {
        message = ErrorMessage[code];
    }
    throw new core.ApiRejection(code, message);
};
/**
 * 上传高清语音
 * @param e 事件对象
 * @param record_url 音频地址
 * @param seconds 音频时长
 * @param transcoding 是否转码
 * @param brief 简介
 * @param signal 当前语音准备的取消信号
 * @returns 返回语音消息对象
 */
async function UploadRecord(e, record_url, seconds = 0, transcoding = true, brief = '', signal) {
    signal?.throwIfAborted();
    const bot = e.bot;
    let filePath;
    let cleanupFile = false;
    const isManaged = Boolean(currentMediaDirectories()?.video);
    try {
        filePath = await prepareAudioFile(record_url, signal);
        // 拿到路径就立刻标记要清理，别等到流程末尾：「没有 sendUni」「转换失败」「拿不到 buffer」三条 return 都在末尾之前，标记晚了 finally 判假、每次都往系统临时目录留一个文件，而非 ICQQ 适配器走的正是第一条、不是异常路径。isInsideTmpDir 这个判据必须一起带上：只删落在系统临时目录里的副本，路径一旦指向用户自己的本地文件就不能删
        cleanupFile = !isManaged && isInsideTmpDir(filePath);
        signal?.throwIfAborted();
        if (!bot?.sendUni) {
            const silkBuffer = await audioTrans(filePath, signal);
            signal?.throwIfAborted();
            if (!silkBuffer)
                return segment.record(record_url);
            // 这条路（非 ICQQ 适配器）拿不到时长：audioTrans 只做编码转换、不 probe。仍然上报一条，让条数对得上 —— durationMs 缺省时写库端只增 mediaCount，不动平均时长的分母（见 media-metrics.ts）
            reportMedia({ kind: 'audio' });
            return segment.record(`base64://${silkBuffer.toString('base64')}`);
        }
        const result = await getPttBuffer(filePath, transcoding, signal);
        signal?.throwIfAborted();
        if (!result.buffer)
            return segment.record(record_url);
        if (transcoding) {
            await fs.promises.writeFile(filePath, result.buffer);
            signal?.throwIfAborted();
        }
        const recordSize = (await fs.promises.stat(filePath)).size;
        signal?.throwIfAborted();
        if (seconds === 0 && result.time)
            seconds = result.time.seconds;
        // getPttBuffer 那几条分支给的都是秒（SILK/WAV 自己算、大文件走 ffprobe），所以用 fromSeconds；作用域外调用是空操作，推送任务不会凭空写进统计
        reportMedia({ kind: 'audio', durationMs: fromSeconds(seconds), bytes: recordSize });
        const hash = md5(result.buffer);
        let codec = 0;
        try {
            const { isSilk } = await import('silk-wasm');
            signal?.throwIfAborted();
            codec = isSilk(result.buffer) ? (transcoding ? 1 : 0) : 0;
        }
        catch {
            signal?.throwIfAborted();
            codec = result.buffer.subarray(0, 7).toString().includes('SILK') ? (transcoding ? 1 : 0) : 0;
        }
        const body = core.pb.encode({
            1: 3,
            2: 3,
            5: {
                1: bot.uin,
                2: bot.uin,
                3: 0,
                4: hash,
                5: recordSize > 10485759 ? 10485759 : recordSize,
                6: hash,
                7: 5,
                8: 9,
                9: 4,
                10: bot.apk?.version || '9.0.50',
                11: 0,
                12: seconds && seconds < 300 ? seconds : 299,
                13: 1,
                14: codec,
                15: 1
            }
        });
        const payload = await bot.sendUni('PttStore.GroupPttUp', body);
        signal?.throwIfAborted();
        const rsp = core.pb.decode(payload)[5];
        if (rsp[2])
            errors.drop(rsp[2], rsp[3]);
        const ipValue = rsp[5];
        const portValue = rsp[6];
        const ip = (Array.isArray(ipValue) ? (ipValue[0] || ipValue) : ipValue);
        const port = (Array.isArray(portValue) ? (portValue[0] || portValue) : portValue);
        const params = {
            ver: 4679,
            ukey: rsp[7].toHex(),
            filekey: rsp[11].toHex(),
            filesize: recordSize,
            bmd5: hash.toString('hex'),
            mType: 'pttDu',
            voice_encodec: codec
        };
        await fetch(`http://${int32ip2str(ip)}:${port}/?${querystring.stringify(params)}`, {
            method: 'POST',
            headers: {
                'User-Agent': `QQ/${bot.apk.version} CFNetwork/1126`,
                'Net-Type': 'Wifi'
            },
            body: result.buffer,
            signal
        });
        signal?.throwIfAborted();
        const fid = rsp[11].toBuffer();
        const b = core.pb.encode({
            1: 4,
            2: bot.uin,
            3: fid,
            4: hash,
            5: hash.toString('hex') + '.amr',
            6: recordSize > 10485759 ? 10485759 : recordSize,
            11: 1,
            18: fid,
            19: seconds && seconds < 300 ? seconds : 299,
            29: codec,
            30: { 1: 0, 5: 0, 6: 'sss', 7: 0, 8: brief, 9: 0 }
        });
        return {
            type: 'record',
            file: 'protobuf://' + Buffer.from(b).toString('base64')
        };
    }
    catch (error) {
        signal?.throwIfAborted();
        kkkLogger.error('上传语音失败:', error);
        return segment.record(record_url);
    }
    finally {
        if (cleanupFile && filePath && fs.existsSync(filePath)) {
            fs.unlink(filePath, () => { });
        }
    }
}
/**
 * @param file 音频文件路径、URL、Buffer或base64数据
 * @param signal 当前语音准备的取消信号
 * @returns 返回本地文件路径
 */
async function prepareAudioFile(file, signal) {
    signal?.throwIfAborted();
    const managedDir = currentMediaDirectories()?.video;
    const filePath = join(managedDir ?? TMP_DIR, uuid());
    try {
        if (Buffer.isBuffer(file) || (typeof file === 'string' && file.startsWith('base64://'))) {
            const base64Data = typeof file === 'string' && file.startsWith('base64://') ? file.substring('base64://'.length) : file.toString('base64');
            const buffer = Buffer.from(base64Data, 'base64');
            await fs.promises.writeFile(filePath, new Uint8Array(buffer));
        }
        else if (file.startsWith('http://') || file.startsWith('https://')) {
            const network = new Networks({
                url: file,
                filepath: filePath,
                headers: { 'User-Agent': 'Dalvik/2.1.0 (Linux; U; Android 12; MI 9 Build/SKQ1.211230.001)' },
                timeout: 30000,
                signal
            });
            let lastPct = -1;
            try {
                await network.downloadStream((downloaded, total) => {
                    if (total > 0) {
                        const percentage = Math.floor((downloaded / total) * 100);
                        if (percentage === lastPct)
                            return;
                        lastPct = percentage;
                        kkkLogger.info(`下载音频文件进度: ${percentage}% (${downloaded}/${total} bytes)`);
                    }
                });
            }
            catch (error) {
                signal?.throwIfAborted();
                throw new Error(`下载音频文件失败: ${error}`);
            }
        }
        else if (file.startsWith('file://') || await fs.promises.access(file).then(() => true).catch(() => false)) {
            signal?.throwIfAborted();
            await fs.promises.copyFile(stripFileScheme(file), filePath);
        }
        else {
            signal?.throwIfAborted();
            throw new Error('提供的路径不是有效的文件、URL 或 base64 数据。');
        }
    }
    catch (error) {
        if (!managedDir && filePath !== file && fs.existsSync(filePath)) {
            fs.unlink(filePath, () => { });
        }
        signal?.throwIfAborted();
        throw new Error('准备音频文件失败: ' + error);
    }
    return filePath;
}
/**
 * @param filePath 音频文件路径（必须是已存在的本地文件）
 * @param transcoding 是否转码
 * @param signal 当前语音准备的取消信号
 * @returns 返回音频缓冲区和可选的音频时长信息
 */
async function getPttBuffer(filePath, transcoding = true, signal) {
    signal?.throwIfAborted();
    let buffer = Buffer.alloc(0);
    let time;
    try {
        const head = await read7Bytes(filePath);
        signal?.throwIfAborted();
        const result = await getAudioTime(filePath, signal);
        signal?.throwIfAborted();
        if (result.code === 1 && result.data)
            time = result.data;
        const fileBuffer = await fs.promises.readFile(filePath);
        signal?.throwIfAborted();
        try {
            const { isSilk } = await import('silk-wasm');
            signal?.throwIfAborted();
            if (isSilk(fileBuffer) || head.toString().includes('AMR') || !transcoding) {
                buffer = result.buffer ?? fileBuffer;
            }
            else {
                const transResult = await audioTrans(filePath, signal);
                signal?.throwIfAborted();
                buffer = transResult || fileBuffer;
            }
        }
        catch {
            signal?.throwIfAborted();
            // 降级到原有检测方式
            if (head.toString().includes('SILK') || head.toString().includes('AMR') || !transcoding) {
                buffer = result.buffer ?? fileBuffer;
            }
            else {
                const transResult = await audioTrans(filePath, signal);
                signal?.throwIfAborted();
                buffer = transResult || fileBuffer;
            }
        }
    }
    catch (error) {
        signal?.throwIfAborted();
        kkkLogger.error('获取音频buffer失败:', error);
    }
    return { buffer, time };
}
/**
 * @param file 音频文件路径
 * @param signal 当前语音准备的取消信号
 * @returns 返回状态码、可选音频缓冲区和时长信息
 */
async function getAudioTime(file, signal) {
    signal?.throwIfAborted();
    const managedDir = currentMediaDirectories()?.video;
    try {
        const { isSilk, getDuration, isWav, getWavFileInfo } = await import('silk-wasm');
        signal?.throwIfAborted();
        const fileBuffer = await fs.promises.readFile(file);
        signal?.throwIfAborted();
        if (isSilk(fileBuffer)) {
            const duration = getDuration(fileBuffer) / 1000; // 转换为秒
            const time = new Date(duration * 1000).toISOString().slice(11, 19);
            return {
                code: 1,
                data: { time, seconds: Math.floor(duration), exec_text: 'SILK duration detected' }
            };
        }
        if (isWav(fileBuffer)) {
            const { fmt } = getWavFileInfo(fileBuffer);
            const duration = fileBuffer.length / (fmt.sampleRate * fmt.numberOfChannels * (fmt.bitsPerSample / 8));
            const time = new Date(duration * 1000).toISOString().slice(11, 19);
            return {
                code: 1,
                data: { time, seconds: Math.floor(duration), exec_text: 'WAV duration calculated' }
            };
        }
    }
    catch {
        signal?.throwIfAborted();
        // 如果 silk-wasm 不可用，降级到 FFmpeg
    }
    try {
        const fileInfo = fs.statSync(file);
        const isLarge = fileInfo.size >= 10485760;
        if (isLarge) {
            try {
                const result = await ffmpeg(['-y', '-i', file, '-fs', '10485600', '-ab', '128k', `${file}.mp3`], signal ? { signal, killSignal: 'SIGTERM' } : undefined);
                signal?.throwIfAborted();
                if (isCommandResult(result) && result.status) {
                    const buffer = fs.readFileSync(`${file}.mp3`);
                    signal?.throwIfAborted();
                    // ffprobe 必须在 unlink 之前跑：先删再 probe 同一个路径会让 probe 恒失败 → 走到最后的 return { code: -1 }，连已经转好的 buffer 一起丢掉，于是 ≥10MB 的音频每次都白转一遍、还永远拿不到时长
                    const probeResult = await ffprobe(durationProbeArgs(`${file}.mp3`), signal ? { signal, killSignal: 'SIGTERM' } : undefined);
                    signal?.throwIfAborted();
                    if (isCommandResult(probeResult) && probeResult.status && probeResult.stdout) {
                        const duration = parseFloat(probeResult.stdout.trim());
                        const time = new Date(duration * 1000).toISOString().slice(11, 19);
                        return {
                            code: 1,
                            buffer,
                            data: { time, seconds: Math.floor(duration), exec_text: probeResult.stderr ?? '' }
                        };
                    }
                }
            }
            finally {
                // 放 finally 之外的话，probe 失败那条路径又会把临时 mp3 留在磁盘上。
                if (!managedDir) {
                    try {
                        fs.unlinkSync(`${file}.mp3`);
                    }
                    catch { /* 已经不在就算了 */ }
                }
            }
        }
        else {
            const result = await ffprobe(durationProbeArgs(file), signal ? { signal, killSignal: 'SIGTERM' } : undefined);
            signal?.throwIfAborted();
            if (isCommandResult(result) && result.status && result.stdout) {
                const duration = parseFloat(result.stdout.trim());
                const time = new Date(duration * 1000).toISOString().slice(11, 19);
                return {
                    code: 1,
                    data: { time, seconds: Math.floor(duration), exec_text: result.stderr ?? '' }
                };
            }
        }
        return { code: -1 };
    }
    catch {
        signal?.throwIfAborted();
        return { code: -1 };
    }
}
/**
 * @param file 音频文件路径
 * @param signal 当前语音准备的取消信号
 * @returns 返回转码后的SILK音频数据
 */
async function audioTrans(file, signal) {
    signal?.throwIfAborted();
    try {
        const { encode, isSilk, isWav, getWavFileInfo } = await import('silk-wasm');
        signal?.throwIfAborted();
        const fileBuffer = await fs.promises.readFile(file);
        signal?.throwIfAborted();
        if (isSilk(fileBuffer)) {
            return fileBuffer;
        }
        if (isWav(fileBuffer)) {
            const { fmt } = getWavFileInfo(fileBuffer);
            const allowSampleRate = [8000, 12000, 16000, 24000, 32000, 44100, 48000];
            if (allowSampleRate.includes(fmt.sampleRate)) {
                const silkData = await encode(fileBuffer, fmt.sampleRate);
                signal?.throwIfAborted();
                return Buffer.from(silkData.data);
            }
        }
        const managedDir = currentMediaDirectories()?.video;
        const tmpfile = join(managedDir ?? TMP_DIR, `${uuid()}.pcm`);
        try {
            const result = await ffmpeg(['-y', '-i', file, '-f', 's16le', '-ar', '24000', '-ac', '1', tmpfile], signal ? { signal, killSignal: 'SIGTERM' } : undefined);
            signal?.throwIfAborted();
            if (isCommandResult(result) && result.status) {
                const pcmData = await fs.promises.readFile(tmpfile);
                signal?.throwIfAborted();
                const silkData = await encode(pcmData, 24000);
                signal?.throwIfAborted();
                return Buffer.from(silkData.data);
            }
            else {
                return await audioTransFallback(file, signal);
            }
        }
        catch {
            signal?.throwIfAborted();
            return await audioTransFallback(file, signal);
        }
        finally {
            if (!managedDir && fs.existsSync(tmpfile)) {
                fs.unlink(tmpfile, () => { });
            }
        }
    }
    catch {
        signal?.throwIfAborted();
        // 如果 silk-wasm 不可用，降级到原有方式
        return audioTransFallback(file, signal);
    }
}
/**
 * @param file 音频文件路径
 * @param signal 当前语音准备的取消信号
 * @returns 返回转码后的AMR音频数据
 */
async function audioTransFallback(file, signal) {
    signal?.throwIfAborted();
    const managedDir = currentMediaDirectories()?.video;
    const tmpfile = join(managedDir ?? TMP_DIR, uuid());
    try {
        const result = await ffmpeg(['-y', '-i', file, '-ac', '1', '-ar', '8000', '-f', 'amr', tmpfile], signal ? { signal, killSignal: 'SIGTERM' } : undefined);
        signal?.throwIfAborted();
        if (isCommandResult(result) && result.status) {
            const amr = await fs.promises.readFile(tmpfile);
            signal?.throwIfAborted();
            return amr;
        }
        else {
            return false;
        }
    }
    catch {
        signal?.throwIfAborted();
        return false;
    }
    finally {
        if (!managedDir && fs.existsSync(tmpfile)) {
            fs.unlink(tmpfile, () => { });
        }
    }
}
/**
 * 读取文件前7个字节（用于检测音频格式）
 * @param file 文件路径
 * @returns 返回前7个字节的Buffer
 */
async function read7Bytes(file) {
    const fd = await fs.promises.open(file, 'r');
    try {
        const buf = new Uint8Array(7);
        const { buffer } = await fd.read(buf, 0, 7, 0);
        return Buffer.from(buffer);
    }
    finally {
        await fd.close();
    }
}
/**
 * @param ip 32位整数IP或字符串IP
 * @returns 返回点分十进制IP字符串
 */
function int32ip2str(ip) {
    if (typeof ip === 'string')
        return ip;
    ip = ip & 0xffffffff;
    return [
        ip & 0xff,
        (ip & 0xff00) >> 8,
        (ip & 0xff0000) >> 16,
        ((ip & 0xff000000) >> 24) & 0xff
    ].join('.');
}
export default UploadRecord;
