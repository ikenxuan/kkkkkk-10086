import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { listDisposers, runDisposers } from '../../src/module/hot-reload/index'
import {
  buildEpisodeKeyboardRows,
  buildEpisodeSelectionText,
  canRecallSelectionMessage,
  chineseToArabic,
  createEpisodeSession,
  endEpisodeSession,
  EPISODE_SELECTION_TIMEOUT_TEXT,
  EPISODE_SELECTION_TTL_SECONDS,
  episodeSelectionOwner,
  episodeSelectionScope,
  EpisodeSession,
  getEpisodePage,
  getEpisodeSession,
  isEpisodeSelectionCooldownExempt,
  isEpisodeSelectionOwner,
  notifyEpisodeSelectionTimeout,
  parseEpisodeButtonCommand,
  parseEpisodeNumber,
  parseEpisodePageAction,
  resolveSelectionMode,
  touchEpisodeSession,
  type CreateEpisodeSessionOptions,
  type EpisodeEntry
} from '../../src/module/platform/common/episode-selection'

const SCOPE = 'bot:group:g'

/** 展示顺序：`newestFirst` 时 N..1，否则 1..N */
const episodes = (count: number, newestFirst = false): EpisodeEntry[] =>
  Array.from({ length: count }, (_, index) => {
    const episode = newestFirst ? count - index : index + 1
    return { episode, target: `ep${episode}` }
  })

const session = (overrides: Partial<CreateEpisodeSessionOptions> = {}): EpisodeSession =>
  createEpisodeSession({
    scope: SCOPE,
    platform: 'bilibili',
    title: '测试番剧',
    mode: 'button',
    ownerId: undefined,
    forceBurnDanmaku: false,
    episodes: episodes(45),
    renderPage: async page => [{ type: 'image', file: `poster-${page}` }],
    compose: (poster, page) => [...poster, { type: 'text', text: `page ${page}` }],
    ...overrides
  })

describe('chineseToArabic', () => {
  it.each([
    ['一', 1],
    ['十', 10],
    ['十二', 12],
    ['二十', 20],
    ['九十八', 98],
    ['一百零五', 105],
    ['一百二十', 120]
  ])('%s → %i', (input, expected) => {
    expect(chineseToArabic(input)).toBe(expected)
  })
})

describe('parseEpisodeNumber', () => {
  it.each([
    ['第12集', 12],
    ['第 12 集', 12],
    ['第十二集', 12],
    ['#第3集', 3],
    ['12', 12],
    ['012', 12],
    ['12集', 12],
    ['十二', 12],
    ['  7  ', 7]
  ])('%s → %i', (input, expected) => {
    expect(parseEpisodeNumber(input)).toBe(expected)
  })

  it.each(['', '第几集', '12个', '第0集', '0', 'https://www.bilibili.com/bangumi/play/ep12', '我想看第三集', '第12页'])(
    '%j → null',
    input => {
      expect(parseEpisodeNumber(input)).toBeNull()
    }
  )
})

describe('parseEpisodePageAction', () => {
  it.each(['上一页', '上页'])('%s → prev', input => {
    expect(parseEpisodePageAction(input)).toEqual({ type: 'prev' })
  })

  it.each(['下一页', '下页'])('%s → next', input => {
    expect(parseEpisodePageAction(input)).toEqual({ type: 'next' })
  })

  it.each(['第2页', '2页', '第二页', 'page:2', 'page: 2'])('%s → page 2', input => {
    expect(parseEpisodePageAction(input)).toEqual({ type: 'page', page: 2 })
  })

  it.each(['2', '第0页', '下一集', '第2集', ''])('%j → null（单个数字仍是集号）', input => {
    expect(parseEpisodePageAction(input)).toBeNull()
  })
})

