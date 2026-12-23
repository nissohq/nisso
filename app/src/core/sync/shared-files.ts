import { join } from 'node:path'
import { clearSyncItem, raiseSyncItem, type SyncItem } from '../homebase/items'
import type { InboxStore } from '../../main/inbox/store'
import { appsSync } from './apps-sync'
import { fileSync } from './file-sync'
import { oneAtATime } from './one-at-a-time'
import type { HubClient } from './client'
import type { AppSide } from './apps-sync'
import type { Tree } from './tree'

const EVERY_MS = 30_000

export interface SharedFilesDeps {
  /** Its state is kept here. */
  dir: string
  self: string
  hubId: string
  client: Pick<HubClient, 'tree' | 'apps' | 'clockOffset'>
  docs: Tree
  apps: { side: AppSide; tree: Tree } | null
  inbox: Pick<InboxStore, 'items' | 'upsertExternal' | 'resolve'>
  /** The other machine answers, and nothing else writes here now. */
  ready(): boolean
  everyMs?: number
}

/**
 * The owner's documents and published apps on both machines (spec 2026-12-23), run by the Mac. Apart from the bots'
 * passes: a big file must not hold those up.
 */
export function sharedFiles(o: SharedFilesDeps): { start(): void; stop(): void; pass(): Promise<void> } {
  const { inbox } = o
  // A VPS of an older version has no such folders: nothing travels, and nobody is told.
  let isOld = false
  const vpsTree = (name: 'docs' | 'apps'): Tree => {
    const t = o.client.tree(name)
    return {
      ...t,
      async list() {
        const l = await t.list()
        isOld = l === null
        return l ?? 'missing'
      }
    }
  }
  const files = fileSync({
    stateFile: join(o.dir, 'files-state.json'),
    mac: o.docs,
    vps: vpsTree('docs'),
    clockOffset: () => o.client.clockOffset(),
    events: { conflict: (c) => raiseSyncItem(inbox, 'fileConflict', c.path, { file: c.path, copy: c.copy, machine: c.lost === 'mac' ? 'VPS' : 'Mac' }) }
  })
  const apps = o.apps && appsSync({ stateFile: join(o.dir, 'apps-state.json'), id: `${o.self}|${o.hubId}`, mac: o.apps, vps: { side: o.client.apps, tree: vpsTree('apps') } })
  const tell = (which: SyncItem, on: boolean, params: Record<string, string | number> = {}): void => {
    if (on) raiseSyncItem(inbox, which, 'documents', params)
    else clearSyncItem(inbox, which, 'documents')
  }
  const failed = (what: string) => (e: unknown): null => {
    console.warn(`[files] ${what}: ${e instanceof Error ? e.message : String(e)}`)
    return null
  }

  const pass = oneAtATime(async (): Promise<void> => {
    if (!o.ready()) return
    const f = await files.pass().catch(failed('the documents pass failed'))
    if (f) {
      tell('filesOver', f.held === 'over')
      tell('filesEmpty', f.held === 'empty')
      if (!f.held) tell('filesTooBig', f.tooBig.length > 0, { count: f.tooBig.length, file: f.tooBig[0] ?? '' })
    }
    const a = apps && !isOld && o.ready() ? await apps.pass().catch(failed('the apps pass failed')) : null
    if (f && !f.held) {
      tell('filesFull', f.full || a?.full === true)
      const stuck = [...f.stuck, ...(a?.stuck ?? [])]
      tell('filesStuck', stuck.length > 0, { count: stuck.length, file: stuck[0] ?? '' })
    }
  })

  let timer: ReturnType<typeof setTimeout> | null = null
  let stopped = false
  const schedule = (): void => {
    if (stopped) return
    timer = setTimeout(() => void pass().finally(schedule), o.everyMs ?? EVERY_MS)
    timer.unref?.()
  }
  return {
    start: () => void pass().finally(schedule),
    stop() {
      stopped = true
      if (timer) clearTimeout(timer)
    },
    pass
  }
}
