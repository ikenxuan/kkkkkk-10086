/**
 * Unicode emoji 图源：emoji-datasource-apple 的 Apple 64px PNG。
 *
 * 图源不进插件发布产物 —— 以 `dependencies` 随 node_modules 安装（pnpm 在全局 store 去重），
 * 渲染时直读文件转 `data:` URL 内联进富文本 JSON。选 `data:` 而不是 `file://` 或静态路由：
 * `ktr/richtext/react` 的图片协议白名单本来就放行 `data:image/...;base64,...`，于是
 * file:// 页面、API 服务的预览页、ktr 开发面板三条加载路径都能用，不依赖任何路由。
 *
 * 本模块被 import 即完成解析器注册，`Render` 那条路会拉到它。
 * 按文件名做进程级缓存：`img/apple/64/` 共 3793 张、均 5.4KB，全量缓存成 base64 约 26MB，
 * 而实际只有正文里出现过的那几十个会进来，所以不设上限。
 */
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { setUnicodeEmojiSrcResolver } from '../../../richtext/index.js';
import { registerDisposer } from '../../hot-reload/index.js';
import { kkkLogger } from '../primitives/logger.js';
const require = createRequire(import.meta.url);
/** `null` 表示还没找过，`''` 表示找过且没找到 —— 两者都要和「找到了」区分，否则缺包时每次都重试一遍 require.resolve */
let assetDirectory = null;
/**
 * 图源目录，首次调用时解析一次。
 * @returns 目录绝对路径；包缺失时为空串
 */
const getAssetDirectory = () => {
    if (assetDirectory !== null)
        return assetDirectory;
    try {
        assetDirectory = join(dirname(require.resolve('emoji-datasource-apple/package.json')), 'img', 'apple', '64');
    }
    catch (error) {
        // 包缺失不该阻断启动：解析器一直返回 null，emoji 回退文本渲染，正文照样出图
        assetDirectory = '';
        kkkLogger.warn(`未找到 emoji-datasource-apple，Unicode emoji 将回退为文本渲染: ${error instanceof Error ? error.message : String(error)}`);
    }
    return assetDirectory;
};
/** 命中但没图的也要记成 null，否则同一个缺图序列每次都去敲一次文件系统 */
const dataUrlCache = new Map();
/**
 * 文件名 → `data:` URL。
 * @param filename 数据集内的文件名，不含扩展名
 * @returns 可直接用于 `<img src>` 的 data URL；没有这张图时为 null
 */
const resolveEmojiSrc = (filename) => {
    const cached = dataUrlCache.get(filename);
    if (cached !== undefined)
        return cached;
    let src = null;
    const directory = getAssetDirectory();
    if (directory) {
        try {
            const file = join(directory, `${filename}.png`);
            if (existsSync(file))
                src = `data:image/png;base64,${readFileSync(file).toString('base64')}`;
        }
        catch {
            // 读不动就当没图，别让一个表情把整张卡的渲染拖崩
        }
    }
    dataUrlCache.set(filename, src);
    return src;
};
setUnicodeEmojiSrcResolver(resolveEmojiSrc);
// 解析器是 richtext 模块里的一个模块级引用，不撤的话旧代的闭包会被新代的 richtext 一直握着
registerDisposer('emoji:srcResolver', () => {
    setUnicodeEmojiSrcResolver(null);
    dataUrlCache.clear();
});
