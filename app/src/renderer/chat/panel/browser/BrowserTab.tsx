// The Browser tab of the chat Info panel (BrowserPanel.dc.html): the bot's own browser, live. The page itself is
// a native view the main process lays over `.bw-page` (browserAttach); whenever an HTML layer covers that area
// (the ⋯ menu, the "Take over" card, a dialog, ⌘K, a toast) the view is swapped for a still picture (browserFreeze),
// because a native view always draws above the DOM.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import type { BrowserState } from '../../../../shared/browser'
import { BotAvatar } from '../../../bots/BotAvatar'
import { useBotNames } from '../../../hooks/useBotNames'
import { botColor } from '../../../ui/botColor'
import { errorText } from '../../../ui/errorText'
import { activeTab, asking, clock, splitUrl, statusBar, tileLetter, waitsFor } from './model'
import './browser.css'
import { useT } from '../../../i18n/I18nProvider'

export interface BrowserTabProps {
  /** The bot (profile name) whose browser this is. */
  profile: string
  /** The conversation the panel belongs to (InfoSidebar / writeInfoOpen key). */
  sessionKey: string
}

/** Layers that, when they overlap the page area, need the still picture (they are DOM, the page is not). */
const COVERING = '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], .toast, .cmdk, [data-covers-browser]'

function useBrowserState(profile: string): [BrowserState | null, (s: BrowserState) => void] {
  const [state, setState] = useState<BrowserState | null>(null)
  useEffect(() => {
    let live = true
    setState(null)
    const off = window.nisso.onBrowserChanged((s) => {
      if (live && s.profile === profile) setState(s)
    })
    window.nisso.browserState(profile).then(
      (s) => live && setState(s),
      () => undefined
    )
    return () => {
      live = false
      off()
    }
  }, [profile])
  return [state, setState]
}

function useNow(on: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!on) return
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [on])
  return now
}

const intersects = (a: DOMRect, b: DOMRect) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom

/** Whether some DOM layer outside the page area covers it now (checked on every DOM change, once a frame). */
function useCovered(page: React.RefObject<HTMLDivElement | null>, active: boolean): boolean {
  const [covered, setCovered] = useState(false)
  useEffect(() => {
    if (!active) {
      setCovered(false)
      return
    }
    let raf = 0
    const check = () => {
      raf = 0
      const el = page.current
      if (!el) return
      const r = el.getBoundingClientRect()
      const hit = [...document.querySelectorAll<HTMLElement>(COVERING)].some((n) => !el.contains(n) && n.offsetParent !== null && intersects(n.getBoundingClientRect(), r))
      setCovered(hit)
    }
    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(check)
    }
    const mo = new MutationObserver(schedule)
    mo.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'role', 'open', 'hidden', 'style'] })
    schedule()
    return () => {
      mo.disconnect()
      if (raf) cancelAnimationFrame(raf)
    }
  }, [active, page])
  return covered
}

