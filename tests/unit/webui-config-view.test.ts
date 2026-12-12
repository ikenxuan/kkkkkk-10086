import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, describe, expect, it, vi } from 'vitest'
import YAML from 'yaml'

import { Cfg } from '@/module/utils/config/Config'
import {
  applyConfigPatch,
  buildConfigView,
  LOCAL_ALLOWED_FIELDS,
  planConfigPatch
} from '@/module/webui/config-view'

import upstreamPaths from '../fixtures/webui/upstream-config-paths.json'

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url))
const CONFIG_FILES = [
  'app.yaml',
  'bilibili.yaml',
  'cookies.yaml',
  'douyin.yaml',
  'kuaishou.yaml',
  'pushlist.yaml',
  'request.yaml',
  'upload.yaml',
  'xiaohongshu.yaml'
]

const tempRoots: string[] = []
const createdCfgs: Cfg[] = []

const createTestRoot = async (): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), 'kkk-webui-cfg-'))
  tempRoots.push(root)
  const defDir = join(root, 'config', 'default_config')
  const userDir = join(root, 'config', 'config')
  await mkdir(defDir, { recursive: true })
  await mkdir(userDir, { recursive: true })

  for (const file of CONFIG_FILES) {
    const content = await readFile(join(REPO_ROOT, 'config', 'default_config', file), 'utf8')
    await writeFile(join(defDir, file), content, 'utf8')
    await writeFile(join(userDir, file), content, 'utf8')
  }
  return root
}

const createCfg = (root: string): Cfg => {
  const cfg = new Cfg(root)
  createdCfgs.push(cfg)
  return cfg
}

const createEmptyDbDeps = () => ({
  getDouyinDB: vi.fn(async () => ({
    getFilterWords: vi.fn(async () => []),
    getFilterTags: vi.fn(async () => []),
    getDouyinUser: vi.fn(async () => ({ filterMode: 'blacklist' as const }))
  })),
  getBilibiliDB: vi.fn(async () => ({
    getFilterWords: vi.fn(async () => []),
    getFilterTags: vi.fn(async () => []),
    getOrCreateBilibiliUser: vi.fn(async () => ({ filterMode: 'blacklist' as const }))
  }))
})

afterEach(async () => {
  for (const cfg of createdCfgs.splice(0)) {
    await cfg.closeWatchers()
  }
  for (const root of tempRoots.splice(0)) {
    await rm(root, { recursive: true, force: true })
  }
})

