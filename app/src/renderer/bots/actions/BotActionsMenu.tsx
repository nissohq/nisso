// The bot's ⋯ menu (BotCreate-14): pause/resume, hide, Kanban, Finder, export, delete. The main bot (default) is never
// paused or deleted; on the phone only the read-safe items stay.
import { MoreHorizontal } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { adminErrorText } from '../../../shared/admin'
import { useBotList } from '../../hooks/useBotNames'
import { setPrimaryBot, usePrimaryBot } from '../../hooks/usePrimaryBot'
import { isMobile, isOnMac } from '../../mobile/platform'
import { useNav } from '../../shell/Nav'
import { DeleteBotDialog } from './DeleteBotDialog'
import { usePauseFlow } from './PauseFlow'
import { showBotToast } from './toast'
import './bot-actions.css'
import { useT } from '../../i18n/I18nProvider'
import { useKanban } from '../../hooks/useKanban'

export interface BotActionsMenuProps {
  bot: { name: string; displayName: string }
  paused: boolean
  /** `panel` = the list's overview panel, `header` = the bot page header. */
  placement: 'panel' | 'header'
}

export interface MenuItem {
  key: string
  label: string
  desc?: string
  icon: string
  danger?: boolean
  run(): void
}

const MENU_W = 286

export function BotActionsMenu({ bot, paused, placement }: BotActionsMenuProps) {
  const { t } = useT()
  const nav = useNav()
  const list = useBotList()
  const btn = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const [at, setAt] = useState<{ x: number; y: number } | null>(null)
  const [hidden, setHidden] = useState<boolean | null>(null)
  const [del, setDel] = useState(false)
  const refresh = () => void list.refresh().catch(() => undefined)
  const flow = usePauseFlow(refresh)
  const isDefault = bot.name === 'default'
  const phone = isMobile()
  const primary = usePrimaryBot()
  const kanban = useKanban()

  useEffect(() => {
    if (!at) return
    let live = true
    window.nisso.getAppPrefs().then(
      (p) => live && setHidden((p.hiddenBots ?? []).includes(bot.name)),
      () => undefined
    )
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setAt(null)
    const onDown = (e: MouseEvent) => {
      if (!menu.current?.contains(e.target as Node) && !btn.current?.contains(e.target as Node)) setAt(null)
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('mousedown', onDown)
    return () => {
      live = false
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('mousedown', onDown)
    }
  }, [at, bot.name])
  useLayoutEffect(() => {
    if (at) menu.current?.querySelector<HTMLButtonElement>('button')?.focus()
  }, [at])

  const toggleHidden = async () => {
    const prefs = await window.nisso.getAppPrefs()
    const cur = prefs.hiddenBots ?? []
    const next = cur.includes(bot.name) ? cur.filter((n) => n !== bot.name) : [...cur, bot.name]
    await window.nisso.setAppPrefs({ hiddenBots: next })
    refresh()
  }
  const doExport = async () => {
    try {
      const r = await window.nisso.botExport(bot.name)
      if (r) showBotToast({ text: t('bots.actions.exported', { file: r.archive.split('/').pop() }), action: { label: t('bots.actions.reveal'), run: () => void window.nisso.revealInFinder(r.archive).catch(() => undefined) } })
    } catch (e) {
      showBotToast({ tone: 'bad', text: adminErrorText(e) || t('bots.actions.exportFailed') })
    }
  }

  const items: (MenuItem | 'sep')[] = []
  if (!isDefault && !phone)
    items.push(
      paused
        ? { key: 'resume', label: t('bots.actions.resume'), desc: t('bots.actions.resumeDesc'), icon: '▸', run: () => void flow.resume(bot) }
        : { key: 'pause', label: t('bots.actions.pause'), desc: t('bots.actions.pauseDesc'), icon: '‖', run: () => void flow.pause(bot) }
    )
  if (primary !== bot.name)
    items.push({ key: 'primary', label: t('bots.actions.makePrimary'), desc: t('bots.actions.makePrimaryDesc'), icon: '★', run: () => void setPrimaryBot(bot.name).catch(() => showBotToast({ tone: 'bad', text: t('bots.actions.makePrimaryFailed') })) })
  items.push({ key: 'hide', label: hidden ? t('bots.actions.showInSidebar') : t('bots.actions.hideFromSidebar'), icon: '⊘', run: () => void toggleHidden().catch(() => undefined) })
  if (kanban) items.push({ key: 'kanban', label: t('bots.actions.openKanban'), icon: '▦', run: () => {
        try {
          localStorage.setItem('nisso.tasks.botOnce', bot.name)
        } catch {
          /* storage unavailable: the Kanban opens unfiltered */
        }
        nav.navigate('kanban')
      }
    })
  if (isOnMac()) {
    items.push({ key: 'finder', label: t('bots.actions.revealFolder'), icon: '▤', run: () => void window.nisso.botReveal(bot.name).catch(() => undefined) })
    items.push({ key: 'export', label: t('bots.actions.export'), desc: t('bots.actions.exportDesc'), icon: '↓', run: () => void doExport() })
  }
  if (!isDefault && !phone) items.push('sep', { key: 'delete', label: t('bots.actions.delete'), icon: '⌫', danger: true, run: () => setDel(true) })

  const open = () => {
    const r = btn.current?.getBoundingClientRect()
    if (!r) return
    const x = Math.max(8, Math.min(r.right - MENU_W, window.innerWidth - MENU_W - 8))
    setAt({ x, y: r.bottom + 6 })
  }
  const pick = (it: MenuItem) => {
    setAt(null)
    it.run()
  }
  const onMenuKey = (e: React.KeyboardEvent) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
    e.preventDefault()
    const bs = [...(menu.current?.querySelectorAll<HTMLButtonElement>('button') ?? [])]
    const i = bs.indexOf(document.activeElement as HTMLButtonElement)
    bs[(i + (e.key === 'ArrowDown' ? 1 : bs.length - 1)) % bs.length]?.focus()
  }

  return (
    <>
      <button
        ref={btn}
        type="button"
        className={`bot-actions-btn bot-actions-${placement}`}
        aria-label={t('bots.actions.menuLabel', { name: bot.displayName })}
        aria-haspopup="menu"
        aria-expanded={!!at}
        onClick={() => (at ? setAt(null) : open())}
      >
        <MoreHorizontal size={16} strokeWidth={2} aria-hidden="true" />
      </button>
      {at && (
        <div ref={menu} className="ba-menu" role="menu" aria-label={t('bots.actions.menuLabel', { name: bot.displayName })} style={{ left: at.x, top: at.y }} onKeyDown={onMenuKey}>
          {items.map((it, i) =>
            it === 'sep' ? (
              <div key={`sep${i}`} className="ba-sep" role="separator" />
            ) : (
              <button key={it.key} type="button" role="menuitem" className={`ba-item${it.danger ? ' is-danger' : ''}`} onClick={() => pick(it)}>
                <span className="ba-ico" aria-hidden>
                  {it.icon}
                </span>
                <span className="ba-item-text">
                  <span>{it.label}</span>
                  {it.desc && <span className="ba-item-d">{it.desc}</span>}
                </span>
              </button>
            )
          )}
        </div>
      )}
      {flow.dialog}
      {del && (
        <DeleteBotDialog
          bot={bot}
          onClose={() => setDel(false)}
          onPause={() => {
            setDel(false)
            void flow.pause(bot)
          }}
        />
      )}
    </>
  )
}
