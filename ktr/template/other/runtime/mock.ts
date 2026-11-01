/**
 * 「运行环境诊断」(`#kkk版本`) 的开发面板 mock。
 *
 * 值的格式刻意照抄 src/module/utils/diagnostics/runtime-report.ts 的 collectRuntimeReport 输出，
 * 而不是随手编一批好看的字符串：这里每个字段都是**已经格式化好的展示文本**
 * （`1.00x` / `31.93 GB` / `2026年08月25日 21:40` / `3天 7小时 12分钟`），模板拿到就直接排版、
 * 不做二次解析。塞 ISO 时间或裸数字面板上照样能出图，但和线上排版不是一回事，
 * 反而会把真正的溢出、截断问题盖掉 —— 眼睛看 mock 的意义就没了。
 *
 * 刻意不用上游的 `defineMock`：tsconfig.template.json 把 `@karinjs/template-react`
 * 指到本仓自己的 shim（src/template-sdk/index.ts），那里没导出 defineMock，引它是 TS2305，
 * 而 `ktr/template/**` 在 typecheck:template 的 include 里，加一行就红。
 * 上游 defineMock 的实现就是 `data => data`（见 dist/client-*.mjs），
 * 带类型标注的普通导出完全等价，还省掉一个 shim 缺口。
 *
 * 导出名必须**全仓唯一**：ktr 生成 .ktr/mock-registry.ts 时对每个 mock 文件做
 * `export * from '…'`，三个模板各写一个 `basic` 会当场撞名。所以前缀带模板身份。
 */
import type { RuntimeReportData } from './components/types'