describe('webui/config-view', () => {
  it('读侧：直接读取 request.yaml 代理原形并将 port 转为 number', async () => {
    const root = await createTestRoot()
    const cfg = createCfg(root)
    expect(cfg.modifyLeaves('request', [
      ['proxy.switch', true],
      ['proxy.host', '127.0.0.1'],
      ['proxy.port', '7890'],
      ['proxy.protocol', 'http'],
      ['proxy.auth.username', 'demo-user'],
      ['proxy.auth.password', 'demo-pass']
    ])).toBe(true)

    const view = await buildConfigView({ cfg, ...createEmptyDbDeps(), version: '1.0.0', channel: 'dev' })
    expect(view.amagi.proxy).toEqual({
      switch: true,
      host: '127.0.0.1',
      port: 7890,
      protocol: 'http',
      auth: { username: 'demo-user', password: 'demo-pass' }
    })
  })

  it('读侧：隐藏 APIServerAuthKey 与 bilibiliRefreshToken，并区分 app.videoTool 与 local.app.videoTool', async () => {
    const root = await createTestRoot()
    const cfg = createCfg(root)
    expect(cfg.modifyLeaves('app', [
      ['defaulttool', false],
      ['videoTool', true],
      ['APIServerAuthKey', 'placeholder-key']
    ])).toBe(true)
    expect(cfg.ModifyPro('cookies', {
      bilibili: 'SESSDATA=placeholder',
      bilibiliRefreshToken: 'placeholder-refresh'
    })).toBe(true)

    const view = await buildConfigView({ cfg, ...createEmptyDbDeps(), version: '1.0.0', channel: 'dev' })
    expect(view.app.videoTool).toBe(false)
    expect(view.local.app?.videoTool).toBe(true)
    expect('APIServerAuthKey' in view.app).toBe(false)
    expect(view.local.app && 'APIServerAuthKey' in view.local.app).toBe(false)
    expect(view.meta.authKeySet).toBe(true)
    expect(view.amagi.cookies.bilibili).toBe('SESSDATA=placeholder')
    expect('bilibiliRefreshToken' in view.amagi.cookies).toBe(false)
    expect(view.local.cookies).toBeUndefined()
  })

  it('读侧：包含 a3b93b28 新增的 app.cache 9 项与 forwardAuthor 3 项', async () => {
    const root = await createTestRoot()
    const cfg = createCfg(root)
    const view = await buildConfigView({ cfg, ...createEmptyDbDeps(), version: '1.0.0', channel: 'dev' })

    const cacheKeys = [
      'orphanHours',
      'legacyHours',
      'mediaMinutes',
      'maxFiles',
      'maxSizeMB',
      'sweepMinutes',
      'debugHours',
      'debugMaxFiles',
      'debugMaxSizeMB'
    ]
    for (const key of cacheKeys) {
      expect(LOCAL_ALLOWED_FIELDS.has(`app.cache.${key}`)).toBe(true)
    }
    expect(LOCAL_ALLOWED_FIELDS.has('app.forwardAuthorMode')).toBe(true)
    expect(LOCAL_ALLOWED_FIELDS.has('app.forwardAuthorAccount')).toBe(true)
    expect(LOCAL_ALLOWED_FIELDS.has('app.forwardAuthorNickname')).toBe(true)

    expect(view.local.app?.cache).toBeDefined()
    expect(view.local.app && 'forwardAuthorMode' in view.local.app).toBe(true)
  })

  it('读侧：pushlist 合并数据库过滤字段、兼容仅 short_id 的抖音条目并将 getter 失败原样抛出', async () => {
    const root = await createTestRoot()
    await writeFile(join(root, 'config', 'config', 'pushlist.yaml'), YAML.stringify({
      douyin: [{ switch: true, short_id: '123456', group_id: ['10000'] }],
      bilibili: null
    }))
    const cfg = createCfg(root)
    const getFilterWords = vi.fn(async () => ['kw1'])
    const getFilterTags = vi.fn(async () => ['tag1'])
    const getDouyinUser = vi.fn(async () => ({ filterMode: 'whitelist' as const }))

    const view = await buildConfigView({
      cfg,
      getDouyinDB: async () => ({ getFilterWords, getFilterTags, getDouyinUser }),
      getBilibiliDB: async () => ({
        getFilterWords: vi.fn(async () => []),
        getFilterTags: vi.fn(async () => []),
        getOrCreateBilibiliUser: vi.fn(async () => ({ filterMode: 'blacklist' as const }))
      }),
      version: '1.0.0',
      channel: 'dev'
    })

    expect(getFilterWords).toHaveBeenCalledWith(undefined)
    expect(getFilterTags).toHaveBeenCalledWith(undefined)
    expect(getDouyinUser).toHaveBeenCalledWith(undefined)
    expect(view.pushlist.douyin[0]).toMatchObject({ filterMode: 'whitelist', Keywords: ['kw1'], Tags: ['tag1'] })
    expect(view.pushlist.bilibili).toEqual([])

    const failure = new Error('SQLITE_CANTOPEN')
    const getBilibiliDB = vi.fn(async () => ({}))
    await expect(buildConfigView({
      cfg,
      getDouyinDB: async () => { throw failure },
      getBilibiliDB,
      version: '1.0.0',
      channel: 'dev'
    })).rejects.toBe(failure)
    expect(getBilibiliDB).not.toHaveBeenCalled()
  })

  it('写侧契约：旧上游 43958528 全部 112 条路径逐条核验能翻与显式不收', () => {
    expect(upstreamPaths.entries).toHaveLength(112)
    for (const entry of upstreamPaths.entries) {
      const plan = planConfigPatch([{ path: entry.path, value: entry.sample ?? '' }])
      if (entry.expected === 'accepted') {
        expect(plan.ok, `期望接收路径 ${entry.path.join('.')}`).toBe(true)
      } else {
        expect(plan.ok, `期望拒绝路径 ${entry.path.join('.')}`).toBe(false)
      }
    }
  })

  it('写侧：videoTool/defaulttool 映射、local.app.videoTool 同义镜像、proxy.port 转字符串与 sendbase64 联动', async () => {
    const root = await createTestRoot()
    const cfg = createCfg(root)

    const res = await applyConfigPatch([
      { path: ['app', 'videoTool'], value: false },
      { path: ['local', 'app', 'videoTool'], value: false },
      { path: ['amagi', 'proxy', 'port'], value: 8080 },
      { path: ['app', 'videoSendMode'], value: 'base64' },
      { path: ['douyin', 'switch'], value: false },
      { path: ['douyin', 'maxAutoVideoSize'], value: 0 },
      { path: ['local', 'douyin', 'douyinCdnProbe'], value: true },
      { path: ['local', 'app', 'cache', 'orphanHours'], value: 48 },
      { path: ['local', 'app', 'forwardAuthorMode'], value: 'custom' },
      { path: ['local', 'app', 'forwardAuthorAccount'], value: '123456' },
      { path: ['local', 'app', 'forwardAuthorNickname'], value: '测试署名' }
    ], { cfg, ...createEmptyDbDeps(), version: '1.0.0', channel: 'dev' })

    expect(res.ok).toBe(true)

    const appYaml = YAML.parse(await readFile(join(root, 'config', 'config', 'app.yaml'), 'utf8'))
    expect(appYaml.defaulttool).toBe(false)
    expect(appYaml.videoTool).toBe(false)
    expect(appYaml.videotool).toBe(false)
    expect(appYaml.cache.orphanHours).toBe(48)
    expect(appYaml.forwardAuthorMode).toBe('custom')
    expect(appYaml.forwardAuthorAccount).toBe('123456')
    expect(appYaml.forwardAuthorNickname).toBe('测试署名')

    const reqYaml = YAML.parse(await readFile(join(root, 'config', 'config', 'request.yaml'), 'utf8'))
    expect(reqYaml.proxy.port).toBe('8080')

    const uploadYaml = YAML.parse(await readFile(join(root, 'config', 'config', 'upload.yaml'), 'utf8'))
    expect(uploadYaml.videoSendMode).toBe('base64')
    expect(uploadYaml.sendbase64).toBe(true)

    const douyinYaml = YAML.parse(await readFile(join(root, 'config', 'config', 'douyin.yaml'), 'utf8'))
    expect(douyinYaml.switch).toBe(false)
    expect(douyinYaml.douyintool).toBe(false)
    expect(douyinYaml.maxAutoVideoSize).toBe(0)
    expect(douyinYaml.douyinCdnProbe).toBe(true)
  })

  it('写侧：拒绝旧同义键、APIServerAuthKey 与 bilibiliRefreshToken，任意一条失败整批不写', async () => {
    const root = await createTestRoot()
    const cfg = createCfg(root)
    const beforeApp = await readFile(join(root, 'config', 'config', 'app.yaml'), 'utf8')

    for (const badPath of [
      ['local', 'douyin', 'douyintool'],
      ['local', 'app', 'APIServerAuthKey'],
      ['app', 'APIServerAuthKey'],
      ['amagi', 'cookies', 'bilibiliRefreshToken'],
      ['local', 'cookies', 'bilibiliRefreshToken']
    ]) {
      const res = await applyConfigPatch([
        { path: ['app', 'priority'], value: 200 },
        { path: badPath, value: 'x' }
      ], { cfg, ...createEmptyDbDeps(), version: '1.0.0', channel: 'dev' })
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.status).toBe(400)
    }

    expect(await readFile(join(root, 'config', 'config', 'app.yaml'), 'utf8')).toBe(beforeApp)
  })

  it('写盘层：损坏 YAML 拒写返回 false 且跨文件部分失败返回 207', async () => {
    const root = await createTestRoot()
    const brokenUpload = 'videoSendMode: [broken\n'
    await writeFile(join(root, 'config', 'config', 'upload.yaml'), brokenUpload, 'utf8')
    const cfg = createCfg(root)

    const res = await applyConfigPatch([
      { path: ['app', 'priority'], value: 321 },
      { path: ['app', 'videoSendMode'], value: 'base64' }
    ], { cfg, ...createEmptyDbDeps(), version: '1.0.0', channel: 'dev' })

    expect(res.ok).toBe(false)
    if (!res.ok && res.status === 207) {
      expect(res.results).toEqual([
        { file: 'app', success: true },
        { file: 'upload', success: false, message: '写入 upload.yaml 失败' }
      ])
    } else {
      expect.unreachable('应返回 207 部分失败')
    }
    expect(await readFile(join(root, 'config', 'config', 'upload.yaml'), 'utf8')).toBe(brokenUpload)
  })
})
