# 上游对齐记录

本仓是 [`ikenxuan/karin-plugin-kkk`](https://github.com/ikenxuan/karin-plugin-kkk)（karin 生态）的云崽移植。两边在同一批平台代码上持续分叉，这份文件是**「已对齐到此」的唯一记录**。

按平台分行而不是记一个全局 sha：各平台进度天然不一致。

「上游 sha」指**本仓已对齐到的那个上游 commit**，不是上游 HEAD。对齐时以它为准：这一列只回答「已对齐到此」，不保证它同时就是上游该平台目录最后一次改动。

## 对齐表

| 平台 | 上游 sha | 上游日期 | 上游版本 | 本仓 commit | 对齐范围 |
|---|---|---|---|---|---|
| bilibili | `1c64ace1` | 2026-10-22 | 2.45.1 | `3be55569` `2669ab0d` +本次 `e89b340a` `c04693fe` `003267e3` `1136a045` `b6b3d573` | 调用形态已对齐：中文方法名映射删除，全部调用点改走 amagi 英文 fetcher（现为 v7 实例制）。`-352` voucher 提取已合并成一处、路径扩到 8 条（见下），但真实 voucher 位置仍未确证。opus `node_type: 4` 站内图文链接已跟进。2026-11-01 清账：`269949c8` 的续期那半已移植（`c04693fe` 扫码登录一并保存 `bilibiliRefreshToken`，`003267e3` 加 `#B站续期`），bilibili.ts 那半只是 `mapping_table` 返回类型；`1c64ace1` 已移植（`e89b340a`）。弹幕改走 amagi 分段接口（`1136a045`，上游 `1dc5dbc4` 起就是这条路），时长为 0、负数或 `NaN` 时仍取第一段，上游这时取 0 段。番剧分页与选集（`122684b2` 起）已移植（M3，`b6b3d573`）；本次未重核整体对齐点，上游 sha 仍记 `1c64ace1`；之后乱序移植的 `119fc96b` `8a58ab93` `8480cece` 主要是模板（`8480cece` 另给番剧 payload 加了 `Staff`，已随 `275d76c1` 跟进），见「渲染 / 模板」行与下面的清账表 |
| douyin | `e2975a32` | 2026-10-23 | 2.45.1 | `3be55569` `097807a0` `6d348d8c` `05d0905b` `6721e060` `c04693fe` `ea05509c` `3ee92bdf` `a33a7d0a` | 调用形态已对齐。扫码登录走 v7 会话引擎 `client.douyin.login.qrcode().watch()`（`05d0905b`；passport 那段历史见下）。`live-room.ts` 的两步补号时序是本仓设施，上游无对应物。2026-10-14 清账：`3e13d29f`（剧集视频类型）与 `840ce1a9`（评论图二维码改走 `www.douyin.com` 规范短链）已移植，`ff54ba57` 与 `f4b53125` 判不移植，理由见「刻意不跟上游的地方」第 7 条。当时漏掉的祖先 `0e785c9b`（clip_type=4 短片不做实况图、`livephoto_only` 下兜底发视频）已于 2026-10-29 移植，落点是 `LivePhotoBatchItem.livePhotoCapable` 逐图能力位：`douyin/shared/work-images.ts` 只给 clip_type=5 标 true，`common/live-photo.ts` 的 `getGenerationPlan` 按它决定这张图出什么。2026-11-01 清账：`269949c8` 的 douyin 部分只是 `fetchLiveRoomInfo` 的 `room_id` 传参写法（本仓保留断言）；`dce1f124` 的 `SCAN_TIMEOUT` 110 秒已由 `c04693fe` 收进 `common/login-session.ts` 的 `LOGIN_RECALL_DEADLINE_MS`；`e2975a32` `090152d9` 已移植（`ea05509c`，单次超时与重试见 `3ee92bdf`）；`f1c00ace`（`aweme_type` 61）已移植（`3ee92bdf`）；`6ee68faa` 不跟。合集 / 短剧（`0fc91a22` 起）已移植（M4，`a33a7d0a`），真机验收未完成；本次未重核整体对齐点，上游 sha 仍记 `e2975a32` |
| kuaishou | `dce1f124` | 2026-10-15 | 2.45.0 | `3be55569` `75f24318` `02c93a93` `13549326` `2dddf595` `ccb7911c` | 调用形态已对齐，同上。`getdata.ts` 的 `KUAISHOU_METHODS` 常量表是本仓设施。amagi 的 H5 迁移（`592ef877`）已移植，2026-10-05 核实：三个方法信封完全一致，剥壳只剥一层，表情表**故意**留在 GraphQL 形状（里面那层 `data` 留给调用点）。2026-11-01 清账：扫码登录（`269949c8`）已移植，模板、流程、命令与 `loginPerm` 分在 `75f24318` `02c93a93` `13549326`；风控过码（`dce1f124`）已移植（`2dddf595` `ccb7911c`）。上游这个目录在 `dce1f124` 之后没有提交 |
| xiaohongshu | `e093d056` | 2026-10-18 | 2.45.1 | `3be55569` `bded0bb4` `75f24318` `02c93a93` `13549326` `2dddf595` `ccb7911c` `169c2b62` | 调用形态已对齐，同上。评论形状（`0659c2be`）已核实无需移植：本仓在边界用 `pickPictureUrl` 同时吃下两种 `pictures` 形状，amagi 的类型改名也没引进来。免 CK 的 Cookie 硬闸已否决，理由见「刻意不跟上游的地方」第 7 条。2026-11-01 清账：`f764ca7a` 的视频流编码优先级（`EF4`–`EF7`）已在 `bded0bb4` 落地；扫码登录与风控过码同快手；楼中楼条数（`39f96b4f`）已移植（`169c2b62`）；`e093d056` 不需要（见下方清账表）。上游这个目录在 `e093d056` 之后没有提交 |
| 渲染 / 模板 | `ac96199` `e498c5f` | 2026-09-03 | 2.42.4 | 本次 | 隐水印整套删除、页脚版本信息强制常显；登录二维码中心嵌触发者头像。2026-10-14 清账另确认已对齐：`4f62fdea`（字体改走 npm 包）、`e0f9212e`（两个统计模板重写）、`ee224747`（LivePhotoTip）、`0e8f4798`（emoji）、`fc27e29c`（changelog 版式）、`a232c689`（`rawBody`）。2026-11-01 另确认已移植：快手 / 小红书 `qrcodeImg`（`269949c8` → `75f24318`）、`other/verifyQr`（`dce1f124` → `2dddf595`）、`douyin/mix` 与 `bilibili/bangumi` 版式（`119fc96b` `8a58ab93` `8480cece` → `2d3be4f6` `ffaeb5a8` `275d76c1`） |
| 工具 / 错误处理 | `ba32b48a` | 2026-10-16 | 2.45.0 | `ccb7911c` `d980b8a2` `b6b3d573` `a33a7d0a` | v7 分层错误、调用栈高亮（`6b7a9555`）、`rawBody` 均已对齐，本仓的 `rawBody` 还额外过了脱敏链。**请求轨迹刻意不移植** —— trace 里每条 URL 都带签名参数，而错误卡片要发回群里；信封里的结构化字段走 `ErrorHandler/diagnostics.ts` 的 `collectApiDiagnostics` 已经够用。风控自动过码（`dce1f124` `ba32b48a`）已移植（`ccb7911c`），只装在有消息事件的解析链上；失败即降级的副请求不进验证（`d980b8a2`），偏离上游，见「刻意不跟上游的地方」第 10 条。`0fc91a22` 起的 `Common.ts`、`coverTheme.ts`、`EpisodeSelection.ts` 相关改动归 M3 / M4；其中番剧分页选集与发起人限制已移植（`b6b3d573`），抖音合集 / 短剧分页选集已移植（`a33a7d0a`），M4 真机验收未完成 |
| 帮助 / 命令 | `2ed7335d` | 2026-10-07 | 2.44.1 | 本次 `003267e3` `13549326` | `#kkk更新帮助` 与 `other/updateHelp` 面板已移植成简化版：只展示 `tooling/release-channel.ts` 已有的数据（分支、通道、本地版本）加上 `utils/diagnostics/update-check.ts` 落盘的远端版本，**不查 npm dist-tag**（用户 2026-10-15 拍板）。另有**明确不跟一条**：`7ac86556`（上游移除 `#kkk设置推送机器人`，本仓没有 Web 面板可替代，跟着删是净减功能）。`269949c8` 的登录命令落在 `apps/cookie.ts`：`#快手登录` `#小红书登录`（`13549326`），`#B站续期`（`003267e3`） |

上游基准：分支 `main`，**上游 HEAD** 是 `bc83e9d4`（2026-12-12，v2.46.0-beta.5 之后）。各平台对齐点按上表逐行记，不记全局 sha —— 把「本仓对齐到哪」和「上游 HEAD 是什么」写成一句会误导，这里曾经就是那样写的，而两者之间差了 112 条提交。

### 清账：`08627f10..bc83e9d4` 共 32 条（2026-12-12）

条数取 `compare/08627f10...bc83e9d4` 的 `total_commits`（32 条）。其中 9 条不依赖未发版 `@ikenxuan/amagi` 的提交已完成移植（待提交）；5 条受阻于 npm registry 尚未发布新版 `@ikenxuan/amagi`（归入 Q7 跟进）；3 条本仓已覆盖；其余 15 条为上游专属或发版与 CI 噪声。

| 提交 | 内容 | 处置 |
|---|---|---|
| `d83e0149` `4a1228e6` | HEIC/HEIF 图像过滤与全 HEIC 封面兜底转 JPEG | 已移植（零新增依赖）：`template-contracts/image-url.ts` + `ktr/utils/imageUrl.ts` 提供 `isHeicImageUrl` / `pickChromiumImageUrl`；`douyin/shared/work-images.ts` 复用既有 `heic-convert` 串行兜底全 HEIC 封面，覆盖作品、图集、合集、评论、文章与推送卡片，全部失败返回空串 |
| `41dfb2c7` `a873283d` | 抖音视频排除 ByteVC2，ByteVC1 转码 H.264/AAC | 已移植：选源排除 ByteVC2 且优先 H.264，仅无 H.264 源落到 ByteVC1 时强制本地转码；`downloadVideo` 的 `canSendRemoteVideo` 以 `!uploadOpt?.forceH264` 跳过远程直发；超压缩阈值经 `CompressionOptions.compatibleOutput` 输出 H.264/`yuv420p`/`avc1`/`aac_low`/`+faststart`，未触发压缩走 `transcodeVideoToH264`（接入 `ffmpeg-budget`、自适应线程、`AbortSignal` 与默认 180 秒超时，失败回退原片并清理临时文件）；弹幕烧录 ByteVC1 强制 `h264` + `aac-lc`；解析与推送均开启，不新增配置项 |
| `72fdc494` | 抖音文章 Apple emoji 渲染 | 已移植：`ktr/utils/appleEmoji.ts` 复用 `src/richtext/parse/appleEmojiFiles` 渲染带 `kkk-apple-emoji` 类名的图片（跳过 `code`/`pre`/`script`/`style`/`textarea`），`urlTransform` 仅对该类名放行 PNG data URL；`karin.template.ts` 仅 `serve` 模式挂静态资源插件 |
| `e220708d` | 抖音文章新版头图与 `douyinApp` 解析增强 | **部分移植（纯 UI）**：文章模板更新为头图渐进模糊与双杂色层，`ctx.coverColor` 缺省回退 `var(--background)`，保留本仓有状态 `rehypeArticleLineBreaks`；不碰 `cover-theme.ts`、`theme-decision.ts` 与 `Render.ts`。`douyinApp` 接口部分受阻于 `@ikenxuan/amagi` 未发版，归入 Q7 跟进 |
| `199c6df3` | 抖音评论配图宫格与实况图标 | 已移植：抽离复用 `DouyinLivePhotoIcon`，按嵌套深度折列与 `+N` 折叠，贴纸不进宫格且不挂实况标；`douyin/parse/comments.ts` 从 `image_list` 被动提取 `live_video` 布尔标记（不调 App 接口、不下载实况视频），`Comment.tsx` 按 `(image, idx)` 成对过滤防错位并守卫空头像 |
| `bc83e9d4` | 选集超时引用最新海报并提醒发起人 | 已移植（范围限定番剧与抖音合集 `EpisodeSession`，`bili-card` 与抖音主页选集保持原状）：复用单共享 `sweepTimer` 触发 `onTimeout`，引用最新海报并群聊 `@` 发起人；带 `reply` 段发送失败时去 `reply` 补发一次；热重载 disposer、`endEpisodeSession` 与容量驱逐静默清表 |
| `b342faa0` | 番剧 Staff 粘连职务后缀剥离 + 订阅命令正则 | 已移植模板部分：`bangumi.tsx` 的 `parseMaker` 剥离粘连在制作公司名末尾的职务后缀，截空跳过；订阅命令正则本仓已有对应写法 |
| `4eb9bc71` `84b9cbc1` `c2065fd4` `43e45afd` `b5edd0bf` | 抖音口令解析、v7 默认客户端与会话 API 同步、图片贴字渲染 | **待跟进（Q7）**：受阻于 npm registry 尚未发布新版 `@ikenxuan/amagi`（含 `e220708d` 的 `douyinApp` 部分），发版后再评估移植 |
| `00cf2d8b` `5e859f04` `074419b5` | B站清晰度判断、CDN 选线分段下载、core 目录重构 | 本仓已覆盖或目录已先按职责拆分，无需重复移植 |
| `806b4307` `a58c1037` `6871ec39` `99459ac3` | Web 面板校验修复、金丝雀版本比较、`#kkk更新帮助` 文案、上游依赖构建约束 | 上游专属 |
| `e97c1c8b` `3af47570` `e9dd96d0` `cfeb935a` `9cb06b2c` `ea51d4bd` `4ed65d01` `69352657` `19b242c7` `ad04bc16` `6a8c0c9b` | v2.45.3、v2.46.0-beta.0..5 发版与预览包 CI | 发版与 CI 噪声 |

### 清账：`43958528..08627f10` 共 10 条（2026-11-01）

条数取 `compare/43958528...main` 的 `total_commits`（ahead 10 / behind 0）。`8480cece` 先在 10-31 单独记过一节（`275d76c1`），现并入本表。

| 提交 | 内容 | 处置 |
|---|---|---|
| `119fc96b` | 合集、短剧、番剧模板 UI | 模板已移植（`2d3be4f6`）；bilibili.ts 只给番剧 payload 加 `timeoutSeconds`，已随 M3 移植（`b6b3d573`） |
| `2e41a7d5` `5fa1d718` | 选集只许发起人操作；QQBot 原生按钮 permission 只在群聊加 | 用户 2026-10-30 拍板跟，已随 M3 移植（`b6b3d573`）。本仓私聊不挂按钮，`5fa1d718` 那条限制自动满足。`5fa1d718` 的依赖升级：本仓 `@heroui/react`、`@thesvg/icons`、`lucide-react`、`oxlint`、`vite` 都已同版或更新；`oxfmt`、`@karinjs/adapter-qqbot` 本仓不用 |
| `f1c00ace` | 抖音作品类型判断认 `aweme_type` 61 | 已移植（`3ee92bdf`） |
| `8a58ab93` | 合集与番剧选集模板去掉装饰线 | 已移植（`ffaeb5a8`） |
| `9f137b48` | 选集交互接表情反馈，统一父消息收尾 | 文字翻页与选集报错接表情：用户 2026-11-01 拍板跟，已随 M3 移植（`b6b3d573`）；按钮路径上游也没接。`ErrorHandler/handler.ts` 改用 `createEmojiReactionFlow` 那半未评估 |
| `8480cece` | 部分版权番剧（如 ss2572）缺 `up_info` 时番剧海报渲染失败 | 已移植（`275d76c1`）：`UPInfo` 改可选、页脚用制作公司与系列追番数兜底、`Colophon` 生成时间只取一次、补两个无 `UPInfo` 的 mock 与 `bangumi-render.test.ts`。本仓多补一例「制作」与「动画制作」同时出现时取动画制作 |
| `6aca51aa` | CI | 上游专属 |
| `29f57d71` `08627f10` | beta.4 与 v2.45.2 发版 | 发版噪声 |

### 清账：`e093d056..43958528` 共 12 条（2026-10-28）

条数取 `compare/e093d056...43958528` 的 `total_commits`（ahead 12 / behind 0）。7 条功能性提交里 `6ee68faa` 不跟；`1c64ace1`、`e2975a32`、`090152d9` 已移植；合集三条（`0fc91a22` `122684b2` `e6932058`）的代码已移植（M3：`b6b3d573`，M4：`a33a7d0a`），M4 真机验收未完成。

| 提交 | 内容 | 处置 |
|---|---|---|
| `0fc91a22` `122684b2` `e6932058` | 抖音合集 / 短剧解析；番剧分页、QQBot 按钮选集、合集封面；合集与短剧的回复标题 | 用户 2026-10-27 拍板三块全跟。模板已移植（`2d3be4f6` `ffaeb5a8`），选集共用模块已落（`2583055f`）；番剧分页已随 M3 移植（`b6b3d573`），抖音合集 / 短剧与回复标题已随 M4 移植（`a33a7d0a`），M4 真机验收未完成。10-30 改判选集只许发起人（跟上游 `2e41a7d5`）。按钮选集走宿主 `setContext` 加插件自持的 token 表，不加 rule |
| `1c64ace1` | B站下载避开被代理屏蔽的 PCDN 直链 | 已移植（`e89b340a`）。`PCDN_HOST` 补上 `mcdn.bilivideo.com`（`bilibili/shared/cdn.ts`）；推送下载与解析共用 `shared/stream.ts` 的 `pickBilibiliStreamUrl` / `pickFirstBilibiliStreamUrl`，同一条 PCDN 告警不再打两遍。本仓推送下载另用 `collectBilibiliStreamUrls` 保留视频、音频候选，传入下载参数 `candidates`；是否探测由 `Config.bilibili.bilibiliCdnProbe` 控制，经 `probeCdn` 传入，不会恒开测速 |
| `e2975a32` `090152d9` | 抖音推送二维码改用 amagi 签发的 `v.douyin.com` 短链，后者把它扩到解析路径（作品详情图与评论图），签发失败都回退原链接 | 已移植（`ea05509c`；单次超时 5 秒、最多重试 3 次见 `3ee92bdf`）。`toDouyinShortUrl` 放在 `douyin/shared/share-url.ts` 而不是上游的推送目录：解析层不能引推送层。同一次解析只签发一次，直播链接不缩。签发不进风控过码（`ccb7911c`），失败回退原链接。`@ikenxuan/qrcode` 1.8.1 已在 `c1121322` 落地 |
| `6ee68faa` | 设置推送时改用游客接口转 `sec_uid` | **不跟**：本仓 `douyin/push/resolve-user.ts` 已是它的超集 |
| `f7656b43` `db1a3fc2` `f5d85bd2` `43958528` `6175b0c4` | beta.0 到 beta.3 发版，加上发版脚本优化 | 发版噪声 |

### 清账：`6f55f750..e093d056` 共 11 条（2026-10-22）

4 条功能性提交用户已拍板，都已移植（`e093d056` 判不需要）。三项所需的 amagi 端点在装的版本里都已存在，不用换包。

| 提交 | 内容 | 处置 |
|---|---|---|
| `269949c8` | 快手 / 小红书扫码登录 + B站 会话续期（`refreshCredential`） | 已移植，分两半。B站续期：`c04693fe` 扫码登录一并保存 `bilibiliRefreshToken`，`003267e3` 加 `#B站续期`。快手 / 小红书扫码登录：`75f24318`（模板）、`02c93a93`（登录流程）、`13549326`（命令与 `loginPerm`）。新命令正则过了跨 app 遮挡检查；`karin.ctx` / `recallMsg` 换成宿主的 `setContext` 与撤回。扫码阶段四平台统一用 110 秒决策线（`common/login-session.ts` 的 `LOGIN_RECALL_DEADLINE_MS`）；确认阶段四平台都从发起起算 290 秒总上限（快手 / 小红书 `13549326`，抖音 `841b1670`，B站 本次 bililogin290），照上游 110 + 180；B站 上游不传 `timeoutMs`、先回复后撤回，本仓按 290 秒总上限、先撤回后回复，是有意偏离；`expiresHint` 按实际窗口传。`bilibiliRefreshToken` 放哪偏离上游，见「刻意不跟上游的地方」第 11 条 |
| `dce1f124` `ba32b48a` | 风控自动过码：二维码私发主人，过码后每 10s 重放失败请求、最长 110s | 已移植（`2dddf595` 模板、`ccb7911c` 接线、`d980b8a2` 副请求绕开）。只覆盖解析路径 —— 推送路径没有事件对象，理由同下文「`-352` voucher」最后一段。单飞、冷却与副请求的做法偏离上游，见「刻意不跟上游的地方」第 10 条 |
| `39f96b4f` | 小红书楼中楼条数 `subCommentLimit`（默认 2，`> 2` 且有 ck 才补拉子评论） | 已移植（`169c2b62`）。initCfg 只补缺键，默认 2 等于老用户行为不变；锅巴同步加一项。`sub_comment_count` 不是正数（含 `NaN`）时不请求，上游用 `<= 0` 判，`NaN` 会漏过去照样请求；没取回楼中楼时评论自带的预览也按配置截断（最多 3 条，配 0 不画） |
| `e093d056` | 小红书实况图全部没产出时整张静默丢失 → 补静态图兜底 | **不需要**：本仓图集循环里实况槽位为空就落回 `processImageUrl` 取静态图，整批都没产出时走 `parseUnresolved`（按方法名找，不写行号） |
| `34352986` | 依赖批量升级（`@types/node` 24.19.2、qrcode 1.6.0、react 19.3.1、vitest 5.0.5、vite 8.3.4、oxlint 1.88、lucide、@thesvg/icons 等） | 本仓已同版或更新（`1c765820` 运行时与模板依赖、`de50935f` 开发依赖、`c1121322` qrcode 1.8.1），`@types/node` 已是 `^24.19.2`；`oxfmt`、`sort-package-json`、`plugin-shotium` 本仓不用 |
| `00ead840` | CI 版本门禁 | 上游专属 |
| `58a61933` `96f2fb73` `0a9385f0` `177763db` | beta.2 / 3 / 4 与 v2.45.1 发版 | 发版噪声 |

### 清账：`f9932f8d..6f55f750` 共 112 条（2026-10-14）

`f9932f8d`（上一轮写在这里的全局基准）到上游 HEAD 之间的 112 条提交已逐条清账：

| 桶 | 条数 | 含义 |
|---|---|---|
| 已拍板 / 已移植 / 前两轮已扫 | 63 | 命中已有拍板，或已完成迁移 |
| 功能性候选（已深挖） | 9 | 动了平台解析 / 推送 / 模板 / 错误处理 / 工具 |
| 上游专属 | 10 | `packages/web` 面板、docs、构建配置、pkg.pr.new |
| 发版 / CI 噪声 | 30 | `chore: release`、`fix: ci`、`deps: update` |

条数按 `compare/f9932f8d...main` 的 `total_commits` 取 112：上游 v7 迁移走长命 PR 分支（#359），分支上把 main 合回来过一次再 revert，于是 `6b64a9c1`/`68b9f0bf` 与 `ac5d3c29`/`2f5319b7` 各在历史里出现两遍，另有一个空 merge 和一个 revert —— 按 `--first-parent` 数会少 7 条。

清账结论：**缺口集中在模板与工具层，不在平台解析层**。这也是上面对齐表补出「工具 / 错误处理」与「帮助 / 命令」两行的原因。

### 上一轮扫描：`c5512ace..f9932f8d` 共 5 个提交，3 个已移植

| 提交 | 处置 |
|---|---|
| `ac96199` 移除 `@ikenxuan/watermark`，图片强制展示底部版本信息 | **已移植**，见下 |
| `e498c5f` 登录二维码加触发者头像 | **已移植**，见下 |
| `f9932f8` B站 opus 站内图文链接节点 + 图标 | **已移植**，见下 |
| `ee8bc51` 二维码链接拼接错误 | **无需移植**。它修的 `https://c/aweme/v1/play/` 截断域名本仓从来没有过：`douyin/shared/video-quality.ts` 的 `buildDouyinPlayUrl` 早就改用 `URLSearchParams` 且域名恒为 `aweme.snssdk.com`（那处注释里记了当初为什么改）。另一半是上游自己的 `@template/` 路径别名修正，与本仓无关 |
| `cae3f7a` release 2.42.4 | 只动 `.release-please-manifest.json` / `CHANGELOG.md` / `package.json` |

### 隐水印移除（`ac96199` → 本次）

上游把 `@ikenxuan/watermark` 整套删了，页脚版本信息从「可关」改成强制常显。本仓完整跟进：

- 删 `src/module/utils/Watermark.ts`、`@ikenxuan/watermark` 依赖、`tests/watermark*.test.ts`
- 删配置项 `app.RemoveWatermark`（`types/config.ts`、两份 `app.yaml`、锅巴面板那一栏）
- 删 `ctx.watermarkTextBitSize` 与页脚的 `Restore ID`
- `Render()` 现在一律注入 `ctx.version`，成图**原样返回**

`Watermark.ts` 里那三样和水印无关的东西（`ImageMessage` / `readImageBytes` / `replaceImageBytes`）搬进新的叶子模块 `src/module/utils/render/image-payload.ts` —— 分片（`render/image-slicer.ts`）、抖音扫码登录落盘、live photo 提示图三处都要读写消息段里的图片字节，和水印不是一回事。

**顺带确认了一件事**：成图那圈透明圆角现在没有任何再编码环节了。截图侧本来就是 `imgType: 'png'` + `omitBackground: true` + `multiPage: false`（宿主见到 multiPage 为真会把编码覆盖成 jpeg，见 `render/image-slicer.ts` 开头），分片自己用 zlib 流式切。这一点本仓**领先上游**：上游仍在用宿主的 multiPage。

### 登录二维码头像（`e498c5f` → 本次）

三个二维码模板（`bilibili/qrcodeImg`、`douyin/qrcodeImg`、`other/qrlogin`）从 `generateQRCode` 换成已有的 `QRCodeWithAvatar` 组件，契约加可选字段 `avatarUrl`。

**一处刻意不照抄**：上游 `resolveTriggerAvatarUrl` 走 `e.bot.getAvatarUrl(userId)`（karin 的适配器统一接口，是个 async RPC）。本仓没有这个接口，改成同步的 `src/module/utils/primitives/avatar.ts`：按纯数字 QQ 号拼 `q1.qlogo.cn`，openid 一律返回 undefined 让二维码退化成普通二维码。判据与 `common/push-list.ts` 的 `groupAvatarUrl` 一致（都是 `/^\d{5,}$/`）；`statistics/user-ranking.ts` 直接复用 `qqUserAvatarUrl`，前面先试宿主群员头像、最后落 `buildDitherAvatar`。取号次序与 `ErrorHandler/render.ts` 的 `resolveUserId` 一致（`user_id` 优先、退回 `sender.user_id`，只认 snake_case）。不发 RPC 的取舍写在 `avatar.ts` 的 JSDoc 里：塞一个必然 404 的地址会让模板侧 `loadQRCodeAvatar` 等 5 秒超时。

形参类型是 `Pick<MessageEvent, 'user_id' | 'sender'>`，从本仓对宿主事件的镜像上取，不自己编形状；两个 login 的窄事件接口都 `extends` 它。**没有**读 `sender` 上的头像字段 —— `@types/trss-yunzai` 的 `GroupMessage.sender` / `PrivateMessage.sender` 逐字段声明过，里面没有这一项。

### B站 opus 站内图文链接（`f9932f8` → 本次）

`node_type: 4` 是 opus 正文里的高亮链接（官方页面的 `opus-text-rich-hl`）。此前解析器只认 `node_type === 1`、其余 `return []`，那段正文在卡片上凭空消失。

新增 `opusLink` 节点贯穿四层：`richtext/types.ts` 的类型与渲染选项、`richtext/parse` 的 `createOpusLinkNode` 与纯文本提取、`ktr/richtext/react` 的 `OpusLinkIcon` 与渲染分支、`bilibili/shared/dynamic-text.ts` 的解析与合并转发文本。缺跳转地址时退化成普通文本节点。

### 抖音扫码登录（`3cf285ae` → 本仓 `6d348d8c`）

**这是本表第一次真的动 amagi 本体版本**（`^6.5.0` → `^6.6.0`，本仓 `097807a0`）。此前一直写着「能对齐的是调用形态与错误语义，不是 amagi 本体版本」——那条仍然成立，只是这次上游用的接口恰好已经发布到 npm，所以够得着。

升级前逐条验过爆炸半径：抖音 fetcher 19→23 个方法，新增的正是那四个 passport 方法，**零删除零改名**；其余三平台方法数不变；四平台内置 Chrome 主版本两版完全一致，所以 UA 守卫那四个阈值不用动。

**两处刻意不照抄上游**（下面两条都已成为历史：`05d0905b` 起抖音扫码登录改走 v7 会话引擎 `client.douyin.login.qrcode().watch()`，四个 passport 方法与 `isSmsCodeVerifyWay` 在本仓都没有调用点了）：

1. 四个 passport 方法走本仓包过的 `douyinFetcher`，不是上游那样直接引模块级裸函数。本仓的 fetcher 取自 `createClient()` 实例再过 `wrapAmagiClient` 一层（见「amagi 本体版本」一节）。照抄的后果是失败从「抛 `AmagiError`」退化成「返回 `success: false`」，不显式检查就静默拿到 undefined。
2. `isSmsCodeVerifyWay` 经 `amagiClient`（现 `utils/amagi/amagi-client.ts`）惰性转口，这层转口已在 `42c414f7` 删除。v7 不再从公共出口导出它，「普通账号 / 辅助验证」两种短信方式由会话引擎自己挑选，`douyin/login.ts` 只处理它挑不出短信方式的情况。以下是当时的理由：直接 `import { isSmsCodeVerifyWay } from '@ikenxuan/amagi'` 会让整个测试文件在 **Vite 解析阶段**就 `packageEntryFailure`（amagi 的 exports map 里 `development` 条件指向未发布的 `src/index.ts`），`vi.mock` 根本来不及生效——实测「Tests no tests」。

**顺带删掉四个死依赖**：`puppeteer` 与 `fingerprint-injector` 随本次移植失效；`sequelize` 源码里从未出现过；`simple-git` 在 `f54ed6d8` 删 art-template 时连代码一起删了、`package.json` 漏跟。

## 刻意不跟上游的地方

下一轮同步**不要**把这些当成「落后」再改回去。分叉不止 §1 一处，§2 到 §14 各记一类（§7 是清账后确认不跟的上游提交）。

### 1. UA 守卫（四平台共用）

上游 `amagiClient.ts` 是直接透传：`headers: { 'User-Agent': amagi['User-Agent'] }`。

本仓保留 `buildSharedUserAgentHeader()`：**只在配置 UA 比所有平台 amagi 内置的都新时才覆盖**，否则交回 amagi 自己决定。

理由：amagi 的 `Sec-Ch-Ua` 是从 UA 派生的，UA 落后会让整组客户端提示自相矛盾，而 B站 gaia 风控（`-352`）看的正是这个。这不是假设——首次安装时 `config/config/request.yaml` 被写死后升级插件不覆盖，本机那份锁在 Chrome/125，而 amagi 内置 bilibili 是 142。照上游丢掉守卫，本机的 B站 请求 UA 会当场从 142 掉回 125。

阈值取四平台内置里最高的那个（douyin 125 / bilibili 142 / kuaishou 130 / xiaohongshu 141），因为共用客户端不知道这次请求走哪个平台。

### 2. amagi 本体版本

| | 形态 |
|---|---|
| 上游 | git submodule `packages/amagi`，pin `4c970ab2`（`e093d056` 时），`workspace:*` 链进去（**该 submodule 本地未 checkout**，读不到上游在用的源码） |
| 本仓 | 钉 registry 精确版本 `7.0.0-beta.10`（与先前的 main 预览构建 `094238d` 产物逐字节等价），lockfile 带 integrity |

所以能对齐的是**调用形态与错误语义**，不是 amagi 本体版本。

调用形态已经是 v7 的实例制：`utils/amagi/amagi-client.ts` 的 `currentClient()` 按 `[cookies, request]` 签名缓存 `createClient({ cookies, request, debug: true })`，四平台 fetcher 取 `client.<平台>.fetcher` 再过 `wrapAmagiClient` 把失败信封抛成 `AmagiError`，于是调用点只剩成功分支（`Success*Fetcher`）。cookie 与 UA 都是**构造期快照**，配置变了只能换实例 —— 所以签名里必须带 `request`，`sec-ch-ua` 是从构造期 UA 派生的。

**URL 形式的 pin 发版前必须换成 registry 版本**：`package.json` 在 `files` 里、发版流程从不改写依赖，而 lockfile 对它记成 `resolution: {tarball: …}` 且没有 `integrity` 字段，`--frozen-lockfile` 照样 EXIT=0，所以 CI 全绿证明不了内容一致。预览包还会过期，过期后用户的全新安装直接装不上。

### 3. `softFetch` 白名单

本仓 `SOFT_ERROR_CODES.bilibili` 是 `[12061, 12002]`，上游只有 `12061`。归「纯分叉」，不动。

### 4. 移植设施（本仓有、上游没有的文件）

为云崽宿主或发布版 amagi 而加，**不要照上游删**：

- bilibili：`parse/article` `shared/cdn` `shared/dynamic-text` `parse/live-stream` `shared/richtext-message` `types`
- douyin：`push/list-card` `shared/live` `parse/live-room` `push/push-preview` `parse/render`
- xiaohongshu：`parse/link` `parse/live-photo`
- utils：`render/image-payload`（消息段图片字节读写，隐水印删除后留下的那部分）、`primitives/avatar`（触发者头像，替上游那个 async 的 `e.bot.getAvatarUrl`）

`platform/bilibili/amagi-runtime` 曾在这张清单上，**已删除**：它存在的理由是那份手写的枚举兜底副本要能被契约测试单独 import，而副本本身跟上游一样不该有 —— 没有任何编译期约束，上游改名后它会安静地把对应类型的动态从推送里抹掉。现在枚举统一由 `utils/amagi/amagi-client.ts` 的 `loadAmagiEnums()` 取，require 失败就抛（amagi 在 `dependencies` 里，装不上就是坏安装），`bilibili.ts` 里那份重复的 loader 也一并合掉。

`tests/contracts/amagi-enums.test.ts` 相应只剩「全仓读到的每个成员在真包里都真实存在」这一半 —— 那才是真正在守的东西。挡掉 `amagi-client` 的单测要在工厂里补一项 `loadAmagiEnums`，用 `tests/helpers/amagi-enums.ts` 里的真包加载器，别手写副本。

### 5. `AmagiError.message` 不塞 `util.inspect`

上游 `amagiClient.ts` 把 `util.inspect({ code, data, message, error }, { depth: 10, colors: true, showHidden: true })` 的结果整段塞进 `AmagiError.message`。

本仓只放人读的那一句（见 `utils/amagi/amagi-client.ts` 的 `toAmagiError`）。两个理由：

1. `colors: true` 的 ANSI 转义进了错误卡片的 HTML 就是一串乱码；
2. 那个 message 还会流进发给触发者的 `处理失败：...` 纯文本回复和 `softFetch` 的 `SoftFailureResult`，用户会收到一大坨 dump。

信封里的结构化字段改由 `ErrorHandler/diagnostics.ts` 的 `collectApiDiagnostics` 摊成键值对，走模板的故障详情区 —— 两条出卡路径共用，信息量不比上游少。

### 6. amagi 层的出卡口：只剩无事件的推送路径

上游 `Base.ts` 里没有 amagi 的 Proxy、没有出卡逻辑，失败一律 `throw` 交给 `wrapWithErrorHandler`。本仓曾在 fetcher Proxy 里自己渲卡 + `event.reply`，于是同一个失败被上报两次（那张只有接口信封，ErrorHandler 那张才带日志与堆栈）。

现在已经收回上游形状：**有事件一律原样抛**。保留的部分只有事件为空那一支 —— 定时推送没有事件对象，ErrorHandler 走 `getBotId(ctx.event)` 一张卡也发不出去，`sendMasterMessage` 是它唯一的告警出口，这是云崽宿主特有的、上游不需要。

下一轮同步不要把这一支也删掉。

也不要顺势把 `Base` 改成上游的 `class Base extends AmagiBase`：本仓的客户端实例由 `utils/amagi/amagi-client.ts` 按配置签名统一缓存复用，继承一个「每个 Base 子类各持一份实例」的基类等于把那层缓存拆掉。反过来，保留下来的推送出卡口需要 `self.e` 与 `self.pushContext` 两样**每实例**的东西（发给谁、印不印群号），它们进不了模块级单例 —— 所以那层包装只能待在构造函数里。

### 7. 清账确认不跟的上游提交（2026-10-14）

这几条都已拍板不做。每条都记了**为什么**不做 —— 只有结论没有理由的记录，下一轮还是会被重新调研一遍。

- **TS 7 迁移**（`57af9206` `2362a4ba`）：本仓天花板是 TS 6.0.3。`typescript-eslint` 加载即抛 `does not support TS 7.0`，`pnpm lint` 整个崩掉；连它 canary 的 peer 区间都还是 `<6.1.0`，所以升 TS 7 的前置条件是换掉或绕开 typescript-eslint，不是改本仓代码。
- **发布渠道整簇**（26 条，2026-10-05 → 10-08）：dist-tag 那套不做，其余按本仓的分支形态分批做了。显示层（`src/module/tooling/release-channel.ts`）与简化版 `other/updateHelp` 面板 2026-10-15 移植；`712d34a5` 起 preview 出 `-rc.N`、dev 出 `-beta.N` 预发布号；`899a27bf` 改成按渠道订阅更新提醒（`UpdateNotifyChannels`，本渠道始终查、列表里的额外查）；`2fa96e9d` 判不出安装分支时归为第四个渠道 `Local`，它没有自己的渠道，只查订阅列表。上游 `7d639f14` 还顺带删掉了 release-please，本仓的 `CHANGELOG.md` 正由它生成，所以这一条不跟。页脚渠道只按安装来源（分支）判断（`d0fd81e0`），`dirty` / `ahead` 作为本地状态另行展示，不再把渠道降为 `Dev`。
- **`packages/web` 全部**：本仓用锅巴（`src/module/guoba/schemas/`，按配置文件分），没有 Web 面板这个对应物。唯一要跟的是配置语义，已逐条查过。
- **免 CK 小红书解析**（`fc730d96` / `f764ca7a` 的 Cookie 硬闸）：amagi 的实测记录写明游客 CK 下 `xsec_token` 与「笔记 + 发放它的会话」双重绑定、跨会话必 461，而本仓的 token 来自用户转发的分享链 —— 那是**别人会话**发出来的，免 CK 路径对本仓的主要使用场景可能压根不通。上游自己也是把硬闸注释掉而不是删掉，说明对稳定性没把握。
- **`f4b53125` 的 `.data.user` → `.user`**：上游修的是他们自己两端不一致（组装端丢了信封、读取端还在剥）。`Detail_Data` 是插件自己组装的推送项、不是 amagi 的裸响应，形状取决于各自的组装代码；本仓组装（`douyin/push/fetch.ts` 的 `user_info`）与读取（`douyin/push/deliver.ts`）两端都带信封，照抄会把本仓改坏。
- **`0659c2be` 的子评论 `pictures` 结构化**：本仓刻意保持 `string[]`，在边界把结构化对象扁平成 URL，两种形状都吃得下；父级评论本来就是结构化的、契约与上游新版逐字相同。子评论的 `pictures` 在模板里压根没渲染，照抄只会让契约多携带四个用不到的字段。
- **`ff54ba57` 的 `touchAwemeCache`**：本仓 `KEEP_PER_TARGET` 保证每个订阅目标最新 100 条永远受保护，与清理跑在续期之前还是之后无关，免疫上游那个顺序陷阱，还多覆盖 B站直播场次。两套都上只会把陷阱引进来。
- **axios 换回官方包**：`axios` 是别名 `npm:@karinjs/axios`，官方发布的版本号在本仓没有意义。别名是宿主 TRSS-Yunzai 生态的统一选择（`sqlite3` 同款），换回官方等于单方面脱队、可能和宿主及其他插件的 axios 行为分叉，而在装的这版没有已知影响本仓的缺陷（用户 2026-09-18 裁决）。

### 8. 错误卡片 reason 的标签按 `platform.message` 判，不按 `raw`（本仓修复，偏离上游）

上游 `packages/core/ktr/template/other/handlerError/components/handlerError.tsx:742`（按 `f7656b43` 取，该文件最后一次改动是 `f764ca7a`）写的是 `{data.amagi.raw ? '错误说明' : '平台原文'}`。`raw` 只收字符串响应体，于是「没有 raw」里混着两种情况：平台回了带文案的 JSON（reason 确是平台原文），和压根没拿到响应 —— 网络失败、超时、参数校验，那时 reason 是 amagi 自己写的句子，照上游会被印成「平台原文」。

本仓改按 `ErrorHandler/diagnostics.ts` 的 `collectAmagiDetail` 输出的 `fromPlatform`（`platform.message` 是非空字符串）判：amagi 的 `fromVerdict` 把 `extractPlatformMessage` 取到的同一句同时填进 `message` 与 `platform.message`，其余造错路径都不写 `platform.message`，所以它在场时 reason 必然是平台原文（用户 2026-10-26 拍板）。下一轮同步不要改回按 `raw` 判。

### 9. 请求头按实例拷贝，B站 / 快手资源下载发空 Cookie（本仓修复，偏离上游，`597c1079`）

上游 `packages/core/src/module/utils/Base.ts:108`（按 `0fc91a22` 取）是 `this.headers = baseHeaders`，所有实例共用一个模块级对象。B站构造器往里写 Referer 和 Cookie，等于全局改写：之后抖音、快手不显式传头的下载和探体积请求，都会把 B站 ck 发给第三方 CDN。本仓修复前还有几条 B站路径（两处 `downloadVideo`、Live Photo）是靠这份串用才拿到 Referer / Cookie 的，所以不能只把 `Base` 改成拷贝。

本仓的做法：

- `Network/user-agent.ts` 的 `baseHeaders` 冻结，`Base` 按实例拷贝 `{ ...baseHeaders }`。冻结是为了让下一个误写者在写入点直接抛 TypeError，而不是又一次静默串号。
- B站、快手的**资源下载**一律显式发 `Cookie: ''`。判据看请求打到哪：媒体和图片 CDN（视频流、HEAD 探体积、封面、文章图、Live Photo、直播拉流）不带，打 API 的（playurl、直播取流接口、amagi，弹幕自 `1136a045` 起也走 amagi）照旧带 ck。CDN 地址自带签名，带 ck 只会多一个风控信号。写空串而不是不写，是为了顶掉下游合并进来的默认头。B站这份头只在 `bilibili/shared/cdn.ts` 的 `bilibiliCdnHeaders` 一处造。
- 快手视频下载带快手自己的 Referer / Origin，与探体积共用 `kuaishouMediaHeaders`。上游这里不传头；本仓修复前它靠串用拿到的是 B站的 Referer。

下一轮同步不要改回共享别名，也不要照上游 `push.ts` 的 `bilibiliBaseHeaders` 给 B站下载补回 `Config.amagi.cookies.bilibili`。抖音、小红书显式带的 ck 不在这次范围内（用户 2026-10-26 拍板）。

### 10. 风控过码：按平台单飞与冷却，副请求不过码（偏离上游，`ccb7911c` `d980b8a2`）

上游 `dce1f124` `ba32b48a` 全局一个 60 秒 `cooldownUntil`，待验证请求按 `平台:会话:URL` 去重并入，最多 8 条同时验证（`MAX_PENDING`），超出不做验证。本仓按平台单飞（`pendingPlatforms`），冷却也按平台记（`cooldownUntilByPlatform`，60 秒）：一个平台撞上验证，不会让另一个平台的解析也进冷却。被中止的旧流程退出时不碰单飞表，免得删掉新流程的占位。私聊主人的文案用中文平台名。

本来就会吞掉失败的副请求（@ 昵称、作者资料、表情表与表情同步、楼中楼与评论回复、烧弹幕、音乐前置、直播预览队列）用 `runWithRiskChallengeHandler(undefined, …)` 包起来，撞上验证直接走原来的降级，不占该平台唯一的验证位（`d980b8a2`）；上游所有请求都进过码。抖音短链签发同样不过码（`ccb7911c`），失败回退原链接。

### 11. `bilibiliRefreshToken` 只进 `cookies.yaml`，登录后不调 `reloadAmagiConfig`（偏离上游，`c04693fe` `003267e3`）

上游把它声明在 `types/config/cookies.ts` 里。本仓只在 `cookies.yaml` 存这个键，读取只走 `Config.ts` 的只读 getter，不进 `CookiesConfig` 类型：本仓拿 `CookiesConfig` 的键当平台名集合用（`apps/cookie.ts` 与 `server/index.ts` 各一处），多一个键会被当成一个平台。锅巴面板与 `#kkk设置` 都不展示它。上游登录成功后调 `reloadAmagiConfig`（`login.ts` 两处），本仓不调：`currentClient` 按 cookie 签名判变化，自动重建 client。

### 12. 二维码头像多认 `data:` URI（偏离上游）

上游 ikenxuan/karin-plugin-kkk `eae64cad` 的 `ktr/utils/QRCodeAvatar.ts` 里，`loadQRCodeAvatar` 只认 http(s) 头像。本仓在 http 分支之前多认 `data:image/(png|jpeg|webp);base64,`，用 `atob` 在本地解码，不进请求缓存。2MB 上限与魔数校验照用，并且先按 base64 长度拒绝、再解码，免得超大正文在解码时占满内存。这样做是为了让二维码 mock 的带头像分支真的能画出 logo；生产调用点目前只给 https。同步上游时这一支要手工保留。

### 13. B站短链先取首跳 Location（本仓修复，`80a70bf2`）

`bilibili/getid.ts` 对 `b23.tv`、`bili2233.cn` 短链先用 `Networks.getLocation()` 取首跳，只采用主机为 `bilibili.com` 或其子域的 Location，避免继续跟到视频终页。取不到符合条件的首跳时仍走 `getLongLink()`；长链接仍等于入参时，再走原有 `fetch` 兜底。这项修复不处理业务接口 `/x/web-interface/view` 的 `-412`；海外实测未完成。

### 14. 抖音主页成功信封的形状守卫（本仓修复，`6504b91f`）

`douyin/push/resolve-user.ts` 的 `isDouyinProfileResponse` 检查成功信封里的 `data.user`。缺失或不是对象时，当轮推送与推送列表跳过该订阅；列表全部无效则抛「获取用户信息失败」，不出空列表图。`fetch.ts` 的 `getAuthorUserInfo` 在同样情况下回退订阅者主页。守卫只验证对象形状，不逐字段校验昵称、头像等；不要把这些分支理解为所有请求异常都会被吞掉。

## 已决：三处 B站 调用刻意匿名取（本仓与上游的一处语义分叉）

v7 下 cookie 由 `createClient({ cookies, request })` 实例自带，调用点不传就走实例 cookie，这一点本仓与上游一致。
三处调用用 `buildAmagiRequestConfig('')` 写出 `Cookie: ''`，显式匿名：

- `bilibili/push/deliver.ts` 的 `fetchVideoInfo`（推送路径）：推送量大，带登录态更容易把 ck 推上风控。**这是与上游唯一的分叉**：上游同一处（`packages/core/src/platform/bilibili/push.ts` 的 `fetchVideoInfo({ bvid })`）不传请求配置，发的是实例上的 B站 cookie。
- `bilibili/parse/bilibili.ts` 与 `bilibili/parse/dynamic-parse.ts` 的 `fetchComments`：评论接口本来不需要身份。上游自 `f5784133`（2026-07-30）起也把评论请求统一匿名（`bilibili.ts` 的 `bilibiliAnonymousRequestConfig`，理由原文「避免账号 Cookie 改变评论热度池结果」），这两处与上游一致。

三处调用点都有注释写明是有意为之（这里刻意不写行号，按方法名找）。

**为什么 `''` 真能匿名**：amagi 的 `resolveBoundRequest` 取 `headers.get("cookie") ?? boundCookie`，空串不是 nullish，所以会覆盖实例 cookie；不带参的 `buildAmagiRequestConfig()` 不写 `Cookie` 头，走实例 cookie。升 amagi 时要重核这条 `??`，它一旦改成 `||`，三处会静默变回带 ck。

`''` 从最初的云崽移植（`0471487d`）就在，不是 `3be55569` 改出来的。`tests/unit/bilibili-cookie-passing.test.ts`（`91f830e9` 起）把每个 B站 取数调用点实际传出的 Cookie 头钉死，改任何一处都会变红。带不带 ck 对结果（包括画质档位）有没有影响仍没有对照测试，要改成带 ck 得先补对照。

## `-352` voucher：已做与未决

**已做**（`2669ab0d`）：提取口合并成 `platform/bilibili/risk-voucher.ts` 一处，候选路径扩到 8 条。

合并前 `Base.ts` 的闸门只认 2 条、`bilibili/risk-control.ts` 的策略认 4 条，口径不一致：voucher 落在闸门不认的路径上时，用户先收一张「接口失败」卡、再被要求扫码。

**已做**（`145d6bf8`）：取不到 voucher 时把信封的**键名**落进日志，见 `utils/amagi/amagi-client.ts` 的 `logRiskControlShape`。只记键名不记值（里面可能有 cookie 指纹）。放在 amagi 客户端而不是 `bilibili/risk-control.ts`：后者的 `match` 要求 voucher 非空，没有 voucher 的 -352 根本进不到它的 handle，日志写在里面等于永不执行。

**未决**：真实 -352 响应体究竟把 voucher 放在哪，**仍未确证**。-352 不能按需复现，所以 8 条路径是刻意撒网而不是对某一条的判断；实测拿到的 -352 信封只有 `{code, message, ttl}`，连 `data` 都不存在。下一次真撞上时，靠上面那条日志读键名收口。

另需注意：推送路径的 `-352` **永远**到不了 `bilibili/risk-control.ts` 的策略——定时任务没有事件对象，而 `Base.ts` 和那个策略两道闸门都要求 `Boolean(event)`。那条路上二维码没有收件人，不是缺陷而是路径性质。修 voucher 只对解析路径有效。
