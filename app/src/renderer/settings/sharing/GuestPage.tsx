import type { TFunction } from 'i18next'
import { useEffect, useId, useRef, useState, type FormEvent, type RefObject } from 'react'
import type { Lang } from '../../../shared/i18n'
import { decodeError } from '../../../shared/i18n/errors'
import { isUnlimited, type ShareRules } from '../../../shared/sharing'
import type { GuestView, ShareView, SharingSource } from '../../../shared/sharing-host'
import { useT } from '../../i18n/I18nProvider'
import { errorText } from '../../ui/errorText'
import { Avatar, Btn, Group, Note, Row, Select, Switch } from '../ui'
import { dayText, untilOf, type Until } from './dates'
import { GuestLog } from './GuestLog'
import { GuestMemories } from './GuestMemories'
import { stateKey, stateTone, wayKey } from './guestState'
import { UNTIL_KEY } from './InviteDialog'
import { ConfirmDialog, PageHead, PrimaryBtn, ShDialog } from './parts'
import { EndShareDialog, RevokeDialog, type Taught } from './RevokeDialog'
import { baseName, defaultRules, RulesForm } from './RulesForm'
import { useAct } from './useSharing'

const SHARE_KEY: Record<Exclude<ShareView['state'], 'ready'>, string> = {
  preparing: 'sharing.share.preparing',
  stopped: 'sharing.share.stopped',
  ending: 'sharing.share.ending'
}
const MEMORY_KEY: Record<ShareRules['memory'], string> = {
  shared: 'sharing.share.memory.shared',
  read: 'sharing.share.memory.read',
  own: 'sharing.share.memory.own'
}

/** Why a bot just added cannot be used yet. */
const WAITS_KEY: Record<'off' | 'preparing' | Exclude<GuestView['state'], 'active'>, string> = {
  off: 'sharing.guest.waits.off',
  preparing: 'sharing.guest.waits.preparing',
  suspended: 'sharing.guest.waits.suspended',
  expired: 'sharing.guest.waits.expired',
  ending: 'sharing.guest.waits.ending'
}

function rulesLine(s: ShareView, t: TFunction): string {
  const folder = s.folder ? t(s.folder.write ? 'sharing.share.writes' : 'sharing.share.reads', { folder: baseName(s.folder.path) }) : t('sharing.share.noFolder')
  return [
    isUnlimited(s.dailyLimit) ? t('sharing.share.usedUnlimited', { count: s.usedToday }) : t('sharing.share.used', { used: s.usedToday, limit: s.dailyLimit }),
    t(MEMORY_KEY[s.memory]),
    folder,
    s.folder && s.terminal ? t('sharing.share.terminal') : '',
    s.webSearch ? t('sharing.share.web') : '',
    s.guestMcp ? t('sharing.share.guestMcp') : '',
    ...s.mcp
  ]
    .filter(Boolean)
    .join(' · ')
}

type View = { kind: 'edit'; share: ShareView; source: SharingSource } | { kind: 'add'; source: SharingSource } | { kind: 'taught'; share: ShareView } | null
type Dialog = { kind: 'revoke' } | { kind: 'until' } | { kind: 'add' } | { kind: 'end'; share: ShareView } | null

