import { permissionOptions, qualityOptions, sendContentOptions } from '../options'
import { getValue, includesValue } from '../utils'
import type { ConfigPageProps } from './pageTypes'

const XiaohongshuConfigPage = ({ config, renderers, classes }: ConfigPageProps) => {
  const { renderCheckboxGroup, renderPageHeader, renderSelectField, renderSubSection, renderSwitch, renderTextField } = renderers
  const xiaohongshuEnabled = getValue<boolean>(config, ['xiaohongshu', 'switch'], false)
  const xiaohongshuSendContent = getValue<string[]>(config, ['xiaohongshu', 'sendContent'], [])
  const xiaohongshuVideoQuality = getValue<string>(config, ['xiaohongshu', 'videoQuality'], 'adapt')
  const hasSubCommentLimit = getValue<unknown>(config, ['xiaohongshu', 'subCommentLimit'], undefined) !== undefined
  const hasLoginPerm = getValue<unknown>(config, ['xiaohongshu', 'loginPerm'], undefined) !== undefined

  return (
    <>
      {renderPageHeader('小红书', '小红书解析基础设置。')}
      <div className={classes.topLevelFields} data-config-section>
        {renderSwitch(['xiaohongshu', 'switch'], '解析开关', '小红书解析开关，此开关为单独开关。')}
        {renderCheckboxGroup(
          ['xiaohongshu', 'sendContent'],
          '解析时发送的内容',
          '若什么都不选，可能不会返回任何解析结果。',
          sendContentOptions,
          !xiaohongshuEnabled
        )}
        {renderTextField(['xiaohongshu', 'numcomment'], '评论解析数量', '小红书评论解析数量，填 0 表示不发评论图。', {
          type: 'number',
          fallback: 5,
          min: 0,
          max: 9999,
          disabled: !xiaohongshuEnabled || !includesValue(xiaohongshuSendContent, 'comment')
        })}
        {hasSubCommentLimit &&
          renderTextField(
            ['xiaohongshu', 'subCommentLimit'],
            '楼中楼条数',
            '每条评论下最多显示几条楼中楼（子评论），≤2 不发额外请求；需要配置小红书 ck。',
            {
              type: 'number',
              fallback: 2,
              min: 0,
              max: 50,
              disabled: !xiaohongshuEnabled || !includesValue(xiaohongshuSendContent, 'comment')
            }
          )}
      </div>
      {renderSubSection(
        '渲染与画质设置',
        <>
          {renderSelectField(
            ['xiaohongshu', 'videoQuality'],
            '画质偏好',
            '解析视频的分辨率偏好。',
            qualityOptions,
            (value) => value,
            !xiaohongshuEnabled
          )}
          {renderTextField(
            ['xiaohongshu', 'maxAutoVideoSize'],
            '视频体积上限（MB）',
            '根据该值自动选择分辨率进行下载。仅在「画质偏好」 为 "自动选择" 时生效。',
            {
              type: 'number',
              fallback: 50,
              min: 0,
              max: 9999,
              disabled: !xiaohongshuEnabled || xiaohongshuVideoQuality !== 'adapt'
            }
          )}
        </>
      )}
      {hasLoginPerm &&
        renderSubSection(
          '权限设置',
          <>{renderSelectField(['xiaohongshu', 'loginPerm'], '扫码登录权限', '谁可以触发扫码登录。', permissionOptions)}</>
        )}
    </>
  )
}

export default XiaohongshuConfigPage
