import { createContext, useContext } from 'react'
import type { SessionSkill } from '../../shared/chat'
import { isRemote } from '../../shared/sharing-guest'

/** What message-part components (rendered by assistant-ui) need to know about their session. */
export interface ChatContextValue {
  profile: string
  /** Skills learned in the background, by the id of the message they belong under. */
  skills: Record<string, SessionSkill[]>
  /** The running turn waits for the user (a question or an approval is open). */
  waiting: boolean
}
export const ChatContext = createContext<ChatContextValue>({ profile: 'default', skills: {}, waiting: false })
export const useChatContext = () => useContext(ChatContext)
/** Whether the conversation is a lent bot's: what it says is a stranger's, and nothing it names is loaded or opened. */
export const useStranger = (): boolean => isRemote(useChatContext().profile)
