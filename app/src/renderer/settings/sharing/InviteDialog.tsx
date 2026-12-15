import { useEffect, useId, useRef, useState, type FormEvent, type RefObject } from 'react'
import type { Lang } from '../../../shared/i18n'
import type { ShareRules } from '../../../shared/sharing'
import type { DoorView, InviteAsk, SharingSource } from '../../../shared/sharing-host'
import { PUBLIC_DOOR_SINCE } from '../../../shared/sharing-protocol'
import { useT } from '../../i18n/I18nProvider'
import { errorText } from '../../ui/errorText'
import { Btn, Note, Row, Select, Switch } from '../ui'
import { dayText, momentText, untilOf, type Until } from './dates'
import { ConfirmDialog, CopyBtn, PrimaryBtn, ShDialog } from './parts'
import { PrepareDialog } from './PublicDoor'
import { defaultRules, RulesForm } from './RulesForm'

/** An invite being put together. */
export interface Draft {
  name: string
  until: Until
  /** yyyy-mm-dd, for `until: 'date'` */
  date: string
  sources: SharingSource[]
  /** Profiles. */
  picked: string[]
  rules: Record<string, ShareRules>
}

export interface MadeInvite {
  guestName: string
  invite: string
  expiresAt: number
  /** The guest comes in from the internet, and needs no Tailscale. */
  isPublic?: true
}

/** Where the guest gets the app. */
const DOWNLOAD = 'https://github.com/nissohq/nisso-releases/releases/latest'

export const newDraft = (): Draft => ({ name: '', until: 'never', date: '', sources: [], picked: [], rules: {} })

const rulesOf = (d: Draft, profile: string): ShareRules => d.rules[profile] ?? defaultRules(d.sources.find((s) => s.profile === profile)!)

export const UNTIL_KEY: Record<Until, string> = {
  never: 'sharing.invite.untilOption.never',
  day: 'sharing.invite.untilOption.day',
  week: 'sharing.invite.untilOption.week',
  month: 'sharing.invite.untilOption.month',
  date: 'sharing.invite.untilOption.date'
}
const ERROR_KEY: Record<'name' | 'date' | 'bots', string> = {
  name: 'sharing.invite.error.name',
  date: 'sharing.invite.error.date',
  bots: 'sharing.invite.error.bots'
}

/** Rules of a bot were changed from what they start with. */
const changedRules = (d: Draft): boolean =>
  d.sources.some((s) => d.rules[s.profile] && JSON.stringify(d.rules[s.profile]) !== JSON.stringify(defaultRules(s)))

