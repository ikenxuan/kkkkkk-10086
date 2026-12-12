/**
 * 关于插件面板组件（通用）
 * PC端和移动端共用此组件
 */

import { Button, Card, Description } from '@heroui/react'
import { ExternalLink, Package } from 'lucide-react'
import { useEffect, useState } from 'react'

import { getConfig } from '../../api/config'
import type { ConfigMeta } from '../../types/config'

/**
 * 关于面板组件
 */
const AboutPanel = () => {
  const [meta, setMeta] = useState<ConfigMeta | null>(null)

  useEffect(() => {
    let cancelled = false
    getConfig()
      .then((data) => {
        if (!cancelled && data?.meta) {
          setMeta(data.meta)
        }
      })
      .catch(() => {
        // 视图加载失败时保留默认占位文案
      })
    return () => {
      cancelled = true
    }
  }, [])

  /**
   * 打开外部链接
   */
  const openLink = (url: string) => {
    window.open(url, '_blank')
  }

  const versionLabel = meta
    ? `版本 ${meta.version}${meta.channel ? `（${meta.channel}）` : ''}`
    : '版本加载中…'

  return (
    <Card className="mx-auto max-w-3xl">
      {/* 头部 */}
      <Card.Header className="items-center text-center gap-4 pt-8 pb-6">
        <Package size={64} aria-hidden="true" />
        <Card.Title>kkkkkk-10086</Card.Title>
        <Card.Description>{versionLabel}</Card.Description>
      </Card.Header>

      {/* 内容 */}
      <Card.Content className="flex flex-col gap-6 pb-8">
        {/* 描述 */}
        <section>
          <h3 className="mb-3 text-base font-semibold">插件简介</h3>
          <Description>TRSS-Yunzai 多平台视频解析与动态推送插件，支持抖音、B站、快手、小红书解析、动态推送与扫码登录。</Description>
        </section>

        {/* 作者 */}
        <section>
          <h3 className="mb-3 text-base font-semibold">开发者</h3>
          <Description>ikenxuan, sj817</Description>
        </section>

        {/* 链接 */}
        <section>
          <h3 className="mb-3 text-base font-semibold">相关链接</h3>
          <div className="mt-3 flex flex-wrap gap-3">
            <Button variant="outline" onPress={() => openLink('https://github.com/ikenxuan/kkkkkk-10086')}>
              <ExternalLink size={18} aria-hidden="true" />
              <span>GitHub 仓库</span>
            </Button>
            <Button variant="outline" onPress={() => openLink('https://github.com/ikenxuan/kkkkkk-10086/issues')}>
              <ExternalLink size={18} aria-hidden="true" />
              <span>反馈问题</span>
            </Button>
          </div>
        </section>
      </Card.Content>
    </Card>
  )
}

export default AboutPanel
