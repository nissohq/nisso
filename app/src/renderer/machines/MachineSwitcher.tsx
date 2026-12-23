import { ChevronsUpDown, Plus } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { VpsViewTo } from '../../shared/vps-view'
import { isVpsView } from '../mobile/platform'
import { remoteBot } from '../../shared/sharing-guest'
import { useT } from '../i18n/I18nProvider'
import { useEngine } from '../hooks/useEngine'
import { useNav } from '../shell/Nav'
import { openSettings } from '../settings/sectionStore'
import { WaitDialog } from '../guest/JoinPage'
import { hostOf, neverJoined } from '../guest/useGuest'
import { SHORT_KEY } from '../guest/words'
import { AddMachineDialog } from './AddMachineDialog'
import { homeWhere, useHomeView } from './store'
import { useCurrentMachine, useJoinedHosts, type JoinedHost, type MachineId, type Tone } from './useMachines'
import './machines.css'

interface Row {
  id: MachineId
  kind: 'mac' | 'vps' | 'guest'
  name: string
  /** The closed chip's short name: "Mac", "VPS", "Julia's computer". */
  short: string
  letter: string
  detail: string
  status: string
  tone: Tone
}

/**
 * The sidebar head's chip (in place of the old wordmark + engine dot): the machine's colour with the Nisso mark, a
 * status dot, its short name. The menu below it: which Nisso is in use. "My own Nissos" (this Mac; the VPS when there
 * is one) and "Where I joined" (each host this machine joined as a guest). Spec 2026-12-12 §10: both own machines
 * run. Picking one of them only picks which one you see (owner decision 2026-12-18): nothing is paused, resumed or
 * moved by it, and nothing is asked, also while the other one does not answer.
 */
