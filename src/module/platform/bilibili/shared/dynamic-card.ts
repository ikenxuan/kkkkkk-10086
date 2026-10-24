import { loadAmagiEnums } from '@/module/utils/amagi/amagi-client'
import type { DecorationCardData } from '@/module/utils/template-contracts'
import type { RichTextDocument } from '@kkk/richtext'
import { formatBilibiliDynamicRichText } from './dynamic-text'
import type { DynamicAdditional, DynamicAdditionalButton, DynamicDecoration, DynamicPicture } from '@/module/platform/bilibili/types'

const { AdditionalType } = loadAmagiEnums()

/**
 * 动态正文 → 富文本文档；模板对它做 document.nodes.map()，配色由模板按节点类型上样式。
 * @param text 原始文本内容
 * @param rich_text_nodes 富文本节点数组
 */
export function replacetext (
  text: string | undefined,
  rich_text_nodes: NonNullable<Parameters<typeof formatBilibiliDynamicRichText>[1]>
): RichTextDocument {
  return formatBilibiliDynamicRichText(text, rich_text_nodes)
}

/**
 * @param pic - 动态里的图片数组
 * @returns 模板要的 image_src 数组
 */
export const cover = (pic: DynamicPicture[]): Array<{ image_src: string }> => {
  const imgArray: Array<{ image_src: string }> = []
  for (const i of pic) {
    const src = i.img_src || i.src || i.url
    // 三个字段都没有的跳过，不给模板埋空 <img>
    if (!src) continue
    imgArray.push({ image_src: src })
  }
  return imgArray
}

/** 卡片按钮的显示文案。视频预约、游戏卡只有 `jump_style`，直播预约与追番卡按 `status` 在两套文案里选。 */
const additionalButtonText = (button: DynamicAdditionalButton | undefined): string => {
  if (button?.jump_style?.text) return button.jump_style.text
  return (button?.status === 2 ? button.check?.text : button?.uncheck?.text) ?? ''
}

/** 从「8054播放 · 15弹幕」里拆出两个数值。模板自己补「播放」「弹幕」后缀，所以只取数值段。 */
const parseUgcCounts = (descSecond: string | undefined) => ({
  play: descSecond?.match(/([\d.]+[万亿]?)\s*播放/)?.[1] ?? '',
  danmaku: descSecond?.match(/([\d.]+[万亿]?)\s*弹幕/)?.[1] ?? ''
})

/**
 * 动态的相关内容卡片 → 模板数据。只映射模板实现的四种，其余返回 undefined 让模板短路。
 * 字段依据：https://github.com/SocialSisterYi/bilibili-API-collect/blob/afc4349247ff7d59ac16dfe6eec8ff2b766a74f0/docs/dynamic/all.md（data.items[n].modules.module_dynamic.additional）
 * @param additional 动态的 `module_dynamic.additional`
 */
export const buildBilibiliAdditionalCard = (additional: DynamicAdditional | null | undefined) => {
  switch (additional?.type) {
    case AdditionalType.RESERVE: {
      const reserve = additional.reserve
      if (!reserve) return undefined
      return {
        type: 'ADDITIONAL_TYPE_RESERVE' as const,
        reserve: {
          title: reserve.title ?? '',
          desc1: reserve.desc1?.text ?? '',
          desc2: reserve.desc2?.text ?? '',
          desc3: reserve.desc3?.text,
          buttonText: reserve.desc2?.visible === false ? '已结束' : additionalButtonText(reserve.button)
        }
      }
    }
    case AdditionalType.VOTE: {
      const vote = additional.vote
      if (!vote) return undefined
      return {
        type: 'ADDITIONAL_TYPE_VOTE' as const,
        vote: {
          title: vote.title || vote.desc || '',
          desc: `${vote.join_num ?? 0}人参与`,
          status: vote.status ?? 0
        }
      }
    }
    case AdditionalType.COMMON: {
      const common = additional.common
      if (!common) return undefined
      return {
        type: 'ADDITIONAL_TYPE_COMMON' as const,
        common: {
          cover: common.cover ?? '',
          title: common.title ?? '',
          desc1: common.desc1 ?? '',
          desc2: common.desc2 ?? '',
          button_text: additionalButtonText(common.button),
          head_text: common.head_text,
          sub_type: common.sub_type
        }
      }
    }
    case AdditionalType.UGC: {
      const ugc = additional.ugc
      if (!ugc) return undefined
      return {
        type: 'ADDITIONAL_TYPE_UGC' as const,
        ugc: {
          cover: ugc.cover ?? '',
          title: ugc.title ?? '',
          duration: ugc.duration ?? '',
          ...parseUgcCounts(ugc.desc_second)
        }
      }
    }
    default:
      return undefined
  }
}

/**
 * 粉丝装饰卡片 → 模板数据；没装饰返回 undefined 让模板短路（真值字符串挡不住）。
 * @param decorate 装饰对象，包含卡片的 URL 和粉丝牌颜色信息
 */
export const generateDecorationCard = (
  decorate: DynamicDecoration | undefined
): DecorationCardData | undefined => {
  if (!decorate?.card_url) return undefined
  return {
    card_url: decorate.card_url,
    colors: decorate.fan?.color_format?.colors ?? [],
    text: decorate.fan?.num_str || decorate.fan?.num_desc || ''
  }
}