/** A guest: their bots, what they did, and what the owner can do about them. `gone`: they are not a guest any more. */
export function GuestPage({ guest: g, on, gone, reload, onBack }: { guest: GuestView; /** Others can connect. */ on: boolean; gone: boolean; reload: () => Promise<unknown>; onBack: () => void }) {
  const { t, i18n } = useT()
  const [view, setView] = useState<View>(null)
  const [dialog, setDialog] = useState<Dialog>(null)
  const [notice, setNotice] = useState<{ text: string; bad?: boolean } | null>(null)
  // The bots whose memory can be shared now: a share made before that keeps its own until the owner changes it.
  const [memoryNow, setMemoryNow] = useState<ReadonlySet<string>>(new Set())
  useEffect(() => {
    let live = true
    void Promise.resolve(window.nisso.sharingSources?.())
      .then((all) => live && all && setMemoryNow(new Set(all.filter((s) => s.memoryShareable).map((s) => s.profile))))
      .catch(() => undefined)
    return () => void (live = false)
  }, [])
  const { busy, error, act } = useAct()
  const head = useRef<HTMLHeadingElement>(null)
  const taughtOf = useTaught(g, view === null)

  // What a dialog has to say about it comes first.
  useEffect(() => {
    if (gone && !dialog) onBack()
  }, [gone, dialog, onBack])

  const ending = g.state === 'ending'
  /** Does it, then shows how things are. */
  const run = (fn: () => Promise<unknown>) =>
    act(async () => {
      setNotice(null)
      try {
        await fn()
      } finally {
        await reload()
      }
    })
  const suspend = (on: boolean) => run(() => window.nisso.sharingSuspend(g.id, on))
  const tellOf = (s: ShareView, isNew: boolean) => {
    const text = isNew ? t('sharing.guest.added', { bot: s.botName }) : t('sharing.guest.saved')
    const bad = s.state === 'stopped' && s.reason !== null
    const waits = !isNew || bad ? null : !on ? 'off' : g.state !== 'active' ? g.state : s.state !== 'ready' ? 'preparing' : null
    if (waits) return setNotice({ text: t(WAITS_KEY[waits], { bot: s.botName, guest: g.name }) })
    setNotice(bad ? { bad, text: t('sharing.guest.notReady', { bot: s.botName, reason: errorText(s.reason) }) } : { text })
  }
  const closeDialog = () => {
    setDialog(null)
    void reload()
  }
  const edit = (share: ShareView) =>
    act(async () => {
      setNotice(null)
      const source = (await window.nisso.sharingSources()).find((s) => s.profile === share.sourceProfile)
      // Of a bot that is gone only what the share says is known.
      setView({ kind: 'edit', share, source: source ?? { profile: share.sourceProfile, name: share.botName, mcp: [], memoryShareable: share.memory !== 'own', cannot: null } })
    })

  if (view?.kind === 'taught') return <GuestMemories share={view.share} guest={g.name} onBack={() => setView(null)} />
  if (view) {
    const editing = view.kind === 'edit'
    return (
      <RulesPage
        source={view.source}
        guest={g.name}
        share={editing ? view.share : null}
        live={editing ? g.shares.find((s) => s.id === view.share.id) : undefined}
        onBack={() => setView(null)}
        onSave={async (rules, revision) => {
          const s = editing ? await window.nisso.sharingUpdateShare(view.share.id, rules, revision) : await window.nisso.sharingAddShare(g.id, view.source.profile, rules)
          tellOf(s, !editing)
          setView(null)
          void reload()
        }}
      />
    )
  }

  const line = [g.device, g.door === 'public' ? t(wayKey(g)) : g.login, g.expiresAt === null ? t('sharing.host.noExpiry') : t('sharing.host.expires', { date: dayText(g.expiresAt, i18n.language as Lang) })]
  return (
    <div className="sh-page">
      <PageHead ref={head} back={t('sharing.section.label')} onBack={onBack} title={g.name}>
        <p className="st-intro">{line.filter(Boolean).join(' · ')}</p>
        <span className={`st-meta st-meta-${stateTone(g)}`}>{t(stateKey(g))}</span>
      </PageHead>

      {g.notStopped && (
        <div className="st-card sh-problem" role="alert">
          <Row label={t('sharing.guest.stuck')} desc={t(ending || g.state === 'suspended' ? 'sharing.guest.stuckDesc' : 'sharing.guest.stuckDescShare', { guest: g.name })}>
            {/* What was to be deleted is remembered with each bot; this must add nothing to it. */}
            {ending && (
              <Btn disabled={busy} onClick={() => run(() => window.nisso.sharingRevoke(g.id, { deleteProfile: false }))}>
                {t('sharing.guest.stuckAgain')}
              </Btn>
            )}
            {g.state === 'suspended' && (
              <Btn disabled={busy} onClick={() => suspend(true)}>
                {t('sharing.guest.stuckAgain')}
              </Btn>
            )}
          </Row>
        </div>
      )}
      {busy && <Note role="status">{t('sharing.host.working')}</Note>}
      {error && (
        <Note tone="bad" role="alert">
          {error}
        </Note>
      )}
      {notice && (
        <Note tone={notice.bad ? 'bad' : undefined} role={notice.bad ? 'alert' : 'status'}>
          {notice.text}
        </Note>
      )}

      <Group
        title={t('sharing.guest.bots')}
        action={
          ending ? undefined : (
            <Btn disabled={busy} onClick={() => setDialog({ kind: 'add' })}>
              {t('sharing.guest.add')}
            </Btn>
          )
        }
      >
        {g.shares.length === 0 && <Note>{t('sharing.guest.noBots')}</Note>}
        {g.shares.map((s) => (
          <ShareRow key={s.id} share={s} guest={g} busy={busy} memoryNow={s.memory === 'own' && memoryNow.has(s.sourceProfile)} onRestart={() => run(() => window.nisso.sharingStartShare(s.id))} onRules={() => edit(s)} onEnd={() => setDialog({ kind: 'end', share: s })} onEndAgain={() => run(() => window.nisso.sharingEndShare(s.id, { deleteProfile: s.deleteProfile ?? false }))} />
        ))}
      </Group>

      <TaughtGroup guest={g} taughtOf={taughtOf} onOpen={(share) => setView({ kind: 'taught', share })} />
      <GuestLog guest={g} />

      {!ending && (
        <Group title={t('sharing.guest.access')}>
          <Row label={t('sharing.invite.until')} desc={g.expiresAt === null ? t('sharing.guest.untilNever') : dayText(g.expiresAt, i18n.language as Lang)}>
            <Btn label={`${t('sharing.guest.change')}: ${t('sharing.invite.until')}`} onClick={() => setDialog({ kind: 'until' })}>
              {t('sharing.guest.change')}
            </Btn>
          </Row>
          {g.state !== 'expired' && (
            <Row label={t('sharing.guest.pause')} desc={t('sharing.guest.pauseDesc', { guest: g.name })}>
              <Switch label={t('sharing.guest.pause')} checked={g.state === 'suspended'} disabled={busy} onChange={() => suspend(g.state !== 'suspended')} />
            </Row>
          )}
          <Row label={t('sharing.guest.revoke')} desc={t('sharing.guest.revokeDesc')}>
            <Btn danger onClick={() => setDialog({ kind: 'revoke' })}>
              {t('sharing.guest.revokeBtn')}
            </Btn>
          </Row>
        </Group>
      )}

      {dialog?.kind === 'revoke' && <RevokeDialog guest={g} taught={g.shares.map((s) => taughtOf(s, true))} onClose={closeDialog} returnTo={head} />}
      {dialog?.kind === 'end' && <EndShareDialog share={dialog.share} taught={[taughtOf(dialog.share, true)]} guest={g.name} onClose={closeDialog} returnTo={head} />}
      {dialog?.kind === 'until' && <UntilDialog guest={g} onClose={() => setDialog(null)} onSaved={closeDialog} />}
      {dialog?.kind === 'add' && (
        <AddDialog
          guest={g}
          returnTo={head}
          onClose={() => setDialog(null)}
          onPick={(source) => {
            setDialog(null)
            setNotice(null)
            setView({ kind: 'add', source })
          }}
        />
      )}
    </div>
  )
}

