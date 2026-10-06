/** 「快手配置」分组：快手解析开关、解析提示与评论数量。 */
import { divider, group, num, sw } from '@/module/guoba/helpers'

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
  num('kuaishou.numcomment', '快手评论数量', 0, 30, '条', `快手评论数量（新项目配置名，兼容 kuaishounumcomments）${PARSE_GATE}，且「快手评论解析」要打开`)
]