describe('parseEpisodeButtonCommand', () => {
  it('集号动作：阿拉伯数字与中文都认', () => {
    expect(parseEpisodeButtonCommand('#kkk选集 AbCdEf12 3')).toEqual({ token: 'AbCdEf12', action: { type: 'episode', episode: 3 } })
    expect(parseEpisodeButtonCommand('#kkk选集 AbCdEf12 第三集')).toEqual({ token: 'AbCdEf12', action: { type: 'episode', episode: 3 } })
  })

  it('翻页动作：page:N 与 page: N', () => {
    expect(parseEpisodeButtonCommand('#kkk选集 AbCdEf12 page:2')).toEqual({ token: 'AbCdEf12', action: { type: 'page', page: 2 } })
    expect(parseEpisodeButtonCommand('#kkk选集 AbCdEf12 page: 2')).toEqual({ token: 'AbCdEf12', action: { type: 'page', page: 2 } })
  })

  it('没带动作是 undefined，动作格式不对是 null', () => {
    expect(parseEpisodeButtonCommand('#kkk选集 AbCdEf12')).toEqual({ token: 'AbCdEf12', action: undefined })
    expect(parseEpisodeButtonCommand('#kkk选集 AbCdEf12 abc')).toEqual({ token: 'AbCdEf12', action: null })
    expect(parseEpisodeButtonCommand('#kkk选集 AbCdEf12 page:0')).toEqual({ token: 'AbCdEf12', action: null })
  })

  it.each(['#kkk选集 short 3', '#kkk选集 AbCdEf123 3', '#选集 AbCdEf12 3', 'kkk选集 AbCdEf12 3', '第3集', '#kkk选集 AbCdEf12 3\n第5集'])(
    '%j → null',
    input => {
      expect(parseEpisodeButtonCommand(input)).toBeNull()
    }
  )
})

describe('episodeSelectionScope', () => {
  it('群按群、私聊按人', () => {
    expect(episodeSelectionScope({ self_id: 'bot', group_id: 'g', user_id: 'u', isGroup: true } as never)).toBe('bot:group:g')
    expect(episodeSelectionScope({ self_id: 'bot', user_id: 'u' })).toBe('bot:private:u')
  })

  it('只有 group_id、还没挂 isGroup 的事件（checkLimit 时的形状）也判成群', () => {
    expect(episodeSelectionScope({ self_id: 'bot', group_id: 'g', user_id: 'u' })).toBe('bot:group:g')
  })

  it('QQBot 回调合成的点击与同群普通消息算出同一个 scope', () => {
    // 字段照 QQBot-Plugin adapter/message.js:143/:167 与 pick.js:432-441 的拼法
    const callback = {
      post_type: 'message',
      message_type: 'group',
      sub_type: 'callback',
      self_id: 'qqbot1',
      user_id: 'qqbot1:OPERATOR_OPENID',
      group_id: 'qqbot1:GROUP_OPENID',
      message: [{ type: 'text', text: '#kkk选集 AbCdEf12 3' }],
      raw_message: '#kkk选集 AbCdEf12 3'
    }
    const ordinary = { ...callback, sub_type: 'normal', user_id: 'qqbot1:MEMBER_OPENID', raw_message: '第3集' }
    expect(episodeSelectionScope(callback)).toBe(episodeSelectionScope(ordinary))
  })
})

describe('episodeSelectionOwner', () => {
  it('字符串原样、数字转字符串', () => {
    expect(episodeSelectionOwner({ user_id: 'bot:u1' })).toBe('bot:u1')
    expect(episodeSelectionOwner({ user_id: 200 })).toBe('200')
  })

  it.each([undefined, null, ''])('user_id 为 %j → undefined', userId => {
    expect(episodeSelectionOwner({ user_id: userId })).toBeUndefined()
  })
})

describe('isEpisodeSelectionOwner', () => {
  it('发起人相同 true、不同 false', () => {
    const owned = session({ ownerId: 'bot:u1' })
    expect(isEpisodeSelectionOwner(owned, { user_id: 'bot:u1' })).toBe(true)
    expect(isEpisodeSelectionOwner(owned, { user_id: 'bot:u2' })).toBe(false)
    expect(isEpisodeSelectionOwner(owned, {})).toBe(false)
  })

  it('会话没有发起人时谁都放行', () => {
    const unowned = session()
    expect(isEpisodeSelectionOwner(unowned, { user_id: 'anyone' })).toBe(true)
    expect(isEpisodeSelectionOwner(unowned, {})).toBe(true)
  })
})

