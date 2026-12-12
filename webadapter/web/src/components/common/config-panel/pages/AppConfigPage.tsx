import { Button, Popover, Surface } from '@heroui/react'
import { SlidersHorizontal } from 'lucide-react'

import { getValue } from '../utils'
import type { ConfigPageProps } from './pageTypes'

const AppConfigPage = ({ config, renderers }: ConfigPageProps) => {
  const { renderCheckboxGroup, renderPageHeader, renderSelectField, renderSlider, renderSubSection, renderSwitch, renderTextField } = renderers
  const appLivePhotoMode = getValue<string>(config, ['app', 'livePhotoMode'], 'video_and_livephoto')
  const forwardAuthorMode = getValue<string>(config, ['local', 'app', 'forwardAuthorMode'], 'manager')
  const updateCheckEnabled = getValue<boolean>(config, ['local', 'app', 'updateCheck'], true)
  const downloadSlowRestart = getValue<boolean>(config, ['local', 'upload', 'downloadSlowRestart'], true)
  const downloadExternalTool = getValue<string>(config, ['local', 'upload', 'downloadExternalTool'], 'off')

  return (
    <>
      {renderPageHeader('通用', '插件运行、渲染、缓存和上传下载相关配置。')}
      {renderSubSection(
        '全局开关与更新',
        <>
          {renderSwitch(['local', 'app', 'videoTool'], '总开关', '视频解析工具总开关，关闭后可使用 解析/kkk解析/弹幕解析 + 视频分享链接代替。')}
          {renderTextField(['local', 'app', 'parseConcurrency'], '解析并发数', '控制同时解析任务数（路），建议保持默认 2 路。', {
            type: 'number',
            fallback: 2,
            min: 1,
            max: 16
          })}
          {renderSwitch(
            ['local', 'app', 'updateCheck'],
            '自动检查更新',
            '每 6 小时检查一次插件更新，发现新版本时私聊主人推送更新日志。同一个版本只提醒一次。'
          )}
          {renderCheckboxGroup(
            ['app', 'UpdateNotifyChannels'],
            '额外提醒的渠道',
            '当前安装的分支总会检查，这里选的是另外还要提醒的渠道。留空只提醒当前分支；需「自动检查更新」开启。',
            [
              { label: '正式版（master）', value: 'stable' },
              { label: '预览版（preview）', value: 'rc' },
              { label: '测试版（dev 源码，需自行构建）', value: 'beta' }
            ],
            !updateCheckEnabled
          )}
        </>
      )}
      {renderSubSection(
        '缓存策略',
        <>
          {renderSwitch(
            ['app', 'removeCache'],
            '删除视频缓存',
            '自动删除下载到本地的视频缓存。保存目录云崽下的 temp/kkkkkk-10086/kkkdownload，若要关闭请随时留意硬盘容量。'
          )}
          {renderTextField(
            ['local', 'app', 'cache', 'orphanHours'],
            '缓存孤儿时限',
            '单位：小时。异常退出后受管遗留的保留时长，不解除活租约保护。',
            { type: 'number', fallback: 24, min: 1, max: 720 }
          )}
          {renderTextField(
            ['local', 'app', 'cache', 'legacyHours'],
            '缓存历史时限',
            '单位：小时。保留的兼容字段；未知目录和手工历史样本不清理。',
            { type: 'number', fallback: 168, min: 1, max: 2160 }
          )}
          {renderTextField(
            ['local', 'app', 'cache', 'mediaMinutes'],
            '媒体保留时长',
            '单位：分钟。最后一个消费者结束后的正常保留时长；容量限制仍适用。',
            { type: 'number', fallback: 60, min: 1, max: 1440 }
          )}
          {renderTextField(
            ['local', 'app', 'cache', 'maxFiles'],
            '缓存文件上限',
            '单位：个。普通受管缓存的文件数上限；活对象和年轻对象仍受保护。',
            { type: 'number', fallback: 500, min: 10, max: 100000 }
          )}
          {renderTextField(
            ['local', 'app', 'cache', 'maxSizeMB'],
            '缓存容量上限',
            '单位：MB。普通受管缓存的容量上限，按 1024² 字节换算 MB。',
            { type: 'number', fallback: 1024, min: 16, max: 10240 }
          )}
          {renderTextField(
            ['local', 'app', 'cache', 'sweepMinutes'],
            '缓存清扫间隔',
            '单位：分钟。维护清扫间隔；调度尚未接入，当前不会启动任务。',
            { type: 'number', fallback: 30, min: 1, max: 1440 }
          )}
          {renderTextField(
            ['local', 'app', 'cache', 'debugHours'],
            '调试保留时长',
            '单位：小时。调试快照的正常保留时长；容量限制仍适用。',
            { type: 'number', fallback: 24, min: 1, max: 168 }
          )}
          {renderTextField(
            ['local', 'app', 'cache', 'debugMaxFiles'],
            '调试文件上限',
            '单位：个。调试快照的文件数上限，与普通缓存分别计算。',
            { type: 'number', fallback: 50, min: 1, max: 1000 }
          )}
          {renderTextField(
            ['local', 'app', 'cache', 'debugMaxSizeMB'],
            '调试容量上限',
            '单位：MB。调试快照的容量上限，与普通缓存分别计算。',
            { type: 'number', fallback: 128, min: 1, max: 1024 }
          )}
        </>
      )}
      {renderSubSection(
        '交互设置',
        <>
          {renderSwitch(['app', 'EmojiReply'], '表情回应', '在解析任务开始时添加表情回应，若适配器不支持需要关闭。')}
          {renderSwitch(['app', 'parseTip'], '解析提示', '发送提示信息："检测到xxx链接，开始解析"。')}
          {renderSwitch(['local', 'app', 'sendforwardmsg'], '发送合并转发消息', '发送合并转发消息，可能多用于抖音解析。')}
          {renderSwitch(['app', 'fakeForward'], '伪造合并转发消息', '开启后合并转发将使用触发者身份展示；关闭后使用机器人身份展示。')}
          {renderSelectField(
            ['local', 'app', 'forwardAuthorMode'],
            '转发节点署名',
            '账号和昵称仅自定义时生效。',
            [
              { label: '触发命令者', value: 'trigger' },
              { label: '自定义', value: 'custom' },
              { label: 'Q群管家（默认）', value: 'manager' }
            ]
          )}
          {renderTextField(['local', 'app', 'forwardAuthorAccount'], '账号', '转发节点署名设为「自定义」时生效。', {
            disabled: forwardAuthorMode !== 'custom'
          })}
          {renderTextField(['local', 'app', 'forwardAuthorNickname'], '昵称', '转发节点署名设为「自定义」时生效。', {
            disabled: forwardAuthorMode !== 'custom'
          })}
          {renderCheckboxGroup(
            ['app', 'errorLogSendTo'],
            '错误日志',
            '遇到错误时谁会收到错误日志。注：推送任务只可发送给主人。「第一个主人」与「所有主人」互斥。',
            [
              { label: '第一个主人', value: 'master' },
              { label: '所有主人', value: 'allMasters' },
              { label: '触发者的群聊', value: 'trigger' }
            ],
            false,
            [['master', 'allMasters']] // 「第一个主人」与「所有主人」互斥
          )}
        </>
      )}
      {renderSubSection(
        '渲染设置',
        <>
          {renderTextField(
            ['app', 'renderScale'],
            '渲染精度',
            '可选值50~200，建议100。设置高精度会提高图片的精细度，过高可能会影响渲染与发送速度。',
            { type: 'number', fallback: 100, min: 50, max: 200 }
          )}
          <div className="flex items-start gap-3">
            <div className="min-w-0 flex-1">
              {renderSelectField(
                ['app', 'Theme'],
                '渲染图片的主题色',
                '渲染评论图和推送图的主题色。',
                [
                  { label: '自动', value: '0', description: '06:00-18:00为浅色，18:00-06:00为深色' },
                  { label: '浅色', value: '1' },
                  { label: '深色', value: '2' },
                  {
                    label: '智能场景（实验性）',
                    value: '3',
                    description: '自动模式的超集；部分模板会根据封面色调 智能调整主题色，可能会出现不适配的情况。'
                  }
                ],
                (value) => Number(value)
              )}
            </div>
            <Popover>
              <Popover.Trigger aria-label="封面氛围背景参数" className="mt-7 shrink-0">
                <Button isIconOnly aria-label="封面氛围背景参数" variant="secondary">
                  <SlidersHorizontal className="size-4" aria-hidden="true" />
                </Button>
              </Popover.Trigger>
              <Popover.Content className="w-90 max-w-[calc(100vw-2rem)]" placement="bottom">
                <Popover.Dialog>
                  <Popover.Arrow />
                  <Popover.Heading>封面氛围背景</Popover.Heading>
                  <p className="mt-1 mb-5 text-sm text-muted">
                    仅对使用封面氛围背景的模板生效（抖音视频/图文作品、B站视频信息、B站直播推荐动态）。
                  </p>
                  <div className="flex flex-col gap-5">
                    {renderSlider(
                      ['app', 'ambientCover', 'coverOpacity'],
                      '封面氛围强度',
                      '封面图对背景氛围的贡献度，即模糊封面层的不透明度，越大封面色越浓。',
                      { fallback: 0.7 }
                    )}
                    {renderSlider(
                      ['app', 'ambientCover', 'overlayEdgeOpacity'],
                      '氛围压色（顶部/底部）',
                      '背景两端主题色压色罩的不透明度，越大两端越接近纯色主题背景。',
                      { fallback: 0.9 }
                    )}
                    {renderSlider(
                      ['app', 'ambientCover', 'overlayMiddleOpacity'],
                      '氛围压色（中间带）',
                      '背景中间带主题色压色罩的不透明度，越小封面色越透。',
                      { fallback: 0.2 }
                    )}
                  </div>
                </Popover.Dialog>
              </Popover.Content>
            </Popover>
          </div>
          {renderTextField(['app', 'RenderWaitTime'], '渲染图片的等待时间', '单位：秒，Linux系统下不能为0；其他系统传递 0 可禁用。', {
            type: 'number',
            fallback: 60,
            min: 0
          })}
          {renderSwitch(['app', 'multiPageRender'], '分页渲染', '将模板渲染成多页的图片，以降低渲染器压力，默认开启，非必要不修改！')}
          {renderTextField(['app', 'multiPageHeight'], '分页渲染时，每页的高度', '经测试最佳每页高度为12000px，默认12000px。', {
            type: 'number',
            disabled: !getValue<boolean>(config, ['app', 'multiPageRender'], true),
            fallback: 12000,
            min: 1000,
            max: 20000
          })}
        </>
      )}
      {renderSubSection(
        '上传与下载设置',
        <>
          <Surface className="flex flex-col gap-5 p-4 mb-4 rounded-3xl" variant="secondary">
            {renderSelectField(
              ['app', 'videoSendMode'],
              '本地视频发送方式',
              '选择本地视频交付给协议端的方式（会同步兼容 sendbase64）。',
              [
                {
                  label: 'File 协议（本地文件）',
                  value: 'file',
                  description: '使用 file 协议发送本地视频，需云崽与协议端在同一网络环境下'
                },
                {
                  label: 'Base64（编码传输）',
                  value: 'base64',
                  description: '将本地视频转换为 base64 发送，适合云崽和协议端不在同一网络环境'
                },
                {
                  label: 'URL',
                  value: 'url',
                  description: '以 URL 方式发送本地视频'
                }
              ],
              (value) => value,
              getValue<boolean>(config, ['app', 'usegroupfile'], false)
            )}
            {renderSwitch(
              ['local', 'upload', 'sendbase64'],
              '以 Base64 方式发送本地视频（兼容开关）',
              '开启后等价于本地视频发送方式使用 Base64，适合云崽与协议端不在同一网络环境；与群文件上传互斥。',
              getValue<boolean>(config, ['app', 'usegroupfile'], false)
            )}
            {renderSwitch(
              ['app', 'usegroupfile'],
              '群文件上传',
              '使用群文件上传，开启后会将视频文件上传到群文件中，需配置「群文件上传阈值」。与「本地视频发送方式 = Base64」互斥。',
              getValue<string>(config, ['app', 'videoSendMode'], 'file') === 'base64'
            )}
            {renderTextField(
              ['app', 'groupfilevalue'],
              '群文件上传阈值',
              '当文件大小超过该值时将使用群文件上传，单位：MB，「使用群文件上传」开启后才会生效。',
              {
                type: 'number',
                fallback: 100,
                min: 1,
                disabled:
                  !getValue<boolean>(config, ['app', 'usegroupfile'], false) ||
                  getValue<string>(config, ['app', 'videoSendMode'], 'file') === 'base64'
              }
            )}
          </Surface>

          <Surface className="flex flex-col gap-5 p-4 mb-4 rounded-3xl" variant="secondary">
            {renderSelectField(['app', 'imageSendMode'], '网络图片发送方式', '图片资源发送给协议端的方式。', [
              {
                label: 'URL 链接（直接传递）',
                value: 'url',
                description: '直接传递 HTTP 链接给上游下载，可能因上游网络问题导致下载超时'
              },
              {
                label: 'File 协议（本地文件）',
                value: 'file',
                description: '下载到本地后使用 file 协议发送，需 Karin 与协议端在同一网络环境下'
              },
              {
                label: 'Base64（编码传输）',
                value: 'base64',
                description: '下载后转换为 base64 发送，传输数据量增大约 30%，不在同一网络环境可能导致额外带宽成本'
              }
            ])}
          </Surface>

          <Surface className="flex flex-col gap-5 p-4 mb-4 rounded-3xl" variant="secondary">
            {renderSwitch(['app', 'usefilelimit'], '视频上传拦截', '开启后会根据视频文件大小判断是否需要上传，需配置「视频拦截阈值」。')}
            {renderTextField(
              ['app', 'filelimit'],
              '视频拦截阈值',
              '视频文件大于该数值则直接结束任务，不会上传，单位: MB，「视频上传拦截」开启后才会生效。',
              { type: 'number', fallback: 20, min: 1, disabled: !getValue<boolean>(config, ['app', 'usefilelimit'], false) }
            )}
            {renderSwitch(
              ['app', 'compress'],
              '压缩视频',
              '开启后会将视频文件压缩后再上传，适合上传大文件，任务过程中会吃满CPU，对低配服务器不友好。需配置「压缩触发阈值」与「压缩后的值」。'
            )}
            {renderTextField(
              ['app', 'compresstrigger'],
              '压缩触发阈值',
              '触发视频压缩的阈值，单位：MB。当文件大小超过该值时，才会压缩视频，「压缩视频」开启后才会生效。',
              { type: 'number', fallback: 80, min: 1, disabled: !getValue<boolean>(config, ['app', 'compress'], false) }
            )}
            {renderTextField(
              ['app', 'compressvalue'],
              '压缩后的值',
              '单位：MB，若视频文件大小大于「压缩触发阈值」的值，则会进行压缩至该值（±5%），「压缩视频」开启后才会生效。',
              { type: 'number', fallback: 30, min: 1, disabled: !getValue<boolean>(config, ['app', 'compress'], false) }
            )}
          </Surface>

          <Surface className="flex flex-col gap-5 p-4 rounded-3xl" variant="secondary">
            {renderSwitch(
              ['app', 'downloadThrottle'],
              '下载限速',
              '开启后会限制下载速度，避免触发服务器风控导致连接被重置（ECONNRESET）。如果下载时经常报错"连接被重置"，建议开启。'
            )}
            {renderTextField(
              ['app', 'downloadMaxSpeed'],
              '最大下载速度',
              '限速开关打开后生效。单位：MB/s，建议值：10，根据实际情况调整。',
              {
                type: 'number',
                fallback: 10,
                min: 1,
                max: 100,
                disabled: !getValue<boolean>(config, ['app', 'downloadThrottle'], false)
              }
            )}
            {renderSwitch(
              ['app', 'downloadAutoReduce'],
              '断流自动降速',
              '限速开关打开后生效。当检测到下载中断时，自动降低下载速度，避免再次触发风控。',
              !getValue<boolean>(config, ['app', 'downloadThrottle'], false)
            )}
            {renderTextField(['app', 'downloadMinSpeed'], '最低下载速度', '断流降速开关打开后生效。单位：MB/s，自动降速的下限值。', {
              type: 'number',
              fallback: 1,
              min: 0.5,
              max: 50,
              disabled:
                !getValue<boolean>(config, ['app', 'downloadThrottle'], false) ||
                !getValue<boolean>(config, ['app', 'downloadAutoReduce'], false)
            })}
          </Surface>

          <Surface className="flex flex-col gap-5 p-4 rounded-3xl" variant="secondary">
            {renderSwitch(
              ['local', 'upload', 'downloadMultiThread'],
              '启用多线程下载',
              '仅对支持 Range 的大文件生效，不支持时自动回退单线程。'
            )}
            {renderTextField(
              ['local', 'upload', 'downloadConcurrency'],
              '下载连接预算',
              '同一个平台同时最多开几条下载连接（路），默认 8 路，按平台分桶。',
              { type: 'number', fallback: 8, min: 2, max: 16 }
            )}
            {renderSwitch(
              ['local', 'upload', 'downloadSlowRestart'],
              '低速自动换地址重下',
              '持续低速时自动换源重下，直播流一律不判。'
            )}
            {renderTextField(
              ['local', 'upload', 'downloadSlowFloor'],
              '低速判定下限',
              '连续低于该速度达到下方持续窗口才算被限速，默认 0.9MiB/s（支持 0.9m/s、512kb/s、2MB；填 0 关闭）。',
              { placeholder: '0.9m/s', disabled: !downloadSlowRestart }
            )}
            {renderTextField(
              ['local', 'upload', 'downloadSlowSustain'],
              '低速持续判定窗口',
              '单位：秒。低速连续持续达到该时长才触发重下，默认 20 秒。',
              { type: 'number', fallback: 20, min: 2, max: 600, disabled: !downloadSlowRestart }
            )}
            {renderSlider(
              ['local', 'upload', 'downloadSlowDiskRatio'],
              '写盘背压占比阈值',
              '写盘背压时间占比不低于该值时不判低速，默认 0.6，仅对内置下载生效。',
              { fallback: 0.6, min: 0.05, max: 0.95, step: 0.05 }
            )}
            {renderSelectField(
              ['local', 'upload', 'downloadExternalTool'],
              '外部下载器',
              '用系统上的 curl / wget 替代内置的 axios 流式下载，默认关闭。',
              [
                { label: '关闭', value: 'off' },
                { label: '自动', value: 'auto' },
                { label: 'curl', value: 'curl' },
                { label: 'wget', value: 'wget' }
              ]
            )}
            {renderTextField(
              ['local', 'upload', 'downloadExternalMinSize'],
              '外部下载器体积门槛',
              '单位：MB。只有不小于该体积的文件才交给外部下载器，默认 64MB。',
              { type: 'number', fallback: 64, min: 8, max: 114514, disabled: downloadExternalTool === 'off' }
            )}
          </Surface>
        </>
      )}
      {renderSubSection(
        'Live Photo 兼容设置',
        <>
          {renderSelectField(
            ['app', 'livePhotoMode'],
            'Live Photo 处理和发送方式',
            '解析遇到实况图时的处理和发送方式。注意：生成视频性能开销大，2C2G 服务器单张约需 20 秒。',
            [
              {
                label: '视频 + 实况图',
                value: 'video_and_livephoto',
                description: '生成并发送仿 iPhone Live Photo 播放效果的视频（播放三次）+ 对应系统的实况图'
              },
              {
                label: '仅视频',
                value: 'video_only',
                description: '仅生成并发送仿 iPhone Live Photo 播放效果的视频（播放三次）'
              },
              { label: '仅实况图', value: 'livephoto_only', description: '仅生成并发送对应系统的实况图，性能开销小' }
            ]
          )}
          {renderSelectField(
            ['app', 'livePhotoSystem'],
            'Live Photo 静态图兼容系统',
            '当解析到作品/动态包含 Live Photo 时，合并转发里发送的 Live Photo 静态图按所选系统生成。推荐 OPPO，兼容性最广。',
            [
              { label: 'Google', value: 'google', description: 'Google Motion Photo 格式' },
              {
                label: '小米（HyperOS）',
                value: 'xiaomi',
                description: '兼容小米（任何版本）和 Google，但无法被 OPPO 识别'
              },
              { label: 'OPPO（ColorOS）', value: 'oppo', description: '推荐，兼容 OPPO、小米（较新版本）和 Google' },
              {
                label: '华为/荣耀（HarmonyOS/MagicOS）',
                value: 'huawei_honor',
                description: '理论可行但未实测（作者无对应设备）'
              },
              {
                label: 'vivo（Origin OS）',
                value: 'vivo',
                description: '需要独立的图片和同名视频文件，暂不支持',
                disabled: true
              },
              {
                label: 'iPhone（iOS）',
                value: 'iphone',
                description: '需要独立的图片和同名视频文件，暂不支持',
                disabled: true
              }
            ],
            (value) => value,
            appLivePhotoMode === 'video_only'
          )}
        </>
      )}
      {renderSubSection(
        '我的小玩具',
        <>
          {renderSwitch(['app', 'videoTool'], '默认解析优先级', '关闭后使用自定义优先级，修改后需重启。')}
          {renderTextField(['app', 'priority'], '自定义优先级', '默认解析优先级关闭后生效。', {
            type: 'number',
            disabled: getValue<boolean>(config, ['app', 'videoTool'], true),
            fallback: 800
          })}
          {renderSelectField(['app', 'qrLoginAddrType'], '扫码登录地址', '生成登录二维码时使用的服务器地址。', [
            { label: '局域网', value: 'lan', description: '适用于手机和服务器在同一局域网' },
            { label: '外部地址', value: 'external', description: '适用于远程访问，需手动配置' }
          ])}
          {renderTextField(['app', 'qrLoginExternalAddr'], '外部访问地址', '公网 IP 或域名，如：123.45.67.89 或 example.com。', {
            disabled: getValue<string>(config, ['app', 'qrLoginAddrType'], 'lan') !== 'external'
          })}
        </>
      )}
    </>
  )
}

export default AppConfigPage
