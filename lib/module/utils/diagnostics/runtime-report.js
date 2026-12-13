// `#kkk版本` 的运行环境快照，照搬上游 karin-plugin-kkk 的 runtime-report.ts（模板契约一致），只替换了宿主设施：isDocker/logs()/Message → detectContainer/sliceChangelog/MessageEvent；「并发与缓存」段和按 git 分支判的 releaseType 是本仓库独有
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getBuildMetadata, formatBuildTime } from '../../tooling/build-metadata.js';
import { getReleaseChannel } from '../../tooling/release-channel.js';
import { getApiCacheSnapshot } from '../Network/api-cache.js';
import { getCdnProbeSnapshot } from '../Network/CdnProbe.js';
import { getCdnRegistrySnapshot } from '../Network/CdnRegistry.js';
import Config from '../config/Config.js';
import { getDegradedConfigSnapshot } from '../config/config-health.js';
import { getDownloadBudgetSnapshot } from '../Network/DownloadBudget.js';
import { getParseCoordinatorSnapshot } from '../parse/ParseCoordinator.js';
import { getAdapterInfo } from '../ErrorHandler/adapter.js';
import { PLATFORM_LABELS } from '../template-contracts/index.js';
import Version from './Version.js';
/**
 * @param seconds 原始秒数
 * @returns 形如 `2天 6小时 18分钟`
 */
const formatDuration = (seconds) => {
    if (!Number.isFinite(seconds) || seconds < 0)
        return '未知';
    const totalMinutes = Math.floor(seconds / 60);
    const days = Math.floor(totalMinutes / 1440);
    const hours = Math.floor((totalMinutes % 1440) / 60);
    const minutes = totalMinutes % 60;
    if (days > 0)
        return `${days}天 ${hours}小时 ${minutes}分钟`;
    if (hours > 0)
        return `${hours}小时 ${minutes}分钟`;
    if (minutes > 0)
        return `${minutes}分钟`;
    return `${Math.floor(seconds)}秒`;
};
/**
 * @param bytes 字节数
 */
const formatBytes = (bytes) => {
    if (!Number.isFinite(bytes) || bytes < 0)
        return '未知';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let value = bytes;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit++;
    }
    return `${value.toFixed(unit === 0 ? 0 : 2)} ${units[unit]}`;
};
// /.dockerenv 只有 Docker 放，podman/containerd 要再看 cgroup；只用于展示，探测失败当不是容器
const detectContainer = () => {
    try {
        if (fs.existsSync('/.dockerenv'))
            return true;
        return /docker|containerd|kubepods|podman|lxc/i.test(fs.readFileSync('/proc/self/cgroup', 'utf8'));
    }
    catch {
        return false;
    }
};
const VERSION_HEADING = /^##\s+\[?v?\d+\.\d+\.\d+/;
/**
 * 按 release-please 的 `## [x.y.z](...)` 二级标题切出最近若干个版本段；切不出来整篇返回，好过给模板空串。
 * 标题必须按 `##` 二级匹配：按 `# 版本号` 一条都命中不到，`#kkk更新日志` 会把 60 KB 全量日志塞给模板。
 * @param content CHANGELOG.md 全文
 * @param length 要保留的版本段数量
 */
const sliceChangelog = (content, length) => {
    const lines = content.split(/\r?\n/);
    const starts = lines.reduce((acc, line, index) => {
        if (VERSION_HEADING.test(line))
            acc.push(index);
        return acc;
    }, []);
    if (starts.length === 0)
        return content;
    const end = starts[length];
    const first = starts[0] ?? 0;
    return (end === undefined ? lines.slice(first) : lines.slice(first, end)).join('\n').trim();
};
/**
 * 读取失败返回空串，由调用方决定降级展示还是抛错。
 * @param length 需要提取的版本数量
 */
