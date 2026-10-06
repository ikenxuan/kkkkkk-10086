/** 「请求配置」分组：请求超时、User-Agent 与代理。 */
import { divider, group, input, num, option, radio, sw } from '@/module/guoba/helpers'

import type { GuobaSchema } from '@/types/guoba'

/** 生效前提拼在 `bottomHelpMessage` 末尾：锅巴的 `getDisable` 没有字符串分支，schema 里的函数也过不了 JSON，联动置灰做不到 */
const PROXY_GATE = '，需「使用代理」打开才生效'

export const request: GuobaSchema[] = [
  group('请求配置'),
  divider('请求配置'),
  num('request.timeout', '请求超时时间', 5000, 9999999, 'ms', '请求超时时间，单位：毫秒'),
  input('request.User-Agent', '请求 User-Agent', '专门用于核心库 amagi 请求的 User-Agent（Networks 模块不使用该 User-Agent）'),
  divider('代理配置'),
  sw('request.proxy.switch', '使用代理', '使用代理，开启后会使用代理服务器进行请求'),
  input('request.proxy.host', '代理主机', `代理服务器主机地址${PROXY_GATE}`),
  num('request.proxy.port', '代理端口', 0, 65535, '', `代理服务器端口${PROXY_GATE}`),
  radio('request.proxy.protocol', '代理协议', [
    option('HTTP', 'http'),
    option('HTTPS', 'https')
  ], `代理服务器协议类型(http/https)${PROXY_GATE}`),
  input('request.proxy.auth.username', '代理用户名', `没有用户名可以为空${PROXY_GATE}`),
  input('request.proxy.auth.password', '代理密码', `没有密码可以为空${PROXY_GATE}`, 'InputPassword')
]
