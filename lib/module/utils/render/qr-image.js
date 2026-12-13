/**
 * 把一个地址画成二维码图片消息段，给卡片渲染失败时退回裸二维码用（B站 -352 手填验证、抖音/快手/小红书风控过码）。
 *
 * 独立成文件而不并进 `image-payload.ts`：那边刻意只依赖 `record`。二维码库动态引入：常驻要占十几 MB，只有退回裸二维码时才用得上。
 * @param url 要编码进二维码的地址
 * @returns 宿主有 `segment.image` 时是图片段，否则是 `base64://` 串
 */
export const createQrImage = async (url) => {
    const { generateSync } = await import('@ikenxuan/qrcode');
    const base64 = generateSync({
        data: url,
        size: 800,
        dotsOptions: { dotType: 'rounded', color: 'rgba(0, 0, 0, 0.85)' },
        cornersSquareOptions: { cornerType: 'extra-rounded', color: 'rgba(0, 0, 0, 0.85)' },
        cornersDotOptions: { cornerType: 'dot', color: 'rgba(0, 0, 0, 0.85)' },
        backgroundOptions: { transparent: false, color: '#ffffff' }
    }, 'webp', 'base64');
    return globalThis.segment?.image ? globalThis.segment.image(`base64://${base64}`) : `base64://${base64}`;
};
