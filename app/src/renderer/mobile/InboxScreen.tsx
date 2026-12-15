import { Check, Inbox } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { groupInbox, PROJECT_PROPOSAL_TITLE, proposalItem, proposalOfKey, type InboxItem } from '../../shared/inbox'
import { BriefCard } from '../home/BriefCard'
import { useBriefData } from '../home/useBriefData'
import { InboxRow, type RowMode } from '../home/InboxRow'
import { ItemDetail } from '../home/ItemDetail'
import { useT } from '../i18n/I18nProvider'
import { botNamesOf, useBots } from '../hooks/useBotNames'
import { useProjects } from '../projects/useProjects'
import { errorText } from '../ui/errorText'
import { BackBar } from './BackBar'
import { useKeyboardInset } from './keyboard'
import type { MobileRoute } from './routes'
import { StatusStrip } from './StatusStrip'
import { showToast } from './toast'

type InboxRoute = Extract<MobileRoute, { tab: 'inbox' }>
interface Props {
  items: InboxItem[]
  /** False until the inbox has been fetched once: an unknown item then shows "Loading…", afterwards "Not found.". */
  loaded?: boolean
  route: InboxRoute
  onRoute: (r: MobileRoute) => void
  /** Leaves an open item; by default to the list. */
  onBack?: () => void
}

const IMAGE = /\.(png|jpe?g|gif|webp)$/i
const THUMB_CAP = 50
/** `board:taskId` -> data URL, or null for "no image attachment". Oldest out past THUMB_CAP. */
const thumbs = new Map<string, string | null>()
const inflight = new Map<string, Promise<string | null>>()

function remember(key: string, v: string | null): void {
  thumbs.delete(key)
  thumbs.set(key, v)
  while (thumbs.size > THUMB_CAP) thumbs.delete(thumbs.keys().next().value as string)
}

function fetchThumb(board: string, taskId: string): Promise<string | null> {
  const key = `${board}:${taskId}`
  let p = inflight.get(key)
  if (!p) {
    p = window.nisso
      .taskDetail(board, taskId)
      .then(async (d) => {
        const first = (d.attachments ?? []).find((a) => IMAGE.test(a.filename))
        const url = first ? await window.nisso.attachmentDataUrl(board, first.id) : null
        const v = url || null
        remember(key, v)
        return v
      })
      .finally(() => inflight.delete(key))
    inflight.set(key, p)
  }
  return p
}

/**
 * A kanban card's first image attachment as a data URL, fetched once per task when the card (`ref`) enters the
 * viewport (at once without IntersectionObserver). Failures show nothing and are not cached.
 */
export function useCardThumb(item: InboxItem, ref?: RefObject<Element | null>): string | null {
  const { board, taskId } = item
  const key = board && taskId ? `${board}:${taskId}` : null
  const [src, setSrc] = useState<string | null>(() => (key ? (thumbs.get(key) ?? null) : null))
  useEffect(() => {
    if (!board || !taskId || !key) return
    if (thumbs.has(key)) return setSrc(thumbs.get(key) ?? null)
    let live = true
    const load = (): void => {
      fetchThumb(board, taskId)
        .then((u) => live && setSrc(u))
        .catch(() => {})
    }
    const el = ref?.current
    if (!el || typeof IntersectionObserver === 'undefined') {
      load()
      return () => {
        live = false
      }
    }
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) {
        io.disconnect()
        load()
      }
    })
    io.observe(el)
    return () => {
      live = false
      io.disconnect()
    }
  }, [board, taskId, key, ref])
  return src
}

/** Approved from the list: the row stays in its place this long, so a second tap cannot land on the next one. */
const HOLD_MS = 4000

interface Held {
  item: InboxItem
  /** Its place in the list when it was approved. */
  at: number
  done: boolean
}