/** Who is invited, until when, and to which bots. */
export function InviteWho({ draft, onChange, onNext, onClose, returnTo }: { draft: Draft; onChange: (d: Draft) => void; onNext: (d: Draft) => void; onClose: () => void; returnTo?: RefObject<HTMLElement | null> }) {
  const { t, i18n } = useT()
  const lang = i18n.language as Lang
  const id = useId()
  const [sources, setSources] = useState<SharingSource[] | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [error, setError] = useState<keyof typeof ERROR_KEY | null>(null)
  const [dropping, setDropping] = useState(false)
  const name = useRef<HTMLInputElement>(null)
  const date = useRef<HTMLInputElement>(null)

  useEffect(() => {
    let live = true
    Promise.resolve()
      .then(() => window.nisso.sharingSources())
      .then((s) => live && setSources(s), (e) => live && setLoadError(errorText(e)))
    return () => {
      live = false
    }
  }, [])

  const set = (p: Partial<Draft>) => {
    setError(null)
    onChange({ ...draft, ...p })
  }
  const leave = () => (changedRules(draft) ? setDropping(true) : onClose())
  const mayShare = (s: SharingSource) => s.cannot === null
  const picked = (sources ?? []).filter((s) => mayShare(s) && draft.picked.includes(s.profile)).map((s) => s.profile)
  const until = untilOf(draft.until, draft.date, Date.now())

  const next = (e: FormEvent) => {
    e.preventDefault()
    if (!draft.name.trim()) {
      setError('name')
      name.current?.focus()
    } else if (draft.until === 'date' && (until == null || until < Date.now())) {
      setError('date')
      date.current?.focus()
    } else if (picked.length === 0) setError('bots')
    else onNext({ ...draft, name: draft.name.trim(), sources: sources!, picked })
  }

  return (
    <ShDialog title={t('sharing.invite.title')} onClose={leave} returnTo={returnTo}>
      <form className="sh-who" onSubmit={next} noValidate>
        <div className="sh-fieldset">
          <label htmlFor={`${id}-name`}>{t('sharing.invite.name')}</label>
          <input id={`${id}-name`} ref={name} className="st-field" type="text" autoComplete="off" maxLength={60} value={draft.name} aria-invalid={error === 'name'} aria-describedby={error === 'name' ? `${id}-nameHint ${id}-error` : `${id}-nameHint`} onChange={(e) => set({ name: e.target.value })} />
          <p id={`${id}-nameHint`} className="sh-hint">
            {t('sharing.invite.nameHint')}
          </p>
        </div>
        <div className="sh-fieldset">
          <label htmlFor={`${id}-until`}>{t('sharing.invite.until')}</label>
          <div className="sh-until">
            <Select id={`${id}-until`} value={draft.until} onChange={(e) => set({ until: e.target.value as Until })}>
              {(Object.keys(UNTIL_KEY) as Until[]).map((u) => (
                <option key={u} value={u}>
                  {t(UNTIL_KEY[u])}
                </option>
              ))}
            </Select>
            {draft.until === 'date' && <input ref={date} className="st-field sh-date" type="date" aria-label={t('sharing.invite.lastDay')} aria-invalid={error === 'date'} aria-describedby={error === 'date' ? `${id}-error` : undefined} value={draft.date} onChange={(e) => set({ date: e.target.value })} />}
          </div>
          {until != null && draft.until !== 'date' && <p className="sh-hint">{t('sharing.invite.untilHint', { date: dayText(until, lang) })}</p>}
        </div>
        <div className="sh-fieldset" role="group" aria-labelledby={`${id}-bots`} aria-describedby={error === 'bots' ? `${id}-error` : undefined}>
          <span id={`${id}-bots`}>{t('sharing.invite.bots')}</span>
          <div className="st-card sh-bots">
            {sources === null && !loadError && <Note role="status">{t('common.loading')}</Note>}
            {loadError && (
              <Note tone="bad" role="alert">
                {loadError}
              </Note>
            )}
            {sources?.length === 0 && <Note>{t('sharing.invite.noBots')}</Note>}
            {sources?.map((s) => {
              const on = picked.includes(s.profile)
              return (
                <Row key={s.profile} bot={s.profile} label={s.name} desc={s.cannot !== null ? t([`errors.${s.cannot}`, 'sharing.invite.cannot']) : undefined}>
                  <Switch label={s.name} checked={on} disabled={!mayShare(s)} onChange={() => set({ picked: on ? picked.filter((p) => p !== s.profile) : [...picked, s.profile] })} />
                </Row>
              )
            })}
          </div>
        </div>
        {error && (
          <p id={`${id}-error`} className="sh-bad" role="alert">
            {t(ERROR_KEY[error])}
          </p>
        )}
        <div className="st-dialog-actions">
          <Btn onClick={leave}>{t('common.cancel')}</Btn>
          <button type="submit" className="st-btn sh-primary">
            {t('sharing.invite.toRules')}
          </button>
        </div>
      </form>
      {dropping && <DropInvite onYes={onClose} onClose={() => setDropping(false)} />}
    </ShDialog>
  )
}

/** Asks before the rules put together are lost. */
function DropInvite({ onYes, onClose }: { onYes: () => void; onClose: () => void }) {
  const { t } = useT()
  return (
    <ConfirmDialog title={t('sharing.invite.drop.title')} yes={t('sharing.invite.drop.yes')} no={t('sharing.invite.drop.no')} onYes={onYes} onClose={onClose}>
      <p className="st-dialog-body">{t('sharing.invite.drop.body')}</p>
    </ConfirmDialog>
  )
}