export function MachineSwitcher({ user = '', forVps = false }: { user?: string; /** The one beside the VPS's page: it does what that page's own switcher asks. */ forVps?: boolean }) {
  const { t } = useT()
  const nav = useNav()
  const { conn } = useEngine()
  const home = useHomeView()
  const hosts = useJoinedHosts()
  const current = useCurrentMachine()
  const [open, setOpen] = useState(false)
  const [adding, setAdding] = useState(false)
  const [waiting, setWaiting] = useState<string | null>(null)
  const box = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (!open) return
    const away = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false)
    }
    const esc = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      setOpen(false)
      button.current?.focus()
    }
    document.addEventListener('mousedown', away)
    document.addEventListener('keydown', esc)
    box.current?.querySelector<HTMLElement>('[role="menuitemradio"]')?.focus()
    return () => {
      document.removeEventListener('mousedown', away)
      document.removeEventListener('keydown', esc)
    }
  }, [open])

  const where = homeWhere(home)
  const moving = !!home.info?.moving
  const vps = home.vps

  const shared = home.shared
  const macStatus = (): [string, Tone] => {
    // On the VPS's page the engine asked is the VPS's, and the app around it runs on this Mac.
    if (shared) return conn?.server === 'down' && !isVpsView() ? [t('machines.status.down'), 'down'] : [t('machines.status.running'), 'ok']
    if (moving) return [t('machines.status.moving'), 'dim']
    if (where === 'conflict') return [t('machines.status.conflict'), 'down']
    if (where === 'vps') return [t('machines.status.idle'), 'dim']
    return conn?.server === 'down' ? [t('machines.status.down'), 'down'] : [t('machines.status.running'), 'ok']
  }
  const vpsStatus = (): [string, Tone] => {
    if (isVpsView()) return conn?.server === 'down' ? [t('machines.status.down'), 'down'] : [t('machines.status.running'), 'ok']
    if (shared) return home.vpsUp === null ? [t('machines.status.checking'), 'dim'] : home.vpsUp ? [t('machines.status.running'), 'ok'] : [t('machines.status.down'), 'down']
    if (moving) return [t('machines.status.moving'), 'dim']
    if (where === 'conflict') return [t('machines.status.conflict'), 'down']
    if (home.vpsUp === null) return [t('machines.status.checking'), 'dim']
    if (!home.vpsUp) return [t('machines.status.down'), 'down']
    return where === 'vps' ? [t('machines.status.running'), 'ok'] : [t('machines.status.reachable'), 'ok']
  }
  const hostStatus = (c: JoinedHost): [string, Tone] => {
    if (c.state === 'live') return [t('machines.status.reachable'), 'ok']
    if (neverJoined(c)) return [t('guest.short.never'), 'dim']
    return [t(SHORT_KEY[c.state]), c.state === 'unreachable' ? 'down' : 'dim']
  }

  const [ms, mt] = macStatus()
  const macDetail = shared
    ? user
      ? t('machines.mac.detailUser', { name: user })
      : ''
    : where === 'vps'
      ? t('machines.mac.detailBack')
      : vps
        ? t('machines.mac.detailHome')
        : user
          ? t('machines.mac.detailUser', { name: user })
          : ''
  const own: Row[] = [{ id: 'mac', kind: 'mac', name: t('machines.mac.name'), short: t('machines.mac.short'), letter: 'M', detail: macDetail, status: ms, tone: mt }]
  if (vps) {
    const [vs, vt] = vpsStatus()
    const detail = home.separate
      ? t('machines.vps.detailOwn', { name: vps.name })
      : shared
      ? home.vpsWaiting
        ? `${t('machines.vps.detailShared', { name: vps.name })} · ${t('machines.waiting', { count: home.vpsWaiting })}`
        : t('machines.vps.detailShared', { name: vps.name })
      : where === 'vps'
        ? t('machines.vps.detailHome', { name: vps.name })
        : where === 'conflict'
          ? t('machines.vps.detailConflict', { name: vps.name })
          : vps.name
    own.push({ id: 'vps', kind: 'vps', name: t('machines.vps.name'), short: t('machines.vps.name'), letter: 'V', detail, status: vs, tone: vt })
  }
  const joined: Row[] = hosts.map((c) => {
    const host = hostOf(c)
    const [s, tone] = hostStatus(c)
    return { id: `guest:${c.id}`, kind: 'guest', name: t('machines.guest.name', { host }), short: t('machines.guest.name', { host }), letter: [...host][0]?.toUpperCase() ?? '?', detail: t('machines.guest.detail', { count: c.bots }), status: s, tone }
  })
  const cur = [...own, ...joined].find((r) => r.id === current) ?? own[0]

  const settings = () => openSettings(nav, 'homebase')
  const pick = (r: Row) => {
    setOpen(false)
    if (r.kind === 'guest') {
      if (isVpsView()) return window.nissoHost?.go(r.id as VpsViewTo)
      const c = hosts.find((h) => `guest:${h.id}` === r.id)
      if (!c) return
      home.setWantVps(false)
      if (shared && home.vpsShown) home.showVps(false)
      // No bots may be known: the page of any of them tells what is the matter (as the sidebar's host groups).
      nav.openBot(remoteBot(c.id, c.firstBot ?? '-'))
      return
    }
    if (shared) {
      if (r.kind === 'mac') {
        home.setWantVps(false)
        home.select('mac')
        if (home.vpsShown) home.showVps(false)
        else if (current !== 'mac') nav.navigate('home')
        return
      }
      if (!vps) return
      // It does not answer: this Mac stays on screen, the strip says so and shows the VPS once it answers.
      if (home.vpsUp === false) return home.setWantVps(true)
      if (current !== 'mac') nav.navigate('home')
      home.showVps(true)
      return
    }
    // An old one-home state (no move from here any more, spec 2026-12-12 ruling 5): its window, or the settings.
    if (moving || where === 'conflict') return settings()
    if (r.kind === 'mac') {
      home.setWantVps(false)
      if (where === 'vps') {
        void Promise.resolve(window.nisso.homebaseGuestView(false)).catch(() => undefined)
        return settings()
      }
      if (current !== 'mac') nav.navigate('home')
      return
    }
    if (where === 'vps') {
      void Promise.resolve(window.nisso.homebaseGuestView(true)).catch(() => undefined)
      return
    }
    settings()
  }

  // The VPS's page covers this window: what its switcher and its settings ask for happens here.
  const go = useRef<(to: VpsViewTo) => void>(() => undefined)
  go.current = (to) => {
    if (to === 'mac') return pick(own[0])
    if (to === 'setup' || to === 'add') {
      home.setVpsPage('setup')
      if (to === 'add') setAdding(true)
      return
    }
    const r = joined.find((x) => x.id === to)
    if (r) pick(r)
  }
  useEffect(() => (forVps ? window.nisso.onVpsViewGo?.((to) => go.current(to)) : undefined), [forVps])

  const item = (r: Row) => (
    <button key={r.id} type="button" role="menuitemradio" aria-checked={r.id === cur.id} className="mc-item" onClick={() => pick(r)}>
      <span className={`mc-tile is-${r.kind}`} aria-hidden="true">
        {r.letter}
      </span>
      <span className="mc-text">
        <span className="mc-name">{r.name}</span>
        {r.detail && <span className="mc-detail">{r.detail}</span>}
      </span>
      <span className="mc-status">
        <span className={`mc-dot is-${r.tone}`} aria-hidden="true" />
        {r.status}
      </span>
    </button>
  )

  return (
    <div className="mc" ref={box}>
      <button
        ref={button}
        type="button"
        className="mc-current"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t('machines.switcher', { name: cur.name, status: cur.status })}
        title={`${cur.name} · ${cur.status}`}
        onClick={() => {
          if (!open && isVpsView()) home.refresh()
          setOpen(!open)
        }}
      >
        <span className={`mc-ico is-${cur.kind}`} aria-hidden="true">
          N<span className={`mc-ico-dot is-${cur.tone}`} />
        </span>
        <span className="mc-short">{cur.short}</span>
        <ChevronsUpDown className="mc-chev" size={14} strokeWidth={2} aria-hidden="true" />
      </button>
      {open && (
        <div className="mc-menu" role="menu" aria-label={t('machines.switcher', { name: cur.name, status: cur.status })}>
          <div className="mc-group" role="group" aria-label={t('machines.own')}>
            <span className="mc-label" aria-hidden="true">
              {t('machines.own')}
            </span>
            {own.map(item)}
            {shared && vps && <span className="mc-hint">{t('machines.viewOnly')}</span>}
          </div>
          {joined.length > 0 && (
            <>
              <div className="mc-sep" role="separator" />
              <div className="mc-group" role="group" aria-label={t('machines.joined')}>
                <span className="mc-label" aria-hidden="true">
                  {t('machines.joined')}
                </span>
                {joined.map(item)}
              </div>
            </>
          )}
          <div className="mc-sep" role="separator" />
          <button
            type="button"
            role="menuitem"
            className="mc-item mc-add"
            onClick={() => {
              setOpen(false)
              if (isVpsView()) return window.nissoHost?.go('add')
              // The VPS's web UI would cover the dialog.
              if (home.vpsShown) home.setVpsPage('setup')
              setAdding(true)
            }}
          >
            <Plus size={16} strokeWidth={2} aria-hidden="true" />
            {t('machines.add')}
          </button>
        </div>
      )}
      {adding && (
        <AddMachineDialog
          onClose={() => setAdding(false)}
          onJoined={(id) => {
            setAdding(false)
            setWaiting(id)
          }}
          onAdded={(fresh) => {
            setAdding(false)
            // An empty Nisso: its setup is what comes next.
            if (fresh) return home.openNew()
            // Nothing moves until the owner picks the VPS here (owner decision 2026-12-12).
            home.refresh()
          }}
        />
      )}
      {waiting && <WaitDialog id={waiting} onClose={() => setWaiting(null)} />}
    </div>
  )
}
