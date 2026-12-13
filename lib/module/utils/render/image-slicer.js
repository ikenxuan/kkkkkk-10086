import { once } from 'node:events';
import { Readable, Writable } from 'node:stream';
import { finished } from 'node:stream/promises';
import zlib from 'node:zlib';
import { readImageBytes, replaceImageBytes } from './image-payload.js';
import { getErrorMessage } from '../primitives/error-message.js';
import { kkkLogger } from '../primitives/logger.js';
import { pngChunk, readPngSize } from '../media/image-header.js';
/**
 * 超高成图的分片。
 *
 * 为什么不用宿主自带的分片：TRSS-Yunzai 只要看到 `multiPage` 为真，就把编码强制改成
 * jpeg（renderers/puppeteer/lib/puppeteer.js:212-215，我们传的 imgType: 'png' 被覆盖），
 * 而 jpeg 没有 alpha —— 卡片圆角外那圈透明像素会被合成成纯白，也就是成图四角的白三角。
 * 想同时要「圆角」和「分片」，就只能自己拿单张 png 来切。
 *
 * 宿主分片的另一处代价：num > 1 时它改用 `page.screenshot()` 截视口而不是截元素，
 * 视口宽度取的是 `#container` 的盒宽，页面上任何没被卡片盖住的区域都会一起进图。
 * 自己切是从元素截图的那张 png 上裁，不存在这个问题。
 */
const paeth = (left, up, corner) => {
    const leftDistance = Math.abs(up - corner);
    const upDistance = Math.abs(left - corner);
    const cornerDistance = Math.abs(left + up - 2 * corner);
    if (leftDistance <= upDistance && leftDistance <= cornerDistance)
        return left;
    return upDistance <= cornerDistance ? up : corner;
};
const restoreRow = (row, previous, channels) => {
    const filter = row[0];
    if (filter === 0)
        return;
    if (filter > 4)
        throw new Error(`PNG 行滤波类型无效：${filter}`);
    for (let index = 1; index < row.length; index++) {
        const left = index > channels ? row[index - channels] : 0;
        const up = previous[index];
        const corner = index > channels ? previous[index - channels] : 0;
        let prediction = left;
        if (filter === 2)
            prediction = up;
        if (filter === 3)
            prediction = (left + up) >>> 1;
        if (filter === 4)
            prediction = paeth(left, up, corner);
        row[index] = row[index] + prediction;
    }
    row[0] = 0;
};
const slicePng = async (bytes, sliceHeight) => {
    const header = bytes.subarray(16, 29);
    const height = header.readUInt32BE(4);
    const color = header[9];
    const channels = color === 6 ? 4 : color === 2 ? 3 : color === 4 ? 2 : 1;
    const idats = [];
    const colors = [];
    const transparency = [];
    for (let offset = 33;;) {
        if (offset + 8 > bytes.length)
            throw new Error('PNG 缺少完整块头或 IEND');
        const length = bytes.readUInt32BE(offset);
        const type = bytes.toString('latin1', offset + 4, offset + 8);
        const end = offset + length + 12;
        if (end > bytes.length)
            throw new Error(`PNG 块截断：${type}`);
        const data = bytes.subarray(offset + 8, end - 4);
        if (type === 'IEND') {
            if (length !== 0)
                throw new Error('PNG 结尾块不为空');
            break;
        }
        if (type === 'IDAT')
            idats.push(data);
        if (['cHRM', 'gAMA', 'iCCP', 'sRGB'].includes(type))
            colors.push(pngChunk(type, data));
        if (type === 'tRNS' && (color === 0 || color === 2))
            transparency.push(pngChunk(type, data));
        offset = end;
    }
    if (!idats.length)
        throw new Error('PNG 缺少 IDAT');
    const slices = [];
    const rowLength = 1 + header.readUInt32BE() * channels;
    let row = Buffer.allocUnsafe(rowLength);
    let previous = Buffer.alloc(rowLength);
    let filled = 0;
    let rows = 0;
    const stop = new AbortController();
    const input = Readable.from(idats, { objectMode: false });
    const inflate = zlib.createInflate();
    const startSlice = () => {
        const ihdr = Buffer.from(header);
        ihdr.writeUInt32BE(Math.min(height - rows, sliceHeight), 4);
        const chunks = [bytes.subarray(0, 8), pngChunk('IHDR', ihdr), ...colors, ...transparency];
        const stream = zlib.createDeflate({ level: 6 });
        const collect = (data) => { chunks.push(pngChunk('IDAT', data)); };
        stream.on('data', collect);
        const done = finished(stream, { cleanup: true }).finally(() => stream.off('data', collect));
        done.catch((error) => sink.destroy(error));
        return { stream, chunks, done };
    };
    let part;
    const consume = async (data) => {
        for (let offset = 0; offset < data.length;) {
            const size = Math.min(data.length - offset, rowLength - filled);
            data.copy(row, filled, offset, offset + size);
            offset += size;
            filled += size;
            if (filled < rowLength)
                continue;
            if (rows === height)
                throw new Error('PNG 行数超过图头高度');
            const output = !part || row[0] === 0 ? row : Buffer.from(row);
            restoreRow(row, previous, channels);
            part ??= startSlice();
            if (!part.stream.write(output))
                await once(part.stream, 'drain', { signal: stop.signal });
            previous = row;
            row = Buffer.allocUnsafe(rowLength);
            filled = 0;
            rows++;
            if (rows % sliceHeight === 0 || rows === height) {
                part.stream.end();
                await part.done;
                part.chunks.push(pngChunk('IEND', Buffer.alloc(0)));
                slices.push(Buffer.concat(part.chunks));
                part = undefined;
            }
        }
    };
    const sink = new Writable({
        highWaterMark: 1,
        write(data, _encoding, callback) {
            consume(data).then(() => callback(), callback);
        }
    });
    const inflated = finished(inflate, { cleanup: true });
    inflated.catch((error) => sink.destroy(error));
    const supplied = finished(input, { cleanup: true });
    supplied.catch((error) => sink.destroy(error));
    const consumed = finished(sink, { cleanup: true });
    try {
        inflate.pipe(sink);
        input.pipe(inflate);
        await consumed;
        await Promise.all([supplied, inflated]);
        if (rows !== height || filled !== 0)
            throw new Error('PNG 行数据与图头高度不符');
        return slices;
    }
    finally {
        stop.abort();
        input.destroy();
        inflate.destroy();
        part?.stream.destroy();
        sink.destroy();
        await Promise.allSettled([supplied, inflated, consumed, part?.done]);
    }
};
/**
 * 把一张过高的图按最大高度纵向切片。
 *
 * @param image 单张成图消息段
 * @param maxHeight 每片的最大高度；小于等于 0 视为不限制
 * @returns 切好的消息段数组；不需要切、不是可切的 PNG、或者切失败时原样返回单元素数组
 */
