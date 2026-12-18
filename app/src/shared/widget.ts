// What the iPhone app's widget shows, and the links and the API number that app relies on. A copy of this file is part
// of the app: nothing from main, the renderer or Node in here.
import { translateLive, type ErrorT } from './i18n/errors'
import { groupInbox, itemTitle, type InboxItem, type InboxKind } from './inbox'
import { reasonOf, senderOf } from './inboxText'
import { cutWhole, wellFormed } from './text'

/**
 * The calls of the phone bridge that the iPhone app makes, as `/api/ping` says it. A change that breaks one of them raises it.
 * 2: the phone page can live inside that app (`__NISSO_HOST__`); an older one would ask to pair there.
 */
export const BRIDGE_API = 2

export interface WidgetItem {
  key: string
  title: string
  who: string
  kind: InboxKind
  /** unix seconds */
  at: number
  url: string
}

export interface WidgetList {
  v: 1
  /** When the list was made, unix seconds */
  at: number
  /** Everything that waits, also what is not among the items */
  count: number
  items: WidgetItem[]
}

const MAX_TITLE = 120

/** Never empty: a row with nothing on it says nothing. */
const titleOf = (i: InboxItem, t: ErrorT): string => {
  const own = itemTitle(i, t)
  return own?.trim() ? own : reasonOf(i, t)
}

const part = (s: string): string => encodeURIComponent(wellFormed(s))

/** Where a tap on an item leads, in a notification and in the widget: a chat approval to its chat, all else to its details. */
export function itemUrl(i: Pick<InboxItem, 'key'> & Partial<Pick<InboxItem, 'kind' | 'who' | 'sessionId'>>): string {
  return i.kind === 'chat-approval' && i.who !== undefined && i.sessionId ? `/#/chat/${part(i.who)}/${part(i.sessionId)}` : `/#/inbox/${part(i.key)}`
}

/** What waits for the owner, in the order of "Needs you". `t`: for the words of the app itself. */
export function widgetList(items: InboxItem[], nowS: number, botName: (id: string) => string, max = 7, t: ErrorT = translateLive): WidgetList {
  const { todo } = groupInbox(items, nowS)
  return {
    v: 1,
    at: nowS,
    count: todo.length,
    items: todo.slice(0, max).map((i) => ({
      key: wellFormed(i.key),
      title: cutWhole(wellFormed(titleOf(i, t)), MAX_TITLE),
      who: wellFormed(senderOf(i, botName, t)),
      kind: i.kind,
      at: i.at,
      url: itemUrl(i)
    }))
  }
}
