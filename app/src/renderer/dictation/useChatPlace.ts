import { useMemo, useState, useSyncExternalStore } from 'react'
import { freshPlace, leaveStart, movePlace, startPlace, subscribeTakes } from './takes'

/**
 * The place of a conversation, for what is dictated into its composer. One that has no id yet is a place too, each time
 * another one; `created` says that it has got its id. `given`: the place it has already, from the composer that started
 * it, or from a host that builds the view again.
 */
export function useChatPlace(profile: string, storedId: string | null, given?: string): { place: string; created: (id: string) => void } {
  const unnamed = useMemo(() => given ?? freshPlace(), [profile, storedId, given])
  const [named, setNamed] = useState<{ was: string; place: string } | null>(null)
  const of = (id: string): string => `chat:${profile}:${id}`
  return {
    place: storedId ? of(storedId) : named?.was === unnamed ? named.place : unnamed,
    created: (id) => {
      movePlace(unnamed, of(id))
      setNamed({ was: unnamed, place: of(id) })
    }
  }
}

/** The same for a composer outside a chat that starts conversations. `leave` when it is sent: the result goes into `ChatStart`. */
export function useStartPlace(composer: string): { place: string; leave: () => { dictation?: string } } {
  const place = useSyncExternalStore(subscribeTakes, () => startPlace(composer))
  return {
    place,
    leave: () => {
      const dictation = leaveStart(composer)
      return dictation ? { dictation } : {}
    }
  }
}