/** One-tap approval from the list. */
function useApprove(todo: InboxItem[]) {
  const [held, setHeld] = useState<Held[]>([])
  const [errors, setErrors] = useState<Record<string, string>>({})
  // Two taps may come before the next render: the state alone would let both through.
  const busy = useRef(new Set<string>())
  const heldKeys = new Set(held.map((h) => h.item.key))
  const rows = todo.filter((i) => !heldKeys.has(i.key))
  for (const h of [...held].sort((a, b) => a.at - b.at)) rows.splice(Math.min(h.at, rows.length), 0, h.item)
  const drop = (key: string): void => {
    busy.current.delete(key)
    setHeld((l) => l.filter((h) => h.item.key !== key))
  }
  const approve = (item: InboxItem): void => {
    if (busy.current.has(item.key)) return
    busy.current.add(item.key)
    setHeld((l) => [...l, { item, at: rows.indexOf(item), done: false }])
    setErrors(({ [item.key]: _, ...rest }) => rest)
    window.nisso.approve(item.key).then(
      () => {
        setHeld((l) => l.map((h) => (h.item.key === item.key ? { ...h, done: true } : h)))
        setTimeout(() => drop(item.key), HOLD_MS)
      },
      (e: unknown) => {
        drop(item.key)
        setErrors((m) => ({ ...m, [item.key]: errorText(e) }))
      }
    )
  }
  const stateOf = (key: string): 'sending' | 'done' | null => {
    const h = held.find((x) => x.item.key === key)
    return h ? (h.done ? 'done' : 'sending') : null
  }
  return { rows, approve, errors, stateOf }
}

function MobileRow({ item, nameOf, mode, footer, onOpen }: { item: InboxItem; nameOf: (n: string) => string; mode: RowMode; footer?: ReactNode; onOpen: (key: string) => void }) {
  const li = useRef<HTMLLIElement>(null)
  const thumb = useCardThumb(item, li)
  return <InboxRow item={item} variant="mobile" mode={mode} nameOf={nameOf} thumb={thumb} liRef={li} footer={footer} onOpen={onOpen} />
}

/**
 * The item of a proposal that is no longer waiting, as the state of the projects has it: opened from its notification
 * after it was decided, it shows how. Null while that is not known, and with the feature off.
 */
function useDecidedItem(itemKey: string): InboxItem | null {
  const { t } = useT()
  const { enabled, proposal } = useProjects()
  const p = enabled ? proposal(proposalOfKey(itemKey)) : null
  return p && proposalItem(p, t(PROJECT_PROPOSAL_TITLE, { name: p.name }))
}

function Detail({ items, loaded, itemKey, onBack }: { items: InboxItem[]; loaded: boolean; itemKey: string; onBack: () => void }) {
  const { t } = useT()
  useKeyboardInset()
  const current = items.find((i) => i.key === itemKey)
  const last = useRef<InboxItem | null>(null)
  if (current) last.current = current
  const decided = useDecidedItem(itemKey)
  const { loaded: projectsLoaded, isMissing } = useProjects()
  // A proposal stays: its card shows what came of it, and leads to the project.
  const isProposal = proposalOfKey(itemKey) !== null
  const [discussing, setDiscussing] = useState(false)
  // Answering closes the detail, and so does the item leaving the inbox right after: one step back, not two.
  const left = useRef(false)
  const back = (): void => {
    if (left.current) return
    left.current = true
    onBack()
  }
  // Seen once and gone (the bot unblocked it, an approval went through): leave, unless a discussion is open.
  const gone = !current && !!last.current
  useEffect(() => {
    if (gone && !discussing && !isProposal) back()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gone, discussing])
  const shown = current ?? last.current ?? decided
  return (
    <div className="m-detail">
      <BackBar label={t('mobile.back')} onBack={back} />
      {shown ? (
        <ItemDetail item={shown} resolved={!current} onClose={back} onSent={showToast} onDiscussingChange={setDiscussing} />
      ) : loaded && (!isProposal || projectsLoaded || isMissing) ? (
        <p className="m-muted">{t('mobile.inbox.notFound')}</p>
      ) : (
        <p className="m-muted">{t('common.loading')}</p>
      )}
    </div>
  )
}

type Seg = 'todo' | 'info' | 'done'

