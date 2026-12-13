import { describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  fetchUserProfile: vi.fn(),
  render: vi.fn(async () => ['rendered'])
}))

vi.mock('../../src/module/utils/host/Common', () => ({ default: { count: (value: unknown) => String(value ?? 0) } }))
vi.mock('../../src/module/utils/render/Render', () => ({ Render: mocks.render }))

vi.mock('../../src/module/utils/amagi/amagi-client', () => ({
  buildAmagiRequestConfig: () => ({}),
  douyinFetcher: { fetchUserProfile: mocks.fetchUserProfile }
}))

const { renderWorkImage } = await import('../../src/module/platform/douyin/parse/render')
const { currentRiskChallengeHandler, runWithRiskChallengeHandler } = await import('../../src/module/utils/amagi/soft-error')

describe('作品信息图的 @ 昵称校验', () => {
  it('查 @ 昵称不走风控验证：外层装了处理器，取数时读到的也是 undefined', async () => {
    let seen: unknown = 'not-run'
    mocks.fetchUserProfile.mockImplementationOnce(async () => {
      seen = currentRiskChallengeHandler()
      return { data: { user: { sec_uid: 's1', nickname: '甲' } } }
    })

    await runWithRiskChallengeHandler(async () => true, () => renderWorkImage({
      Detail_Data: {
        aweme_type: 0,
        desc: '@甲 你好',
        text_extra: [{ start: 0, end: 2, sec_uid: 's1', type: 0 }],
        author: { nickname: '作者', unique_id: 'author' },
        statistics: {}
      },
      create_time: 1_700_000_000,
      shareLink: 'https://www.douyin.com/video/1'
    }))

    expect(mocks.fetchUserProfile).toHaveBeenCalledOnce()
    expect(seen).toBeUndefined()
  })
})
