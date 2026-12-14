import fs from 'node:fs'
import { join } from 'node:path'
import { createCronAdmin } from '../../main/admin/cron'
import { createHome } from '../../main/home'
import { InboxStore } from '../../main/inbox/store'
import { StateFile } from '../../main/state-file'
import { listProfiles } from '../../main/vault/service'
import type { Manifest } from './manifest'
import { nissoHomes } from './nisso'

type Http = Parameters<typeof createHome>[0] & Parameters<typeof createCronAdmin>[0]

export interface CounterSources {
  http: Http
  hindsight: { bankIds(): Promise<string[]>; count(bank: string): Promise<number> }
  inbox: { items(): unknown[] }
  /** The engine home (HERMES_HOME) of the engine. */
  home: string
  /** Nisso memory's live rows of one profile home (nisso_memory's `stats`); counted as `memories:nisso:<profile>`. */
  nisso?: { count(home: string): Promise<number> }
}

function countSkills(dir: string): number {
  let n = 0
  const walk = (d: string) => {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(d, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      if (e.isDirectory()) walk(join(d, e.name))
      else if (e.name === 'SKILL.md') n++
    }
  }
  walk(dir)
  return n
}

/** Everything a move must carry over, counted the same way on both machines (the verify step compares them). */
export async function countAll(c: CounterSources): Promise<Manifest['counts']> {
  const home = createHome(c.http)
  const cron = createCronAdmin(c.http)
  let kanbanCards = 0
  for (const b of await home.boards()) {
    for (const col of (await home.board(b.slug)).columns) kanbanCards += col.tasks.length
  }
  const counts: Manifest['counts'] = {
    profiles: listProfiles(join(c.home, 'profiles')).length,
    skills: countSkills(c.home),
    sessions: (await home.recentSessions(100_000, { strict: true })).length,
    cronJobs: (await cron.cronJobs('all')).length,
    kanbanCards,
    inboxItems: c.inbox.items().length
  }
  for (const bank of await c.hindsight.bankIds()) counts[`memories:${bank}`] = await c.hindsight.count(bank)
  if (c.nisso) for (const h of nissoHomes(c.home)) counts[`memories:nisso:${h.profile}`] = await c.nisso.count(h.home)
  return counts
}

/** A state file that is only read: counting never writes (the inbox store prunes on load). */
class ReadOnlyStateFile extends StateFile {
  override write(): void {
    /* counting only */
  }
}

/**
 * I5: the inbox as it is on disk under `userData`, loaded the way the app loads them. A move's target
 * counts the restored files, never the running app's in-memory stores.
 */
export function fileCounterSources(userData: string): Pick<CounterSources, 'inbox'> {
  return {
    inbox: { items: () => new InboxStore(new ReadOnlyStateFile(join(userData, 'state.json'))).items() }
  }
}
