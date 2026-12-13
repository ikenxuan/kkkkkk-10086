import fs from 'node:fs'
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import YAML from 'yaml'
import { BilibiliDBBase } from '../../src/module/db/bilibili'
import { DouyinDBBase } from '../../src/module/db/douyin'
import { Bilibilipush } from '../../src/module/platform/bilibili/push/push'
import { DouYinpush } from '../../src/module/platform/douyin/push/push'
import { Cfg } from '../../src/module/utils/config/Config'
import YamlReader from '../../src/module/utils/config/YamlReader'
import type { MessageEvent } from '../../src/types/message'

type Platform = 'bilibili' | 'douyin'
type Intent = '添加' | '退订'
type Fault = 'getter' | 'init' | 'query' | 'write' | 'partial'

const external = vi.hoisted(() => ({
  cfg: undefined as Cfg | undefined,
  getBilibiliDB: vi.fn(),
  getDouyinDB: vi.fn(),
  render: vi.fn(),
  card: vi.fn(),
  profile: vi.fn()
}))

vi.mock('../../src/module/utils/config/Config', async importOriginal => {
  const { Cfg } = await importOriginal<typeof import('../../src/module/utils/config/Config')>()
  return { Cfg, get default () { return external.cfg } }
})
vi.mock('../../src/module/utils/host/Base', () => ({
  Base: class {
    e: MessageEvent | undefined
    amagi = { bilibili: { fetchUserCard: external.card }, douyin: { fetchUserProfile: external.profile } }
    constructor (event?: MessageEvent) { this.e = event }
  }
}))
vi.mock('../../src/module/utils/host/Common', () => ({ default: { count: String } }))
vi.mock('../../src/module/utils/render/Render', () => ({ Render: external.render }))
vi.mock('../../src/module/db/index', () => ({
  getBilibiliDB: external.getBilibiliDB,
  getDouyinDB: external.getDouyinDB,
  cleanOldDynamicCache: vi.fn()
}))
vi.mock('sqlite3', () => ({ default: {} }))
vi.mock('../../src/module/utils/diagnostics/Version', () => ({ default: { pluginName: 'test' } }))
vi.mock('../../src/module/hot-reload/host-reload', () => ({ scheduleConfigRebuild: vi.fn() }))
vi.mock('../../src/module/hot-reload/index', () => ({ registerDisposer: vi.fn() }))
vi.mock('../../src/module/utils/primitives/logger', () => ({
  kkkLogger: { mark: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), info: vi.fn() }
}))
vi.mock('../../src/module/utils/primitives/avatar', () => ({ hostGroupAvatarUrl: () => undefined }))
vi.mock('../../src/module/utils/amagi/amagi-client', () => ({
  buildAmagiRequestConfig: () => ({}), loadAmagiEnums: () => ({ DynamicType: {} })
}))
vi.mock('../../src/module/utils/Network/DownloadBudget', () => ({ withDownloadBucket: vi.fn() }))
vi.mock('../../src/module/platform/bilibili/push/fetch', () => ({}))
vi.mock('../../src/module/platform/douyin/push/fetch', () => ({}))
vi.mock('../../src/module/platform/bilibili/push/deliver', () => ({
  asAmagiResponse: (response: unknown) => response, extractEmojisData: vi.fn(), skipDynamic: vi.fn()
}))
vi.mock('../../src/module/platform/douyin/push/deliver', () => ({}))
vi.mock('../../src/module/platform/douyin/work-type', () => ({ getDouyinLiveVideoUrl: vi.fn() }))

const card = { data: { card: { mid: 73, name: '甲', face: '', attention: 0, vip: {} }, follower: 0, like_num: 0 } }
const target = '101:901'
const other = '202:902'
const saveFailed = '订阅配置保存失败，未执行本次数据库变更。'
const dbFailed = '订阅配置已保存，数据库同步未完成。'
const intents: Intent[] = ['添加', '退订']
const faults: Fault[] = ['getter', 'init', 'query', 'write', 'partial']

function entry (platform: Platform, groups: string[]) {
  const fields = { switch: true, remark: '甲', group_id: groups }
  return platform === 'bilibili'
    ? { ...fields, host_mid: 73, pushTypes: ['video', 'draw', 'word', 'live', 'forward', 'article'] }
    : { ...fields, sec_uid: 'author-A', short_id: 'short-A', pushTypes: ['post', 'live'] }
}

