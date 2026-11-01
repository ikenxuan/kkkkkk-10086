/** 「快手配置」分组：快手解析开关、解析提示、评论数量、CDN 测速与扫码登录权限。 */
import { divider, group, num, radio, sw } from '@/module/guoba/helpers'
import { permissionOptions } from '@/module/guoba/shared'

import type { GuobaSchema } from '@/types/guoba'

/** 生效前提拼在 `bottomHelpMessage` 末尾：锅巴的 `getDisable` 没有字符串分支，schema 里的函数也过不了 JSON，联动置灰做不到 */
const PARSE_GATE = '，需「快手解析开关」打开才生效'

export const kuaishou: GuobaSchema[] = [
  group('快手配置'),
  divider('快手解析'),
  sw('kuaishou.kuaishoutool', '快手解析开关（旧版键）', '受总开关影响'),
  sw('kuaishou.switch', '快手解析开关', '受总开关影响'),
  sw('kuaishou.comment', '快手评论解析', `快手评论解析（新项目配置名）${PARSE_GATE}`),
  sw('kuaishou.kuaishoutip', '快手解析提示', '快手解析提示，发送提示信息：“检测到快手链接，开始解析”'),
  num('kuaishou.kuaishounumcomments', '快手评论数量（旧版键）', 0, 30, '条', '快手评论数量，范围1~30条。已被「评论解析数量」取代，保留以兼容旧配置'),
  num('kuaishou.numcomment', '快手评论数量', 0, 30, '条', `快手评论数量（新项目配置名，兼容 kuaishounumcomments）${PARSE_GATE}，且「快手评论解析」要打开`),
  sw('kuaishou.kuaishouCdnProbe', 'CDN 测速自动选路', '下载前实测各候选地址再挑快的那个。测的是「首字节 + 一小段实际传输」而不是 ping：被限速的节点握手往往很快，只有真拉一段数据才分得出 0.1MB/s 和 10MB/s。每个地址最多 5 秒、只下 64KB，多个地址并发测，所以总耗时约等于最慢那个；结果按主机名缓存 10 分钟。快手这边默认关：一个作品虽有 3~4 个主机，但 djvod / kwaicdn 那些主机名逐作品变化，按主机名缓存基本不命中，等于每次解析都白测一轮；而实测主地址与备用地址就是同一个文件换主机、吞吐只差约 15%，挑出来也省不了多少。抖音那边一条视频源恒给 3 个固定主机、速度能差一个数量级，所以那边默认开。开着不影响能不能下成，只是碰到没测过的主机时多等最多 5 秒'),
  radio('kuaishou.loginPerm', '扫码登录权限', permissionOptions, '谁可以触发扫码登录')
]
