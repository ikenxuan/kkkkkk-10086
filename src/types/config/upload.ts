export interface UploadConfig {
  sendbase64?: boolean
  videoSendMode?: 'file' | 'base64' | 'url'
  usefilelimit?: boolean
  /** 视频拦截阈值，单位 MB，拦截只在 usefilelimit 开启后生效；它同时是抖音码率挑选的上限，这一用途不受 usefilelimit 管 */
  filelimit?: number
  compress?: boolean
  /** 触发视频压缩的阈值，单位 MB，「压缩视频」compress 开启后才生效 */
  compresstrigger?: number
  compressvalue?: number
  usegroupfile?: boolean
  /** 群文件上传阈值，单位 MB，「使用群文件上传」usegroupfile 开启后才生效 */
  groupfilevalue?: number
  imageSendMode?: 'url' | 'file' | 'base64'
  downloadMultiThread?: boolean
  /**
   * 下载连接预算：同一个平台同时最多开几条下载连接，2-16，默认 8。
   *
   * 不是「单文件分片数」——文件级下载和多线程分片共享同一份额度，见
   * `module/utils/Network/DownloadBudget.ts`。运行时一律经 `clampConcurrency()` 收敛，
   * 所以这里读到的原始值可能超出区间。
   */
  downloadConcurrency?: number
  downloadThrottle?: boolean
  /** 下载速度限制，单位 MB/s，仅 downloadThrottle 开启后生效 */
  downloadMaxSpeed?: number
  downloadAutoReduce?: boolean
  /** 最低下载速度，单位 MB/s，自动降速不会低于此值 */
  downloadMinSpeed?: number
  /**
   * 持续低速时自动换地址重下。默认开。
   *
   * 治的是 B站 那种「连接活着但被掐在 0.1MB/s」的限速：现有的断流看守判的是
   * 完全没有数据，低速时它永远不会响。见 `module/utils/Network/DownloadWatchdog.ts`。
   */
  downloadSlowRestart?: boolean
  /**
   * 低速判定的地板速，默认 1MB/s。
   *
   * 可以写 `1mb/s` 这类人话，也可以填裸数字 —— **裸数字按 KB/s 解释**，
   * 老配置里的 `256` 仍是 256KB/s（见 `Network/units.ts` 的 `parseBytesPerSecond`）。
   * 填 0 等于关掉判定（与 `downloadSlowRestart: false` 等效）。
   */
  downloadSlowFloor?: number | string
  /**
   * 低速要持续多少秒才动手，默认 20。
   *
   * 不做成即判即断：一次采样撞上对端的短暂停顿就重启，是把抖动当故障。
   */
  downloadSlowSustain?: number
  /** 写盘背压占比不低于它的采样格不计入低速，0 到 1 之间（不含两端），默认 0.6，填错回落默认 */
  downloadSlowDiskRatio?: number | string
  /**
   * 外部下载器：`auto` / `off` / `curl` / `wget`。默认 `off`。
   *
   * `auto` 表示按可用性自动挑（优先 curl，因为只有它有 `--speed-limit`），
   * 但只用在**大文件**上 —— 判定与理由见 `module/utils/Network/ExternalDownloader.ts`。
   */
  downloadExternalTool?: 'off' | 'auto' | 'curl' | 'wget'
  /** 外部下载器的体积门槛，单位 MB，默认 64。小于它的文件仍走内置下载。 */
  downloadExternalMinSize?: number
}