describe('resolveSelectionMode', () => {
  it('只有 QQBot 群是按钮', () => {
    expect(resolveSelectionMode('QQBot', { isGroup: true })).toBe('button')
  })

  it('QQBot 私聊、QQBot 频道、ICQQ 群都是文字', () => {
    expect(resolveSelectionMode('QQBot', { isGroup: false })).toBe('text')
    // 频道消息 message_type 是 guild，宿主不给 isGroup
    expect(resolveSelectionMode('QQBot', {})).toBe('text')
    expect(resolveSelectionMode('ICQQ', { isGroup: true })).toBe('text')
  })
})

describe('会话表', () => {
  it('token 是 8 位 base64url', () => {
    expect(session().token).toMatch(/^[A-Za-z0-9_-]{8}$/)
  })

  it('forceBurnDanmaku 原样挂到会话上，选中那集沿用它', () => {
    expect(session({ forceBurnDanmaku: true }).forceBurnDanmaku).toBe(true)
    expect(session().forceBurnDanmaku).toBe(false)
  })

  it('scope 不符、已结束、过期都读不到；过期那次顺手删掉表项', () => {
    const now = 1_000_000
    const live = session({ now })
    expect(getEpisodeSession(live.token, SCOPE, now)).toBe(live)
    expect(getEpisodeSession(live.token, 'bot:group:other', now)).toBeUndefined()

    const expiring = session({ now })
    expect(getEpisodeSession(expiring.token, SCOPE, now + 120_000)).toBeUndefined()
    // 删掉之后，哪怕时钟倒回去也读不到了
    expect(getEpisodeSession(expiring.token, SCOPE, now)).toBeUndefined()

    const ended = session({ now })
    ended.ended = true
    expect(getEpisodeSession(ended.token, SCOPE, now)).toBeUndefined()
  })

  it('touchEpisodeSession 从现在起续满 120 秒', () => {
    const now = 1_000_000
    const live = session({ now })
    expect(touchEpisodeSession(live.token, SCOPE, now + 100_000)).toBe(true)
    expect(getEpisodeSession(live.token, SCOPE, now + 200_000)).toBe(live)
    expect(getEpisodeSession(live.token, SCOPE, now + 220_000)).toBeUndefined()
    expect(touchEpisodeSession(live.token, SCOPE, now + 220_000)).toBe(false)
  })

  it('endEpisodeSession 第一次 true、第二次 false，结束后海报缓存已清', async () => {
    const live = session()
    await live.buildReply(1)
    expect(live.posters.size).toBe(1)

    expect(endEpisodeSession(live.token, SCOPE)).toBe(true)
    expect(endEpisodeSession(live.token, SCOPE)).toBe(false)
    expect(live.ended).toBe(true)
    expect(live.posters.size).toBe(0)
    expect(getEpisodeSession(live.token, SCOPE)).toBeUndefined()
  })

  it('scope 不符时 endEpisodeSession 不结束会话', () => {
    const live = session()
    expect(endEpisodeSession(live.token, 'bot:group:other')).toBe(false)
    expect(getEpisodeSession(live.token, SCOPE)).toBe(live)
  })

  it('建第 501 个时最旧的被删，连同它的海报，并标成已结束', async () => {
    const now = 1_000_000
    const first = session({ now })
    await first.buildReply(1)
    const second = session({ now })
    for (let index = 2; index < 500; index++) session({ now })
    expect(getEpisodeSession(first.token, SCOPE, now)).toBe(first)

    session({ now })
    expect(getEpisodeSession(first.token, SCOPE, now)).toBeUndefined()
    expect(first.posters.size).toBe(0)
    expect(first.ended).toBe(true)
    expect(getEpisodeSession(second.token, SCOPE, now)).toBe(second)
  })

  it('建会话时清掉过期项', () => {
    const now = 1_000_000
    const stale = session({ now })
    session({ now: now + 120_000 })
    // 若没被清，倒回 now 去读仍能拿到它
    expect(getEpisodeSession(stale.token, SCOPE, now)).toBeUndefined()
  })

  it('读别的会话时顺手清掉过期会话，连同它的海报', async () => {
    const stale = session({ now: 0 })
    await stale.buildReply(1)
    expect(stale.posters.size).toBe(1)
    const alive = session({ now: 100_000 })

    expect(getEpisodeSession(alive.token, alive.scope, 120_001)).toBe(alive)
    expect(getEpisodeSession(stale.token, stale.scope, 0)).toBeUndefined()
    expect(stale.posters.size).toBe(0)
  })

  it('过期会话自己被读到时同样清掉海报', async () => {
    const stale = session({ now: 0 })
    await stale.buildReply(1)
    expect(getEpisodeSession(stale.token, stale.scope, 120_000)).toBeUndefined()
    expect(stale.posters.size).toBe(0)
  })

  it('热重载 disposer 跑过后表为空，且静默不触发 onTimeout', async () => {
    // 登记表挂在 globalThis 上、只在模块求值时登记一次，所以全文件只能在这一例里跑 runDisposers
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-12T00:00:00.000Z'))
    try {
      expect(listDisposers()).toContain('episodeSelection:sessions')
      const onTimeout = vi.fn()
      const live = session({ onTimeout })
      await runDisposers()
      expect(getEpisodeSession(live.token, SCOPE)).toBeUndefined()
      await vi.advanceTimersByTimeAsync(EPISODE_SELECTION_TTL_SECONDS * 1000 * 2)
      expect(onTimeout).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('isEpisodeSelectionCooldownExempt', () => {
  const click = (token: string, overrides: Record<string, unknown> = {}) => ({
    self_id: 'bot',
    group_id: 'g',
    user_id: 'someone-else',
    raw_message: `#kkk选集 ${token} 3`,
    ...overrides
  })

  it('活 token + 同 scope → true；点击者是谁不参与判定', () => {
    const live = session()
    expect(isEpisodeSelectionCooldownExempt(click(live.token))).toBe(true)
  })

  it('过期、已结束、未知 token、别的群 → false', () => {
    const now = Date.now()
    const expired = session({ now: now - 121_000 })
    expect(isEpisodeSelectionCooldownExempt(click(expired.token))).toBe(false)

    const ended = session()
    endEpisodeSession(ended.token, SCOPE)
    expect(isEpisodeSelectionCooldownExempt(click(ended.token))).toBe(false)

    expect(isEpisodeSelectionCooldownExempt(click('Unknown1'))).toBe(false)

    const live = session()
    expect(isEpisodeSelectionCooldownExempt(click(live.token, { group_id: 'other' }))).toBe(false)
  })

  it('私聊（没有 group_id）→ false', () => {
    const live = createEpisodeSession({
      scope: 'bot:private:u',
      platform: 'bilibili',
      title: 't',
      mode: 'text',
      ownerId: 'u',
      forceBurnDanmaku: false,
      episodes: episodes(3),
      renderPage: async () => [],
      compose: poster => poster
    })
    expect(isEpisodeSelectionCooldownExempt({ self_id: 'bot', user_id: 'u', raw_message: `#kkk选集 ${live.token} 3` })).toBe(false)
  })

  it('普通文本、链接、#kkk选集 后面不是 8 位 token → false', () => {
    session()
    expect(isEpisodeSelectionCooldownExempt(click('x', { raw_message: '第3集' }))).toBe(false)
    expect(isEpisodeSelectionCooldownExempt(click('x', { raw_message: 'https://b23.tv/abc' }))).toBe(false)
    expect(isEpisodeSelectionCooldownExempt(click('x', { raw_message: '#kkk选集 short 3' }))).toBe(false)
    expect(isEpisodeSelectionCooldownExempt(null)).toBe(false)
    expect(isEpisodeSelectionCooldownExempt('#kkk选集 AbCdEf12 3')).toBe(false)
  })

  it('raw_message 不是字符串时从 message 的第一个 text 段读', () => {
    const live = session()
    const event = click(live.token, {
      raw_message: undefined,
      message: [{ type: 'image', file: 'x' }, { type: 'text', text: `#kkk选集 ${live.token} 3` }]
    })
    expect(isEpisodeSelectionCooldownExempt(event)).toBe(true)
  })
})

describe('getEpisodePage', () => {
  it('45 集分 3 页，页码 0 / 4 越界', () => {
    const list = episodes(45)
    expect(getEpisodePage(list, 1)).toMatchObject({ page: 1, pageCount: 3, firstEpisode: 1, lastEpisode: 15 })
    expect(getEpisodePage(list, 3)?.items).toHaveLength(15)
    expect(getEpisodePage(list, 0)).toBeNull()
    expect(getEpisodePage(list, 4)).toBeNull()
  })

  it('最新在前时首页范围是 45–31（按展示顺序取首尾）', () => {
    expect(getEpisodePage(episodes(45, true), 1)).toMatchObject({ firstEpisode: 45, lastEpisode: 31 })
  })

  it('7 集单页', () => {
    expect(getEpisodePage(episodes(7), 1)).toMatchObject({ pageCount: 1, firstEpisode: 1, lastEpisode: 7 })
    expect(getEpisodePage(episodes(7), 1)?.items).toHaveLength(7)
  })
})

describe('超时提醒 onTimeout 与 notifyEpisodeSelectionTimeout', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('定时到期触发 onTimeout，且触发时已删表、标 ended、清 posters', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-12T00:00:00.000Z'))
    let snapshot: { ended: boolean, postersSize: number, inStore: boolean } | undefined
    const onTimeout = vi.fn(s => {
      snapshot = {
        ended: s.ended,
        postersSize: s.posters.size,
        inStore: getEpisodeSession(s.token, s.scope) !== undefined
      }
    })
    const live = createEpisodeSession({
      scope: SCOPE,
      platform: 'bilibili',
      title: 't',
      mode: 'text',
      ownerId: 'u1',
      forceBurnDanmaku: false,
      episodes: episodes(3),
      renderPage: async () => ['poster'],
      compose: poster => poster,
      onTimeout
    })
    await live.buildReply(1)
    expect(live.posters.size).toBe(1)

    await vi.advanceTimersByTimeAsync(EPISODE_SELECTION_TTL_SECONDS * 1000)

    expect(onTimeout).toHaveBeenCalledExactlyOnceWith(live)
    expect(snapshot).toEqual({ ended: true, postersSize: 0, inStore: false })
  })

  it('翻页续期后原到期时间不误触，续期满才触发', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-12T00:00:00.000Z'))
    const onTimeout = vi.fn()
    const live = createEpisodeSession({
      scope: SCOPE,
      platform: 'bilibili',
      title: 't',
      mode: 'text',
      ownerId: 'u1',
      forceBurnDanmaku: false,
      episodes: episodes(3),
      renderPage: async () => [],
      compose: poster => poster,
      onTimeout
    })

    await vi.advanceTimersByTimeAsync(60_000)
    expect(touchEpisodeSession(live.token, SCOPE)).toBe(true)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(onTimeout).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(60_000)
    expect(onTimeout).toHaveBeenCalledExactlyOnceWith(live)
  })

  it('正常结束、容量驱逐均静默不触发 onTimeout', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-12T00:00:00.000Z'))

    const endedTimeout = vi.fn()
    const ended = createEpisodeSession({
      scope: SCOPE,
      platform: 'bilibili',
      title: 't',
      mode: 'text',
      ownerId: 'u1',
      forceBurnDanmaku: false,
      episodes: episodes(3),
      renderPage: async () => [],
      compose: poster => poster,
      onTimeout: endedTimeout
    })
    expect(endEpisodeSession(ended.token, SCOPE)).toBe(true)

    const evictedTimeout = vi.fn()
    createEpisodeSession({
      scope: SCOPE,
      platform: 'bilibili',
      title: 't',
      mode: 'text',
      ownerId: 'u1',
      forceBurnDanmaku: false,
      episodes: episodes(3),
      renderPage: async () => [],
      compose: poster => poster,
      onTimeout: evictedTimeout
    })
    for (let i = 0; i < 500; i++) {
      createEpisodeSession({
        scope: SCOPE,
        platform: 'bilibili',
        title: 't',
        mode: 'text',
        ownerId: 'u1',
        forceBurnDanmaku: false,
        episodes: episodes(1),
        renderPage: async () => [],
        compose: poster => poster
      })
    }

    await vi.advanceTimersByTimeAsync(EPISODE_SELECTION_TTL_SECONDS * 1000 * 2)

    expect(endedTimeout).not.toHaveBeenCalled()
    expect(evictedTimeout).not.toHaveBeenCalled()
  })

  it('notifyEpisodeSelectionTimeout：群聊带 reply+at，私聊不带 at，无 replyId 不带 reply', async () => {
    const sendFn = vi.fn(async () => ({ message_id: 'ok' }))
    await notifyEpisodeSelectionTimeout(sendFn, { lastMessage: { ids: ['m1'], sentAt: 1 }, ownerId: 'u1' }, true)
    expect(sendFn).toHaveBeenLastCalledWith([
      { type: 'reply', id: 'm1' },
      { type: 'at', qq: 'u1' },
      EPISODE_SELECTION_TIMEOUT_TEXT
    ])

    await notifyEpisodeSelectionTimeout(sendFn, { lastMessage: { ids: ['m2'], sentAt: 1 }, ownerId: 'u1' }, false)
    expect(sendFn).toHaveBeenLastCalledWith([
      { type: 'reply', id: 'm2' },
      EPISODE_SELECTION_TIMEOUT_TEXT
    ])

    await notifyEpisodeSelectionTimeout(sendFn, { lastMessage: { ids: [], sentAt: 0 }, ownerId: 'u1' }, true)
    expect(sendFn).toHaveBeenLastCalledWith([
      { type: 'at', qq: 'u1' },
      EPISODE_SELECTION_TIMEOUT_TEXT
    ])
  })

  it('notifyEpisodeSelectionTimeout：带 reply 返回失败或抛错时，去 reply 补发一次', async () => {
    const failResSend = vi.fn()
      .mockResolvedValueOnce({ error: [new Error('recalled')] })
      .mockResolvedValueOnce({ message_id: 'fallback' })
    await notifyEpisodeSelectionTimeout(failResSend, { lastMessage: { ids: ['m1'], sentAt: 1 }, ownerId: 'u1' }, true)
    expect(failResSend).toHaveBeenCalledTimes(2)
    expect(failResSend).toHaveBeenNthCalledWith(2, [{ type: 'at', qq: 'u1' }, EPISODE_SELECTION_TIMEOUT_TEXT])

    const throwSend = vi.fn()
      .mockRejectedValueOnce(new Error('network'))
      .mockResolvedValueOnce({ message_id: 'fallback' })
    await notifyEpisodeSelectionTimeout(throwSend, { lastMessage: { ids: ['m1'], sentAt: 1 }, ownerId: 'u1' }, false)
    expect(throwSend).toHaveBeenCalledTimes(2)
    expect(throwSend).toHaveBeenNthCalledWith(2, [EPISODE_SELECTION_TIMEOUT_TEXT])
  })
})

describe('buildEpisodeKeyboardRows', () => {
  it('首页：输入行 + 3 行集号（每行 5）+ 只有「下一页」', () => {
    const live = session()
    const rows = buildEpisodeKeyboardRows(live, 1)
    expect(rows).toHaveLength(5)
    expect(rows[0]).toEqual([{ text: '跳转到第x页', input: `#kkk选集 ${live.token} page:`, send: false }])
    expect(rows[0]?.[0]?.callback).toBeUndefined()
    expect(rows[1]).toHaveLength(5)
    expect(rows[2]).toHaveLength(5)
    expect(rows[3]).toHaveLength(5)
    expect(rows[1]?.[0]).toEqual({ text: '1', callback: `#kkk选集 ${live.token} 1` })
    expect(rows[4]).toEqual([{ text: '下一页', callback: `#kkk选集 ${live.token} page:2` }])
  })

  it('中间页有上一页与下一页，页码是绝对的', () => {
    const live = session()
    expect(buildEpisodeKeyboardRows(live, 2).at(-1)).toEqual([
      { text: '上一页', callback: `#kkk选集 ${live.token} page:1` },
      { text: '下一页', callback: `#kkk选集 ${live.token} page:3` }
    ])
  })

  it('末页只有上一页', () => {
    const live = session()
    expect(buildEpisodeKeyboardRows(live, 3).at(-1)).toEqual([{ text: '上一页', callback: `#kkk选集 ${live.token} page:2` }])
  })

  it('单页只有集号行，没有输入行与翻页行', () => {
    const live = session({ episodes: episodes(3) })
    const rows = buildEpisodeKeyboardRows(live, 1)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.map(button => button.text)).toEqual(['1', '2', '3'])
  })

  it('任何一页都不超过 5 行；button + ownerId 时每个按钮（含输入按钮）都带 permission', () => {
    const live = session({ episodes: episodes(45, true), ownerId: 'bot:u1' })
    for (const page of [1, 2, 3]) {
      const rows = buildEpisodeKeyboardRows(live, page)
      expect(rows.length).toBeLessThanOrEqual(5)
      expect(rows[0]?.[0]?.text).toBe('跳转到第x页')
      for (const button of rows.flat()) expect(button.permission).toEqual(['bot:u1'])
    }
    expect(buildEpisodeKeyboardRows(live, 1)[1]?.[0]?.callback).toBe(`#kkk选集 ${live.token} 45`)
  })

  it('ownerId 为 undefined 或 text 模式时没有 permission 字段', () => {
    const unowned = session({ episodes: episodes(45, true) })
    const textMode = session({ episodes: episodes(45, true), mode: 'text', ownerId: 'bot:u1' })
    for (const live of [unowned, textMode]) {
      for (const page of [1, 2, 3]) {
        for (const button of buildEpisodeKeyboardRows(live, page).flat()) expect(button).not.toHaveProperty('permission')
      }
    }
  })

  it('越界页返回空数组', () => {
    expect(buildEpisodeKeyboardRows(session(), 9)).toEqual([])
  })
})