export const sliceTallImage = async (image, maxHeight) => {
    if (!Number.isFinite(maxHeight) || maxHeight <= 0)
        return [image];
    const bytes = readImageBytes(image);
    if (!bytes)
        return [image];
    try {
        const size = readPngSize(bytes);
        if (!size || size.height <= maxHeight)
            return [image];
        const { height } = size;
        const [bitDepth, colorType, compression, filter, interlace] = bytes.subarray(24, 29);
        if (bitDepth !== 8 || ![0, 2, 4, 6].includes(colorType) || compression !== 0 || filter !== 0 || interlace !== 0) {
            kkkLogger.debug(`[Render] 成图 PNG 位深 ${bitDepth}、颜色类型 ${colorType}、隔行 ${interlace}、压缩方法 ${compression}、滤波方法 ${filter}，不在可切范围内，整张发送`);
            return [image];
        }
        // 向上取整，保证每片都不超过 maxHeight（宿主用的是 Math.round，四舍五入到下时最后一片会比 pageHeight 高出一截）
        const count = Math.ceil(height / maxHeight);
        const sliceHeight = Math.ceil(height / count);
        const slices = await slicePng(bytes, sliceHeight);
        return slices.map(buffer => replaceImageBytes(image, buffer));
    }
    catch (error) {
        // 分片只是为了迁就上传限制，失败时把整张发出去，好过一张都发不出去
        kkkLogger.warn(`[Render] 成图分片失败，改为发送整张：${getErrorMessage(error)}`);
        return [image];
    }
};
