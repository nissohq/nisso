import type { EventEmitter } from 'node:events'
import type { ChatEvent, ChatStatus, ServerRequest } from '../shared/chat'
import { IPC } from '../shared/ipc'
import type { Broadcaster } from './broadcast'

type Emits = Pick<EventEmitter, 'on' | 'off'>

export interface LiveParts {
  connection: Emits
  inbox: Emits & { items(): unknown }
  chat?: Emits
  projects?: Emits
  dictation?: Emits
  apps?: Emits
}

/**
 * What happens in the app goes to everybody who looks at it: the Mac's windows and the phones, and on a VPS the phones and
 * the Mac's view of it. One list for both, so nothing is heard in one place only. Returns the end of it.
 */
export function passOn(s: LiveParts, b: Pick<Broadcaster, 'send'>): () => void {
  const offs: (() => void)[] = []
  const on = (from: Emits | undefined, event: string, cb: (...a: never[]) => void): void => {
    if (!from) return
    from.on(event, cb as (...a: unknown[]) => void)
    offs.push(() => void from.off(event, cb as (...a: unknown[]) => void))
  }
  on(s.connection, 'state', (state: unknown) => b.send(IPC.conn, state))
  on(s.chat, 'event', (e: ChatEvent) => b.send(IPC.chatEvent, e))
  // Answered in one window, or elsewhere: the others drop the question.
  on(s.chat, 'settled', (storedId: string, id: string) => b.send(IPC.chatEvent, { storedId, type: 'request.cancel', payload: { id } } satisfies ChatEvent))
  on(s.chat, 'request', (storedId: string, req: ServerRequest) => b.send(IPC.chatRequest, storedId, req))
  on(s.chat, 'status', (st: ChatStatus) => b.send(IPC.chatStatusChanged, st))
  on(s.apps, 'changed', () => b.send(IPC.appsChanged))
  on(s.projects, 'changed', () => b.send(IPC.projectsChanged))
  on(s.dictation, 'changed', (st: unknown) => b.send(IPC.dictationChanged, st))
  on(s.inbox, 'changed', () => b.send(IPC.inboxChanged, s.inbox.items()))
  return () => {
    for (const off of offs.splice(0)) off()
  }
}
