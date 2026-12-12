/**
 * 锅巴面板入口契约测试。
 *
 * 锅巴在框架启动后单独加载 `guoba.support.js`，这条路径只应该读写配置，
 * 绝对不能顺带初始化数据库、加载 app 或启动 API 服务——否则面板一打开就会
 * 重复执行插件的启动副作用（重复注册定时任务、端口占用、数据库并发写入）。
 * 这里把这条边界冻结下来，同时冻结面板的表单结构与保存逻辑的路由方式。
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import YAML from 'yaml'

import type { Cfg } from '../../src/module/utils/config/Config'

/** 被 Config.modify / ModifyPro 记录下来的调用，用于断言保存逻辑的路由 */
const modifyCalls: Array<[string, string, unknown]> = []
const modifyProCalls: Array<[string, Record<string, unknown>]> = []
const syncCalls: number[] = []
const writeCalls: Array<['modify', string, string, unknown] | ['ModifyPro', string, Record<string, unknown>] | ['sync']> = []
const configWriteState = vi.hoisted(() => ({ modifyProResult: true, modifyResult: true }))
let isolatedCfg: Cfg | undefined

const configDouble = vi.hoisted(() => ({
  app: { videotool: true },
  cookies: { douyin: 'ck' },
  douyin: { switch: true },
  bilibili: { switch: true },
  pushlist: { douyin: [], bilibili: [] },
  kuaishou: { switch: true },
  xiaohongshu: { switch: true },
  upload: { sendbase64: false },
  request: { timeout: 60000 }
}))

/** 这三个模块一旦被 guoba 入口（直接或间接）导入，间谍就会被调用 */
const initAllDatabases = vi.fn()
const loadApps = vi.fn()
const startPluginServer = vi.fn()

vi.mock('../../src/module/db/index', () => ({
  initAllDatabases,
  getStatisticsDB: vi.fn(),
  getBilibiliDB: async () => ({}),
  getDouyinDB: async () => ({})
}))
vi.mock('../../src/module/loader/index', () => ({ loadApps }))
vi.mock('../../src/module/server/index', () => ({ startPluginServer }))

vi.mock('chokidar', () => ({
  default: { watch: () => ({ on: vi.fn(), close: vi.fn() }) }
}))

vi.mock('../../src/module/utils/config/Config', () => {
  const stub = {
    ...configDouble,
    modify: (name: string, key: string, value: unknown) => {
      modifyCalls.push([name, key, value])
      writeCalls.push(['modify', name, key, value])
      // 必须照真实签名返回 boolean：Config.modify 报「写进去了没有」，
      // 保存路径现在会看这个值。桩返回 undefined 的话每次保存都被判成失败。
      return configWriteState.modifyResult
    },
    ModifyPro: (name: string, value: Record<string, unknown>) => {
      modifyProCalls.push([name, value])
      writeCalls.push(['ModifyPro', name, value])
      return configWriteState.modifyProResult
    },
    syncConfigToDatabase: async () => {
      syncCalls.push(1)
      writeCalls.push(['sync'])
    }
  }
  return { get default () { return isolatedCfg ?? stub } }
})

globalThis.logger = {
  debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), mark: vi.fn()
} as unknown as typeof logger

// 必须在替身安装之后导入，否则拿到的是真实的 Config
const { supportGuoba } = await import('../../src/module/guoba/index')

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

/** 收集一层 schema 的 `field`（不下钻子表单） */
const ownFields = (schemas: unknown): string[] => {
  if (!Array.isArray(schemas)) return []
  return schemas
    .filter(isRecord)
    .map(schema => schema.field)
    .filter((field): field is string => typeof field === 'string')
}

/** 收集所有 GSubForm 的子 schema 列表 */
const subFormSchemas = (schemas: unknown): unknown[] => {
  if (!Array.isArray(schemas)) return []
  return schemas
    .filter(isRecord)
    .filter(schema => isRecord(schema.componentProps) && Array.isArray(schema.componentProps.schemas))
    .map(schema => (schema.componentProps as Record<string, unknown>).schemas)
}

describe('guoba entry has no startup side effects', () => {
  it('does not initialise the database, load apps, or start the API server', () => {
    supportGuoba()

    expect(initAllDatabases).not.toHaveBeenCalled()
    expect(loadApps).not.toHaveBeenCalled()
    expect(startPluginServer).not.toHaveBeenCalled()
  })
})

describe('guoba plugin info', () => {
  it('keeps the identifiers guoba uses to key the plugin', () => {
    const { pluginInfo } = supportGuoba()

    // name 是锅巴侧的唯一标识，改了等于换了一个插件，用户已保存的面板状态会丢失
    expect(pluginInfo.name).toBe('kkkkkk-10086')
    expect(pluginInfo.title).toBe('kkkkkk-10086')
    expect(pluginInfo.isV3).toBe(true)
    expect(pluginInfo.isV2).toBe(false)
  })
})