function documentFor (platform: Platform, groups: string[]) {
  return { bilibili: [], douyin: [], [platform]: groups.length ? [entry(platform, groups)] : [] }
}

function database (platform: Platform, initial: string[], trace: string[]) {
  const id = platform === 'bilibili' ? 73 : 'author-A'
  const column = platform === 'bilibili' ? 'host_mid' : 'sec_uid'
  const table = platform === 'bilibili' ? 'BilibiliUsers' : 'DouyinUsers'
  const groups = new Map<string, string>()
  const relations = new Set<string>()
  for (const value of initial) {
    const [group, bot] = value.split(':')
    if (!group || !bot) throw new Error(`无效测试群：${value}`)
    groups.set(group, bot)
    relations.add(group)
  }
  const cache = new Set(relations)
  const records = new Set(initial.length ? [table, 'FilterWords', 'FilterTags'] : [])
  const cause = new Error('合成 DB 故障')
  const control: { fault?: Fault, beforeWrite?: (group: string) => Promise<void> } = {}
  const fail = (stage: Fault) => {
    if (control.fault === stage) throw cause
  }
  const subscribe = async (group: string, bot: string, author: unknown) => {
    expect(author).toBe(id)
    trace.push('subscribe')
    await control.beforeWrite?.(group)
    fail('write')
    groups.set(group, bot)
    records.add(table)
    fail('partial')
    relations.add(group)
    trace.push('subscribed')
  }
  const unsubscribe = async (group: string, author: unknown) => {
    expect(author).toBe(id)
    trace.push('unsubscribe')
    await control.beforeWrite?.(group)
    fail('write')
    relations.delete(group)
    cache.delete(group)
    fail('partial')
    trace.push('unsubscribed')
  }
  const unsubscribed = 'sec_uid NOT IN (SELECT s.sec_uid FROM GroupUserSubscriptions s JOIN Groups g ON g.id = s.groupId WHERE s.sec_uid IS NOT NULL)'
  const queries = {
    allQuery: (sql: string) => {
      if (sql === 'SELECT * FROM Groups') return [...groups.keys()].map(group => ({ id: group }))
      if (sql === `SELECT * FROM ${table}`) return records.has(table) ? [{ [column]: id }] : []
      if (platform === 'douyin' && sql === `SELECT sec_uid FROM DouyinUsers WHERE ${unsubscribed}`) {
        return records.has(table) && ![...relations].some(group => groups.has(group)) ? [{ sec_uid: id }] : []
      }
      throw new Error(`意外查询：${sql}`)
    },
    runQuery: (sql: string, params: unknown[] = []) => {
      const statement = sql.replace(/\s+/g, ' ').trim()
      if (platform === 'douyin' && (
        statement === 'DELETE FROM DouyinLivePushTargets WHERE NOT EXISTS ( SELECT 1 FROM GroupUserSubscriptions s JOIN Groups g ON g.id = s.groupId WHERE s.sec_uid = DouyinLivePushTargets.sec_uid AND s.groupId = DouyinLivePushTargets.groupId AND g.botId = DouyinLivePushTargets.botId )' ||
        statement === `DELETE FROM DouyinLivePushCycles WHERE ${unsubscribed}`
      )) {
        expect(params).toEqual([])
        return false
      }
      expect(params).toEqual([id])
      for (const name of [table, 'FilterWords', 'FilterTags']) {
        if (sql === `DELETE FROM ${name} WHERE ${column} = ?`) return records.delete(name)
      }
      throw new Error(`意外写入：${sql}`)
    }
  }
  const db = {
    ...queries,
    withLivePushTransaction: <Result>(work: (tx: typeof queries) => Promise<Result>) => work(queries),
    syncConfigSubscriptions: platform === 'bilibili'
      ? BilibiliDBBase.prototype.syncConfigSubscriptions
      : DouyinDBBase.prototype.syncConfigSubscriptions,
    getOrCreateGroup: (group: string, bot: string) => groups.set(group, bot),
    getOrCreateBilibiliUser: (author: number) => { expect(author).toBe(id); records.add(table) },
    getOrCreateDouyinUser: (author: string) => { expect(author).toBe(id); records.add(table) },
    isSubscribed: (author: unknown, group: string) => {
      expect(author).toBe(id)
      trace.push('query')
      fail('query')
      return relations.has(group)
    },
    subscribeBilibiliUser: subscribe,
    subscribeDouyinUser: subscribe,
    unsubscribeBilibiliUser: unsubscribe,
    unsubscribeDouyinUser: unsubscribe,
    getGroupSubscriptions: (group: string) => {
      trace.push(`list:${group}`)
      return relations.has(group) ? [{ groupId: group, [column]: id }] : []
    },
    getUserSubscribedGroups: (author: unknown) => {
      expect(author).toBe(id)
      return [...relations].map(group => ({ id: group }))
    }
  }
  let initialized = false
  const getter = platform === 'bilibili' ? external.getBilibiliDB : external.getDouyinDB
  getter.mockImplementation(async () => {
    trace.push('getter')
    fail('getter')
    if (!initialized) {
      trace.push('init')
      fail('init')
      initialized = true
    }
    return db
  })
  const sync = vi.spyOn(db, 'syncConfigSubscriptions')
  return { control, cause, relations, groups, records, cache, table, sync }
}