export const runtimeStable: RuntimeReportData = {
  // zh-CN + hour12:false 的 Intl 输出就是这个 `2026/08/25 22:14:07` 形状，不是 ISO
  snapshotAt: '2026/08/25 22:14:07',
  identity: {
    pluginName: 'kkkkkk-10086',
    pluginVersion: '2.39.3',
    // 本仓跑在 Yunzai 上，这格填的是宿主名 + 宿主版本，不是 Karin 版本
    karinVersion: 'TRSS-Yunzai 3.1.6',
    releaseType: 'Stable',
    requiredNodeVersion: '>=24.0.0',
    requiredKarinVersion: '>=3.1.3'
  },
  build: {
    // matched = lib/build-metadata.json 的版本和当前 package.json 一致
    state: 'matched',
    version: '2.39.3',
    // formatBuildTime 的产物，模板侧还要用 `yyyy年MM月dd日 HH:mm` 反解出「多久以前」，换成 ISO 会解析失败、那半句相对时间直接消失
    buildTime: '2026年08月25日 21:40',
    shortCommitHash: '77e7636'
  },
  // 正常态：一份配置都没坏，模板整段不画
  configHealth: {
    degraded: false,
    files: []
  },
  runtime: {
    nodeVersion: 'v24.22.1',
    nodeEnv: 'production',
    os: 'Windows_NT 10.0.19045',
    platform: 'win32',
    arch: 'x64',
    timezone: 'Asia/Shanghai',
    container: false,
    systemUptime: '3天 7小时 12分钟',
    processUptime: '5小时 41分钟'
  },
  adapter: {
    // name 取的是协议端真名（LLOneBot / NapCat.Onebot 这类），不是平台名
    name: 'LLOneBot',
    version: '8.1.8',
    platform: 'QQ',
    protocol: 'llonebot',
    standard: 'onebot11',
    communication: 'webSocketServer',
    connectedFor: '5小时 39分钟'
  },
  renderer: {
    scale: '1.00x',
    timeout: '60秒',
    multiPage: true
  },
  resources: {
    cpuModel: 'AMD Ryzen 7 5800X 8-Core Processor',
    cpuCores: 16,
    totalMemory: '31.93 GB',
    usedMemory: '18.42 GB',
    memoryUsagePercent: '57.7%',
    processRss: '412.68 MB',
    heapUsed: '186.24 MB'
  },
  concurrency: {
    // 照抄 getApiCacheSnapshot() 经 collectRuntimeReport 格式化后的形状（hitRate 是模板原样印出的百分数文本、不当 CSS 宽度用，tiers[].detail 已在 core 拼好）；值刻意带上合并、失败缓存、排队，这三格全 0 时看不出排版问题
    cache: {
      enabled: true,
      sampled: true,
      hitRate: '78.4%',
      hits: 132,
      coalesced: 47,
      misses: 49,
      entries: 63,
      capacity: 128,
      negativeEntries: 2,
      inflight: 1,
      tiers: [
        { label: '准静态接口', hitRate: '96.2%', detail: '命中 48 · 合并 2 · 未命中 2 · 缓存 4 条' },
        { label: '作品详情', hitRate: '73.1%', detail: '命中 84 · 合并 45 · 未命中 47 · 缓存 59 条' }
      ]
    },
    download: {
      limit: 8,
      // 桶名在 core 就换成中文了，模板拿到的已经是「抖音」而不是 douyin
      buckets: [
        { label: '抖音', running: 3, queued: 0 },
        { label: '哔哩哔哩', running: 2, queued: 5 },
        { label: '小红书', running: 0, queued: 0 }
      ]
    },
    // 「惩罚期」和「测速结果」两张小表最容易画崩的三种情况：最长的 B站 镜像主机名、两种时长单位（秒 / 分钟）、一条要画成灰的测速失败行
    cdn: {
      resources: 6,
      hosts: 4,
      probedHosts: 3,
      penalized: [
        // 真实域名照抄 upos 镜像那套，长度是这张表里的最坏情况
        { host: 'upos-sz-mirror08c.bilivideo.com', failures: 3, reason: '持续低速', remaining: '4.2分钟' },
        { host: 'v26-web.douyinvod.com', failures: 1, reason: '拒绝服务', remaining: '38.5秒' }
      ],
      probes: [
        { host: 'upos-sz-mirrorcos.bilivideo.com', speed: '8.4MB/s', ttfb: '96ms', ok: true },
        { host: 'upos-sz-mirrorali.bilivideo.com', speed: '742KB/s', ttfb: '210ms', ok: true },
        // 测失败的那条：speed 是「不可用」而不是 0（模板不该拿它去算条宽），ttfb 是占位符 `—`，因为失败时那个耗时说不出任何有用的话
        { host: 'cn-hbcd-cu-01-11.bilivideo.com', speed: '不可用', ttfb: '—', ok: false }
      ]
    },
    // 跑满是最容易画溢出的地方，而只有 queued > 0 才看得出 pending 和 running 的差
    parse: {
      available: true,
      concurrency: 2,
      running: 2,
      queued: 3,
      pending: 5
    }
  },
  releaseNotes: {
    // 按 markdown 渲染，所以给真实的 release-please 切片形状：单行文本看不出标题层级、列表缩进和长链接换行这些真正容易崩的排版
    markdown: [
      '## [2.39.3](https://github.com/ikenxuan/kkkkkk-10086/compare/v2.39.2...v2.39.3) (2026-08-25)',
      '',
      '',
      '### 🐛 Bug 修复',
      '',
      '* **dev:** 开发面板 host 钉成 IPv4，localhost 解析到 ::1 导致打不开 ([77e7636](https://github.com/ikenxuan/kkkkkk-10086/commit/77e7636b1c0d4e2a9f3b5c7d8e0a1b2c3d4e5f60))',
      '* **ci:** issue 自动回复换用官方 github-script，原 action 已被封禁 ([8d82c21](https://github.com/ikenxuan/kkkkkk-10086/commit/8d82c21fdf1fcc0d50670646857d7dcd92baf0a1))',
      '',
      '',
      '### ✅ 测试',
      '',
      '* **db:** 保留期用例改批量插入，CI 上不再超时 ([83603a4](https://github.com/ikenxuan/kkkkkk-10086/commit/83603a4d22b184045de169ae419e9c10915411fb))',
      '',
      '',
      '### 🤖 CI/CD 配置',
      '',
      '* Node 版本钉到 24，action 升到自身跑 node24 的版本 ([73b41ee](https://github.com/ikenxuan/kkkkkk-10086/commit/73b41ee3d670e6f530345b82029b8cf5ea840535))'
    ].join('\n'),
    available: true
  }
}

/**
 * 配置解析失败态。
 *
 * 只改 `configHealth`，其余照抄 {@link runtimeStable} —— 这一格是插在页头和「环境摘要」
 * 之间的，要看的正是它把下面整片内容顶下去之后的间距。
 *
 * 三条的原因刻意长短不一：`reason` 是 YAML 解析器的英文原话（已在 core 压成一行），
 * 长度完全不受控，而这一列是右对齐并且允许换行的 —— 只给短原因就看不出换行后
 * 和左边文件名的基线怎么对。两种来源都给一条：默认模板坏了是发布包的问题，
 * 措辞和用户配置不一样。
 */