export const getLocalChangelog = (length) => {
    try {
        const changelogPath = path.join(Version.pluginPath, 'CHANGELOG.md');
        return sliceChangelog(fs.readFileSync(changelogPath, 'utf8'), length);
    }
    catch {
        return '';
    }
};
/** 导出只为单测：里面「秒 / 毫秒纪元」的单位判定最容易悄悄烂掉。 */
export const getConnectedFor = (event) => {
    const adapter = event.bot?.adapter;
    const adapterRecord = typeof adapter === 'object' && adapter !== null
        ? adapter
        : {};
    const stat = typeof event.bot?.stat === 'object' && event.bot.stat !== null
        ? event.bot.stat
        : {};
    // `adapter.connectTime` 是 Karin 字段，TRSS-Yunzai 里不存在（plugins/adapter 与 lib 全量搜过），此格在 Yunzai 恒为「未知」；Yunzai 的连接时刻在 `bot.stat.start_time`，七个适配器里六个有，单位都是秒
    const stamp = [stat.start_time, adapterRecord.connectTime]
        .map(Number)
        .find(value => Number.isFinite(value) && value > 0);
    if (stamp === undefined)
        return '未知';
    // 秒级纪元约 1.7e9、毫秒级约 1.7e12，1e11 这条线把两者分开；不归一会把秒当毫秒算出「一万多天」
    const startedAtMs = stamp < 1e11 ? stamp * 1000 : stamp;
    return formatDuration(Math.max(0, (Date.now() - startedAtMs) / 1000));
};
// 桶名是英文平台标识，卡是给用户看的；认不出的桶名原样显示，比消失好
const DOWNLOAD_BUCKET_LABELS = { ...PLATFORM_LABELS, default: '默认' };
/** 缓存 TTL 档位到卡上中文措辞的映射 */
const API_CACHE_TIER_LABELS = {
    static: '准静态接口',
    detail: '作品详情'
};
// 几种性质在 CdnRegistry 里惩罚一样，区分只为卡上说清「怎么坏的」：限速和 403 的排查方向完全不同
const CDN_FAILURE_LABELS = {
    blocked: '拒绝服务',
    missing: '资源缺失',
    slow: '持续低速',
    reset: '传输被掐断',
    network: '连接失败'
};
// 用户配置坏了要用户自己改，默认模板坏了是发布包问题该重装；认不出的目录名原样显示
const CONFIG_ORIGIN_LABELS = {
    config: '用户配置',
    default_config: '默认模板'
};
/**
 * 不复用 formatDuration：惩罚期是分钟量级，`4.2分钟` 比 `252秒` 好读。
 * @param ms 剩余毫秒数
 */
const formatPenaltyRemaining = (ms) => {
    if (!Number.isFinite(ms) || ms <= 0)
        return '即将解除';
    if (ms < 60_000)
        return `${(ms / 1000).toFixed(1)}秒`;
    return `${(ms / 60_000).toFixed(1)}分钟`;
};
/**
 * 入参已是 KB/s（getCdnProbeSnapshot 那边除过 1024），只在超过 1024 时再进一档，别再拿 formatBytes 算一遍。
 * @param kbPerSecond 实测速度，KB/s
 */
const formatProbeSpeed = (kbPerSecond) => {
    if (!Number.isFinite(kbPerSecond) || kbPerSecond <= 0)
        return '不可用';
    if (kbPerSecond < 1024)
        return `${kbPerSecond}KB/s`;
    return `${(kbPerSecond / 1024).toFixed(1)}MB/s`;
};
/**
 * 夹到 0~1 再乘 100：模板把这个字符串原样印出来，越界的百分数会当成真实命中率被读。
 * @param ratio 0~1 的比率
 */
const formatPercent = (ratio) => {
    const safe = Number.isFinite(ratio) ? Math.min(1, Math.max(0, ratio)) : 0;
    return `${(safe * 100).toFixed(1)}%`;
};
/** 插件 package.json 里声明的运行要求，读失败不影响出图 */
const readEngines = () => {
    try {
        const raw = JSON.parse(fs.readFileSync(path.join(Version.pluginPath, 'package.json'), 'utf8'));
        if (typeof raw !== 'object' || raw === null)
            return {};
        const pkg = raw;
        // 宿主要求写在 engines.yunzai；karin 两个键留着与上游字段来源对齐
        return { node: pkg.engines?.node, karin: pkg.engines?.yunzai ?? pkg.karin?.engines ?? pkg.engines?.karin };
    }
    catch {
        return {};
    }
};
/**
 * 不采集账号、主机名、用户目录、网络地址、环境变量、启动参数或适配器鉴权信息：群里触发也不能把机器身份写进图片。
 * 刻意不写返回类型标注：让 TS 推出字面量形状，`Render('other/runtime', …)` 调用点才拿契约校验它。
 * @param event 当前消息事件
 */
