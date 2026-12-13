/**
 * B站 CDN 地址改写：CdnRegistry 只在接口给的地址里排序，而 B站 会把 `base_url` 和整个 `backup_url[]` 全指向 PCDN（只在国内运营商 DNS 下解析得出），这里换成公网可达的 upos 镜像造出可用地址。
 * 换主机名不破签名：`upsig`/`uparams`/`deadline` 由 upos 边缘按路径校验，与主机名无关（rconsole 的 `replaceP2PUrl` 线上验证过）；但只能换到 upos 镜像，别的主机不认这套签名。
 */
/** upos 镜像主机名模板。`{}` 处填运营商代号。 */
const UPOS_TEMPLATE = 'upos-sz-mirror{}.bilivideo.com';
const upos = (code) => UPOS_TEMPLATE.replace('{}', code);
/**
 * 可用 upos 镜像。顺序只是没有测速数据时的默认偏好，开了 `bilibiliCdnProbe` 后由实测延迟决定，这里只作 tie-break。
 * 代号沿用 B站 的运营商命名（cos 腾讯云、bd 百度云、hw 华为云、ali 阿里云、08c 网宿）；`o1` 后缀那组对 PCDN 回源最稳。
 */
export const BILIBILI_UPOS_MIRRORS = Object.freeze([
    upos('coso1'),
    upos('cos'),
    upos('alio1'),
    upos('hwo1'),
    upos('bd'),
    upos('hw'),
    upos('aliov'),
    upos('08c')
]);
/** PCDN 专用域（mcdn 的 .cn / .com 与 szbdyd.com）：节点 IP 编进域名，只在国内运营商 DNS 下解析得出来；上游自 `1c64ace1` 起也拦这三个 */
const PCDN_HOST = /(^|\.)(mcdn\.bilivideo\.(cn|com)|szbdyd\.com)$/i;
/** `pcdn` / `gotcha` 落在主机名任何位置都算：`d1--cn-gotcha204.bilivideo.com` 不在点边界上，按后缀匹配会漏掉 */
const PCDN_KEYWORD_HOST = /pcdn|gotcha/i;
/** 节点 IP 直接当主机名。必须整条主机名都是 IP —— `1.2.3.4.bilivideo.com` 是普通域名，不是裸 IP */
const BARE_IPV4_HOST = /^\d{1,3}(\.\d{1,3}){3}$/;
/** upos 公网镜像前缀。`all-` 那支是 `upos-tf-all-hw` 这类主机名里不带 `mirror` 的镜像 */
const UPOS_HOST = /^upos-[a-z]{2}-(mirror|estgoss|all-)/i;
/** 运营商直连节点（`cn-jsnt-ct-01-07.bilivideo.com`）：公网可达但常被限速，不剔掉，只在排序上靠后 */
const PROVINCIAL_HOST = /^cn(-[a-z]+){2}(-\d{2}){2}\.bilivideo\.com$/i;
/** bcache 边缘节点（`cn-hk-eq-bcache-01.bilivideo.com`）：公网可达，排序上与省级节点同级 */
const BCACHE_HOST = /^cn(-[a-z]+)+-bcache(-\d+)?\.bilivideo\.com$/i;
/** 这个地址是否指向 PCDN：`PCDN_HOST` 的专用域、主机名里带 `pcdn`/`gotcha`、或整条主机名就是裸 IP。 */
export const isBilibiliPcdnUrl = (url) => {
    try {
        const { hostname } = new URL(url);
        return PCDN_HOST.test(hostname) || PCDN_KEYWORD_HOST.test(hostname) || BARE_IPV4_HOST.test(hostname);
    }
    catch {
        return false;
    }
};
/** 这个地址是省级直连节点吗（公网可达但容易被限速）。 */
export const isBilibiliProvincialUrl = (url) => {
    try {
        const { hostname } = new URL(url);
        return PROVINCIAL_HOST.test(hostname) || BCACHE_HOST.test(hostname);
    }
    catch {
        return false;
    }
};
/**
 * 把主机名换成指定 upos 镜像，路径与查询串（整套签名）原样保留；端口一并清掉，PCDN 的非标端口换主机后没有意义。解析不了返回 null
 * @param url 原地址
 * @param mirror 目标 upos 主机名
 * @returns 改写后的地址；原地址解析不了时返回 null
 */