export function BrowserTab({ profile }: BrowserTabProps) {
  const { t: tr } = useT()
  const nameOf = useBotNames()
  const bot = nameOf(profile)
  const [state, setState] = useBrowserState(profile)
  const [menu, setMenu] = useState(false)
  const [typing, setTyping] = useState<null | 'text' | 'secret'>(null)
  const [error, setError] = useState<string | null>(null)
  const page = useRef<HTMLDivElement>(null)

  const run = useCallback(async (fn: () => Promise<unknown>) => {
    setError(null)
    try {
      await fn()
    } catch (e) {
      setError(errorText(e))
    }
  }, [])

  const on = !!state?.enabled
  const tab = state ? activeTab(state) : undefined
  const hasPage = on && !!tab
  const ask = state && hasPage ? asking(state) : undefined
  const control = state?.control ?? 'bot'
  const held = control !== 'bot'
  const explicit = control === 'user-explicit'
  const covered = useCovered(page, hasPage)
  const frozen = hasPage && (menu || !!ask || covered)
  const now = useNow(!!state?.holdEndsAt || !!ask)

  // The native view follows the page area (inset 2 px inside the green frame while the owner drives).
  useLayoutEffect(() => {
    const el = page.current
    if (!hasPage || !el) {
      void window.nisso.browserAttach(profile, null).catch(() => undefined)
      return
    }
    let retry: ReturnType<typeof setTimeout> | undefined
    let tries = 0
    const send = () => {
      clearTimeout(retry)
      const r = el.getBoundingClientRect()
      const inset = explicit ? 2 : 0
      if (r.width < 4 || r.height < 4) {
        // Not laid out yet (a tab switch mid-layout). A ResizeObserver never fires in an occluded or hidden window,
        // so measure again shortly instead of leaving the page area empty.
        if (tries++ < 20) retry = setTimeout(send, 100)
        return void window.nisso.browserAttach(profile, null).catch(() => undefined)
      }
      tries = 0
      void window.nisso.browserAttach(profile, { x: r.left + inset, y: r.top + inset, width: r.width - 2 * inset, height: r.height - 2 * inset }).catch(() => undefined)
    }
    send()
    const ro = new ResizeObserver(send)
    ro.observe(el)
    window.addEventListener('resize', send)
    document.addEventListener('visibilitychange', send)
    return () => {
      clearTimeout(retry)
      ro.disconnect()
      window.removeEventListener('resize', send)
      document.removeEventListener('visibilitychange', send)
    }
  }, [profile, hasPage, explicit])
  useEffect(() => () => void window.nisso.browserAttach(profile, null).catch(() => undefined), [profile])

  useEffect(() => {
    if (!hasPage) return
    void window.nisso.browserFreeze(profile, frozen).catch(() => undefined)
  }, [profile, hasPage, frozen])
  useEffect(() => () => void window.nisso.browserFreeze(profile, false).catch(() => undefined), [profile])

  useEffect(() => {
    if (!menu) return
    const close = (e: KeyboardEvent) => e.key === 'Escape' && setMenu(false)
    window.addEventListener('keydown', close)
    return () => window.removeEventListener('keydown', close)
  }, [menu])

  if (!state) return <div className="bw-root" aria-busy="true" />

  const setEnabled = (v: boolean) => run(async () => setState(await window.nisso.browserSetEnabled(profile, v)))
  const hold = (v: boolean) => run(() => window.nisso.browserHold(profile, v))
  const bar = statusBar(state, bot)

  return (
    <div className="bw-root">
      <div className="bw-switch-row">
        <button type="button" role="switch" aria-checked={on} aria-label={tr('browser.use')} className="bw-switch" onClick={() => void setEnabled(!on)}>
          <span className="bw-knob" />
        </button>
        <span className="bw-switch-text">
          <span className="bw-switch-label">{tr('browser.use')}</span>
          <span className="bw-hint">{on ? (state.overridden ? tr('browser.hint.overridden', { bot }) : tr('browser.hint.own', { bot })) : tr('browser.hint.off', { bot })}</span>
        </span>
        {on && (
          <>
            <span className="bw-chip" title={tr('browser.profileTitle')}>
              <BotAvatar profile={profile} label={bot} size={14} />
              {tr('browser.profileOf', { bot })} <span className="bw-caret">▾</span>
            </span>
            <button type="button" className="bw-icon-btn" aria-label={tr('browser.menuLabel')} aria-expanded={menu} onClick={() => setMenu((m) => !m)}>
              ⋯
            </button>
          </>
        )}
      </div>
      {error && (
        <p className="bw-error" role="alert">
          {error}
        </p>
      )}
      {!on && (
        <div className="bw-empty">
          <span className="bw-empty-tile" aria-hidden>
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6">
              <rect x="3" y="4" width="18" height="16" rx="2.5" />
              <path d="M3 9h18M6.5 6.5h.01M9 6.5h.01" />
            </svg>
          </span>
          <b className="bw-empty-title">{tr('browser.offTitle')}</b>
          <span className="bw-empty-text">{tr('browser.offText', { bot })}</span>
          <button type="button" className="bw-btn bw-btn-primary" onClick={() => void setEnabled(true)}>
            {tr('browser.turnOn')}
          </button>
          <span className="bw-foot">{tr('browser.offFoot', { bot })}</span>
        </div>
      )}
      {on && !tab && (
        <div className="bw-empty">
          <b className="bw-empty-title">{tr('browser.noPage')}</b>
          <span className="bw-empty-text">{tr('browser.noPageText', { bot })}</span>
          <div className="bw-facts">
            <div className="bw-fact">
              <span>{tr('browser.fact.signIns')}</span>
              <span>{tr('browser.fact.signInsText')}</span>
            </div>
            <div className="bw-fact">
              <span>{tr('browser.fact.profile')}</span>
              <span>{tr('browser.fact.profileText', { bot })}</span>
            </div>
          </div>
          <button type="button" className="bw-btn" onClick={() => void run(() => window.nisso.browserTab(profile, { op: 'new' }))}>
            {tr('browser.openPage')}
          </button>
        </div>
      )}
      {hasPage && tab && (
        <>
          <div className="bw-tabs" role="tablist" aria-label={tr('browser.tabs')}>
            {state.tabs.map((t) => (
              <div key={t.id} role="tab" aria-selected={t.active} className={`bw-tab${state.tabs.length > 2 ? ' bw-tab-narrow' : ''}`} onClick={() => void run(() => window.nisso.browserTab(profile, { op: 'select', id: t.id }))}>
                <span className="bw-fav" style={{ background: botColor(splitUrl(t.url).host || t.title) }} aria-hidden>
                  {tileLetter(t)}
                </span>
                <span className="bw-tab-title">{t.title || splitUrl(t.url).host || tr('browser.newTabTitle')}</span>
                {t.active && explicit && <span className="bw-held-dot" aria-label={tr('browser.youDriveDot')} />}
                <button
                  type="button"
                  className="bw-tab-x"
                  aria-label={tr('browser.closeTab')}
                  onClick={(e) => {
                    e.stopPropagation()
                    void run(() => window.nisso.browserTab(profile, { op: 'close', id: t.id }))
                  }}
                >
                  ×
                </button>
              </div>
            ))}
            <button type="button" className="bw-icon-btn bw-new-tab" aria-label={tr('browser.newTab')} onClick={() => void run(() => window.nisso.browserTab(profile, { op: 'new' }))}>
              +
            </button>
          </div>
          <div className="bw-nav">
            <button type="button" className="bw-nav-btn" aria-label={tr('browser.back')} onClick={() => void run(() => window.nisso.browserNav(profile, 'back'))}>
              ‹
            </button>
            <button type="button" className="bw-nav-btn" aria-label={tr('browser.forward')} onClick={() => void run(() => window.nisso.browserNav(profile, 'forward'))}>
              ›
            </button>
            <button type="button" className="bw-nav-btn" aria-label={tr('browser.reload')} onClick={() => void run(() => window.nisso.browserNav(profile, 'reload'))}>
              ↻
            </button>
            <AddressBar url={tab.url} loading={tab.loading} onGo={(u) => void run(() => window.nisso.browserNavigate(profile, u))} />
          </div>
          <div className={`bw-bar bw-bar-${bar.tone}`}>
            <span className="bw-pill">
              <span className="bw-pill-dot" />
              {bar.pill}
            </span>
            <span className="bw-bar-text">{bar.text}</span>
            {bar.button && (
              <button type="button" className={`bw-btn ${bar.button.primary ? 'bw-btn-primary' : ''}`} title={tr('browser.handsOff', { bot })} onClick={() => void hold(true)}>
                {bar.button.label}
              </button>
            )}
          </div>
          <div className={`bw-page${explicit ? ' bw-page-held' : ''}`} ref={page}>
            {frozen && state.frozen && state.frozen !== 'data:,' && <img className="bw-still" src={state.frozen} alt="" draggable={false} />}
            {ask && (
              <>
                <div className="bw-dim" />
                <div className="bw-ask" data-covers-browser>
                  <span className="bw-ask-head">
                    <BotAvatar profile={profile} label={bot} size={26} />
                    <b>{tr('browser.ask.title', { bot })}</b>
                    <span className="bw-ask-wait">{waitsFor(ask.expiresAt, now)}</span>
                  </span>
                  <span className="bw-ask-text">{ask.instruction}</span>
                  <span className="bw-ask-note">{tr('browser.ask.note', { bot })}</span>
                  <span className="bw-ask-acts">
                    <button type="button" className="bw-btn bw-btn-primary bw-btn-lg" onClick={() => void hold(true)}>
                      {tr('browser.takeOverNow')}
                    </button>
                    <button type="button" className="bw-btn bw-btn-lg" onClick={() => void run(() => window.nisso.browserTakeoverAnswer(ask.id, 'skipped'))}>
                      {tr('bots.wizard.skip')}
                    </button>
                    <button type="button" className="bw-btn bw-btn-quiet bw-btn-lg" onClick={() => void run(() => window.nisso.browserTakeoverAnswer(ask.id, 'vault'))}>
                      {tr('browser.fillFromVault')}
                    </button>
                  </span>
                </div>
              </>
            )}
            {explicit && <div className="bw-frame" aria-hidden />}
            {menu && (
              <BrowserMenu
                onClose={() => setMenu(false)}
                onType={(m) => {
                  setMenu(false)
                  setTyping(m)
                }}
                onRestart={() => {
                  setMenu(false)
                  void run(async () => {
                    for (const t of state.tabs) await window.nisso.browserTab(profile, { op: 'close', id: t.id })
                  })
                }}
                onClear={() => {
                  setMenu(false)
                  if (window.confirm(tr('browser.confirmClear', { bot }))) void run(() => window.nisso.browserClearData(profile))
                }}
              />
            )}
          </div>
          {typing && <TypeBar secret={typing === 'secret'} onCancel={() => setTyping(null)} onSend={(t) => void run(() => window.nisso.browserTypeText(profile, t)).then(() => setTyping(null))} />}
          {held && !typing && (
            <div className="bw-held">
              <span className="bw-held-text">
                <span>{tr('browser.held.text', { bot })}</span>
                <span className="bw-held-sub">
                  {state.holdEndsAt ? (
                    <>
                      {tr('browser.held.autoBefore')}
                      <b>{clock(state.holdEndsAt - now)}</b>
                      {tr('browser.held.autoAfter')}
                    </>
                  ) : (
                    tr('browser.held.soon')
                  )}
                </span>
              </span>
              <button type="button" className="bw-btn" onClick={() => setTyping('secret')}>
                {tr('browser.typeCode')}
              </button>
              <button type="button" className="bw-btn bw-btn-primary bw-btn-lg" onClick={() => void hold(false)}>
                {tr('browser.handBack')}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  )
}

function AddressBar({ url, loading, onGo }: { url: string; loading: boolean; onGo: (u: string) => void }) {
  const { t: tr } = useT()
  const [edit, setEdit] = useState<string | null>(null)
  const { host, rest, secure } = splitUrl(url)
  if (edit !== null) {
    return (
      <form
        className="bw-address"
        onSubmit={(e) => {
          e.preventDefault()
          if (edit.trim()) onGo(edit.trim())
          setEdit(null)
        }}
      >
        <input className="bw-address-input" aria-label={tr('browser.address')} autoFocus value={edit} onChange={(e) => setEdit(e.target.value)} onBlur={() => setEdit(null)} onKeyDown={(e) => e.key === 'Escape' && setEdit(null)} />
      </form>
    )
  }
  return (
    <button type="button" className="bw-address" aria-label={tr('browser.address')} onClick={() => setEdit(url === 'about:blank' ? '' : url)}>
      {secure && (
        <svg className="bw-lock" width="11" height="12" viewBox="0 0 11 12" aria-hidden>
          <rect x="1" y="5" width="9" height="6.5" rx="1.5" fill="currentColor" />
          <path d="M3 5V3.6a2.5 2.5 0 0 1 5 0V5" fill="none" stroke="currentColor" strokeWidth="1.3" />
        </svg>
      )}
      <span className="bw-url">
        <span className="bw-host">{host === 'about:blank' ? '' : host}</span>
        <span className="bw-path">{rest}</span>
      </span>
      {loading && <span className="bw-loading">{tr('browser.loading')}</span>}
    </button>
  )
}

function MenuItem({ children, hint, danger, disabled, onClick }: { children: ReactNode; hint?: string; danger?: boolean; disabled?: boolean; onClick?: () => void }) {
  const { t: tr } = useT()
  return (
    <button type="button" role="menuitem" className={`bw-mi${danger ? ' bw-mi-danger' : ''}`} aria-disabled={disabled || undefined} title={disabled ? tr('browser.soon') : undefined} onClick={disabled ? undefined : onClick}>
      <span className="bw-mi-label">{children}</span>
      {(hint || disabled) && <span className="bw-mi-hint">{hint ?? tr('browser.soon')}</span>}
    </button>
  )
}

function BrowserMenu({ onClose, onType, onRestart, onClear }: { onClose: () => void; onType: (m: 'text' | 'secret') => void; onRestart: () => void; onClear: () => void }) {
  const { t: tr } = useT()
  return (
    <>
      <div className="bw-menu-catch" onClick={onClose} />
      <div className="bw-menu" role="menu" aria-label={tr('browser.menuLabel')}>
        <MenuItem onClick={() => onType('text')}>{tr('browser.menu.typeText')}</MenuItem>
        <MenuItem hint={tr('browser.menu.notSaved')} onClick={() => onType('secret')}>
          {tr('browser.menu.typeSecret')}
        </MenuItem>
        <div className="bw-sep" role="separator" />
        <MenuItem disabled>{tr('browser.menu.importChrome')}</MenuItem>
        <MenuItem disabled>{tr('browser.menu.pageSize')}</MenuItem>
        <MenuItem disabled>{tr('browser.menu.zoom')}</MenuItem>
        <MenuItem disabled>{tr('browser.menu.ownWindow')}</MenuItem>
        <div className="bw-sep" role="separator" />
        <MenuItem hint={tr('browser.menu.signInsKept')} onClick={onRestart}>
          {tr('browser.menu.restart')}
        </MenuItem>
        <MenuItem danger onClick={onClear}>
          {tr('browser.menu.clear')}
        </MenuItem>
      </div>
    </>
  )
}

/** "Type a code…" / "Type text…": straight into the focused field of the page; nothing is kept. */
function TypeBar({ secret, onSend, onCancel }: { secret: boolean; onSend: (t: string) => void; onCancel: () => void }) {
  const { t: tr } = useT()
  const [text, setText] = useState('')
  return (
    <form
      className="bw-held bw-type"
      onSubmit={(e) => {
        e.preventDefault()
        if (text) onSend(text)
        setText('')
      }}
    >
      <input
        className="bw-type-input"
        type={secret ? 'password' : 'text'}
        autoComplete="off"
        autoFocus
        aria-label={secret ? tr('browser.type.secretLabel') : tr('browser.type.textLabel')}
        placeholder={secret ? tr('browser.type.secretPlaceholder') : tr('browser.type.textPlaceholder')}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => e.key === 'Escape' && onCancel()}
      />
      <button type="button" className="bw-btn" onClick={onCancel}>
        {tr('common.cancel')}
      </button>
      <button type="submit" className="bw-btn bw-btn-primary bw-btn-lg" disabled={!text}>
        {tr('browser.type.send')}
      </button>
    </form>
  )
}
