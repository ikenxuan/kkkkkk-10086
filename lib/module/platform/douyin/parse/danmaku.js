import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { beginMediaUse, currentMediaDirectories } from '../../../utils/cache/media-scope.js';
import { runBudgetedBurn, shouldStartBurn } from '../../../utils/media/ffmpeg-budget.js';
import { kkkLogger } from '../../../utils/primitives/logger.js';
import { DEFAULT_DANMAKU_TEMP_DIR, generateDouyinASS } from './danmaku-ass.js';
import { buildDouyinFfmpegPlan, calculateCanvas, resolveEncoder, selectCommandCwd, toCommandPath } from './danmaku-ffmpeg.js';
const defaultFfprobeRunner = async (args, options) => {
    const { ffprobe } = await import('../../../utils/media/ffmpeg.js');
    return await ffprobe(args, options);
};
const defaultFfmpegRunner = async (args, options) => {
    const { ffmpeg, FFMPEG_MAX_BUFFER } = await import('../../../utils/media/ffmpeg.js');
    // SIGKILL 让 exec 自己 kill 并等进程退出，随后删半截产物才不撞 EBUSY
    return await ffmpeg(args, { ...options, killSignal: 'SIGKILL', maxBuffer: FFMPEG_MAX_BUFFER });
};
const readCommandStdout = (result) => typeof result === 'boolean' ? '' : result.stdout ?? '';
/**
 * 探视频宽高与时长。csv 输出第一行是 `宽x高`，第二行是时长。
 * @param videoPath 源视频
 * @param runner ffprobe 执行器
 * @param cwd 命令工作目录
 * @returns 宽高读不到时回落 1080x1920；时长读不到时为 0，此时不做烧录预估
 */
const getDouyinVideoInfo = async (videoPath, runner, cwd) => {
    try {
        const result = await runner([
            '-v', 'error',
            '-select_streams', 'v:0',
            '-show_entries', 'stream=width,height:format=duration',
            '-of', 'csv=s=x:p=0',
            toCommandPath(cwd, videoPath)
        ], { cwd, timeout: 10_000 });
        const [sizeLine = '', durationLine = ''] = readCommandStdout(result).trim().split(/\r?\n/);
        const match = sizeLine.trim().match(/^(\d+)x(\d+)$/);
        if (match) {
            const width = Number(match[1]);
            const height = Number(match[2]);
            const duration = Number(durationLine.trim());
            if (width > 0 && height > 0)
                return { width, height, duration: Number.isFinite(duration) && duration > 0 ? duration : 0 };
        }
    }
    catch {
        // 回落到抖音常见的竖屏尺寸，保住「原视频照发」这条路
    }
    return { width: 1080, height: 1920, duration: 0 };
};
const commandSucceeded = (result) => typeof result === 'boolean' ? result : result.status === true;
const removeTemporaryFile = async (path) => {
    try {
        await rm(path, { force: true });
    }
    catch {
        // 清理失败绝不能改变媒体发送的结果
    }
};
/** 用仓库的 FFmpeg 辅助把生成的 ASS / PNG 叠层烧进视频。所有集成失败都返回 false，调用方继续发原视频 */
export async function burnDouyinDanmaku(videoPath, danmakuList, outputPath, options = {}) {
    if (!existsSync(videoPath) || resolve(videoPath) === resolve(outputPath))
        return false;
    const releaseMediaUse = beginMediaUse();
    const temporaryFiles = [];
    let succeeded = false;
    try {
        const tempDir = options.tempDir ?? currentMediaDirectories()?.video ?? DEFAULT_DANMAKU_TEMP_DIR;
        await mkdir(tempDir, { recursive: true });
        await mkdir(dirname(outputPath), { recursive: true });
        const commandCwd = selectCommandCwd(videoPath, outputPath);
        const ffprobeRunner = options.ffprobeRunner ?? defaultFfprobeRunner;
        const resolution = await getDouyinVideoInfo(videoPath, ffprobeRunner, commandCwd);
        const canvas = calculateCanvas(resolution.width, resolution.height, options.verticalMode ?? 'off');
        const codec = options.videoCodec ?? 'h264';
        const encoder = resolveEncoder(options.encoder, codec);
        // 竖屏放大后的画布才是 ffmpeg 真正编码的尺寸，所以 key 里不用再带 verticalMode
        const work = { key: `douyin:${encoder}`, pixelSeconds: canvas.width * canvas.height * resolution.duration };
        // 已被外部取消时不再回「超预算」；预检放在弹幕条截图之前，截图要起宿主 Chromium
        if (options.signal?.aborted)
            return false;
        if (!shouldStartBurn('抖音', work, options.deadlineMs)) {
            await options.onBudgetStop?.('over-budget');
            return false;
        }
        const result = await generateDouyinASS(danmakuList, canvas.width, canvas.height, { ...options, tempDir });
        temporaryFiles.push(...result.tempFiles);
        const assStem = createHash('sha256')
            .update(`${videoPath}:${outputPath}:${randomUUID()}`)
            .digest('hex')
            .slice(0, 16);
        const assPath = join(tempDir, `douyin_danmaku_${assStem}.ass`);
        temporaryFiles.push(assPath);
        await writeFile(assPath, result.ass, 'utf8');
        const filterScriptPath = join(tempDir, `douyin_danmaku_${assStem}.filter_complex.txt`);
        const plan = buildDouyinFfmpegPlan({
            videoPath,
            outputPath,
            assPath,
            filterScriptPath,
            width: resolution.width,
            height: resolution.height,
            overlays: result.overlays,
            scrollTime: options.scrollTime,
            verticalMode: options.verticalMode,
            encoder,
            audioCodec: options.audioCodec
        });
        temporaryFiles.push(...plan.tempFiles);
        if (plan.filterScriptPath && plan.filterComplex) {
            await writeFile(plan.filterScriptPath, plan.filterComplex, 'utf8');
        }
        const ffmpegRunner = options.ffmpegRunner ?? defaultFfmpegRunner;
        succeeded = await runBudgetedBurn('抖音', work, { deadlineMs: options.deadlineMs, signal: options.signal, onBudgetStop: options.onBudgetStop }, signal => ffmpegRunner(plan.args, { cwd: plan.cwd, timeout: 0, ...(signal ? { signal } : {}) }).then(commandSucceeded));
        if (succeeded && options.removeSource && resolve(videoPath) !== resolve(outputPath)) {
            await removeTemporaryFile(videoPath);
        }
        return succeeded;
    }
    catch (error) {
        // false 是真正的控制流：烧录是可选步骤，失败退回原视频、不上抛；但不能再是裸 catch，否则持续失败时查不到原因（同 common/danmaku.ts:201）
        kkkLogger.error('[Danmaku] 抖音弹幕烧录失败', error);
        return false;
    }
    finally {
        // 失败、跳过、被 kill 都不留半截产物；输出与输入同路径已在 try 外拦掉，这里删不到源视频
        await Promise.all([...temporaryFiles, ...(succeeded ? [] : [outputPath])].map(removeTemporaryFile));
        releaseMediaUse();
    }
}