/** Makes an invite to the public door, which may have to be opened first. `null`: it was cancelled, or its screen is gone; then there is none. */
function usePublicInvite() {
  const live = useRef(true)
  const waits = useRef(false)
  useEffect(() => {
    live.current = true
    return () => {
      live.current = false
      if (waits.current) void window.nisso.sharingCancelPrepare().catch(() => {})
    }
  }, [])
  return async (ask: InviteAsk) => {
    waits.current = true
    try {
      const made = await window.nisso.sharingInvitePublic(ask)
      if (!made || live.current) return made
      // Nobody will ever see it.
      await window.nisso.sharingCancelInvite(made.id).catch(() => {})
      return null
    } finally {
      waits.current = false
    }
  }
}

/** The rules of each bot of the invite, one page a bot; the last one makes the invite. `door`: guests can come in from the internet. */
export function InviteRules({ door, draft, onChange, onBack, onCancel, onMade }: { door?: DoorView; draft: Draft; onChange: (d: Draft) => void; onBack: () => void; onCancel: () => void; onMade: (m: MadeInvite) => void }) {
  const { t } = useT()
  const [index, setIndex] = useState(0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [dropping, setDropping] = useState(false)
  const [choosing, setChoosing] = useState(false)
  const head = useRef<HTMLHeadingElement>(null)
  const making = useRef(false)
  const [preparing, setPreparing] = useState(false)
  const invitePublic = usePublicInvite()

  useEffect(() => {
    head.current?.focus()
    head.current?.scrollIntoView({ block: 'nearest' })
  }, [index])

  const profile = draft.picked[index]
  const source = draft.sources.find((s) => s.profile === profile)!
  const last = index === draft.picked.length - 1
  const taken = draft.picked.filter((p) => p !== profile).flatMap((p) => draft.rules[p]?.folder?.path ?? [])

  const go = (to: number) => {
    setError(null)
    setIndex(to)
  }
  const make = async (isPublic: boolean) => {
    if (making.current) return
    making.current = true
    setBusy(true)
    setPreparing(isPublic)
    setError(null)
    const ask: InviteAsk = {
      guestName: draft.name,
      accessUntil: untilOf(draft.until, draft.date, Date.now()) ?? null,
      shares: draft.picked.map((p) => ({ sourceProfile: p, rules: rulesOf(draft, p) }))
    }
    try {
      if (!isPublic) return onMade({ ...(await window.nisso.sharingInvite(ask)), guestName: draft.name })
      const made = await invitePublic(ask)
      if (made) onMade({ invite: made.invite, expiresAt: made.expiresAt, guestName: draft.name, isPublic })
    } catch (e) {
      setError(errorText(e))
    } finally {
      making.current = false
      setBusy(false)
      setPreparing(false)
    }
  }
  /** What waits ends with it. */
  const stop = () => window.nisso.sharingCancelPrepare().catch((e) => setError(errorText(e)))
  const overTailnet = useRef(false)
  useEffect(() => {
    if (busy || !overTailnet.current) return
    overTailnet.current = false
    void make(false)
  })

  return (
    <div className="sh-page">
      <header className="sh-page-head">
        <button type="button" className="st-link sh-back" disabled={busy} onClick={() => (index === 0 ? onBack() : go(index - 1))}>
          <span aria-hidden="true">‹ </span>
          {t('sharing.invite.back')}
        </button>
        <h2 className="st-title" ref={head} tabIndex={-1}>
          {t('sharing.rules.title', { bot: source.name })}
        </h2>
        <p className="st-intro">{t('sharing.rules.intro', { guest: draft.name })}</p>
        {draft.picked.length > 1 && <p className="st-intro">{t('sharing.invite.step', { n: index + 1, all: draft.picked.length })}</p>}
      </header>
      <RulesForm key={profile} value={rulesOf(draft, profile)} source={source} guest={draft.name} taken={taken} disabled={busy} onChoosing={setChoosing} onChange={(rules) => onChange({ ...draft, rules: { ...draft.rules, [profile]: rules } })} />
      {error && (
        <Note tone="bad" role="alert">
          {error}
        </Note>
      )}
      <div className="st-dialog-actions">
        <Btn disabled={busy} onClick={() => (changedRules(draft) ? setDropping(true) : onCancel())}>
          {t('common.cancel')}
        </Btn>
        {last ? <PrimaryBtn disabled={busy || choosing} onClick={() => void make(door !== undefined)}>{busy ? t('sharing.invite.making') : t('sharing.invite.make')}</PrimaryBtn> : <PrimaryBtn disabled={choosing} onClick={() => go(index + 1)}>{t('sharing.invite.nextBot')}</PrimaryBtn>}
      </div>
      {dropping && <DropInvite onYes={onCancel} onClose={() => setDropping(false)} />}
      {/* Where it is open already the invite is there at once. */}
      {preparing && door && door.state !== 'open' && (
        <PrepareDialog
          guest={draft.name}
          door={door}
          onCancel={() => void stop()}
          onTailnet={() => {
            overTailnet.current = true
            void stop()
          }}
        />
      )}
    </div>
  )
}

/** The finished invite. Its string is nowhere else, so it does not close by accident before it was copied. */
export function InviteDialog({ made, host, onClose, returnTo }: { made: MadeInvite; /** This Mac's name in Tailscale. */ host: string | null; onClose: () => void; returnTo?: RefObject<HTMLElement | null> }) {
  const { t, i18n } = useT()
  const [copied, setCopied] = useState(false)
  const [warn, setWarn] = useState(false)
  const close = () => (copied || warn ? onClose() : setWarn(true))
  return (
    // Escape only warns; the button below then closes.
    <ShDialog title={t('sharing.made.title', { guest: made.guestName })} onClose={() => (copied ? onClose() : setWarn(true))} returnTo={returnTo}>
      <p className="st-dialog-body">{t('sharing.made.send', { date: momentText(made.expiresAt, i18n.language as Lang) })}</p>
      <p className="sh-code sh-invite" tabIndex={0}>
        {made.invite}
      </p>
      <CopyBtn primary text={made.invite} label={t('sharing.made.copy')} onCopied={() => (setCopied(true), setWarn(false))} />
      <p className="st-dialog-body">{t('sharing.made.once')}</p>
      {made.isPublic ? (
        <>
          <p className="st-dialog-body">{t('sharing.made.needs', { version: PUBLIC_DOOR_SINCE })}</p>
          <CopyBtn text={DOWNLOAD} label={t('sharing.made.download')} />
          <p className="st-dialog-body">{t('sharing.made.approvePublic')}</p>
        </>
      ) : (
        <>
          <h3 className="sh-h3">{t('sharing.made.reachTitle')}</h3>
          <ol className="sh-steps">
            <li>{t('sharing.made.reach1', { guest: made.guestName })}</li>
            <li>
              {host ? t('sharing.made.reach2Host', { host }) : t('sharing.made.reach2')}{' '}
              <button type="button" className="st-link" onClick={() => void window.nisso.openExternal('https://login.tailscale.com/admin/machines').catch(() => {})}>
                {t('sharing.made.machines')}
              </button>
            </li>
            <li>{t('sharing.made.reach3')}</li>
          </ol>
          <p className="st-dialog-body">{t('sharing.made.already')}</p>
          <p className="st-dialog-body">{t('sharing.made.approve')}</p>
        </>
      )}
      {warn && (
        <p className="sh-bad" role="alert">
          {t('sharing.made.notCopied')}
        </p>
      )}
      <div className="st-dialog-actions">
        <Btn danger={warn} onClick={close}>
          {warn ? t('sharing.made.closeAnyway') : t('sharing.made.done')}
        </Btn>
      </div>
    </ShDialog>
  )
}
