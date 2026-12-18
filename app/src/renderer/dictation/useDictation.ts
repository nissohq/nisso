import { useEffect, useId, useRef, useSyncExternalStore } from 'react'
import { dropTake, mountField, recordingPlace, startTake, stopTake, subscribeTakes, takeOf, transcribe, type Field, type Insert, type Note } from './takes'

export interface Dictation {
  /** `starting`: pressed, but nothing is heard yet. */
  state: 'idle' | 'starting' | 'recording' | 'working' | 'failed'
  seconds: number
  /** 0 to 1. */
  level: number
  /** Why it failed, for `errorText`. */
  error?: unknown
  /** Why nothing came of the last press. */
  note?: Note
  /** Another field of this window is being recorded for: a press does nothing here. */
  elsewhere: boolean
  toggle(): void
  retry(): void
  /** Throws away the recording, also a failed one, and the note. */
  cancel(): void
}

/**
 * Speech for one text field. `place` says what the text belongs to (a conversation, a document): it is given to `insert`
 * only while that place is on the screen, and is kept until then. Nothing is ever sent by it.
 */
export function useDictation(insert: Insert, place?: string): Dictation {
  const own = useId()
  const at = place ?? own
  const latest = useRef(insert)
  latest.current = insert
  const field = useRef<Field | null>(null)
  const take = useSyncExternalStore(subscribeTakes, () => takeOf(at))
  const elsewhere = useSyncExternalStore(subscribeTakes, () => (recordingPlace() ?? at) !== at)
  useEffect(() => {
    const mine: Field = { place: at, insert: (text) => latest.current(text) }
    field.current = mine
    return mountField(mine)
  }, [at])

  return {
    state: !take || take.phase === 'note' || take.phase === 'text' ? 'idle' : take.phase,
    seconds: take?.phase === 'recording' ? take.seconds : 0,
    level: take?.phase === 'recording' ? take.level : 0,
    error: take?.phase === 'failed' ? take.error : undefined,
    note: take?.phase === 'note' ? take.note : undefined,
    elsewhere,
    toggle: () => {
      if (take?.phase === 'starting' || take?.phase === 'recording') stopTake(take.id)
      else if (take?.phase === 'failed') void transcribe(take.id)
      else if (field.current) startTake(field.current)
    },
    retry: () => {
      if (take?.phase === 'failed') void transcribe(take.id)
    },
    cancel: () => {
      if (take) dropTake(take.id)
    }
  }
}
