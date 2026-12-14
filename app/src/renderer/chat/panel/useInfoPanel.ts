import { useCallback, useEffect, useState } from 'react'
import { LIVE_WIDTH, panelWidth, readTab, readWidth, writeTab } from './infoLayout'
import { onOpenInfoTab, takeOpenInfoTab, type InfoTab } from './infoTab'

/**
 * The Info panel's tab and width for one conversation. `openInfoTab(sessionKey, tab)` (a takeover, the inbox
 * "Open", the ◍ chip) opens the panel on that tab, but only in the conversation it names.
 */
export function useInfoPanel(infoKey: string | null, open: () => void) {
  const [tab, setTabState] = useState<InfoTab>(readTab)
  const [liveWidth, setLiveWidth] = useState<number>(readWidth)
  const setTab = useCallback((t: InfoTab) => {
    setTabState(t)
    writeTab(t)
  }, [])
  useEffect(
    () =>
      onOpenInfoTab((d) => {
        if (infoKey == null || d.sessionKey !== infoKey) return
        takeOpenInfoTab(infoKey)
        setTab(d.tab)
        open()
      }),
    [infoKey, open, setTab]
  )
  return { tab, setTab, liveWidth, setLiveWidth: (w: number) => setLiveWidth(w || LIVE_WIDTH), width: panelWidth(tab, liveWidth) }
}
