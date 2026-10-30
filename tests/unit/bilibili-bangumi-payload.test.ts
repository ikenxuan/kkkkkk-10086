import { describe, expect, it } from 'vitest'

import { buildBangumiPayload } from '@/module/platform/bilibili/parse/bangumi'
import type { BangumiInfoData } from '@/module/platform/bilibili/types'

const episode = (n: number) => ({ ep_id: 1000 + n, bvid: `BV${n}`, cover: '', long_title: `标题${n}`, pub_time: n })

describe('buildBangumiPayload', () => {
  // 模板缺集号时按「最新在前」倒推；接口给的是升序，不钉集号就会把第 1 集标成最后一集
  it('剧集最新在前，集号按接口原序从 1 钉死', () => {
    const payload = buildBangumiPayload({ episodes: [episode(1), episode(2), episode(3)] } as unknown as BangumiInfoData)
    expect(payload.Episodes.map(item => [item.episode, item.long_title])).toEqual([[3, '标题3'], [2, '标题2'], [1, '标题1']])
    expect(payload.length).toBe(3)
  })

  it('没有剧集时给空数组', () => {
    expect(buildBangumiPayload({} as unknown as BangumiInfoData).Episodes).toEqual([])
  })
})