function scenario (platform: Platform, cfg: Cfg, file: string, initial: string[]) {
  const trace: string[] = []
  const db = database(platform, initial, trace)
  external.card.mockResolvedValue({ data: card })
  const user = {
    nickname: '甲',
    unique_id: 'short-A',
    short_id: 'fallback',
    avatar_larger: { url_list: [] },
    follower_count: 0,
    following_count: 0,
    total_favorited: 0
  }
  external.profile.mockResolvedValue({ data: { user } })
  external.render.mockResolvedValue('列表图')
  const control: { beforeSave?: () => void } = {}
  const update = cfg.update.bind(cfg)
  const observe: Cfg['update'] = (name, key, mutate, type) => {
    control.beforeSave?.()
    const saved = update(name, key, mutate, type)
    trace.push(saved ? 'saved' : 'refused')
    return saved
  }
  const saves = vi.spyOn(cfg, 'update').mockImplementation(observe)
  const modify = vi.spyOn(cfg, 'modify')
  const command = (group = 101, bot = 901) => {
    const send = vi.fn()
    const reply = vi.fn<NonNullable<MessageEvent['reply']>>(message => { trace.push('reply'); return send(message) })
    const event = { group_id: group, self_id: bot, group_name: '测试群', reply }
    const push = platform === 'bilibili' ? new Bilibilipush(event) : new DouYinpush(event)
    const list = vi.spyOn(push, 'renderPushList').mockImplementation(async () => { trace.push('render') })
    const setting = () => push instanceof Bilibilipush ? push.setting(card) : push.settingBySecUid('author-A')
    return { setting, push, list, send, reply }
  }
  const raw = () => fs.readFileSync(file, 'utf8')
  return { cfg, file, raw, disk: (): unknown => YAML.parse(raw()), trace, db, control, saves, modify, command }
}

async function isolated (
  platform: Platform, groups: string[], run: (test: ReturnType<typeof scenario>) => Promise<void>, dbGroups = groups
) {
  const parent = resolve(tmpdir())
  const root = await mkdtemp(join(parent, 'kkk-sub-write-'))
  if (dirname(resolve(root)) !== parent || !/^kkk-sub-write-[\w-]{6}$/.test(basename(root))) {
    throw new Error(`拒绝清理非本例临时目录：${root}`)
  }
  let cfg: Cfg | undefined
  try {
    cfg = new Cfg(root)
    await cfg.closeWatchers()
    external.cfg = cfg
    const config = join(root, 'config')
    await cp(join(process.cwd(), 'tests/fixtures/config'), config, { recursive: true })
    const file = join(config, 'config/pushlist.yaml')
    await writeFile(file, YAML.stringify(documentFor(platform, groups)))
    await writeFile(join(config, 'default_config/pushlist.yaml'), 'bilibili: []\ndouyin: []\n')
    await writeFile(join(config, `config/${platform}.yaml`), 'push:\n  switch: false\n')
    await run(scenario(platform, cfg, file, dbGroups))
  } finally {
    try {
      await cfg?.closeWatchers()
    } finally {
      vi.restoreAllMocks()
      vi.resetAllMocks()
      external.cfg = undefined
      await rm(root, { recursive: true, force: true })
    }
  }
}