describe('buildEpisodeSelectionText', () => {
  it('按钮模式：标题、范围、页码、时限都在', () => {
    const text = buildEpisodeSelectionText(session(), 1)
    expect(text).toContain('《测试番剧》')
    expect(text).toContain('第 1–15 集')
    expect(text).toContain('第 1/3 页')
    expect(text).toContain('120 秒内有效')
    expect(text).toContain('点击下方按钮选集')
  })

  it('文字模式多页时提示翻页，单页不提示', () => {
    const paged = buildEpisodeSelectionText(session({ mode: 'text' }), 2)
    expect(paged).toContain('发送 第?集 选集')
    expect(paged).toContain('上一页 / 下一页')
    expect(paged).toContain('第 2/3 页')
    const single = buildEpisodeSelectionText(session({ mode: 'text', episodes: episodes(1) }), 1)
    expect(single).toContain('第 1 集')
    expect(single).not.toContain('上一页')
  })

  it('群会话有发起人时提示「仅发起人可操作」：按钮与文字模式都带', () => {
    expect(buildEpisodeSelectionText(session({ ownerId: 'bot:u1' }), 1))
      .toContain('点击下方按钮选集，也可以直接发送 第?集（120 秒内有效，仅发起人可操作）')
    expect(buildEpisodeSelectionText(session({ mode: 'text', ownerId: 'bot:u1' }), 1))
      .toContain('（120 秒内有效，仅发起人可操作）')
  })

  it('私聊会话与没有发起人的群会话不带「仅发起人」', () => {
    expect(buildEpisodeSelectionText(session({ scope: 'bot:private:u', mode: 'text', ownerId: 'u' }), 1)).not.toContain('仅发起人')
    expect(buildEpisodeSelectionText(session(), 1)).not.toContain('仅发起人')
  })

  it('越界页返回空串', () => {
    expect(buildEpisodeSelectionText(session(), 0)).toBe('')
  })

  it('接口总集数比列出的多：写明共几集、已列出几集', () => {
    expect(buildEpisodeSelectionText(session({ episodes: episodes(200, true), totalEpisodes: 1006 }), 1))
      .toContain('（共 1006 集，已列出 200 集）')
  })

  // 只断「共 200 集」不够：多写了「已列出 200 集」的文字也包含它
  it('总集数等于列出数或没传：只写共几集', () => {
    const equal = buildEpisodeSelectionText(session({ episodes: episodes(200, true), totalEpisodes: 200 }), 1)
    expect(equal).toContain('（共 200 集）')
    expect(equal).not.toContain('已列出')
    const omitted = buildEpisodeSelectionText(session({ episodes: episodes(200, true) }), 1)
    expect(omitted).toContain('（共 200 集）')
    expect(omitted).not.toContain('已列出')
  })
})

