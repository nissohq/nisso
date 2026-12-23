import { Inbox } from 'lucide-react'
import { useAllItems } from '../machines/others'
import { useEffect, useRef, useState, type CSSProperties, type PointerEvent, type ReactNode } from 'react'
import { EDGE, sameEdgeView, type EdgeView } from '../../shared/edge'
import { badgeCount, countsTowardBadge } from '../../shared/inbox'
import { BotAvatar } from '../bots/BotAvatar'
import { useBotList } from '../hooks/useBotNames'
import { useInbox } from '../hooks/useInbox'
import { useT } from '../i18n/I18nProvider'
import { useSidebarBots } from '../shell/useSidebarBots'
import { useEdgeGlass } from './useEdgeGlass'
import { useEdgeState } from './useEdgeState'

/** Everything but the buttons: the corners, the grip and the space around them. */
const FRAME_PX = 62
const BUTTON_PX = 36
const GAP_PX = 4
/** Changes made in the app arrive at once (lib/windows); this is for those made elsewhere, such as on the phone. */
const BOTS_POLL_MS = 5 * 60_000

/** The tab's outline: it grows out of the screen's edge in two hollow curves. */
const outline = (h: number): string =>
  `M47 0C47 14 40 20 28 20H16Q.5 20 .5 36V${h - 36}Q.5 ${h - 20} 16 ${h - 20}H28C40 ${h - 20} 47 ${h - 14} 47 ${h}`

/** Over the glass: its own shape (src/main/edge/glass.ts), which has no hollow curves. */
const pill = (h: number): string => `M47 20H16Q0 20 0 36V${h - 36}Q0 ${h - 20} 16 ${h - 20}H47Z`

function useWindowHeight(): number {
  const [h, setH] = useState(window.innerHeight)
  useEffect(() => {
    const on = () => setH(window.innerHeight)
    window.addEventListener('resize', on)
    return () => window.removeEventListener('resize', on)
  }, [])
  return h
}

/** Pulling the tab from anywhere on it. The main process moves the window; this tells when. */
function useTabDrag() {
  const dragged = useRef(false)
  const off = useRef(() => {})
  useEffect(() => () => off.current(), [])
  const onPointerDown = (e: PointerEvent) => {
    if (e.button !== 0) return
    off.current()
    dragged.current = false
    const { screenX, screenY } = e
    const move = (ev: globalThis.PointerEvent) => {
      if (!dragged.current) {
        if (Math.hypot(ev.screenX - screenX, ev.screenY - screenY) < EDGE.clickPx) return
        dragged.current = true
        void window.nisso.edgeDrag('start')
      }
      void window.nisso.edgeDrag('move')
    }
    const up = () => {
      off.current()
      if (dragged.current) void window.nisso.edgeDrag('end')
    }
    off.current = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', up)
      off.current = () => {}
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', up)
  }
  /** The click that ends a drag opens nothing. */
  const click = (fn: () => void) => () => {
    if (!dragged.current) fn()
    dragged.current = false
  }
  return { onPointerDown, click }
}

function TabButton({ name, count, pressed, onClick, children }: { name: string; count: number; pressed: boolean; onClick: () => void; children: ReactNode }) {
  const { t } = useT()
  return (
    <button type="button" className="edge-btn" aria-label={count ? t('edge.waiting', { name, count }) : name} title={name} aria-pressed={pressed} onClick={onClick}>
      {children}
      {count > 0 && <span className="edge-badge">{count > 99 ? '99+' : count}</span>}
    </button>
  )
}

/** The tab at the side of the screen: the sidebar's bots, then Needs you. */
export function EdgeTab() {
  const { t } = useT()
  const items = useInbox()
  useBotList(BOTS_POLL_MS)
  const { bots, loaded } = useSidebarBots(items, 0)
  const { side, open } = useEdgeState()
  const glass = useEdgeGlass()
  const height = useWindowHeight()
  const { onPointerDown, click } = useTabDrag()
  const now = Math.floor(Date.now() / 1000)
  const all = useAllItems(items)
  const waits = (who: string) => items.filter((i) => i.who === who && countsTowardBadge(i, now)).length

  const wanted = FRAME_PX + (bots.length + 1) * (BUTTON_PX + GAP_PX) - GAP_PX
  useEffect(() => {
    if (loaded) void window.nisso.edgeTabHeight(wanted)
  }, [loaded, wanted])

  const button = (view: EdgeView, name: string, count: number, body: ReactNode) => (
    <TabButton key={view.kind === 'bot' ? view.profile : '·inbox'} name={name} count={count} pressed={sameEdgeView(open, view)} onClick={click(() => void window.nisso.edgeToggle(view))}>
      {body}
    </TabButton>
  )
  return (
    <nav className="edge-tab" data-side={side} data-glass={glass > 0 || undefined} style={{ '--edge-fill': `${100 - glass}%` } as CSSProperties} aria-label={t('edge.tab')} onPointerDown={onPointerDown}>
      <svg className="edge-shape" width={EDGE.tabW} height={height} viewBox={`0 0 ${EDGE.tabW} ${height}`} aria-hidden="true">
        <path d={glass > 0 ? pill(height) : outline(height)} />
      </svg>
      <span className="edge-grip" aria-hidden="true" />
      <div className="edge-bots">{bots.map((b) => button({ kind: 'bot', profile: b.name }, b.displayName, waits(b.name), <BotAvatar profile={b.name} label={b.displayName} size={28} />))}</div>
      {button({ kind: 'inbox' }, t('shell.routes.inbox'), badgeCount(all, now), <Inbox size={18} strokeWidth={1.8} aria-hidden="true" />)}
    </nav>
  )
}