export const collectRuntimeReport = (event) => {
    const engines = readEngines();
    const adapterInfo = getAdapterInfo(event);
    const cpus = os.cpus();
    const memory = process.memoryUsage();
    const totalMemory = os.totalmem();
    const usedMemory = Math.max(0, totalMemory - os.freemem());
    const buildMetadata = getBuildMetadata();
    const cacheSnapshot = getApiCacheSnapshot();
    const downloadSnapshot = getDownloadBudgetSnapshot();
    const parseSnapshot = getParseCoordinatorSnapshot();
    const cdnSnapshot = getCdnRegistrySnapshot();
    const probeSnapshot = getCdnProbeSnapshot();
    const degradedConfigs = getDegradedConfigSnapshot();
    const cacheLookups = cacheSnapshot.hits + cacheSnapshot.coalesced + cacheSnapshot.misses;
    const currentChangelog = getLocalChangelog(1);
    const rawScale = Number(Config.app.renderScale) / 100;
    const renderScale = Number.isFinite(rawScale) ? Math.min(2, Math.max(0.5, rawScale)) : 1;
    const buildState = !buildMetadata
        ? 'unavailable'
        : buildMetadata.version === Version.version ? 'matched' : 'mismatched';
    return {
        snapshotAt: new Intl.DateTimeFormat('zh-CN', {
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hour12: false
        }).format(new Date()),
        identity: {
            pluginName: Version.pluginName,
            pluginVersion: Version.version,
            // 上游这格是 Karin 版本，本仓库跑在 Yunzai 上，填宿主名 + 版本
            karinVersion: `${Version.hostDisplayName} ${Version.BotVersion}`,
            releaseType: getReleaseChannel(),
            requiredNodeVersion: engines.node ?? '未声明',
            requiredKarinVersion: engines.karin ?? '未声明'
        },
        build: {
            state: buildState,
            version: buildMetadata?.version,
            buildTime: buildMetadata?.buildTime ? formatBuildTime(buildMetadata.buildTime) : undefined,
            shortCommitHash: buildMetadata?.shortCommitHash
        },
        // 只有解析失败过的文件才在名单里，名单是进程级的：改好文件后要等 chokidar 重新解析才摘掉
        configHealth: {
            degraded: degradedConfigs.length > 0,
            files: degradedConfigs.map(entry => ({
                file: entry.file,
                origin: CONFIG_ORIGIN_LABELS[entry.directory] ?? entry.directory,
                reason: entry.reason
            }))
        },
        runtime: {
            nodeVersion: process.version,
            nodeEnv: process.env.NODE_ENV ?? '未设置',
            os: `${os.type()} ${os.release()}`,
            platform: os.platform(),
            arch: os.arch(),
            timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || '未知',
            container: detectContainer(),
            systemUptime: formatDuration(os.uptime()),
            processUptime: formatDuration(process.uptime())
        },
        adapter: {
            // getAdapterInfo 在事件里完全没有 bot / 适配器线索时返回 undefined
            name: adapterInfo?.name || '未知',
            version: adapterInfo?.version || '未知',
            platform: String(adapterInfo?.platform || '未知'),
            protocol: String(adapterInfo?.protocol || '未知'),
            standard: String(adapterInfo?.standard || '未知'),
            communication: String(adapterInfo?.communication || '未知'),
            connectedFor: getConnectedFor(event)
        },
        renderer: {
            scale: `${renderScale.toFixed(2)}x`,
            timeout: `${Config.app.RenderWaitTime ?? 0}秒`,
            multiPage: Config.app.multiPageRender === true && adapterInfo?.protocol !== 'qqbot'
        },
        resources: {
            cpuModel: cpus[0]?.model?.trim() || '未知处理器',
            cpuCores: cpus.length,
            totalMemory: formatBytes(totalMemory),
            usedMemory: formatBytes(usedMemory),
            memoryUsagePercent: totalMemory > 0 ? `${((usedMemory / totalMemory) * 100).toFixed(1)}%` : '未知',
            processRss: formatBytes(memory.rss),
            heapUsed: formatBytes(memory.heapUsed)
        },
        concurrency: {
            cache: {
                enabled: cacheSnapshot.enabled,
                // withApiCache 目前没有生产调用点（见 api-cache.ts 头部），计数恒为 0；这个标记让模板显示「尚未产生请求」，而不是印 0/0 算出的 0.0% 命中率
                sampled: cacheLookups > 0,
                hitRate: formatPercent(cacheSnapshot.hitRate),
                hits: cacheSnapshot.hits,
                coalesced: cacheSnapshot.coalesced,
                misses: cacheSnapshot.misses,
                entries: cacheSnapshot.entries,
                capacity: cacheSnapshot.capacity,
                negativeEntries: cacheSnapshot.negativeEntries,
                inflight: cacheSnapshot.inflight,
                tiers: cacheSnapshot.tiers.map(tier => {
                    const lookups = tier.hits + tier.coalesced + tier.misses;
                    return {
                        label: API_CACHE_TIER_LABELS[tier.tier],
                        hitRate: formatPercent(lookups === 0 ? 0 : (tier.hits + tier.coalesced) / lookups),
                        detail: `命中 ${tier.hits} · 合并 ${tier.coalesced} · 未命中 ${tier.misses} · 缓存 ${tier.entries} 条`
                    };
                })
            },
            download: {
                limit: downloadSnapshot.limit,
                // 桶是懒创建的：一次下载都没跑过时这里是空数组，模板要能画出「暂无下载任务」
                buckets: downloadSnapshot.buckets.map(bucket => ({
                    label: DOWNLOAD_BUCKET_LABELS[bucket.bucket] ?? bucket.bucket,
                    running: bucket.running,
                    queued: bucket.queued
                }))
            },
            // 只往外给主机名，完整地址一律不给：路径里带鉴权签名，而这张卡在群里也会被画出来；往下加字段也要守住这条线
            cdn: {
                resources: cdnSnapshot.resources,
                hosts: cdnSnapshot.hosts,
                probedHosts: probeSnapshot.hosts,
                // 快照那边已经按主机名排过序，这里不再动次序
                penalized: cdnSnapshot.penalized.map(entry => ({
                    host: entry.host,
                    failures: entry.failures,
                    // 惩罚期内的主机必然失败过，lastKind 为 null 的分支实际到不了，兜底只防快照口径变了印出 undefined
                    reason: entry.lastKind === null ? '未知' : CDN_FAILURE_LABELS[entry.lastKind],
                    remaining: formatPenaltyRemaining(entry.penaltyRemainingMs)
                })),
                // 快照那边已经按实测速度从快到慢排过
                probes: probeSnapshot.entries.map(entry => ({
                    host: entry.host,
                    speed: formatProbeSpeed(entry.kbPerSecond),
                    // 失败分支里 ttfbMs 是「失败前耗时」不是首字节时间（地址畸形是 0，超时是整个窗口），印出来会误导；也不能一律写「超时」，403 的耗时是真的，所以什么都不声称
                    ttfb: entry.ok ? `${entry.ttfbMs}ms` : '—',
                    ok: entry.ok
                }))
            },
            // 刻意只给计数不给指纹：指纹含作品链接 + 群号，谁在解析什么不属于运行环境诊断
            parse: {
                // 协调器实例归 apps/tools.ts 所有，没加载时读不到，诊断卡据此写「未初始化」而不是画一排 0
                available: parseSnapshot !== undefined,
                concurrency: parseSnapshot?.concurrency ?? 0,
                running: parseSnapshot?.running ?? 0,
                queued: parseSnapshot?.queued ?? 0,
                // pending = 排队 + 在跑，也是去重判据；单独给出是因为 pending > running + queued 一眼能看出数字出错
                pending: parseSnapshot?.pending ?? 0
            }
        },
        releaseNotes: {
            markdown: currentChangelog,
            available: currentChangelog.length > 0
        }
    };
};
