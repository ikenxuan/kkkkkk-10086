import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'
import YAML from 'yaml'

import { getMirrorKeys, getUpdateNotifyChannels, UPDATE_NOTIFY_CHANNELS } from '../../src/module/utils/config/app-config'
import type { AppConfig } from '../../src/types/config'

/**
 * `utils/config/app-config.ts` 里 `UpdateNotifyChannels` 的读取规则。
 *
 * 用户 yaml 是手写的：只写键不写值是 `null`，会在浅合并里盖掉默认的 `[]`；
 * 拼错大小写、重复项也都会原样进来。归一错了的表现是「订了收不到」或「没订却天天提醒」。
 */

/** 故意绕过类型：要验的就是 yaml 里可能出现的任何形状 */
const appWith = (value: unknown): AppConfig => ({ UpdateNotifyChannels: value }) as AppConfig

describe('getUpdateNotifyChannels', () => {
  it.each([
    ['undefined', undefined, []],
    ['null（只写了键）', null, []],
    ['字符串', 'stable', []],
    ['重复与大小写错误', ['beta', 'stable', 'beta', 'RC'], ['stable', 'beta']]
  ])('%s → %j', (_name, value, expected) => {
    expect(getUpdateNotifyChannels(appWith(value))).toEqual(expected)
  })

  it('整个 app 缺失时也是空列表', () => {
    expect(getUpdateNotifyChannels(undefined)).toEqual([])
  })

  it('输出顺序固定为 stable → rc → beta，与传入顺序无关', () => {
    expect(getUpdateNotifyChannels(appWith(['beta', 'rc', 'stable']))).toEqual(['stable', 'rc', 'beta'])
    expect(UPDATE_NOTIFY_CHANNELS).toEqual(['stable', 'rc', 'beta'])
  })
})

// 期望手写，不从被测表取：表里少一对或拼错大小写，这里才会红
describe('getMirrorKeys', () => {
  it.each([
    ['app.videoTool', ['videotool']],
    ['douyin.switch', ['douyintool']],
    ['douyin.numcomment', ['numcomments']],
    ['bilibili.switch', ['bilibilitool']],
    ['bilibili.numcomment', ['bilibilinumcomments']],
    ['kuaishou.switch', ['kuaishoutool']],
    ['kuaishou.numcomment', ['kuaishounumcomments']]
  ])('%s → %j', (field, expected) => {
    expect(getMirrorKeys(field)).toEqual(expected)
  })

  it.each(['xiaohongshu.switch', 'app.videotool', 'douyin.push.switch', 'videoTool', 'constructor', 'app.toString', ''])('未登记的 %j 返回空数组', field => {
    expect(getMirrorKeys(field)).toEqual([])
  })

  it('改返回值不会改到表本身', () => {
    getMirrorKeys('douyin.switch').push('x')
    expect(getMirrorKeys('douyin.switch')).toEqual(['douyintool'])
  })
})

describe('默认 app.yaml', () => {
  it('新装用户默认只订自家渠道（UpdateNotifyChannels 为 []）', () => {
    const raw = readFileSync(fileURLToPath(new URL('../../config/default_config/app.yaml', import.meta.url)), 'utf8')
    const defaults = YAML.parse(raw) as Record<string, unknown>

    expect(defaults.UpdateNotifyChannels).toEqual([])
  })
})