describe.each(['bilibili', 'douyin'] as const)('%s 订阅保存', platform => {
  const success = (intent: Intent) => `群：测试群(101)\n${intent === '添加' ? '添加' : '删除'}成功！甲\n${platform === 'bilibili' ? 'UID：73' : '抖音号：short-A'}`
  const reminder = `请发送「#kkk设置${platform === 'bilibili' ? 'B站' : '抖音'}推送开启」以进行推送`

  it.each(intents)('A1 %s 拒写不获取 DB、不对账、不发成功', async intent => {
    const initial = intent === '退订' ? [target, other] : [other]
    await isolated(platform, initial, async test => {
      const before = test.raw()
      test.saves.mockReturnValue(false)
      const cmd = test.command()
      await cmd.setting()
      expect(test.saves).toHaveBeenCalledTimes(1)
      expect(test.trace).toEqual(['reply'])
      expect(cmd.reply.mock.calls).toEqual([[saveFailed]])
      expect(external.getBilibiliDB).not.toHaveBeenCalled()
      expect(external.getDouyinDB).not.toHaveBeenCalled()
      expect(test.db.sync).not.toHaveBeenCalled()
      expect(cmd.list).not.toHaveBeenCalled()
      expect(test.db.cache).toEqual(new Set(intent === '退订' ? ['101', '202'] : ['202']))
      expect(test.raw()).toBe(before)
    })
  })

  it.each(['写前异常', '坏 YAML'])('A2 %s 经真实 update 返回 false，原字节不变', async failure => {
    await isolated(platform, [other], async test => {
      const bad = failure === '坏 YAML'
      const before = bad ? Buffer.from(`${platform}: [broken\n`) : fs.readFileSync(test.file)
      const writeFixture = fs.writeFileSync
      if (bad) test.control.beforeSave = () => writeFixture(test.file, before)
      const set = vi.spyOn(YamlReader.prototype, 'set')
      const write = vi.spyOn(YamlReader.prototype, 'write')
      const leaf = vi.spyOn(fs, 'writeFileSync').mockImplementation(path => {
        expect(path).toBe(test.file)
        throw Object.assign(new Error('写前拒绝'), { code: 'EACCES' })
      })
      await test.command().setting()
      expect(test.saves.mock.results).toEqual([{ type: 'return', value: false }])
      for (const step of [set, write, leaf]) expect(step).toHaveBeenCalledTimes(bad ? 0 : 1)
      if (!bad) expect(leaf.mock.calls[0]?.[0]).toBe(test.file)
      expect(fs.readFileSync(test.file)).toEqual(before)
    })
  })

  it.each(intents)('A3 %s 保存完成 → DB 操作完成 → 回复 → 列表', async intent => {
    await isolated(platform, intent === '添加' ? [] : [other, target], async test => {
      const cmd = test.command()
      await cmd.setting()
      const add = intent === '添加'
      const steps = add ? ['subscribe', 'subscribed', 'reply', 'reply'] : ['unsubscribe', 'unsubscribed', 'reply']
      expect(test.trace).toEqual(['saved', 'getter', 'init', 'query', ...steps, 'render'])
      expect(cmd.reply.mock.calls).toEqual(add ? [[success(intent)], [reminder]] : [[success(intent)]])
      expect(test.disk()).toEqual(documentFor(platform, add ? [target] : [other]))
      expect(test.db.relations).toEqual(new Set(add ? ['101'] : ['202']))
      expect(test.saves).toHaveBeenCalledTimes(1)
    })
  })

  it.each([
    { label: '最后一群退出', initial: [target], latest: undefined, expected: [], intent: '退订' },
    { label: '作者已删', initial: [target], latest: [], expected: [], intent: '退订' },
    { label: '本群已删，仍有别群', initial: [target, other], latest: [other], expected: [other], intent: '退订' },
    { label: '本群已加，保留原机器人', initial: [other], latest: [other, '101:999'], expected: [other, '101:999'], intent: '添加' }
  ] as const)('A4/A6 $label，仍执行最初意图', async ({ initial, latest, expected, intent }) => {
    await isolated(platform, [...initial], async test => {
      const latestDocument = (groups: string[]) => ({
        bilibili: [],
        douyin: [],
        [platform]: groups.length ? [{ ...entry(platform, groups), switch: false, remark: '更新的备注', pushTypes: ['live'] }] : []
      })
      if (latest) test.control.beforeSave = () => fs.writeFileSync(test.file, YAML.stringify(latestDocument([...latest])))
      const cmd = test.command()
      await cmd.setting()
      expect(test.disk()).toEqual(latestDocument([...expected]))
      expect(cmd.reply.mock.calls).toEqual(intent === '添加' ? [[success(intent)], [reminder]] : [[success(intent)]])
      expect(cmd.list).toHaveBeenCalledTimes(1)
      expect(test.saves).toHaveBeenCalledTimes(1)
      expect(test.modify).not.toHaveBeenCalled()
      if (latest) {
        delete test.control.beforeSave
        const [name, key, mutate] = test.saves.mock.calls[0]
        expect(test.cfg.update(name, key, mutate)).toBe(true)
        expect(test.disk()).toEqual(latestDocument([...expected]))
      }
    })
  })

  it('A4 同群双机器人退订一次，YAML 仅留 202，原列表对账不重订 101', async () => {
    await isolated(platform, [target, '101:999', other], async test => {
      const expected = documentFor(platform, [other])
      const cmd = test.command()
      cmd.list.mockRestore()
      await cmd.setting()
      expect(test.disk()).toEqual(expected)
      expect(test.db.sync).toHaveBeenCalledExactlyOnceWith(expected[platform])
      expect(test.trace.filter(step => step === 'unsubscribe')).toHaveLength(1)
      expect(test.trace).not.toContain('subscribe')
      expect(test.db.relations).toEqual(new Set(['202']))
    })
  })

  it.each(intents)('A4 已有作者%s群时只改群列表，保留自定义订阅字段', async intent => {
    const add = intent === '添加'
    const initial = add ? [other] : [target, other]
    await isolated(platform, initial, async test => {
      const author = {
        ...(platform === 'bilibili'
          ? { host_mid: 73, pushTypes: ['draw'] }
          : { sec_uid: 'author-A', short_id: 'saved-short-A', pushTypes: ['favorite'] }),
        switch: false,
        remark: '自定义备注',
        filterMode: 'whitelist',
        Keywords: ['关键词甲'],
        Tags: ['标签乙']
      }
      const document = (groups: string[]) => ({
        bilibili: [], douyin: [], [platform]: [{ ...author, group_id: groups }]
      })
      await writeFile(test.file, YAML.stringify(document(initial)))
      await test.command().setting()
      expect(test.disk()).toEqual(document(add ? [other, target] : [other]))
    })
  })

  it.each(intents)('A4 %s 的 DB 关系已达标，仍保存并回复成功', async intent => {
    const add = intent === '添加'
    const dbGroups = add ? [other, target] : [other]
    await isolated(platform, add ? [other] : [other, target], async test => {
      const cmd = test.command()
      await cmd.setting()
      expect(test.disk()).toEqual(documentFor(platform, dbGroups))
      expect(test.db.relations).toEqual(new Set(add ? ['101', '202'] : ['202']))
      expect(cmd.reply.mock.calls).toEqual(add ? [[success(intent)], [reminder]] : [[success(intent)]])
      expect(cmd.list).toHaveBeenCalledTimes(1)
      expect(test.trace.filter(step => step === 'subscribe')).toHaveLength(0)
      expect(test.trace.filter(step => step === 'unsubscribe')).toHaveLength(0)
    }, dbGroups)
  })

  it('A5 两群交错订阅同一作者，保留原群和三个机器人身份', async () => {
    await isolated(platform, ['303:903'], async test => {
      const reached = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      test.db.control.beforeWrite = async group => {
        if (group !== '101') return
        reached.resolve()
        await release.promise
      }
      const first = test.command().setting()
      try {
        await Promise.race([reached.promise, first.then(() => { throw new Error('未经过第一群的写入点') })])
        await test.command(202, 902).setting()
      } finally {
        reached.resolve()
        release.resolve()
        await first
      }
      const disk: unknown = test.disk()
      expect(disk).toEqual({
        bilibili: [],
        douyin: [],
        [platform]: [{ ...entry(platform, []), group_id: expect.arrayContaining(['303:903', target, other]) }]
      })
      expect(test.cfg.pushlist[platform]?.[0]?.group_id).toHaveLength(3)
      expect(test.db.relations).toEqual(new Set(['101', '202', '303']))
      expect(test.saves).toHaveBeenCalledTimes(2)
      expect(test.modify).not.toHaveBeenCalled()
    })
  })

  describe.each(intents)('A7/A8 %s', intent => {
    const add = intent === '添加'
    const cases = faults.map(fault => ({ fault, last: false }))
    if (!add) cases.push({ fault: 'query', last: true }, { fault: 'partial', last: true })
    it.each(cases)('$fault 故障，最后一群=$last；只用原列表恢复', async ({ fault, last }) => {
      const initial = add ? [other] : last ? [target] : [other, target]
      const expected = documentFor(platform, add ? [other, target] : last ? [] : [other])
      await isolated(platform, initial, async test => {
        const cmd = test.command()
        const writes = vi.spyOn(YamlReader.prototype, 'write')
        test.db.control.fault = fault
        await expect(cmd.setting()).rejects.toBe(test.db.cause)
        expect(test.disk()).toEqual(expected)
        expect(cmd.reply.mock.calls).toEqual([[dbFailed]])
        expect(cmd.list).not.toHaveBeenCalled()
        expect(test.db.sync).not.toHaveBeenCalled()
        expect(test.saves).toHaveBeenCalledTimes(1)
        expect(writes).toHaveBeenCalledTimes(1)
        const targetOp = add ? 'subscribe' : 'unsubscribe'
        expect(test.trace.filter(step => step === targetOp)).toHaveLength(fault === 'write' || fault === 'partial' ? 1 : 0)
        expect(test.trace).not.toContain(add ? 'unsubscribe' : 'subscribe')
        expect(test.db.relations.has('101')).toBe(!add && fault !== 'partial')
        expect(test.db.cache.has('101')).toBe(!add && fault !== 'partial')
        if (add) expect(test.db.groups.has('101')).toBe(fault === 'partial')
        const saved = test.raw()

        delete test.db.control.fault
        cmd.list.mockRestore()
        await cmd.push.renderPushList()
        expect(test.db.sync).toHaveBeenCalledExactlyOnceWith(expected[platform])
        expect(test.trace.slice(-3)).toEqual(['getter', 'list:101', 'reply'])
        expect(test.db.relations).toEqual(new Set(add ? ['101', '202'] : last ? [] : ['202']))
        if (add) expect(test.db.groups.get('101')).toBe('901')
        if (!last) expect(test.db.groups.get('202')).toBe('902')
        expect(test.db.cache).toEqual(new Set(last ? [] : ['202']))
        expect(test.db.records).toEqual(new Set(last ? [] : [test.db.table, 'FilterWords', 'FilterTags']))
        expect(test.saves).toHaveBeenCalledTimes(1)
        expect(writes).toHaveBeenCalledTimes(1)
        expect(test.raw()).toBe(saved)
      })
    })
  })

  it('A7 同步提示发送也失败时仍抛出原 DB 异常', async () => {
    await isolated(platform, [], async test => {
      const cmd = test.command()
      test.db.control.fault = 'getter'
      cmd.send.mockRejectedValueOnce(new Error('反馈发送失败'))
      await expect(cmd.setting()).rejects.toBe(test.db.cause)
      expect(cmd.reply.mock.calls).toEqual([[dbFailed]])
      expect(test.disk()).toEqual(documentFor(platform, [target]))
      expect(cmd.list).not.toHaveBeenCalled()
    })
  })

  it.each(['回复拒绝', '宿主返回失败', '列表失败'])('A9 %s 不回滚、不补发、不误报保存失败', async failure => {
    await isolated(platform, [target, other], async test => {
      const cmd = test.command()
      const cause = new Error(failure)
      const writes = vi.spyOn(YamlReader.prototype, 'write')
      if (failure === '回复拒绝') cmd.send.mockRejectedValueOnce(cause)
      if (failure === '宿主返回失败') cmd.send.mockResolvedValueOnce(false)
      if (failure === '列表失败') cmd.list.mockRejectedValueOnce(cause)
      const result = cmd.setting()
      if (failure === '宿主返回失败') await expect(result).resolves.toBeUndefined()
      else await expect(result).rejects.toBe(cause)
      expect(cmd.reply.mock.calls).toEqual([[success('退订')]])
      expect(cmd.list).toHaveBeenCalledTimes(failure === '回复拒绝' ? 0 : 1)
      expect(test.disk()).toEqual(documentFor(platform, [other]))
      expect(test.saves).toHaveBeenCalledTimes(1)
      expect(writes).toHaveBeenCalledTimes(1)
      expect(test.db.relations).toEqual(new Set(['202']))
      expect(test.db.cache).toEqual(new Set(['202']))
      expect(test.trace.filter(step => step === 'unsubscribe')).toHaveLength(1)
      expect(test.trace).not.toContain('subscribe')
    })
  })
})