export const runtimeConfigDegraded: RuntimeReportData = {
  ...runtimeStable,
  configHealth: {
    degraded: true,
    files: [
      {
        file: 'cookies.yaml',
        origin: '用户配置',
        reason: 'Implicit keys need to be on a single line at line 22, column 1'
      },
      { file: 'douyin.yaml', origin: '用户配置', reason: 'Nested mappings are not allowed in compact mappings' },
      { file: 'upload.yaml', origin: '默认模板', reason: 'YAML root must be a non-array record' }
    ]
  }
}

/**
 * 超长取值态：版本号与参数格的字号自适应全部走到边界。
 *
 * 24 字的开发版版本号落进英雄位最小的 80px 档；CPU 型号与 WSL 内核串在参数格里缩到 32px
 * 下限后仍要折成两行，看的是 line-clamp-2 兜底；宿主串缩到下限之上（约 35px），看的是按比例缩那一段。
 * 缓存计数取长跑几天后的五位数，元信息那行会在 `·` 处折行。
 */
export const runtimeLongValues: RuntimeReportData = {
  ...runtimeStable,
  identity: {
    ...runtimeStable.identity,
    pluginVersion: '2.41.0-dev.20261025.1a2b',
    karinVersion: 'TRSS-Yunzai 3.1.6-beta.20261025',
    releaseType: 'Dev'
  },
  build: { ...runtimeStable.build, state: 'mismatched', version: '2.41.0' },
  runtime: { ...runtimeStable.runtime, os: 'Linux 5.15.167.4-microsoft-standard-WSL2', platform: 'linux' },
  adapter: { ...runtimeStable.adapter, name: 'NapCat.Onebot', version: '4.8.124' },
  resources: { ...runtimeStable.resources, cpuModel: 'Intel(R) Xeon(R) Platinum 8375C CPU @ 2.90GHz', cpuCores: 64 },
  concurrency: {
    ...runtimeStable.concurrency,
    cache: {
      ...runtimeStable.concurrency.cache,
      hitRate: '81.7%',
      hits: 12873,
      coalesced: 4521,
      misses: 3302,
      entries: 128,
      capacity: 128,
      negativeEntries: 17,
      inflight: 6
    }
  }
}

/**
 * 刚启动的空闲态：每一个空状态分支都走一遍。
 *
 * 缓存开着但还没查过（「尚未产生请求」、档位清单不画），解析协调器未登记（「未初始化」），
 * 下载桶、惩罚期、测速缓存全空，构建元数据缺失，变更日志不可用。
 */
export const runtimeIdle: RuntimeReportData = {
  ...runtimeStable,
  build: { state: 'unavailable' },
  concurrency: {
    cache: {
      enabled: true,
      sampled: false,
      hitRate: '0.0%',
      hits: 0,
      coalesced: 0,
      misses: 0,
      entries: 0,
      capacity: 128,
      negativeEntries: 0,
      inflight: 0,
      tiers: []
    },
    download: { limit: 8, buckets: [] },
    cdn: { resources: 0, hosts: 0, probedHosts: 0, penalized: [], probes: [] },
    parse: { available: false, concurrency: 0, running: 0, queued: 0, pending: 0 }
  },
  releaseNotes: { markdown: '', available: false }
}

/**
 * 接口缓存关闭态：CACHE HIT 那格印「已关闭」且没有 meta 行，档位清单不画。
 *
 * 契约允许 `enabled: false`，但 `getApiCacheSnapshot` 目前写死 `enabled: true`（api-cache.ts 的返回值），
 * 线上暂时走不到这一支；mock 留着是为了这一支的排版有地方看。计数照关闭后的实际情况全给 0。
 */
export const runtimeCacheDisabled: RuntimeReportData = {
  ...runtimeStable,
  concurrency: {
    ...runtimeStable.concurrency,
    cache: {
      enabled: false,
      sampled: false,
      hitRate: '0.0%',
      hits: 0,
      coalesced: 0,
      misses: 0,
      entries: 0,
      capacity: 128,
      negativeEntries: 0,
      inflight: 0,
      tiers: []
    }
  }
}

/** 预览通道：页头徽章印「预览版」。版本号三条分支相同，只换 releaseType */
export const runtimePreview: RuntimeReportData = {
  ...runtimeStable,
  identity: { ...runtimeStable.identity, releaseType: 'Preview' }
}

const { releaseType: _stableReleaseType, ...identityWithoutChannel } = runtimeStable.identity

// 渠道未知：git 与构建元数据都读不出分支，页头不画徽章，右侧只剩空位
export const runtimeChannelUnknown: RuntimeReportData = {
  ...runtimeStable,
  identity: identityWithoutChannel
}
