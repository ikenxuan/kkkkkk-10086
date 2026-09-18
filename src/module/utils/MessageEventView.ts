import type { MessageEvent } from '@/types/message'

export function createMessageEventView<T extends MessageEvent> (
  event: T,
  msg: string
): T & { msg: string } {
  return Object.create(event, {
    msg: {
      value: msg,
      writable: true,
      enumerable: true,
      configurable: true
    }
  }) as T & { msg: string }
}