interface ShareRowProps {
  share: ShareView
  guest: GuestView
  busy: boolean
  /** Its own memory, of a bot whose memory can be shared now. */
  memoryNow?: boolean
  onRestart: () => void
  onRules: () => void
  onEnd: () => void
  onEndAgain: () => void
}

function ShareRow({ share: s, guest: g, busy, memoryNow = false, onRestart, onRules, onEnd, onEndAgain }: ShareRowProps) {
  const { t } = useT()
  const ending = s.state === 'ending'
  // Of a guest who may not come in every bot is stopped; there is nothing to explain or start.
  const trouble = s.state === 'stopped' && g.state === 'active'
  const why = ending ? (s.reason ? t('sharing.share.left', { reason: errorText(s.reason) }) : t('sharing.share.endingHint')) : trouble && s.reason ? t('sharing.share.why', { reason: errorText(s.reason) }) : s.state === 'preparing' ? t('sharing.share.preparingHint') : ''
  return (
    <div className="st-row sh-share">
      <Avatar profile={s.sourceProfile} label={s.botName} />
      <span className="st-row-text">
        <span className="st-row-label">{s.botName}</span>
        <span className="st-row-desc">{rulesLine(s, t)}</span>
        {why && <span className="st-row-desc sh-warn">{why}</span>}
        {memoryNow && !ending && <span className="st-row-desc">{t('sharing.share.memoryNow')}</span>}
      </span>
      {s.state !== 'ready' && <span className="st-meta st-meta-warn">{t(SHARE_KEY[s.state])}</span>}
      <span className="sh-btns">
        {trouble && (
          <Btn disabled={busy} label={`${t('sharing.share.restart')}: ${s.botName}`} onClick={onRestart}>
            {t('sharing.share.restart')}
          </Btn>
        )}
        {(s.state === 'ready' || s.state === 'stopped') && g.state !== 'ending' && (
          <>
            <Btn disabled={busy} label={`${t('sharing.share.rules')}: ${s.botName}`} onClick={onRules}>
              {t('sharing.share.rules')}
            </Btn>
            <Btn danger disabled={busy} label={`${t('sharing.share.end')}: ${s.botName}`} onClick={onEnd}>
              {t('sharing.share.end')}
            </Btn>
          </>
        )}
        {ending && g.state !== 'ending' && (
          <Btn danger disabled={busy} label={`${t('sharing.share.endAgain')}: ${s.botName}`} onClick={onEndAgain}>
            {t('sharing.share.endAgain')}
          </Btn>
        )}
      </span>
    </div>
  )
}

