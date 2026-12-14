import type { ChatService } from './service'

/**
 * An app message for a bot in its conversation: into the running turn (steer), else as a new message. `newTurn: false`
 * never starts a turn. Best effort: 'none' when the app does not see the conversation any more.
 */
export async function tellConversation(chat: Pick<ChatService, 'steer' | 'submit'>, sessionId: string, text: string, o: { newTurn?: boolean } = {}): Promise<'steer' | 'message' | 'none'> {
  try {
    if ((await chat.steer(sessionId, text)).status === 'queued') return 'steer'
    if (o.newTurn === false) return 'none'
    await chat.submit(sessionId, text)
    return 'message'
  } catch {
    return 'none'
  }
}