describe('canRecallSelectionMessage', () => {
  const now = 10_000_000
  it.each([
    [0, true],
    [110_000, true],
    [110_001, false],
    [-1, false]
  ])('年龄 %i ms → %s', (age, expected) => {
    expect(canRecallSelectionMessage(now - age, now)).toBe(expected)
  })

  it('sentAt = 0（没记到消息）不撤', () => {
    expect(canRecallSelectionMessage(0, now)).toBe(false)
  })
})

describe('session.buildReply 海报缓存', () => {
  it('同一页只渲染一次', async () => {
    const renderPage = vi.fn(async (page: number) => [`poster-${page}`])
    const live = session({ renderPage })
    await live.buildReply(1)
    await live.buildReply(1)
    expect(renderPage).toHaveBeenCalledTimes(1)
  })

  it('compose 收到海报、页码与会话本身', async () => {
    const compose = vi.fn((poster: unknown[], page: number) => [...poster, page])
    const live = session({ renderPage: async page => [`poster-${page}`], compose })
    expect(await live.buildReply(2)).toEqual(['poster-2', 2])
    expect(compose).toHaveBeenCalledWith(['poster-2'], 2, live)
  })

  it('缓存最多 3 页，渲染第 4 页时淘汰最旧的', async () => {
    const renderPage = vi.fn(async (page: number) => [`poster-${page}`])
    const live = session({ renderPage, episodes: episodes(75) })
    for (const page of [1, 2, 3, 1, 4]) await live.buildReply(page)
    expect(renderPage).toHaveBeenCalledTimes(4)
    expect([...live.posters.keys()]).toEqual([2, 3, 4])
    await live.buildReply(1)
    expect(renderPage).toHaveBeenCalledTimes(5)
  })

  it('renderPage 返回 false（截图失败）不入缓存，compose 拿到空海报', async () => {
    const renderPage = vi.fn(async (): Promise<unknown[] | false> => false)
    const compose = vi.fn((poster: unknown[]) => poster)
    const live = session({ renderPage, compose })
    expect(await live.buildReply(1)).toEqual([])
    expect(live.posters.size).toBe(0)
    await live.buildReply(1)
    expect(renderPage).toHaveBeenCalledTimes(2)
  })

  it('渲染 await 期间会话被结束，结果不再入缓存', async () => {
    let release: (value: unknown[]) => void = () => {}
    const live = session({ renderPage: () => new Promise(resolve => { release = resolve }) })
    const pending = live.buildReply(1)
    endEpisodeSession(live.token, SCOPE)
    release(['late'])
    await pending
    expect(live.posters.size).toBe(0)
  })

  it('recordMessage 没有 id 时 sentAt 记 0（下次翻页不去撤回）', () => {
    const live = session()
    live.recordMessage(['a', 'b'], 123)
    expect(live.lastMessage).toEqual({ ids: ['a', 'b'], sentAt: 123 })
    live.recordMessage([], 456)
    expect(live.lastMessage).toEqual({ ids: [], sentAt: 0 })
  })
})