describe('guoba config schemas', () => {
  const configInfo = supportGuoba().configInfo
  const schemas = configInfo?.schemas ?? []
  const schemaByField = (field: string) =>
    configInfo?.schemas?.find(schema => schema.field === field)

  it.each([
    ['orphanHours', '缓存孤儿时限', 1, 720, '小时'],
    ['legacyHours', '缓存历史时限', 1, 2160, '小时'],
    ['mediaMinutes', '媒体保留时长', 1, 1440, '分钟'],
    ['maxFiles', '缓存文件上限', 10, 100000, '个'],
    ['maxSizeMB', '缓存容量上限', 16, 10240, 'MB'],
    ['sweepMinutes', '缓存清扫间隔', 1, 1440, '分钟'],
    ['debugHours', '调试保留时长', 1, 168, '小时'],
    ['debugMaxFiles', '调试文件上限', 1, 1000, '个'],
    ['debugMaxSizeMB', '调试容量上限', 1, 1024, 'MB']
  ] as const)('T04 缓存控件 %s 唯一且边界、单位可序列化', (key, label, min, max, unit) => {
    const matches = schemas.filter(schema => schema.field === `app.cache.${key}`)
    expect(matches).toHaveLength(1)
    const schema = matches[0]
    expect(schema).toMatchObject({
      field: `app.cache.${key}`,
      label,
      component: 'InputNumber',
      required: false,
      componentProps: { min, max, addonAfter: unit }
    })
    expect(schema?.componentProps).not.toHaveProperty('precision')
    expect(schema?.bottomHelpMessage).not.toContain('重启')
    expect(JSON.parse(JSON.stringify(schema))).toEqual(schema)
  })

  it('exposes a schema list', () => {
    expect(Array.isArray(configInfo?.schemas)).toBe(true)
    expect(configInfo?.schemas?.length).toBeGreaterThan(0)
  })

  it('gives every schema a label and a component', () => {
    for (const schema of configInfo?.schemas ?? []) {
      expect(typeof schema.label).toBe('string')
      expect(schema.label.length).toBeGreaterThan(0)
      expect(typeof schema.component).toBe('string')
    }
  })

  /**
   * 面板项与默认 yaml 必须同批增删。
   *
   * 上面那条只比对 field 的第一段和文件名，键本身没人管；而保存逻辑按 field 逐层写下去，
   * 面板上留一个 yaml 里没有的键，用户拨了开关却什么都没发生。反过来漏删 yaml 只是留个死键，
   * 危害小得多，所以这里只钉「面板 -> yaml」这一个方向。
   *
   * 读真实 default_config 而不是上面的 configDouble：要验的就是磁盘上那几份 yaml。
   */
  it('backs every dotted field with a real key in default_config', async () => {
    const { readdirSync, readFileSync } = await import('node:fs')
    const { parse } = await import('yaml')

    const config: Record<string, unknown> = {}
    for (const file of readdirSync('config/default_config').filter(name => name.endsWith('.yaml'))) {
      config[file.replace('.yaml', '')] = parse(readFileSync(`config/default_config/${file}`, 'utf8'))
    }

    const resolve = (segments: string[]): boolean => {
      let current: unknown = config
      for (const key of segments) {
        if (current === null || typeof current !== 'object' || !(key in current)) return false
        current = (current as Record<string, unknown>)[key]
      }
      return true
    }

    const orphans = (configInfo?.schemas ?? [])
      .map(schema => schema.field)
      .filter((field): field is string => typeof field === 'string' && field.includes('.'))
      .filter(field => !resolve(field.split('.')))

    expect(orphans).toEqual([])
  })

  it('prefixes every dotted field with a real config file name', () => {
    // 保存逻辑按 `field` 的第一段决定写哪个 yaml，前缀错了就会写出野文件
    const configNames = new Set([
      'app', 'bilibili', 'cookies', 'douyin', 'kuaishou',
      'pushlist', 'request', 'upload', 'xiaohongshu'
    ])

    for (const schema of configInfo?.schemas ?? []) {
      if (typeof schema.field !== 'string' || !schema.field.includes('.')) continue
      expect(configNames.has(schema.field.split('.')[0] ?? '')).toBe(true)
    }
  })

  it('never repeats a field within one form level', () => {
    // 子表单的字段名只在自己那张表里生效，两个推送列表复用 `switch` / `group_id`
    // 是正常的；同一层里重名才会让面板互相覆盖
    const levels = [configInfo?.schemas, ...subFormSchemas(configInfo?.schemas)]
    expect(levels.length).toBe(3)

    for (const level of levels) {
      const fields = ownFields(level)
      expect(fields.length).toBeGreaterThan(0)
      expect(new Set(fields).size).toBe(fields.length)
    }
  })

  it('declares both push lists as multi-row sub forms', () => {
    const pushLists = (configInfo?.schemas ?? []).filter(
      schema => schema.field === 'pushlist.douyin' || schema.field === 'pushlist.bilibili'
    )

    expect(pushLists).toHaveLength(2)
    for (const schema of pushLists) {
      expect(schema.component).toBe('GSubForm')
      expect(isRecord(schema.componentProps) && schema.componentProps.multiple).toBe(true)
    }
  })

  it('exposes parse concurrency as a bounded worker count', () => {
    const schema = schemaByField('app.parseConcurrency')

    expect(schema).toMatchObject({
      field: 'app.parseConcurrency',
      component: 'InputNumber',
      componentProps: {
        min: 1,
        max: 16,
        addonAfter: '路'
      }
    })
    expect(schema?.bottomHelpMessage).toContain('控制同时解析任务数')
  })

  it('offers intelligent scene as the fourth theme mode', () => {
    const schema = schemaByField('app.Theme')
    const componentProps = isRecord(schema?.componentProps) ? schema.componentProps : {}

    expect(schema).toMatchObject({
      field: 'app.Theme',
      component: 'RadioGroup'
    })
    expect(componentProps.options).toEqual([
      { label: '根据时间自动切换', value: 0 },
      { label: '浅色', value: 1 },
      { label: '深色', value: 2 },
      { label: '智能场景（根据封面）', value: 3 }
    ])
  })

  it('W1 三项单选在原开关位置，账号昵称常显且仅自定义时生效', () => {
    const start = schemas.findIndex(schema => schema.field === 'app.sendforwardmsg') + 1
    const controls = schemas.slice(start, start + 3)
    expect(controls.map(schema => schema.field)).toEqual([
      'app.forwardAuthorMode', 'app.forwardAuthorAccount', 'app.forwardAuthorNickname'
    ])
    expect(schemaByField('app.fakeForward')).toBeUndefined()
    expect(controls[0]).toMatchObject({ label: '转发节点署名', component: 'RadioGroup' })
    expect(controls[0]?.componentProps).toMatchObject({ optionType: 'button' })
    expect(controls[0]?.componentProps).toHaveProperty('options', [
      { label: '触发命令者', value: 'trigger' },
      { label: '自定义', value: 'custom' },
      { label: 'Q群管家（默认）', value: 'manager' }
    ])
    expect(controls[1]).toMatchObject({ label: '账号', component: 'Input' })
    expect(controls[2]).toMatchObject({ label: '昵称', component: 'Input' })
    for (const input of controls.slice(1)) {
      expect(input).not.toHaveProperty('ifShow')
      expect(input).not.toHaveProperty('show')
      expect(input.componentProps ?? {}).not.toMatchObject({ disabled: true })
    }
    expect(controls.map(schema => schema.bottomHelpMessage).join(' ')).toContain('仅自定义时生效')
    expect(schemas.filter(schema => isRecord(schema.componentProps) && schema.componentProps.optionType === 'button'))
      .toEqual([controls[0]])
  })

  it('limits Bilibili push parsing to the three supported dynamic types', () => {
    const schema = schemaByField('bilibili.push.parseDynamicTypes')

    expect(schema).toMatchObject({
      field: 'bilibili.push.parseDynamicTypes',
      component: 'Select',
      componentProps: {
        mode: 'multiple',
        allowCreate: false,
        options: [
          { label: '视频动态', value: 'DYNAMIC_TYPE_AV' },
          { label: '图文动态', value: 'DYNAMIC_TYPE_DRAW' },
          { label: '文章动态', value: 'DYNAMIC_TYPE_ARTICLE' }
        ]
      }
    })
  })

  it('bounds all ambient-cover opacity controls from zero to one', () => {
    const fields = [
      'app.ambientCover.coverOpacity',
      'app.ambientCover.overlayEdgeOpacity',
      'app.ambientCover.overlayMiddleOpacity'
    ]

    for (const field of fields) {
      expect(schemaByField(field)).toMatchObject({
        field,
        component: 'Slider',
        componentProps: { min: 0, max: 1, step: 0.01 }
      })
    }
  })

  // schema 以 JSON 送到浏览器（锅巴的依赖只有 express / jsonwebtoken / multer，没有任何函数感知的序列化器），函数会整个消失、RegExp 会塌成 {}
  it('keeps every schema value JSON-serialisable', () => {
    const offenders: string[] = []

    const walk = (value: unknown, path: string) => {
      if (typeof value === 'function') {
        offenders.push(`${path} 是函数`)
        return
      }
      if (value instanceof RegExp) {
        offenders.push(`${path} 是 RegExp`)
        return
      }
      if (Array.isArray(value)) {
        value.forEach((item, index) => walk(item, `${path}[${index}]`))
        return
      }
      if (isRecord(value)) {
        for (const [key, item] of Object.entries(value)) walk(item, `${path}.${key}`)
      }
    }

    walk(schemas, 'schemas')

    expect(offenders).toEqual([])
  })

  // 宿主声明里单数的 `rule` 是死键：前端 handleRules 只解构复数 `rules`，而声明末尾的 [k: string]: any 让单数写法照样编译通过
  it('never spells the validation key in the singular', () => {
    const offenders: string[] = []

    const walk = (value: unknown, path: string) => {
      if (Array.isArray(value)) {
        value.forEach((item, index) => walk(item, `${path}[${index}]`))
        return
      }
      if (!isRecord(value)) return
      for (const [key, item] of Object.entries(value)) {
        if (key === 'rule') offenders.push(`${path}.rule`)
        walk(item, `${path}.${key}`)
      }
    }

    walk(schemas, 'schemas')

    expect(offenders).toEqual([])
  })

  // 推送侧按 split(':') 拆群号与机器人账号，规则放过全角冒号或缺半边的值，配置要到推送时才炸
  it('validates every push target as group:bot with a half-width colon', () => {
    const elementPattern = (target: unknown): string => {
      const rule = isRecord(target) && Array.isArray(target.rules) ? target.rules[0] : undefined
      const element = isRecord(rule) ? rule.defaultField : undefined
      return isRecord(element) && typeof element.pattern === 'string' ? element.pattern : ''
    }

    const targets = subFormSchemas(schemas)
      .map(level => (Array.isArray(level) ? level : []).find(child => isRecord(child) && child.field === 'group_id'))
    expect(targets).toHaveLength(2)

    for (const target of targets) {
      expect(target).toMatchObject({ rules: [{ type: 'array', defaultField: { type: 'string' } }] })

      const pattern = new RegExp(elementPattern(target))
      expect(pattern.test('123456789:987654321')).toBe(true)
      for (const invalid of ['123456789', '123456789：987654321', ':987654321', '123456789:']) {
        expect(pattern.test(invalid), invalid).toBe(false)
      }
    }
  })

  // 锅巴 handleRules 在 required 为真、rules 里又没有 `required` 键时会补一条拒空的 validator，清空推送目标就连子表单的「确定」都按不下去
  it('lets a push target list be emptied', () => {
    const appendsRejectEmpty = (target: unknown): boolean => {
      if (!isRecord(target)) return false
      const rules = Array.isArray(target.rules) ? target.rules : []
      return Boolean(target.required) && !rules.some(rule => isRecord(rule) && 'required' in rule)
    }

    const targets = subFormSchemas(schemas)
      .map(level => (Array.isArray(level) ? level : []).find(child => isRecord(child) && child.field === 'group_id'))
    expect(targets).toHaveLength(2)

    for (const target of targets) {
      expect(appendsRejectEmpty(target)).toBe(false)
    }
  })

  // 填 0 就是「不发评论图」：支线入口按 `commentLimit > 0` 整条跳过，面板不该把它当非法输入拦掉
  it('lets a zero xiaohongshu comment count through', () => {
    const schema = schemaByField('xiaohongshu.numcomment')

    expect(schema).toMatchObject({
      component: 'InputNumber',
      componentProps: { min: 0 }
    })
    // 拒 0 的 validator 只能来自 rules，另外三个平台的评论数量也都没有这一项
    expect(schema?.rules).toBeUndefined()
  })
})