/** `asking`: for a question, which says it as long as it is not known. */
type TaughtOf = (s: ShareView, asking?: boolean) => Taught

/**
 * How much the guest taught each bot; null: nothing to speak of. With a memory of their own now, what they taught the
 * owner's bot before still acts on it, and what cannot be read may too. Counted again whenever `shown` comes true.
 */
function useTaught(g: GuestView, shown: boolean): TaughtOf {
  /** -1: not readable. */
  const [counts, setCounts] = useState<Record<string, number>>({})
  const ids = g.shares.map((s) => s.id).join()
  useEffect(() => {
    if (!shown) return
    let live = true
    for (const id of ids.split(',').filter(Boolean)) {
      void Promise.resolve()
        .then(() => window.nisso.sharingMemories(id))
        .then((m) => m.length, () => -1)
        .then((n) => live && setCounts((c) => ({ ...c, [id]: n })))
    }
    return () => {
      live = false
    }
  }, [ids, shown])
  return (s, asking) => {
    const n = counts[s.id]
    if (s.memory !== 'shared' && !n && !(asking && n === undefined)) return null
    return n === undefined ? 'loading' : n < 0 ? 'unreadable' : n
  }
}

function TaughtGroup({ guest: g, taughtOf, onOpen }: { guest: GuestView; taughtOf: TaughtOf; onOpen: (s: ShareView) => void }) {
  const { t } = useT()
  const rows = g.shares.filter((s) => taughtOf(s) !== null)
  if (rows.length === 0) return null
  return (
    <Group title={t('sharing.guest.taught')} desc={t('sharing.guest.taughtDesc')}>
      {rows.map((s) => {
        const n = taughtOf(s)
        return (
          <Row key={s.id} label={s.botName} desc={n === 'unreadable' ? t('sharing.guest.taughtUnknown') : n === 0 ? t('sharing.guest.taughtNone') : typeof n === 'number' ? t('sharing.guest.taughtCount', { count: n }) : ''}>
            <Btn label={`${t('sharing.host.look')}: ${s.botName}`} onClick={() => onOpen(s)}>
              {t('sharing.host.look')}
            </Btn>
          </Row>
        )
      })}
    </Group>
  )
}

const same = (a: ShareRules, b: ShareRules): boolean => JSON.stringify(a) === JSON.stringify(b)
const rulesOf = ({ memory, guestMcp, folder, terminal, webSearch, mcp, dailyLimit }: ShareView): ShareRules => ({ memory, guestMcp, folder, terminal, webSearch, mcp, dailyLimit })

const current = async (id: string): Promise<ShareView | undefined> => (await window.nisso.sharingGet()).guests.flatMap((g) => g.shares).find((s) => s.id === id)

