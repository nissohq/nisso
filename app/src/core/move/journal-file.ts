import { join } from 'node:path'
import { StateFile } from '../../main/state-file'
import type { JournalSink, MoveJournal } from './machine'

/** `<userData>/homebase/move.json` (I10): the coordinating app's journal of the move in progress. */
export const MOVE_JOURNAL_FILE = 'move.json'

export interface StoredJournal {
  /** The target's machine id. */
  to: string
  /** Which side of the move this machine is. */
  localRole: 'source' | 'target'
  journal: MoveJournal
}

const file = (userData: string) => new StateFile(join(userData, 'homebase', MOVE_JOURNAL_FILE))

export function fileJournal(userData: string, meta: Omit<StoredJournal, 'journal'>): JournalSink {
  return {
    save: (journal) => file(userData).write({ ...meta, journal } satisfies StoredJournal, 0o600),
    clear: () => file(userData).remove()
  }
}

export function readJournal(userData: string): StoredJournal | null {
  const j = file(userData).read<Partial<StoredJournal> | null>(null)
  if (!j || typeof j.to !== 'string' || (j.localRole !== 'source' && j.localRole !== 'target') || !j.journal || typeof j.journal !== 'object') return null
  return j as StoredJournal
}

export function clearJournal(userData: string): void {
  file(userData).remove()
}
