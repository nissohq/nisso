import { useEffect, useRef, useState } from 'react'
import { useAllItems } from '../machines/others'
import type { EdgeView } from '../../shared/edge'
import { KeptDictation } from '../dictation/KeptDictation'
import { useBotList, useBotNames } from '../hooks/useBotNames'
import { useInboxState } from '../hooks/useInbox'
import { useT } from '../i18n/I18nProvider'
import { useSidebarBots } from '../shell/useSidebarBots'
import { EdgeChat, type EdgeDraft } from './EdgeChat'
import { EdgeHead } from './EdgeHead'
import { EdgeInbox } from './EdgeInbox'
import { useEdgeState } from './useEdgeState'

const BOTS_POLL_MS = 15_000
const MENU = '[role="menu"], [role="dialog"], [role="listbox"], [role="alertdialog"]'

/** Esc closes the window, unless something in it is open and takes the key. */
function useEscape(): void {
  useEffect(() => {
    let menu = false
    const before = (e: KeyboardEvent) => {
      if (e.key === 'Escape') menu = document.querySelector(MENU) !== null
    }
    const after = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !menu && !e.defaultPrevented && !e.isComposing) void window.nisso.edgeClose()
    }
    window.addEventListener('keydown', before, true)
    window.addEventListener('keydown', after)
    return () => {
      window.removeEventListener('keydown', before, true)
      window.removeEventListener('keydown', after)
    }
  }, [])
}

/** The window next to the tab: a bot's conversation, or Needs you. Hidden, it keeps what it showed last. */
export function EdgeWindow() {
  const { t } = useT()
  const { open } = useEdgeState()
  const { items, loaded: inboxLoaded } = useInboxState()
  const allWaiting = useAllItems(items)
  const { bots: all, refresh } = useBotList(open ? BOTS_POLL_MS : undefined)
  const { bots, loaded } = useSidebarBots(items, open ? BOTS_POLL_MS : 0)
  const [last, setLast] = useState<EdgeView | null>(open)
  if (open && open !== last) setLast(open)
  const view = open ?? last
  const drafts = useRef(new Map<string, EdgeDraft>())
  const nameOf = useBotNames()
  useEscape()

  const profile = view?.kind === 'bot' ? view.profile : null
  const bot = bots.find((b) => b.name === profile)
  // Deleted, or hidden from the sidebar.
  const gone = loaded && open?.kind === 'bot' && !bot
  const hidden = !!all?.some((b) => b.name === profile)
  const goneRef = useRef(gone)
  goneRef.current = gone
  useEffect(() => {
    if (!gone) return
    if (hidden) return void window.nisso.edgeClose()
    let live = true
    // The tab may know of a bot made a moment ago that is not in this window's list yet.
    void refresh().then(() => setTimeout(() => live && goneRef.current && void window.nisso.edgeClose()))
    return () => {
      live = false
    }
  }, [gone, hidden, refresh])

  if (view?.kind === 'inbox')
    return (
      <div className="edge-window">
        <EdgeHead title={t('shell.routes.inbox')} />
        <EdgeInbox items={allWaiting} />
        <KeptDictation />
      </div>
    )
  return (
    <div className="edge-window">
      {!bot && <EdgeHead title={profile ? nameOf(profile) : ''} />}
      {bot && (
        <EdgeChat
          key={bot.name}
          bot={bot}
          isOpen={open !== null}
          items={items}
          inboxLoaded={inboxLoaded}
          draft={drafts.current.get(bot.name)}
          onLeave={(d) => (d ? drafts.current.set(bot.name, d) : drafts.current.delete(bot.name))}
        />
      )}
      <KeptDictation />
    </div>
  )
}