export function InboxScreen({ items, loaded = true, route, onRoute, onBack = () => onRoute({ tab: 'inbox' }) }: Props) {
  const { t } = useT()
  const nameOf = botNamesOf(useBots())
  const brief = useBriefData()
  const nowS = Math.floor(Date.now() / 1000)
  const g = useMemo(() => groupInbox(items, nowS), [items, nowS])
  const [seg, setSeg] = useState<Seg>('todo')
  const { rows, approve, errors, stateOf } = useApprove(g.todo)
  if (route.item) return <Detail key={route.item} items={items} loaded={loaded} itemKey={route.item} onBack={onBack} />

  const open = (key: string): void => onRoute({ tab: 'inbox', item: key })
  const list = (its: InboxItem[], mode: RowMode) => (
    <ul className="m-cardlist">
      {its.map((i) => (
        <MobileRow key={i.key} item={i} nameOf={nameOf} mode={mode} onOpen={open} />
      ))}
    </ul>
  )
  const footer = (i: InboxItem) => {
    const state = stateOf(i.key)
    if (state)
      return (
        <p className="m-approved" role="status">
          <Check size={16} strokeWidth={2} aria-hidden="true" /> {t(state === 'done' ? 'home.answer.approved' : 'mobile.inbox.sending')}
        </p>
      )
    return (
      <>
        {errors[i.key] && (
          <p className="m-error" role="alert">
            {errors[i.key]}
          </p>
        )}
        <div className="m-card-actions">
          {/* Only a task's hand-off: a command or a guest's request has to be read before it is allowed. */}
          {i.kind === 'approval' && !i.guest && (
            <button type="button" className="m-btn m-btn-primary" onClick={() => approve(i)}>
              {t('home.answer.approve')}
            </button>
          )}
          <button type="button" className="m-btn" onClick={() => open(i.key)}>
            {t('home.today.review')}
          </button>
        </div>
      </>
    )
  }
  const segs: [Seg, string, number][] = [
    ['todo', t('mobile.inbox.forYou'), g.todo.length],
    ['info', t('mobile.inbox.activity'), g.info.length],
    ['done', t('mobile.inbox.doneToday'), g.doneToday.length]
  ]
  return (
    <>
      <h1 className="m-title">{t('shell.routes.inbox')}</h1>
      <div className="m-seg" role="tablist" aria-label={t('shell.routes.inbox')}>
        {segs.map(([s, label, n]) => (
          <button key={s} type="button" role="tab" className="m-seg-btn" aria-selected={seg === s} onClick={() => setSeg(s)}>
            {label} {n > 0 && <span className="m-seg-n">{n}</span>}
          </button>
        ))}
      </div>
      {seg === 'todo' && (
        <>
          {rows.length > 0 ? (
            <ul className="m-cards">
              {rows.map((i) => (
                <MobileRow key={i.key} item={i} nameOf={nameOf} mode="todo" footer={footer(i)} onOpen={open} />
              ))}
            </ul>
          ) : (
            <div className="m-empty">
              <Inbox size={26} strokeWidth={1.5} aria-hidden="true" />
              <p className="m-empty-title">{t(loaded ? 'home.list.zeroTitle' : 'common.loading')}</p>
              {loaded && <p>{t('home.list.zeroHint')}</p>}
            </div>
          )}
          {g.snoozed.length > 0 && (
            <>
              <h2 className="m-group">
                {t('mobile.inbox.snoozed')} {g.snoozed.length}
              </h2>
              {list(g.snoozed, 'snoozed')}
            </>
          )}
        </>
      )}
      {seg === 'info' && (
        <>
          <BriefCard variant="mobile" items={items} data={brief} onOpenItem={open} />
          <StatusStrip items={items} />
          {g.info.length > 0 ? list(g.info, 'info') : <p className="m-muted">{t('home.list.noActivity')}</p>}
        </>
      )}
      {seg === 'done' && (g.doneToday.length > 0 ? list(g.doneToday, 'done') : <p className="m-muted">{t('home.list.nothingClosed')}</p>)}
    </>
  )
}
