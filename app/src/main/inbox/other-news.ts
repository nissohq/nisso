import type { InboxItem } from '../../shared/inbox'
import type { StateFile } from '../state-file'

/**
 * Which of another machine's items are new since the last time, also over a restart. The first look at a machine tells
 * nothing: what waited there already is no news. An item that went and comes back is new again.
 */
export function createOtherNews(file: Pick<StateFile, 'read' | 'write'>): (machine: string, items: InboxItem[]) => InboxItem[] {
  return (machine, items) => {
    const raw = file.read<unknown>({})
    const all = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
    const old = Array.isArray(all[machine]) ? new Set(all[machine] as unknown[]) : null
    const keys = items.map((i) => i.key)
    if (!old || old.size !== keys.length || keys.some((k) => !old.has(k))) file.write({ [machine]: keys })
    return old ? items.filter((i) => !old.has(i.key)) : []
  }
}