describe('过期会话的定时清扫', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    // 前面几组按真实时钟建的会话，推 10 分钟再读一次就全清掉，表从空开始
    vi.advanceTimersByTime(600_000)
    getEpisodeSession('Unknown1', SCOPE)
  })

  afterEach(() => {
    // 本例中途失败时留下的会话按本例的假时钟过期，在换回真时钟前清掉，不连累下一例
    vi.advanceTimersByTime(600_000)
    getEpisodeSession('Unknown1', SCOPE)
    vi.useRealTimers()
  })

  it('建会话后没人再建或读：到点由定时器清掉海报，表空即撤', async () => {
    expect(vi.getTimerCount()).toBe(0)
    const live = session()
    expect(vi.getTimerCount()).toBe(1)
    await live.buildReply(1)
    session()
    expect(vi.getTimerCount()).toBe(1)

    vi.advanceTimersByTime(119_999)
    expect(live.posters.size).toBe(1)
    vi.advanceTimersByTime(1)
    expect(live.posters.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('续期推后了过期时刻：旧时刻扫不到就按新时刻重挂', async () => {
    const live = session()
    await live.buildReply(1)
    vi.advanceTimersByTime(60_000)
    expect(touchEpisodeSession(live.token, SCOPE)).toBe(true)

    vi.advanceTimersByTime(60_000)
    expect(live.posters.size).toBe(1)
    expect(vi.getTimerCount()).toBe(1)
    vi.advanceTimersByTime(60_000)
    expect(live.posters.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('最后一个会话被结束后定时器撤掉', () => {
    const first = session()
    const second = session()
    expect(endEpisodeSession(first.token, SCOPE)).toBe(true)
    expect(vi.getTimerCount()).toBe(1)
    expect(endEpisodeSession(second.token, SCOPE)).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })
})