/** The rules of one bot: of `share`, or of one they are about to get. */
function RulesPage({ source, guest, share, live, onSave, onBack }: { source: SharingSource; guest: string; share: ShareView | null; /** The share as it is now. */ live?: ShareView; onSave: (r: ShareRules, revision: number) => Promise<void>; onBack: () => void }) {
  const { t } = useT()
  /** What the owner's changes are to. */
  const [base, setBase] = useState(() => ({ revision: share?.revision ?? 0, rules: share ? rulesOf(share) : defaultRules(source) }))
  const [rules, setRules] = useState(base.rules)
  const [found, setFound] = useState<ShareView | null>(null)
  const [loads, setLoads] = useState(0)
  const [choosing, setChoosing] = useState(false)
  const [dropping, setDropping] = useState(false)
  const { busy, error, act } = useAct()
  const leave = () => (same(rules, base.rules) ? onBack() : setDropping(true))
  /** Changed by someone else since. */
  const newer = busy ? undefined : [live, found].find((s) => s && s.revision > base.revision && !same(rulesOf(s), base.rules))
  const rebase = (s: ShareView) => {
    setBase({ revision: s.revision, rules: rulesOf(s) })
    setFound(null)
  }
  const load = (s: ShareView) => {
    rebase(s)
    setRules(rulesOf(s))
    setLoads(loads + 1)
  }
  const liveNow = useRef(live)
  liveNow.current = live
  const save = () =>
    act(async () => {
      if (share) {
        const now = await current(share.id)
        if (now && now.revision > base.revision && !same(rulesOf(now), base.rules)) return setFound(now)
        const before = now?.revision ?? base.revision
        try {
          return await onSave(rules, before)
        } catch (e) {
          // Someone else was quicker, and nothing was written.
          const beaten = decodeError(e)?.code === 'sharing.changedMeanwhile'
          if (beaten) {
            const theirs = await current(share.id).catch(() => undefined)
            if (theirs && !same(rulesOf(theirs), base.rules)) return setFound(theirs)
            throw e
          }
          // The app may have written the rules before it failed. That step is this save's own: saving again may overwrite it.
          const after = await current(share.id).catch(() => liveNow.current)
          if (after && (after.revision === before + 1 || same(rulesOf(after), rules))) rebase(after)
          throw e
        }
      }
      await onSave(rules, 0)
    })
  return (
    <div className="sh-page">
      <PageHead back={guest} onBack={() => !busy && leave()} title={t('sharing.rules.title', { bot: source.name })}>
        <p className="st-intro">{t('sharing.rules.intro', { guest })}</p>
      </PageHead>
      <RulesForm key={loads} value={rules} source={source} guest={guest} share={share?.id} disabled={busy} onChange={setRules} onChoosing={setChoosing} />
      {newer && (
        <div className="st-card sh-problem" role="alert">
          <Row label={t('sharing.guest.newer.title')} desc={t('sharing.guest.newer.desc')}>
            <Btn disabled={busy} onClick={() => load(newer)}>
              {t('sharing.guest.newer.load')}
            </Btn>
          </Row>
        </div>
      )}
      {error && (
        <Note tone="bad" role="alert">
          {error}
        </Note>
      )}
      <div className="st-dialog-actions">
        <Btn disabled={busy} onClick={leave}>
          {t('common.cancel')}
        </Btn>
        <PrimaryBtn disabled={busy || choosing || !!newer} onClick={save}>
          {busy ? t('sharing.guest.saving') : !share ? t('sharing.guest.add') : t('sharing.guest.save')}
        </PrimaryBtn>
      </div>
      {dropping && (
        <ConfirmDialog title={t('sharing.guest.drop.title')} yes={t('sharing.guest.drop.yes')} no={t('sharing.guest.drop.no')} onYes={onBack} onClose={() => setDropping(false)}>
          <p className="sh-text">{t('sharing.guest.drop.body')}</p>
        </ConfirmDialog>
      )}
    </div>
  )
}

