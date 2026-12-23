import { badgeCount, groupInbox, itemTitle, type InboxItem, type InboxKind } from '../shared/inbox'
import { tMain } from './i18n'

export { badgeCount }

/** `skill` and `notice` have no title: background information, they never raise a notification. */
const TITLE_KEYS: Partial<Record<InboxKind, string>> = {
  approval: 'notify.title.approval',
  blocked: 'notify.title.blocked',
  failed: 'notify.title.failed',
  done: 'notify.title.done',
  cron: 'notify.title.cron',
  'chat-approval': 'notify.title.approval',
  stuck: 'notify.title.stuck',
  ask: 'notify.title.ask',
  takeover: 'notify.title.takeover',
  engine: 'notify.title.engine',
  homebase: 'notify.title.homebase',
  'guest-join': 'notify.title.guestJoin',
  project: 'notify.title.project',
  cronMissed: 'notify.title.cronMissed'
}

/** Who the item is from, in a notification and in the tray; another machine's with the name of that. */
export const whoOf = (item: InboxItem): string => {
  if (item.machine) return `${item.machine.kind === 'vps' ? 'VPS' : 'Mac'} · ${item.guest ? `${item.guest.name} · ${item.guest.bot}` : (item.machine.bot ?? item.who)}`
  return item.guest ? `${item.guest.name} · ${item.guest.bot}` : item.who
}

/** The item's title in the main-process language (an app-made item translates its `titleKey`). */
const bodyOf = (item: InboxItem): string => itemTitle(item, (k, o) => tMain(k, o))

export function notificationFor(item: InboxItem): { title: string; body: string } | null {
  const key = Object.hasOwn(TITLE_KEYS, item.kind) ? TITLE_KEYS[item.kind] : undefined
  if (!key) return null
  return { title: item.kind === 'ask' && item.ask?.expectsAnswer === false ? tMain('notify.title.botMessage') : tMain(key), body: `${whoOf(item)} · ${bodyOf(item)}` }
}

/** Tray menu content: the badge count and the first 5 counted items, by priority, longest waiting first. */
export function trayEntries(items: InboxItem[], nowS: number = Math.floor(Date.now() / 1000)): { count: number; top: InboxItem[] } {
  const counted = groupInbox(items, nowS).todo
  return { count: counted.length, top: counted.slice(0, 5) }
}

export function reminderNotification(item: InboxItem): PlannedNotification {
  return { title: tMain('notify.reminder'), body: bodyOf(item), key: item.key }
}

/** A snoozed item is back: same title as when it first arrived. */
export function snoozeEndNotification(item: InboxItem): PlannedNotification {
  const key = TITLE_KEYS[item.kind]
  return { title: key ? tMain(key) : tMain('notify.title.default'), body: bodyOf(item), key: item.key }
}

/** Morning summary: what waits and how many routines are still failing (`failing`, from the shared failedJobs); null when there is nothing to say. */
export function morningNotification(items: InboxItem[], nowS: number, failing = 0): PlannedNotification | null {
  const todo = groupInbox(items, nowS).todo.length
  const parts = [todo > 0 ? tMain('notify.morning.todo', { count: todo }) : '', failing > 0 ? tMain('notify.morning.failing', { count: failing }) : ''].filter(Boolean)
  return parts.length ? { title: tMain('notify.morning.title'), body: parts.join(', '), key: null } : null
}

/** A notification to show; `key` null = summary (click opens Home, no item). */
export interface PlannedNotification {
  title: string
  body: string
  key: string | null
  /**
   * A bot's request in a conversation, when it comes. 'seen': the conversation is open in front of somebody, at the Mac or
   * on a phone, so only a phone that is always told hears of it. Each phone is told of a request once.
   */
  request?: 'seen' | 'unseen'
}

const BURST_LIMIT = 3

/** Plans of one tick (reminders, snooze-ends): more than 3 collapse into one summary, same rule as planNotifications. */
export function mergeBurst(groups: { reminders?: PlannedNotification[]; snoozeEnds?: PlannedNotification[] }): PlannedNotification[] {
  const { reminders = [], snoozeEnds = [] } = groups
  const all = [...snoozeEnds, ...reminders]
  if (all.length <= BURST_LIMIT) return all
  const only = (g: PlannedNotification[]) => g.length === all.length
  const body = only(reminders)
    ? tMain('notify.summary.reminders', { count: all.length })
    : only(snoozeEnds)
      ? tMain('notify.summary.snoozed', { count: all.length })
      : tMain('notify.summary.todo', { count: all.length })
  return [{ title: tMain('notify.title.default'), body, key: null }]
}

/** One batch (one apply() or poll result) -> notifications; more than 3 collapse into one summary. */
export function planNotifications(items: InboxItem[]): PlannedNotification[] {
  if (items.length > BURST_LIMIT) return [{ title: tMain('notify.title.default'), body: tMain('notify.summary.burst', { count: items.length }), key: null }]
  const out: PlannedNotification[] = []
  for (const i of items) {
    const n = notificationFor(i)
    if (n) out.push({ ...n, key: i.key })
  }
  return out
}
