/**
 * APP 扫码登录要填进二维码的服务器地址。
 *
 * 独立成模块而不是并进 `server/index.ts`：那边一被导入就拉起 express 与整个路由表，
 * 而扫码登录只用到网络接口列表，命令侧不该为此付这份代价。
 */
import { isIPv4 } from 'node:net';
import os from 'node:os';
import Config from '../utils/config/Config.js';
import { kkkLogger } from '../utils/primitives/logger.js';
/** 公网 IP 回显服务，按顺序试；返回的不是 IPv4 就换下一个 */
const PUBLIC_IP_ENDPOINTS = [
    'https://4.ipw.cn',
    'https://api.ipify.org',
    'https://icanhazip.com'
];
/**
 * 本机局域网 IP。
 *
 * 优先挑常见私网网段：一台机器上常同时有 Docker / WSL / 虚拟网卡，`candidates[0]`
 * 很容易是 `172.17.0.1` 这种手机根本连不上的地址。
 * @returns 局域网 IPv4；一块非内部网卡都没有时是 127.0.0.1
 */
export const getLocalIP = () => {
    const candidates = [];
    for (const addresses of Object.values(os.networkInterfaces())) {
        for (const address of addresses ?? []) {
            if (address.family === 'IPv4' && !address.internal)
                candidates.push(address.address);
        }
    }
    // 192.168/10 优先于 172.16-31：Docker 网桥的 172.17.0.1 自己就落在私网段里，只判「是不是私网」照样会选中它
    const preferred = candidates.find(ip => ip.startsWith('192.168.') || ip.startsWith('10.')) ??
        candidates.find(ip => {
            if (!ip.startsWith('172.'))
                return false;
            const second = Number(ip.split('.')[1]);
            return second >= 16 && second <= 31;
        });
    return preferred ?? candidates[0] ?? '127.0.0.1';
};
/**
 * 取公网 IP，逐个试公共回显服务。
 *
 * 只有「地址类型选了外部地址、又没手填地址」这一条路会走到，所以不必为它做缓存或重试。
 * @returns 公网 IPv4；全部服务都不可用时为 null
 */
export const getPublicIP = async () => {
    for (const endpoint of PUBLIC_IP_ENDPOINTS) {
        try {
            const response = await fetch(endpoint, { signal: AbortSignal.timeout(5_000) });
            if (!response.ok)
                continue;
            const ip = (await response.text()).trim();
            if (isIPv4(ip))
                return ip;
        }
        catch {
            // 换下一个回显服务
        }
    }
    return null;
};
/**
 * 按配置解析扫码登录用的地址。
 * @returns 外部地址（或自动取到的公网 IP）；配置为局域网、或公网 IP 取不到时是局域网地址
 */
export const resolveQrLoginHost = async () => {
    if (Config.app.qrLoginAddrType !== 'external')
        return getLocalIP();
    const external = Config.app.qrLoginExternalAddr?.trim();
    if (external)
        return external;
    kkkLogger.debug('[APP扫码登录] 未配置外部地址，正在尝试获取公网 IP');
    const publicIP = await getPublicIP();
    if (publicIP)
        return publicIP;
    kkkLogger.warn('[APP扫码登录] 无法获取公网 IP，回退到局域网 IP');
    return getLocalIP();
};
