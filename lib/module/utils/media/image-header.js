import zlib from 'node:zlib';
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** 签名 8 + IHDR 长度 4 + 类型 4 + 内容 13 + CRC 4 */
const PNG_HEADER_LENGTH = 33;
const MAX_PNG_DIMENSION = 2 ** 31 - 1;
/**
 * @param bytes 图片字节
 * @returns 前 8 字节是否为 PNG 签名
 */
export const hasPngSignature = (bytes) => bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE);
const isPngDimension = (value) => value >= 1 && value <= MAX_PNG_DIMENSION;
export const pngChunk = (type, data) => {
    const chunk = Buffer.allocUnsafe(data.length + 12);
    chunk.writeUInt32BE(data.length);
    chunk.write(type, 4, 4, 'latin1');
    data.copy(chunk, 8);
    chunk.writeUInt32BE(zlib.crc32(data, zlib.crc32(chunk.subarray(4, 8))), data.length + 8);
    return chunk;
};
/**
 * 同步读 PNG 头里的宽高。
 *
 * 签名、IHDR 长度与类型任一不符，说明它不是按标准排布的 PNG，不能按 PNG 的偏移去读；头的 CRC 不对就不信这份头。
 * @param bytes 图片字节
 * @returns 宽高；不是可信的 PNG 头、或宽高不在 PNG 规定的 1 到 2^31-1 之间时为 `null`
 */
export const readPngSize = (bytes) => {
    if (bytes.length < PNG_HEADER_LENGTH ||
        !hasPngSignature(bytes) ||
        bytes.readUInt32BE(8) !== 13 ||
        bytes.toString('latin1', 12, 16) !== 'IHDR' ||
        zlib.crc32(bytes.subarray(12, 29)) !== bytes.readUInt32BE(29))
        return null;
    const width = bytes.readUInt32BE(16);
    const height = bytes.readUInt32BE(20);
    return isPngDimension(width) && isPngDimension(height) ? { width, height } : null;
};
// 按段长逐段跳而非全局搜 FF C0，避免误读 EXIF APP1 里的缩略图 SOF；段间杂字节仿 libjpeg 跳到下一个 FF
const readJpegSize = (bytes) => {
    if (bytes.length < 2 || bytes[0] !== 0xff || bytes[1] !== 0xd8)
        return null;
    let i = 2;
    while (i < bytes.length) {
        if (bytes[i] !== 0xff) {
            i++;
            continue;
        }
        if (i + 1 >= bytes.length)
            return null;
        const marker = bytes[i + 1];
        if (marker === 0xff) {
            i++;
            continue;
        }
        if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
            i += 2;
            continue;
        }
        if (marker === 0xd9 || marker === 0xda)
            return null;
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
            if (i + 9 > bytes.length || bytes.readUInt16BE(i + 2) < 7)
                return null;
            const height = bytes.readUInt16BE(i + 5);
            const width = bytes.readUInt16BE(i + 7);
            return width > 0 && height > 0 ? { width, height } : null;
        }
        if (i + 4 > bytes.length)
            return null;
        const length = bytes.readUInt16BE(i + 2);
        if (length < 2)
            return null;
        i += 2 + length;
    }
    return null;
};
const readWebpSize = (bytes) => {
    if (bytes.length < 16 ||
        bytes.toString('latin1', 0, 4) !== 'RIFF' ||
        bytes.toString('latin1', 8, 12) !== 'WEBP')
        return null;
    const chunk = bytes.toString('latin1', 12, 16);
    if (chunk === 'VP8 ') {
        if (bytes.length < 30 || bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a)
            return null;
        const width = bytes.readUInt16LE(26) & 0x3fff;
        const height = bytes.readUInt16LE(28) & 0x3fff;
        return width > 0 && height > 0 ? { width, height } : null;
    }
    if (chunk === 'VP8L') {
        if (bytes.length < 25 || bytes[20] !== 0x2f)
            return null;
        const bits = bytes.readUInt32LE(21);
        return {
            width: (bits & 0x3fff) + 1,
            height: ((bits >>> 14) & 0x3fff) + 1
        };
    }
    if (chunk === 'VP8X') {
        if (bytes.length < 30)
            return null;
        return {
            width: bytes.readUIntLE(24, 3) + 1,
            height: bytes.readUIntLE(27, 3) + 1
        };
    }
    return null;
};
/**
 * 只读文件头取格式与宽高，不解像素；认得 PNG / JPEG / WebP，正好是扫码解码器（`image` crate 只开了这三种）能解的格式。
 * @param bytes 图片字节
 * @returns 三种格式之一且头完整时为 `{ format, width, height }`；其它格式、头被截断或字段不合法为 `null`
 */
export const readImageSize = (bytes) => {
    const png = readPngSize(bytes);
    if (png)
        return { format: 'png', ...png };
    const jpeg = readJpegSize(bytes);
    if (jpeg)
        return { format: 'jpeg', ...jpeg };
    const webp = readWebpSize(bytes);
    if (webp)
        return { format: 'webp', ...webp };
    return null;
};
