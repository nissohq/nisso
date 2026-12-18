import { createContext, useContext } from 'react'
import type { ChatStart } from '../chat/start'
import type { ProjectTab, Route } from './routes'
import type { BotSection } from '../../shared/bots'

/** App-level navigation: the current section route. Conversations open as chat tabs, not routes. */
export interface Nav {
  route: Route
  /** The bot (profile name) whose page is open on Bots (unset = the list), or the All conversations filter. */
  bot?: string
  /** Section the bot page should show; unset = the bot's last viewed section (first time: overview). */
  botSection?: BotSection
  /** The bot's home (composer + earlier conversations) instead of its settings page. */
  botHome?: boolean
  /** The project whose page is open (route `project`), and its tab. */
  project?: string
  projectTab?: ProjectTab
  /** Set by `openFile`: the Documents page opens this path when `n` changes. */
  reveal?: { path: string; n: number; folder?: boolean }
  navigate(route: Route): void
  /** Open (or focus) that stored session as a chat tab; an empty id opens a new conversation. `draft` pre-fills its
   * composer; with `send` it is sent at once (a new conversation started from a bot's home);
   * `start` adds its files, model or command. */
  openSession(storedId: string, profile?: string, draft?: string, send?: boolean, start?: ChatStart): void
  /** The bot's home: start a conversation, see the earlier ones, reach its settings. */
  openBotHome?(name: string): void
  /** Open the bot's page, on `section` when given. `navigate('bots')` shows the list (clears `bot`). */
  openBot(name: string, section?: BotSection): void
  /** Go to the full conversation list (All conversations), filtered to that bot (profile name). */
  openSessions?(bot: string): void
  openProject?(id: string, tab?: ProjectTab): void
  /** Open the file on the Documents page (on the phone: in a sheet); with `folder` the path is a folder to list. */
  openFile(path: string, o?: { folder?: boolean }): void
  /** The Files page calls this once it has applied `reveal`, so a remount does not replay it. */
  consumeReveal(): void
}

const NOOP: Nav = { route: 'home', navigate() {}, openSession() {}, openBot() {}, openFile() {}, consumeReveal() {} }

const NavContext = createContext<Nav>(NOOP)

export const NavProvider = NavContext.Provider

export function useNav(): Nav {
  return useContext(NavContext)
}