export const rewriteToUposMirror = (url, mirror) => {
    try {
        const parsed = new URL(url);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
            return null;
        parsed.protocol = 'https:';
        parsed.hostname = mirror;
        parsed.port = '';
        return parsed.toString();
    }
    catch {
        return null;
    }
};
/**
 * `*.szbdyd.com` PCDN 地址的逃生口：查询串里 `xy_usource` 是 B站 自己留的回源主机名，比猜镜像更准。没有该参数或解析失败返回 null
 * @param url 原地址
 * @returns 改写后的地址；没有这个参数或解析失败时返回 null
 */
export const rewriteToUpstreamSource = (url) => {
    try {
        const parsed = new URL(url);
        const source = parsed.searchParams.get('xy_usource');
        if (!source)
            return null;
        // 参数值必须像个主机名。这是外部数据，直接往 hostname 上塞会把畸形值带进请求。
        if (!/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(source))
            return null;
        parsed.protocol = 'https:';
        parsed.hostname = source;
        parsed.port = '';
        return parsed.toString();
    }
    catch {
        return null;
    }
};
/**
 * 把接口给的地址扩成候选清单，按可信度：接口原样的公网地址 > 省级直连节点 > 改写地址（`xy_usource` 优先，其次套镜像）> PCDN 原地址。
 * PCDN 垫底而不剔掉：国内运营商网络上它恰是最快的，DNS 失败又是即时的、代价约零。`mirrorLimit` 默认 2，每个镜像都是一次潜在重试。
 * @param urls 接口给的地址（`base_url` 加 `backup_url[]`）
 * @param mirrors 可用的镜像列表，默认 {@link BILIBILI_UPOS_MIRRORS}；传入按实测延迟排好的列表就能让改写地址跟着测速结果走
 * @param mirrorLimit 最多套几个镜像，默认 2；全套上去会把重试预算耗在猜地址上
 */
export const expandBilibiliCdnCandidates = (urls, mirrors = BILIBILI_UPOS_MIRRORS, mirrorLimit = 2) => {
    const usable = [];
    const provincial = [];
    const rewritten = [];
    const pcdn = [];
    for (const url of urls) {
        if (typeof url !== 'string' || url.length === 0)
            continue;
        if (isBilibiliPcdnUrl(url)) {
            pcdn.push(url);
            continue;
        }
        if (isBilibiliProvincialUrl(url))
            provincial.push(url);
        else
            usable.push(url);
    }
    for (const url of pcdn) {
        const upstream = rewriteToUpstreamSource(url);
        if (upstream !== null)
            rewritten.push(upstream);
    }
    // 套镜像只需要一条源地址：所有 PCDN 地址的路径都指向同一份文件，每条都套一遍只会产出一堆主机名和路径都相同的重复地址
    const seed = pcdn[0] ?? provincial[0];
    if (seed !== undefined) {
        for (const mirror of mirrors.slice(0, Math.max(0, mirrorLimit))) {
            const candidate = rewriteToUposMirror(seed, mirror);
            if (candidate !== null)
                rewritten.push(candidate);
        }
    }
    const ordered = [...usable, ...provincial, ...rewritten, ...pcdn];
    const seen = new Set();
    return ordered.filter(url => {
        const host = (() => {
            try {
                return new URL(url).host + new URL(url).pathname;
            }
            catch {
                return url;
            }
        })();
        if (seen.has(host))
            return false;
        seen.add(host);
        return true;
    });
};
/**
 * 已经是 upos 镜像的地址不必改写。判定用在「要不要为这条地址造备胎」上。
 */
export const isUposMirrorUrl = (url) => {
    try {
        return UPOS_HOST.test(new URL(url).hostname);
    }
    catch {
        return false;
    }
};
/** B站资源请求（CDN、图片、视频流）的防盗链头：地址自带签名，带 ck 反而会被判风控，所以 Cookie 显式发空串顶掉下游默认头，ck 只留给 API。 */
export const bilibiliCdnHeaders = (referer) => ({ Referer: referer, Cookie: '' });