/** The owner's bots that the guest does not have yet. */
function AddDialog({ guest: g, onPick, onClose, returnTo }: { guest: GuestView; onPick: (s: SharingSource) => void; onClose: () => void; returnTo: RefObject<HTMLElement | null> }) {
  const { t } = useT()
  const [sources, setSources] = useState<SharingSource[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    Promise.resolve()
      .then(() => window.nisso.sharingSources())
      .then((s) => live && setSources(s), (e) => live && setError(errorText(e)))
    return () => {
      live = false
    }
  }, [])
  const left = sources?.filter((s) => !g.shares.some((x) => x.sourceProfile === s.profile && x.state !== 'ending'))
  return (
    <ShDialog focusTitle title={t('sharing.guest.pick')} onClose={onClose} returnTo={returnTo}>
      <div className="st-card sh-bots">
        {!left && !error && <Note role="status">{t('common.loading')}</Note>}
        {error && (
          <Note tone="bad" role="alert">
            {error}
          </Note>
        )}
        {left?.length === 0 && <Note>{t('sharing.guest.noMore')}</Note>}
        {left?.map((s) => (
          <button key={s.profile} type="button" className="st-row st-row-btn" aria-label={s.name} disabled={s.cannot !== null} onClick={() => onPick(s)}>
            <Avatar profile={s.profile} label={s.name} />
            <span className="st-row-text">
              <span className="st-row-label">{s.name}</span>
              {s.cannot !== null && <span className="st-row-desc">{t([`errors.${s.cannot}`, 'sharing.invite.cannot'])}</span>}
            </span>
          </button>
        ))}
      </div>
      <div className="st-dialog-actions">
        <Btn onClick={onClose}>{t('common.cancel')}</Btn>
      </div>
    </ShDialog>
  )
}

const isoDay = (ms: number): string => {
  const d = new Date(ms)
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, '0')).join('-')
}

function UntilDialog({ guest: g, onClose, onSaved }: { guest: GuestView; onClose: () => void; onSaved: () => void }) {
  const { t, i18n } = useT()
  const id = useId()
  const [was] = useState<{ until: Until; date: string }>(() => (g.expiresAt === null ? { until: 'never', date: '' } : { until: 'date', date: isoDay(g.expiresAt) }))
  const [until, setUntil] = useState(was.until)
  const [date, setDate] = useState(was.date)
  const [wrong, setWrong] = useState(false)
  const { busy, error, act } = useAct()
  const at = untilOf(until, date, Date.now())
  const save = (e: FormEvent) => {
    e.preventDefault()
    if (until === was.until && date === was.date) return onClose()
    if (until === 'date' && (at == null || at < Date.now())) return setWrong(true)
    act(async () => {
      await window.nisso.sharingSetGuest(g.id, { expiresAt: at ?? null })
      onSaved()
    })
  }
  return (
    <ShDialog title={t('sharing.guest.access')} onClose={() => !busy && onClose()}>
      <form className="sh-who" onSubmit={save} noValidate>
        <div className="sh-fieldset">
          <label htmlFor={id}>{t('sharing.invite.until')}</label>
          <div className="sh-until">
            <Select id={id} value={until} onChange={(e) => (setUntil(e.target.value as Until), setWrong(false))}>
              {(Object.keys(UNTIL_KEY) as Until[]).map((u) => (
                <option key={u} value={u}>
                  {t(UNTIL_KEY[u])}
                </option>
              ))}
            </Select>
            {until === 'date' && (
              <input className="st-field sh-date" type="date" aria-label={t('sharing.invite.lastDay')} aria-invalid={wrong} aria-describedby={wrong ? `${id}-error` : undefined} value={date} onChange={(e) => (setDate(e.target.value), setWrong(false))} />
            )}
          </div>
          {at != null && until !== 'date' && <p className="sh-hint">{dayText(at, i18n.language as Lang)}</p>}
        </div>
        {wrong && (
          <p id={`${id}-error`} className="sh-bad" role="alert">
            {t('sharing.invite.error.date')}
          </p>
        )}
        {error && (
          <p className="sh-bad" role="alert">
            {error}
          </p>
        )}
        <div className="st-dialog-actions">
          <Btn disabled={busy} onClick={onClose}>
            {t('common.cancel')}
          </Btn>
          <button type="submit" className="st-btn sh-primary" disabled={busy}>
            {busy ? t('sharing.guest.saving') : t('sharing.guest.save')}
          </button>
        </div>
      </form>
    </ShDialog>
  )
}
