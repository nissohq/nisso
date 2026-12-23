import { ChevronLeft, ChevronRight, MoreHorizontal } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { actionsForItem, badgeCount, canCloseWithoutAnswer, groupInbox, isTodo, seenQuestion, type InboxItem } from '../../shared/inbox'
import { InboxList, isTyping } from '../home/InboxList'
import { ItemDetail, SENT_MS } from '../home/ItemDetail'
import { SnoozeMenu } from '../home/SnoozeMenu'
import { useBots } from '../hooks/useBotNames'
import { useT } from '../i18n/I18nProvider'
import { useProjectChoice, type ProjectChoice } from '../projects/ProjectFilter'
import { useProjects } from '../projects/useProjects'
import { useNav } from '../shell/Nav'
import { usePaneHost } from '../shell/PaneHost'
import { BackgroundPattern } from '../ui/BackgroundPattern'
import { errorText } from '../ui/errorText'

interface Props {
  items: InboxItem[]
  /** The item shown instead of the list; owned by App so notifications can open one. */
  selectedKey: string | null
  onSelect: (key: string | null) => void
}

/** The ⋯ menu of the item header: snooze, open in chat, close without an answer. */
function MoreMenu({ item, live, onDone, onSent }: { item: InboxItem; live: boolean; onDone: () => void; onSent: (message: string) => void }) {
  const { t } = useT()
  const nav = useNav()
  const [open, setOpen] = useState(false)
  /** What the owner is asked about closing: a later question under the same key is asked about again. */
  const [confirm, setConfirm] = useState<{ question?: string } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const root = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])
  const closable = live && canCloseWithoutAnswer(item) && actionsForItem(item).includes('close')
  const snoozable = live && isTodo(item)
  const question = seenQuestion(item)
  const isAsked = !!confirm && confirm.question === question
  if (!closable && !snoozable && !item.sessionId) return null
  return (
    <span className="rmv-more" ref={root}>
      <button type="button" className="rmv-icon" aria-label={t('pages.inbox.more')} aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <MoreHorizontal size={16} aria-hidden="true" />
      </button>
      {open && (
        <div className="rmv-menu" role="group" aria-label={t('pages.inbox.more')}>
          {snoozable && <SnoozeMenu item={item} onDone={() => onSent(t('pages.inbox.snoozed'))} />}
          {item.sessionId && (
            <button type="button" className="btn-ghost" onClick={() => { nav.openSession(item.sessionId!, item.who); onDone() }}>
              {t('pages.inbox.openInChat')}
            </button>
          )}
          {closable && !isAsked && (
            <button type="button" className="btn-ghost" onClick={() => setConfirm({ question })}>{t('pages.inbox.closeNoAnswer')}</button>
          )}
          {closable && isAsked && (
            <span className="rmv-confirm">
              <span>{t('pages.inbox.confirmClose')}</span>
              <button
                type="button"
                className="btn-outline"
                onClick={() => void window.nisso.inboxCloseNoAnswer(item.key, question).then(() => onSent(t('pages.inbox.closed')), (e) => setError(errorText(e)))}
              >
                {t('pages.inbox.confirmCloseYes')}
              </button>
              <button type="button" className="btn-ghost" onClick={() => setConfirm(null)}>{t('common.cancel')}</button>
            </span>
          )}
          {error && <span className="login-error" role="alert">{error}</span>}
        </div>
      )}
    </span>
  )
}

