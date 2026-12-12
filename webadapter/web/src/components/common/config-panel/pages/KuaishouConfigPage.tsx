import { permissionOptions } from '../options'
import { getValue } from '../utils'
import type { ConfigPageProps } from './pageTypes'

const KuaishouConfigPage = ({ config, renderers, classes }: ConfigPageProps) => {
  const { renderPageHeader, renderSelectField, renderSubSection, renderSwitch, renderTextField } = renderers
  const kuaishouEnabled = getValue<boolean>(config, ['kuaishou', 'switch'], false)
  const kuaishouComment = getValue<boolean>(config, ['local', 'kuaishou', 'comment'], false)
  const hasLoginPerm = getValue<unknown>(config, ['kuaishou', 'loginPerm'], undefined) !== undefined

  return (
    <>
      {renderPageHeader('快手', '快手解析基础设置。')}
      <div className={classes.topLevelFields} data-config-section>
        {renderSwitch(['kuaishou', 'switch'], '快手解析开关', '受总开关影响。')}
        {renderSwitch(['local', 'kuaishou', 'kuaishoutip'], '快手解析提示', '发送提示信息："检测到快手链接，开始解析"。')}
        {renderSwitch(
          ['local', 'kuaishou', 'kuaishouCdnProbe'],
          'CDN 测速自动选路',
          '下载前实测各候选地址再挑快的节点，结果按主机名缓存 10 分钟。快手侧默认关闭。'
        )}
      </div>
      {renderSubSection(
        '评论详情设置',
        <>
          {renderSwitch(['local', 'kuaishou', 'comment'], '快手评论解析', '开启后可发送快手作品评论图，需「快手解析开关」打开才生效。', !kuaishouEnabled)}
          {renderTextField(['local', 'kuaishou', 'numcomment'], '快手评论数量', '快手评论数量，范围 0~30 条。', {
            type: 'number',
            fallback: 5,
            min: 0,
            max: 30,
            disabled: !kuaishouEnabled || !kuaishouComment
          })}
        </>
      )}
      {hasLoginPerm &&
        renderSubSection(
          '权限设置',
          <>{renderSelectField(['kuaishou', 'loginPerm'], '扫码登录权限', '谁可以触发扫码登录。', permissionOptions)}</>
        )}
    </>
  )
}

export default KuaishouConfigPage