describe('guoba getConfigData', () => {
  it('returns every config section the schemas write to', async () => {
    const data = await supportGuoba().configInfo?.getConfigData?.()

    expect(Object.keys(data ?? {}).sort()).toEqual([
      'app', 'bilibili', 'cookies', 'douyin', 'kuaishou',
      'pushlist', 'request', 'upload', 'xiaohongshu'
    ])
  })
})

describe('guoba setConfigData', () => {
  /** 锅巴注入的 Result 替身，只需要 ok / error 两个静态方法 */
  const Result = {
    ok: (result: unknown, message?: string) => ({ ok: true, result, message }),
    error: (message: unknown, error?: unknown) => ({ ok: false, message, error })
  }

  const save = async (
    data: Record<string, unknown>,
    modifyProResult = true,
    modifyResult = true
  ): Promise<unknown> => {
    configWriteState.modifyProResult = modifyProResult
    configWriteState.modifyResult = modifyResult
    modifyCalls.length = 0
    modifyProCalls.length = 0
    syncCalls.length = 0
    writeCalls.length = 0
    const configInfo = supportGuoba().configInfo
    return await configInfo?.setConfigData?.(
      data as Parameters<NonNullable<typeof configInfo.setConfigData>>[0],
      { Result } as unknown as Parameters<NonNullable<typeof configInfo.setConfigData>>[1]
    )
  }

  describe('W1 锅巴署名持久化', () => {
    let root: string
    let appFile: string
    let ConfigClass: typeof Cfg

    beforeEach(async () => {
      const actual = await vi.importActual<typeof import('../../src/module/utils/config/Config')>('../../src/module/utils/config/Config')
      ConfigClass = actual.Cfg
      root = await mkdtemp(join(tmpdir(), 'kkkkkk-guoba-author-'))
      const defaults = join(root, 'config', 'default_config')
      const user = join(root, 'config', 'config')
      await mkdir(defaults, { recursive: true })
      await mkdir(user, { recursive: true })
      appFile = join(user, 'app.yaml')
      await writeFile(join(defaults, 'app.yaml'), 'fakeForward: false\nvideotool: true\nforwardAuthorMode: ""\nforwardAuthorAccount: ""\nforwardAuthorNickname: ""\n')
      isolatedCfg = new ConfigClass(root)
    })

    afterEach(async () => {
      vi.restoreAllMocks()
      await isolatedCfg?.closeWatchers()
      isolatedCfg = undefined
      await rm(root, { recursive: true, force: true })
    })

    const seed = async (app: Record<string, unknown>) => writeFile(appFile, YAML.stringify(app))
    const disk = async (): Promise<Record<string, unknown>> => YAML.parse(await readFile(appFile, 'utf8'))
    const panel = async () => {
      const data = await supportGuoba().configInfo?.getConfigData?.()
      if (!isRecord(data) || !isRecord(data.app)) throw new Error('锅巴未返回 app 配置')
      return data.app
    }
    const reopen = async () => {
      await isolatedCfg?.closeWatchers()
      isolatedCfg = new ConfigClass(root).initCfg()
      return panel()
    }

    it.each([
      { name: '新装', app: undefined, legacy: false },
      { name: '无旧键', app: { videotool: false }, legacy: undefined },
      { name: '旧 false', app: { fakeForward: false, forwardAuthorMode: '' }, legacy: false }
    ])('$name 显示第三项，原样保存后仍未明确选择', async ({ app, legacy }) => {
      if (app) await seed(app)
      else isolatedCfg?.initCfg()
      const before = await disk()
      const shown = await panel()
      expect(await disk()).toStrictEqual(before)
      expect.soft(shown.forwardAuthorMode).toBe('manager')
      expect(await save({ app: { ...shown, forwardAuthorMode: 'manager' } })).toMatchObject({ ok: true })
      const written = await disk()
      expect.soft(written.forwardAuthorMode ?? '').toBe('')
      if (legacy !== undefined) expect(written.fakeForward).toBe(legacy)
      expect(before.forwardAuthorMode ?? '').toBe('')
      expect((await reopen()).forwardAuthorMode).toBe('manager')
    })

    it.each([
      { name: '甲只改其它项', changes: [] },
      { name: '乙切到第三项又回第一项', changes: ['manager', 'trigger'] }
    ])('旧开关回显不写模式：$name，改旧键后重开显示第三项', async ({ changes }) => {
      await seed({ fakeForward: true, forwardAuthorMode: '', videotool: true })
      const shown = await panel()
      const form = { ...shown, forwardAuthorMode: 'trigger', videotool: false }
      for (const choice of changes) form.forwardAuthorMode = choice
      expect(await save({ app: form })).toMatchObject({ ok: true })
      expect.soft(await disk()).toMatchObject({ forwardAuthorMode: '', fakeForward: true, videotool: false })
      expect.soft(shown.forwardAuthorMode).toBe('trigger')
      expect(isolatedCfg?.modify('app', 'fakeForward', false)).toBe(true)
      expect((await reopen()).forwardAuthorMode).toBe('manager')
    })

    it.each([
      { name: '点分键', data: { 'app.forwardAuthorMode': 'trigger', 'app.videotool': false } },
      { name: '对象在前', data: { app: { forwardAuthorMode: 'manager', videotool: false }, 'app.forwardAuthorMode': 'trigger' } },
      { name: '对象在后', data: { 'app.forwardAuthorMode': 'manager', app: { forwardAuthorMode: 'trigger', videotool: false } } }
    ])('$name 按最终模式继续继承，不写中间值', async ({ data }) => {
      await seed({ fakeForward: true, videotool: true })
      expect(await save(data)).toMatchObject({ ok: true })
      expect.soft(await disk()).toStrictEqual({ fakeForward: true, videotool: false })
      expect(isolatedCfg?.modify('app', 'fakeForward', false)).toBe(true)
      expect((await reopen()).forwardAuthorMode).toBe('manager')
    })

    it.each([
      { name: '继承后最终改选', original: '', final: 'manager' },
      { name: '保留原已明确的同值', original: 'trigger', final: 'trigger' }
    ])('$name：保存后切换旧键也不改变回显', async ({ original, final }) => {
      await seed({ fakeForward: true, forwardAuthorMode: original })
      const shown = await panel()
      expect.soft(shown.forwardAuthorMode).toBe('trigger')
      expect(await save({ app: { ...shown, forwardAuthorMode: final } })).toMatchObject({ ok: true })
      expect(await disk()).toMatchObject({ fakeForward: true, forwardAuthorMode: final })
      expect(isolatedCfg?.modify('app', 'fakeForward', false)).toBe(true)
      expect((await reopen()).forwardAuthorMode).toBe(final)
    })

    it.each([
      { mode: 'trigger', shape: '整域', account: '123456', nickname: '新昵称' },
      { mode: 'trigger', shape: '点分', account: '', nickname: '' },
      { mode: 'trigger', shape: '混合', account: '12x', nickname: '  ' },
      { mode: 'manager', shape: '点分', account: '123456', nickname: '新昵称' },
      { mode: 'manager', shape: '混合', account: '', nickname: '' },
      { mode: 'manager', shape: '整域', account: '12x', nickname: '  ' }
    ])('$mode $shape 忽略两个框的回传，仍保存模式和无关项', async ({ mode, shape, account, nickname }) => {
      const stored = shape === '混合' ? {} : { forwardAuthorAccount: 654321, forwardAuthorNickname: '旧昵称' }
      await seed({ ...stored, forwardAuthorMode: 'custom', videotool: true })
      const fields = { forwardAuthorMode: mode, forwardAuthorAccount: account, forwardAuthorNickname: nickname, videotool: false }
      const dotted = Object.fromEntries(Object.entries(fields).map(([key, value]) => [`app.${key}`, value]))
      const mixed = { app: { forwardAuthorMode: mode, forwardAuthorAccount: account, videotool: false }, 'app.forwardAuthorNickname': nickname }
      const data = shape === '整域' ? { app: fields } : shape === '点分' ? dotted : mixed
      expect(await save(data)).toMatchObject({ ok: true })
      expect.soft(await disk()).toStrictEqual({ ...stored, forwardAuthorMode: mode, videotool: false })
      expect(await reopen()).toMatchObject({
        forwardAuthorMode: mode, forwardAuthorAccount: '', forwardAuthorNickname: '', ...stored, videotool: false
      })
    })

    it.each([
      { name: '整域', data: { app: { forwardAuthorMode: 'custom', forwardAuthorAccount: '123456', forwardAuthorNickname: '新昵称' } } },
      { name: '点分模式在前', data: { 'app.forwardAuthorMode': 'custom', 'app.forwardAuthorAccount': '123456', 'app.forwardAuthorNickname': '新昵称' } },
      { name: '点分模式在后', data: { 'app.forwardAuthorNickname': '新昵称', 'app.forwardAuthorAccount': '123456', 'app.forwardAuthorMode': 'custom' } },
      { name: '混合覆盖', data: { app: { forwardAuthorMode: 'manager', forwardAuthorNickname: '新昵称', forwardAuthorAccount: '无效' }, 'app.forwardAuthorAccount': '123456', 'app.forwardAuthorMode': 'custom' } }
    ])('$name 有效自定义只整组写一次，重开保留账号和昵称', async ({ data }) => {
      await seed({ forwardAuthorMode: 'manager', fakeForward: true })
      const groupWrite = vi.spyOn(ConfigClass.prototype, 'ModifyPro')
      const leafWrite = vi.spyOn(ConfigClass.prototype, 'modify')
      const expected = { forwardAuthorMode: 'custom', forwardAuthorAccount: '123456', forwardAuthorNickname: '新昵称' }
      expect(await save(data)).toMatchObject({ ok: true })
      expect(await disk()).toStrictEqual({ ...expected, fakeForward: true })
      expect(await reopen()).toMatchObject(expected)
      expect(groupWrite).toHaveBeenCalledTimes(1)
      expect(leafWrite).not.toHaveBeenCalled()
    })

    it('明确自定义的整表原样保存，重开仍显示原账号、昵称和模式', async () => {
      const stored = { forwardAuthorMode: 'custom', forwardAuthorAccount: '000123', forwardAuthorNickname: '原昵称' }
      await seed(stored)
      const shown = await panel()
      expect(shown).toMatchObject(stored)
      expect(await save({ app: shown })).toMatchObject({ ok: true })
      expect(await disk()).toMatchObject(stored)
      expect(await reopen()).toMatchObject(stored)
    })

    it.each([
      { name: '只改昵称沿用数字账号', patch: { 'app.forwardAuthorNickname': '新昵称' }, account: 123456, nickname: '新昵称' },
      { name: '只改账号沿用昵称', patch: { app: { forwardAuthorAccount: String(Number.MAX_SAFE_INTEGER) } }, account: String(Number.MAX_SAFE_INTEGER), nickname: '旧昵称' }
    ])('$name，重开从磁盘读到完整的一对', async ({ patch, account, nickname }) => {
      await seed({ forwardAuthorMode: 'custom', forwardAuthorAccount: 123456, forwardAuthorNickname: '旧昵称' })
      expect(await save(patch)).toMatchObject({ ok: true })
      const expected = { forwardAuthorMode: 'custom', forwardAuthorAccount: account, forwardAuthorNickname: nickname }
      expect(await disk()).toStrictEqual(expected)
      expect(await reopen()).toMatchObject(expected)
    })

    it.each([
      {
        name: '点分最后是坏昵称',
        stored: { forwardAuthorMode: 'manager', forwardAuthorAccount: 654321 },
        data: {
          'app.forwardAuthorMode': 'custom', 'app.forwardAuthorAccount': '123456', 'app.forwardAuthorNickname': '   '
        }
      },
      {
        name: '整域最后是坏昵称',
        stored: { forwardAuthorNickname: '旧昵称' },
        data: {
          app: { forwardAuthorMode: 'custom', forwardAuthorAccount: '123456', forwardAuthorNickname: '' }
        }
      }
    ])('自定义无效整组不落盘：$name，错误消息点名昵称', async ({ stored, data }) => {
      await seed(stored)
      const before = await disk()
      const result = await save(data)
      expect.soft(await disk()).toStrictEqual(before)
      expect(result).toMatchObject({ ok: false, message: expect.stringContaining('昵称') })
    })

    it('数字昵称不能写入自定义资料', async () => {
      const stored = { forwardAuthorMode: 'custom', forwardAuthorAccount: 123456, forwardAuthorNickname: '原昵称' }
      await seed(stored)
      expect.soft(await save({ 'app.forwardAuthorNickname': 321 })).toMatchObject({ ok: false, message: expect.stringContaining('昵称') })
      expect(await disk()).toStrictEqual(stored)
    })

    it.each([true, '', '123x', '1e3', '１２３', 0, -1, 1.5, 9007199254740992, '9007199254740992'])(
      '自定义拒绝账号 %j，界面点名账号且磁盘资料不变', async account => {
        const old = { forwardAuthorMode: 'manager', forwardAuthorAccount: 321, forwardAuthorNickname: '旧昵称' }
        await seed(old)
        const result = await save({ app: { forwardAuthorMode: 'custom', forwardAuthorAccount: account, forwardAuthorNickname: '新昵称' } })
        expect.soft(result).toMatchObject({ ok: false, message: expect.stringContaining('账号') })
        expect(await disk()).toStrictEqual(old)
      }
    )

    it.each([true, false])('自定义资料已坏，提交含署名=%s 时才校验', async includesAuthor => {
      const damaged = { forwardAuthorMode: 'custom', forwardAuthorAccount: '123456', forwardAuthorNickname: '  ', videotool: true }
      await seed(damaged)
      if (includesAuthor) {
        expect.soft(await save({ app: await panel() })).toMatchObject({ ok: false, message: expect.stringContaining('昵称') })
        expect(await disk()).toMatchObject(damaged)
      } else {
        expect(await save({ 'app.videotool': false })).toMatchObject({ ok: true })
        expect(await disk()).toStrictEqual({ ...damaged, videotool: false })
      }
    })

    it('署名整组遇到坏 YAML 拒写时，不能返回保存成功', async () => {
      await writeFile(appFile, 'broken: [\n')
      const result = await save({ app: { forwardAuthorMode: 'custom', forwardAuthorAccount: 123456, forwardAuthorNickname: '新昵称' } })
      expect(result).toMatchObject({ ok: false })
      expect(await readFile(appFile, 'utf8')).toBe('broken: [\n')
    })
  })

  it('W1 混合署名和其它域时保留无关写入的先后顺序', async () => {
    const result = await save({
      'douyin.switch': false,
      'app.forwardAuthorNickname': '临时昵称',
      'request.timeout': 30000,
      app: { forwardAuthorAccount: '123456', forwardAuthorMode: 'custom' },
      'bilibili.switch': true
    })
    expect(result).toMatchObject({ ok: true })
    expect(writeCalls.filter(call => call[1] !== 'app')).toEqual([
      ['modify', 'douyin', 'switch', false],
      ['modify', 'request', 'timeout', 30000],
      ['modify', 'bilibili', 'switch', true]
    ])
  })

  it.each([true, false])('T04 缓存点分路径只写叶子，modify=%s 如实报告结果', async accepted => {
    const result = await save({ 'app.cache.mediaMinutes': 25 }, true, accepted)
    expect(modifyCalls).toEqual([['app', 'cache.mediaMinutes', 25]])
    expect(modifyProCalls).toEqual([])
    expect(syncCalls).toEqual([])
    expect(result).toMatchObject({ ok: accepted, message: accepted ? '保存成功' : '保存失败' })
    if (!accepted) expect(String((result as { error?: unknown }).error)).toContain('配置写入失败')
  })

  it('routes dotted keys to Config.modify with the file name split off', async () => {
    const result = await save({ 'douyin.push.cron': '0 */5 * * * *' })

    expect(modifyCalls).toEqual([['douyin', 'push.cron', '0 */5 * * * *']])
    expect(modifyProCalls).toEqual([])
    expect(result).toMatchObject({ ok: true, message: '保存成功' })
  })

  it('saves an empty value like any other write', async () => {
    // 「有些配置本来就是空的」：清空一个 ck 是正常写入，write() 照样返回 true，
    // 不该被下面那条失败上报误伤。degraded 只在 yaml 解析不动/根不是对象时才为真。
    const result = await save({ 'cookies.bilibili': '' })

    expect(modifyProCalls).toEqual([['cookies', { bilibili: '' }]])
    expect(modifyCalls).toEqual([])
    expect(result).toMatchObject({ ok: true, message: '保存成功' })
  })

  it('reports a failure instead of a fake success when the write is refused', async () => {
    // 用户 yaml 有语法错误时 YamlReader 会拒写以免拿空文档覆盖原文件。
    // 之前这里丢掉返回值无条件回「保存成功」——面板说存好了、磁盘一个字没动，
    // 用户于是以为 ck 配好了，解析时却被告知未配置。
    const result = await save({ 'cookies.bilibili': 'SESSDATA=abc' }, false)

    // 沿用本文件既有的失败形状：message 是统一的「保存失败」，细节挂在 error 上
    expect(result).toMatchObject({ ok: false, message: '保存失败' })
    expect(String((result as { error?: unknown }).error)).toContain('配置写入失败')
    expect(modifyProCalls).toEqual([['cookies', { bilibili: 'SESSDATA=abc' }]])
    expect(modifyCalls).toEqual([])
    expect(syncCalls).toEqual([])
  })

  it.each([
    {
      name: '单扁平 cookie',
      data: { 'cookies.bilibili': 'cookie-a' },
      patch: { bilibili: 'cookie-a' }
    },
    {
      name: '单对象段 cookie',
      data: { cookies: { bilibili: 'cookie-a' } },
      patch: { bilibili: 'cookie-a' }
    },
    {
      name: '单独更新令牌',
      data: { 'cookies.bilibiliRefreshToken': 'token-a' },
      patch: { bilibiliRefreshToken: 'token-a' }
    },
    {
      name: '扁平 cookie 后令牌',
      data: { 'cookies.bilibili': 'cookie-a', 'cookies.bilibiliRefreshToken': 'token-a' },
      patch: { bilibili: 'cookie-a', bilibiliRefreshToken: 'token-a' }
    },
    {
      name: '扁平令牌后 cookie',
      data: { 'cookies.bilibiliRefreshToken': 'token-a', 'cookies.bilibili': 'cookie-a' },
      patch: { bilibili: 'cookie-a', bilibiliRefreshToken: 'token-a' }
    },
    {
      name: '对象段显式配对',
      data: { cookies: { bilibili: 'cookie-a', bilibiliRefreshToken: 'token-a' } },
      patch: { bilibili: 'cookie-a', bilibiliRefreshToken: 'token-a' }
    },
    {
      name: '扁平显式空令牌',
      data: { 'cookies.bilibili': 'cookie-a', 'cookies.bilibiliRefreshToken': '' },
      patch: { bilibili: 'cookie-a', bilibiliRefreshToken: '' }
    },
    {
      name: '对象段显式空令牌',
      data: { cookies: { bilibili: 'cookie-a', bilibiliRefreshToken: '' } },
      patch: { bilibili: 'cookie-a', bilibiliRefreshToken: '' }
    },
    {
      name: '扁平显式数字零令牌',
      data: { 'cookies.bilibili': 'cookie-a', 'cookies.bilibiliRefreshToken': 0 },
      patch: { bilibili: 'cookie-a', bilibiliRefreshToken: 0 }
    },
    {
      name: '对象段显式数字零令牌',
      data: { cookies: { bilibili: 'cookie-a', bilibiliRefreshToken: 0 } },
      patch: { bilibili: 'cookie-a', bilibiliRefreshToken: 0 }
    }
  ])('$name 只提交一次 cookies 组补丁，不逐字段写入或补令牌', async ({ data, patch }) => {
    const result = await save(data)

    expect(modifyProCalls).toEqual([['cookies', patch]])
    expect(modifyCalls).toEqual([])
    expect(syncCalls).toEqual([])
    expect(result).toMatchObject({ ok: true, message: '保存成功' })
  })

  it.each([
    {
      name: '先对象后扁平',
      data: {
        cookies: { bilibili: 'cookie-a', bilibiliRefreshToken: 'token-a', douyin: 'cookie-d' },
        'cookies.bilibili': 'cookie-b',
        'cookies.bilibiliRefreshToken': 'token-b'
      },
      patch: { bilibili: 'cookie-b', bilibiliRefreshToken: 'token-b', douyin: 'cookie-d' }
    },
    {
      name: '先扁平后对象',
      data: {
        'cookies.bilibili': 'cookie-a',
        'cookies.bilibiliRefreshToken': 'token-a',
        cookies: { bilibili: 'cookie-b', bilibiliRefreshToken: 'token-b', douyin: 'cookie-d' }
      },
      patch: { bilibili: 'cookie-b', bilibiliRefreshToken: 'token-b', douyin: 'cookie-d' }
    },
    {
      name: '后出现的扁平空值',
      data: {
        cookies: { bilibili: 'cookie-a', bilibiliRefreshToken: 'token-a', douyin: 'cookie-d' },
        'cookies.bilibili': '',
        'cookies.bilibiliRefreshToken': ''
      },
      patch: { bilibili: '', bilibiliRefreshToken: '', douyin: 'cookie-d' }
    },
    {
      name: '后出现的对象段空值',
      data: {
        'cookies.bilibili': 'cookie-a',
        'cookies.bilibiliRefreshToken': 'token-a',
        cookies: { bilibili: '', bilibiliRefreshToken: '', douyin: 'cookie-d' }
      },
      patch: { bilibili: '', bilibiliRefreshToken: '', douyin: 'cookie-d' }
    }
  ])('$name 按遍历次序覆盖同名字段并只组写一次', async ({ data, patch }) => {
    const result = await save(data)

    expect(modifyProCalls).toEqual([['cookies', patch]])
    expect(modifyCalls).toEqual([])
    expect(syncCalls).toEqual([])
    expect(result).toMatchObject({ ok: true, message: '保存成功' })
  })

  it.each([true, false])('Config 返回 %s 后不改变原 data 或 cookies 对象段', async (accepted) => {
    const cookies = { bilibili: 'cookie-a', bilibiliRefreshToken: 'token-a', douyin: 'cookie-d' }
    const data = { cookies, 'cookies.bilibili': 'cookie-b', 'cookies.bilibiliRefreshToken': '' }
    const result = await save(data, accepted)

    expect(data).toEqual({
      cookies: { bilibili: 'cookie-a', bilibiliRefreshToken: 'token-a', douyin: 'cookie-d' },
      'cookies.bilibili': 'cookie-b',
      'cookies.bilibiliRefreshToken': ''
    })
    expect(data.cookies).toBe(cookies)
    expect(modifyProCalls).toEqual([
      ['cookies', { bilibili: 'cookie-b', bilibiliRefreshToken: '', douyin: 'cookie-d' }]
    ])
    expect(modifyProCalls[0]?.[1]).not.toBe(cookies)
    expect(modifyCalls).toEqual([])
    expect(syncCalls).toEqual([])
    expect(result).toMatchObject({ ok: accepted, message: accepted ? '保存成功' : '保存失败' })
    if (!accepted) expect(String((result as { error?: unknown }).error)).toContain('配置写入失败')
  })

  it.each([
    { name: '扁平', data: { 'cookies.bilibili': '', 'cookies.bilibiliRefreshToken': 'token-a' } },
    { name: '对象段', data: { cookies: { bilibili: '', bilibiliRefreshToken: 'token-a' } } }
  ])('$name 空 cookie 配显式非空令牌时转发 Config 拒写，不伪造成功', async ({ data }) => {
    const before = structuredClone(data)
    const result = await save(data, false)

    expect(data).toEqual(before)
    expect(modifyProCalls).toEqual([['cookies', { bilibili: '', bilibiliRefreshToken: 'token-a' }]])
    expect(modifyCalls).toEqual([])
    expect(syncCalls).toEqual([])
    expect(result).toMatchObject({ ok: false, message: '保存失败' })
    expect(String((result as { error?: unknown }).error)).toContain('配置写入失败')
  })

  it('外层只归并自有可枚举字段，不带入继承令牌或不可枚举字段', async () => {
    const data = { 'cookies.bilibili': 'cookie-a' }
    Object.setPrototypeOf(data, { 'cookies.bilibiliRefreshToken': 'token-inherited' })
    Object.defineProperty(data, 'cookies.douyin', { value: 'cookie-hidden', enumerable: false })

    const result = await save(data)

    expect(modifyProCalls).toEqual([['cookies', { bilibili: 'cookie-a' }]])
    expect(modifyProCalls[0]?.[1]).not.toHaveProperty('bilibiliRefreshToken')
    expect(modifyProCalls[0]?.[1]).not.toHaveProperty('douyin')
    expect(modifyCalls).toEqual([])
    expect(result).toMatchObject({ ok: true, message: '保存成功' })
  })

  it('cookies 对象段只归并自有可枚举字段，不带入继承令牌或不可枚举字段', async () => {
    const cookies = { bilibili: 'cookie-a' }
    Object.setPrototypeOf(cookies, { bilibiliRefreshToken: 'token-inherited' })
    Object.defineProperty(cookies, 'douyin', { value: 'cookie-hidden', enumerable: false })

    const result = await save({ cookies })

    expect(modifyProCalls).toEqual([['cookies', { bilibili: 'cookie-a' }]])
    expect(modifyProCalls[0]?.[1]).not.toHaveProperty('bilibiliRefreshToken')
    expect(modifyProCalls[0]?.[1]).not.toHaveProperty('douyin')
    expect(modifyCalls).toEqual([])
    expect(result).toMatchObject({ ok: true, message: '保存成功' })
  })

  it('cookies 归并不改变其他域、深层点路径和 pushlist 数组的路由与同步', async () => {
    const result = await save({
      cookies: { douyin: 'cookie-d' },
      'cookies.bilibili.session': 'nested-value',
      app: { videotool: false },
      'douyin.push.cron': '0 */5 * * * *',
      'pushlist.douyin': [{ sec_uid: 'x' }],
      'pushlist.bilibili': []
    })

    expect(modifyProCalls).toHaveLength(2)
    expect(modifyProCalls).toContainEqual(['cookies', { douyin: 'cookie-d' }])
    expect(modifyProCalls).toContainEqual(['app', { videotool: false }])
    expect(modifyCalls).toEqual([
      ['cookies', 'bilibili.session', 'nested-value'],
      ['douyin', 'push.cron', '0 */5 * * * *'],
      ['pushlist', 'douyin', [{ sec_uid: 'x' }]],
      ['pushlist', 'bilibili', []]
    ])
    expect(syncCalls).toHaveLength(1)
    expect(writeCalls).toEqual([
      ['ModifyPro', 'cookies', { douyin: 'cookie-d' }],
      ['modify', 'cookies', 'bilibili.session', 'nested-value'],
      ['ModifyPro', 'app', { videotool: false }],
      ['modify', 'douyin', 'push.cron', '0 */5 * * * *'],
      ['modify', 'pushlist', 'douyin', [{ sec_uid: 'x' }]],
      ['modify', 'pushlist', 'bilibili', []],
      ['sync']
    ])
    expect(result).toMatchObject({ ok: true, message: '保存成功' })
  })

  it.each([
    {
      name: '历史深路径反例',
      data: {
        cookies: { extra: { enabled: false } },
        'cookies.extra.enabled': true,
        'cookies.extra': { enabled: false }
      }
    },
    {
      name: '历史未知域反例',
      data: { cookies: {}, 'unknown.field': true, 'cookies.extra': 1 }
    },
    {
      name: '有效空对象域',
      data: { cookies: {}, app: {}, 'cookies.extra': 1 }
    },
    {
      name: '未知空对象域',
      data: { cookies: {}, unknown: {}, 'cookies.extra': 1 }
    },
    {
      name: '有效域点路径',
      data: { cookies: {}, 'app.videotool': false, 'cookies.extra': 1 }
    },
    {
      name: '其他域深路径',
      data: { cookies: {}, 'douyin.push.cron': '', 'cookies.extra': 1 }
    },
    {
      name: '非空域名的空字段路径',
      data: { cookies: {}, 'app.': true, 'cookies.extra': 1 }
    },
    {
      name: '非归并 cookies 空字段路径',
      data: { cookies: {}, 'cookies.': true, 'cookies.extra': 1 }
    },
    {
      name: '扁平字段隔断后再现空 cookies 对象',
      data: { 'cookies.extra': 1, app: {}, cookies: {} }
    },
    {
      name: '前置 app 后发生深路径交错',
      data: {
        'app.videotool': false,
        cookies: { extra: { enabled: false } },
        'cookies.extra.enabled': true,
        'cookies.extra': { enabled: false }
      }
    },
    {
      name: '前置 pushlist 后发生未知域交错',
      data: { 'pushlist.douyin': [], cookies: {}, 'unknown.field': true, 'cookies.extra': 1 }
    },
    {
      name: '前置 app 和 pushlist 对象后发生交错',
      data: { app: {}, pushlist: {}, cookies: {}, unknown: {}, 'cookies.extra': 1 }
    }
  ])('$name 在任何写入与同步前拒绝，保留原输入', async ({ data }) => {
    const before = structuredClone(data)
    const cookies = data.cookies
    const result = await save(data)

    expect.soft(result).toEqual({
      ok: false,
      message: '保存失败',
      error: new Error('cookies 配置项交错，无法保持写入顺序；请将 cookies 对象和单层字段连续提交。')
    })
    expect.soft(modifyCalls).toEqual([])
    expect.soft(modifyProCalls).toEqual([])
    expect.soft(syncCalls).toEqual([])
    expect.soft(writeCalls).toEqual([])
    expect(data).toEqual(before)
    expect(data.cookies).toBe(cookies)
  })

  it.each([
    { name: '空 key 对象', ignored: { '': {} } },
    { name: '单段非对象', ignored: { app: false, unknown: 1 } },
    { name: '单段数组与 null', ignored: { app: [], unknown: null } },
    { name: '空 filename 点路径', ignored: { '.field': true, '.cookies.extra': {}, '.': [] } }
  ])('$name 不隔断 cookies 归并，后空值覆盖且输入不变', async ({ ignored }) => {
    const cookies = { extra: { enabled: false }, retained: 1 }
    const data = { cookies, ...ignored, 'cookies.extra': '' }
    const before = structuredClone(data)
    const result = await save(data)

    expect(result).toMatchObject({ ok: true, message: '保存成功' })
    expect(writeCalls).toEqual([['ModifyPro', 'cookies', { extra: '', retained: 1 }]])
    expect(data).toEqual(before)
    expect(data.cookies).toBe(cookies)
  })

  it.each([
    { name: '单独空对象', data: { cookies: {} }, patch: {} },
    { name: '空对象后接扁平字段', data: { cookies: {}, 'cookies.extra': 1 }, patch: { extra: 1 } },
    { name: '扁平字段后接空对象', data: { 'cookies.extra': 1, cookies: {} }, patch: { extra: 1 } }
  ])('$name 保留一次 cookies 组写', async ({ data, patch }) => {
    const before = structuredClone(data)
    const result = await save(data)

    expect(result).toMatchObject({ ok: true, message: '保存成功' })
    expect(writeCalls).toEqual([['ModifyPro', 'cookies', patch]])
    expect(data).toEqual(before)
  })

  it('深路径 true 后根对象 false 按先 modify 后 ModifyPro 保存', async () => {
    const data = { 'cookies.extra.enabled': true, cookies: { extra: { enabled: false } } }
    const before = structuredClone(data)
    const result = await save(data)

    expect(result).toMatchObject({ ok: true, message: '保存成功' })
    expect(writeCalls).toEqual([
      ['modify', 'cookies', 'extra.enabled', true],
      ['ModifyPro', 'cookies', { extra: { enabled: false } }]
    ])
    expect(data).toEqual(before)
  })

  it('非交错未知域仍在 app 与空 cookies 写入之后报原错误，不同步或回滚', async () => {
    const data = { 'app.videotool': false, cookies: {}, 'unknown.field': true }
    const result = await save(data)

    expect(result).toEqual({ ok: false, message: '保存失败', error: new Error('未知配置域: unknown') })
    expect(writeCalls).toEqual([
      ['modify', 'app', 'videotool', false],
      ['ModifyPro', 'cookies', {}]
    ])
    expect(syncCalls).toEqual([])
    expect(data).toEqual({ 'app.videotool': false, cookies: {}, 'unknown.field': true })
  })

  it.each([
    { name: '数组', cookies: [] },
    { name: 'null', cookies: null },
    { name: '字符串', cookies: 'not-an-object' }
  ])('裸 cookies 段为 $name 时不作对象段归并', async ({ cookies }) => {
    const result = await save({ cookies })

    expect(modifyCalls).toEqual([])
    expect(modifyProCalls).toEqual([])
    expect(syncCalls).toEqual([])
    expect(result).toMatchObject({ ok: true, message: '保存成功' })
  })

  it('混合域中 cookies 拒写仍报错，不伪造前一个域的回滚写入', async () => {
    const result = await save({ 'app.videotool': false, cookies: { bilibili: 'cookie-a' } }, false)

    expect(modifyCalls).toEqual([['app', 'videotool', false]])
    expect(modifyProCalls).toEqual([['cookies', { bilibili: 'cookie-a' }]])
    expect(syncCalls).toEqual([])
    expect(result).toMatchObject({ ok: false, message: '保存失败' })
    expect(String((result as { error?: unknown }).error)).toContain('配置写入失败')
  })

  it('pushlist 拒写不触发数据库同步，保留原错误细节', async () => {
    const result = await save({ 'pushlist.douyin': [{ sec_uid: 'x' }] }, true, false)

    expect(modifyCalls).toEqual([['pushlist', 'douyin', [{ sec_uid: 'x' }]]])
    expect(modifyProCalls).toEqual([])
    expect(syncCalls).toEqual([])
    expect(result).toMatchObject({ ok: false, message: '保存失败' })
    expect(String((result as { error?: unknown }).error)).toContain('配置写入失败: pushlist.douyin')
  })

  it('pushlist 数据库同步抛错经 Result.error 原样反馈', async () => {
    const { default: Config } = await import('../../src/module/utils/config/Config')
    const error = new Error('pushlist 同步失败')
    const sync = vi.spyOn(Config, 'syncConfigToDatabase').mockRejectedValueOnce(error)

    try {
      const result = await save({ 'pushlist.bilibili': [] })

      expect(modifyCalls).toEqual([['pushlist', 'bilibili', []]])
      expect(modifyProCalls).toEqual([])
      expect(sync).toHaveBeenCalledTimes(1)
      expect(result).toEqual({ ok: false, message: '保存失败', error })
    } finally {
      sync.mockRestore()
    }
  })

  it('routes bare object keys to Config.ModifyPro', async () => {
    await save({ app: { videotool: false } })

    expect(modifyProCalls).toEqual([['app', { videotool: false }]])
    expect(modifyCalls).toEqual([])
  })

  it('treats an array value as a dotted write, not a section merge', async () => {
    // pushlist.douyin 是数组，必须走 modify 而不是 ModifyPro
    await save({ 'pushlist.douyin': [{ sec_uid: 'x' }] })

    expect(modifyCalls).toEqual([['pushlist', 'douyin', [{ sec_uid: 'x' }]]])
    expect(modifyProCalls).toEqual([])
  })

  it('syncs the database only when pushlist was touched', async () => {
    await save({ 'app.videotool': true })
    expect(syncCalls).toHaveLength(0)

    await save({ 'pushlist.bilibili': [] })
    expect(syncCalls).toHaveLength(1)
  })

  it('skips empty keys and single-segment non-object values', async () => {
    await save({ '': 1, app: 'not-an-object' })

    expect(modifyCalls).toEqual([])
    expect(modifyProCalls).toEqual([])
  })

  it('rejects unknown config sections without attempting a write', async () => {
    const result = await save({ 'unknown.foo': true })

    expect(modifyCalls).toEqual([])
    expect(modifyProCalls).toEqual([])
    expect(syncCalls).toEqual([])
    expect(result).toMatchObject({ ok: false, message: '保存失败' })
  })

  it('reports failure when Config.ModifyPro rejects a section merge', async () => {
    const result = await save({ app: { videotool: false } }, false)

    expect(modifyProCalls).toEqual([['app', { videotool: false }]])
    expect(modifyCalls).toEqual([])
    expect(result).toMatchObject({ ok: false, message: '保存失败' })
  })
})
