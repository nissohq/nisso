import type { ChatEvent } from '../../shared/chat'
import { LocalizedError } from '../../shared/i18n/errors'
import type { ChatService } from '../chat/service'
import type { NewTask } from '../home'

export interface FirstTaskDeps {
  chat: Pick<ChatService, 'create' | 'submit' | 'on' | 'off'>
  createTask: (board: string, input: NewTask) => Promise<{ id: string }>
  /** The board the welcome card goes on; null when there is none. */
  firstBoard: () => Promise<string | null>
}

export const FIRST_TASK_TIMEOUT_MS = 60_000

/** Sends the first message to the main assistant in a new session and waits for its first complete reply.
 * The wizard only finishes on a real reply (spec §9). */
export async function runFirstTask(
  d: FirstTaskDeps,
  text: string,
  timeoutMs = FIRST_TASK_TIMEOUT_MS,
  o: { existing?: string; onCreated?: (storedId: string) => void } = {}
): Promise<{ storedId: string }> {
  const msg = typeof text === 'string' ? text.trim() : ''
  if (!msg) throw new LocalizedError('onboarding.firstTaskFailed')
  let storedId: string
  if (o.existing) storedId = o.existing
  else {
    try {
      storedId = (await d.chat.create('default')).storedId
    } catch {
      throw new LocalizedError('onboarding.firstTaskFailed')
    }
    o.onCreated?.(storedId)
  }
  let onEvent: (e: ChatEvent) => void = () => {}
  let timer: ReturnType<typeof setTimeout> | undefined
  const reply = new Promise<{ storedId: string }>((resolve, reject) => {
    onEvent = (e) => {
      if (e?.storedId === storedId && e.type === 'message.complete') resolve({ storedId })
    }
    timer = setTimeout(() => reject(new LocalizedError('onboarding.noReply')), timeoutMs)
  })
  // Subscribed before submit: a fast (or synchronous) reply is not missed.
  d.chat.on('event', onEvent)
  try {
    // A retry on a timed-out session only waits: the message was already sent.
    if (!o.existing) {
      try {
        await d.chat.submit(storedId, msg)
      } catch {
        throw new LocalizedError('onboarding.firstTaskFailed')
      }
    }
    return await reply
  } finally {
    clearTimeout(timer)
    d.chat.off('event', onEvent)
  }
}
