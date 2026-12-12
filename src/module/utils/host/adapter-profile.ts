import type { MessageEvent } from '@/types/message'

type AdapterEvent = Pick<MessageEvent, 'adapter_id' | 'adapter_name' | 'bot'>
export type Protocol = 'onebot11' | 'milky' | 'discord' | 'other'
export type Brand = 'napcat' | 'snowluma' | 'lagrange' | 'll'

const normalizeLabels = (values: unknown[]): string[] => values
  .filter((value): value is string | number => typeof value === 'string' || typeof value === 'number')
  .map(value => String(value).trim().toLowerCase())
  .filter(Boolean)

const explicitProtocol = (labels: string[]): Protocol | undefined => {
  const protocols = new Set<Protocol>()
  for (const label of labels) {
    if (/onebot[\s_-]*v?11\b|(?:napcat|lagrange)\.onebot\b(?![\s_-]*v?12\b)/.test(label)) protocols.add('onebot11')
    if (label.includes('milky')) protocols.add('milky')
    if (label.includes('discord')) protocols.add('discord')
    if (/onebot[\s_-]*v?12\b|satori|icqq|comwechat|gsuidcore|opqbot|qqbot|lagrangecore|telegram/.test(label) || label === 'kookbot') protocols.add('other')
  }
  return protocols.size > 1 ? 'other' : protocols.values().next().value
}

export const getAdapterProfile = (event: AdapterEvent) => {
  const adapter = event.bot?.adapter
  const object = typeof adapter === 'object' ? adapter : undefined
  const adapterName = typeof adapter === 'string' ? adapter : object?.name
  const names = normalizeLabels([event.adapter_name, adapterName]).map(name => name === 'lagrange' ? 'lagrangecore' : name)
  const identity = [...normalizeLabels([event.adapter_id, object?.id]), ...names]
  const host = [...identity, ...normalizeLabels([object?.platform])]
  const apk = event.bot?.apk
  const version = event.bot?.version
  const labels = [...host, ...normalizeLabels([
    object?.version, apk?.display, apk?.version, version?.id, version?.name, version?.version,
    version?.app_name, version?.app_full_name, version?.app_version
  ])]
  const brands: Brand[] = (['napcat', 'snowluma', 'lagrange', 'll'] as const).filter(brand =>
    labels.some(label => brand === 'll' ? /llonebot|llbot|luckylilliabot/.test(label) : label.includes(brand))
  )
  return {
    identity,
    brands,
    brand: brands.length === 1 ? brands[0] : undefined,
    adapterProtocol: explicitProtocol(normalizeLabels([object?.id, object?.name, object?.platform])),
    hostProtocol: explicitProtocol(host),
    reportedProtocol: explicitProtocol(labels)
  }
}