/** The inbox page ("Needs you"): one centred column — the grouped message list, or (after a click) the item as a conversation in its place. */
export function InboxPage({ items, selectedKey, onSelect }: Props) {
  const { t } = useT()
  const pane = usePaneHost()
  const bots = useBots()
  const nameOf = (name: string) => bots.find((b) => b.name === name)?.displayName || name
  const live = selectedKey ? items.find((i) => i.key === selectedKey) ?? null : null
  // While its discussion is open, keep the last snapshot of the selected item once it leaves the inbox (the bot
  // unblocked it, the approval went through in the chat…): the conversation is not cut off mid-answer. It stays
  // until another item is picked, the detail or the discussion is closed.
  const [snapshot, setSnapshot] = useState<InboxItem | null>(null)
  const [discussingKey, setDiscussingKey] = useState<string | null>(null)
  useEffect(() => {
    if (live) setSnapshot(live)
  }, [live])
  const kept = !live && snapshot && snapshot.key === selectedKey && discussingKey === selectedKey ? snapshot : null
  const selected = live ?? kept
  const close = () => onSelect(null)
  // The paging order is the list's (For you, then Activity), computed from the items themselves.
  const nowS = Math.floor(Date.now() / 1000)
  const [project, setProject] = useState<ProjectChoice>('all')
  const { ofItem } = useProjects()
  const isChosen = useProjectChoice(project)
  // Paging stays in the project that the list is narrowed to.
  const groups = groupInbox(items.filter((i) => isChosen(ofItem(i))), nowS)
  // A to-do pages over For you only, an info item over Activity only (so "i / n" matches the sidebar count).
  const selectedIsTodo = !!selected && groups.todo.some((i) => i.key === selected.key)
  // Another machine's items open there: paging stays here.
  const keys = (selectedIsTodo ? groups.todo : groups.info).filter((i) => !i.machine).map((i) => i.key)
  const idx = selected ? keys.indexOf(selected.key) : -1
  // After a reply the item resolves; we move on to the next to-do, or back to the list when none is left.
  const advanced = useRef(false)
  const [sent, setSent] = useState<string | null>(null)
  useEffect(() => {
    if (!sent) return
    const timer = setTimeout(() => setSent(null), SENT_MS)
    return () => clearTimeout(timer)
  }, [sent])
  const advance = (message: string) => {
    const todo = groups.todo.filter((i) => !i.machine).map((i) => i.key)
    const at = selected ? todo.indexOf(selected.key) : -1
    const next = at >= 0 ? todo[at + 1] : todo.find((k) => k !== selected?.key)
    setSent(message)
    onSelect(next ?? null)
  }
  const onSent = (message: string) => {
    advanced.current = true
    advance(message)
  }
  const onItemClose = () => {
    if (advanced.current) advanced.current = false
    else close()
  }
  // Esc goes back to the list, j / k page, e marks an info item done; never while typing.
  const keysRef = useRef({ keys, idx })
  keysRef.current = { keys, idx }
  useEffect(() => {
    if (!selected) return
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || isTyping(e.target) || isTyping(document.activeElement)) return
      // A menu or dialog inside the item takes its keys itself.
      const el = document.activeElement
      if (el instanceof HTMLElement && el.closest('[role=dialog], .ia-snooze, .rmv-menu')) return
      const { keys: ks, idx: at } = keysRef.current
      if (e.key === 'Escape') onSelect(null)
      else if ((e.key === 'j' || e.key === 'k') && at >= 0) {
        const k = ks[at + (e.key === 'j' ? 1 : -1)]
        if (k) onSelect(k)
      } else if (e.key === 'e' && live && !isTodo(live) && actionsForItem(live).includes('read')) {
        void window.nisso.markRead(live.key).then(() => {
          const next = ks[at + 1] ?? ks[at - 1]
          onSelect(next && next !== live.key ? next : null)
        }, () => {})
      } else return
      e.preventDefault()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [selected, live, onSelect])

  if (selected) {
    const go = (d: number) => {
      const k = keys[idx + d]
      if (k) onSelect(k)
    }
    const header = (
      <div className="rmv-bar">
        <button type="button" className="rmv-back" title={t('pages.inbox.back')} onClick={close}>
          <ChevronLeft size={16} aria-hidden="true" /> {t('pages.inbox.title')}
        </button>
        <span className="rmv-spacer" />
        {idx >= 0 && <span className="rmv-pos">{idx + 1} / {keys.length}</span>}
        {idx >= 0 && (
          <>
            <button type="button" className="rmv-icon" aria-label={t('pages.inbox.prev')} title={t('pages.inbox.prevHint')} disabled={idx === 0} onClick={() => go(-1)}>
              <ChevronLeft size={16} aria-hidden="true" />
            </button>
            <button type="button" className="rmv-icon" aria-label={t('pages.inbox.next')} title={t('pages.inbox.nextHint')} disabled={idx === keys.length - 1} onClick={() => go(1)}>
              <ChevronRight size={16} aria-hidden="true" />
            </button>
          </>
        )}
        {sent && <span className="dt-sent rmv-sent" role="status">{sent}</span>}
        <MoreMenu item={selected} live={!!live} onDone={close} onSent={advance} />
      </div>
    )
    return (
      <>
      <BackgroundPattern />
      <div className="rmv">
        <section className="rmv-detail" aria-label={t('pages.inbox.details')}>
          <ItemDetail
            key={selected.key}
            item={selected}
            header={header}
            onClose={onItemClose}
            onSent={onSent}
            resolved={!live || !!live.closed}
            onDiscussingChange={(open) => setDiscussingKey(open ? selected.key : null)}
          />
        </section>
      </div>
      </>
    )
  }

  return (
    <>
    <BackgroundPattern />
    <div className="rmv">
      <div className="rmv-head">
        <h1 className="rmv-title">{t('pages.inbox.title')}</h1>
        <span className="rmv-n">{badgeCount(items)}</span>
      </div>
      {sent && <p className="dt-sent" role="status">{sent}</p>}
      <InboxList
        items={items}
        selectedKey={null}
        onSelect={(key, opts) => {
          const item = items.find((i) => i.key === key)
          // Cmd+click still opens it as a tab; a plain click opens it in place.
          if (opts && item && !item.machine) pane.open({ kind: 'item', itemKey: key, title: item.title }, opts)
          else onSelect(key)
        }}
        onDismissAll={(ks) => {
          for (const k of ks) void window.nisso.markRead(k).catch(() => {})
        }}
        nameOf={nameOf}
        keyboard
        project={project}
        onProject={setProject}
      />
    </div>
    </>
  )
}
