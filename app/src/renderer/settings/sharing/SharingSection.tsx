import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import type { TFunction } from 'i18next'
import type { Lang } from '../../../shared/i18n'
import type { EndedShare, GuestView, JoinRequest, SharingOverview, SharingProblem } from '../../../shared/sharing-host'
import { GuestTab } from '../../guest/GuestTab'
import { onJoin, takeJoin } from '../../guest/joinSignal'
import { useT } from '../../i18n/I18nProvider'
import { errorText } from '../../ui/errorText'
import { relativeTime } from '../../ui/relativeTime'
import { setSettingsSection } from '../sectionStore'
import { botColor, Btn, Group, Note, Row, Seg, Switch } from '../ui'
import { dayText, momentText } from './dates'
import { EndedGroup } from './EndedGroup'
import { GuestMemories } from './GuestMemories'
import { GuestPage } from './GuestPage'
import { onOpenGuest, takeGuest } from './guestSignal'
import { stateKey, stateTone, wayKey } from './guestState'
import { InviteDialog, InviteRules, InviteWho, newDraft, type Draft, type MadeInvite } from './InviteDialog'
import { JoinDialog, whyOf } from './JoinDialog'
import { forgetJoining, useJoining } from './joining'
import { KeptGroup } from './KeptGroup'
import { PrimaryBtn } from './parts'
import { DoorRow } from './PublicDoor'
import { TailscaleDialog } from './TailscaleDialog'
import { useAct, useSharing } from './useSharing'
import './sharing.css'

type Tab = 'mine' | 'others'

/** With these this Mac cannot lend anything, whatever the switch says. */
const IMPOSSIBLE: SharingProblem[] = ['external', 'macosOld', 'engineOld']

const PROBLEM_KEY: Record<SharingProblem, string> = {
  external: 'sharing.problem.external.title',
  macosOld: 'sharing.problem.macosOld.title',
  engineOld: 'sharing.problem.engineOld.title',
  noTailscale: 'sharing.problem.noTailscale.title',
  tailscaleOff: 'sharing.problem.tailscaleOff.title',
  serve: 'sharing.problem.serve.title',
  broken: 'sharing.problem.broken.title',
  unpublish: 'sharing.problem.unpublish.title',
  otherAccount: 'sharing.problem.otherAccount.title'
}
/** These are over: what is left of them says itself what becomes of it, and nobody is kept out. */
type Leftover = 'unpublish' | 'otherAccount'
const isLeftover = (code: SharingProblem): code is Leftover => code === 'unpublish' || code === 'otherAccount'
const PROBLEM_WHAT_KEY: Record<Exclude<SharingProblem, Leftover>, string> = {
  external: 'sharing.problem.external.what',
  macosOld: 'sharing.problem.macosOld.what',
  engineOld: 'sharing.problem.engineOld.what',
  noTailscale: 'sharing.problem.noTailscale.what',
  tailscaleOff: 'sharing.problem.tailscaleOff.what',
  serve: 'sharing.problem.serve.what',
  broken: 'sharing.problem.broken.what'
}
const manageId = (guest: string): string => `sh-manage-${guest}`

const hostOf = (address: string | null): string | null => {
  try {
    return address ? new URL(address).hostname : null
  } catch {
    return null
  }
}

/** Settings › Sharing: the bots lent to others, and those that others lent. */
export function SharingSection() {
  const { t } = useT()
  const [tab, setTab] = useState<Tab>('mine')
  /** Grows each time an invite is to be pasted (`openJoin`); 0: the tab opens as usual. */
  const [join, setJoin] = useState(0)
  const sharing = useSharing()
  const [draft, setDraft] = useState<Draft | null>(null)
  const [step, setStep] = useState<'who' | 'rules' | null>(null)
  const [made, setMade] = useState<MadeInvite | null>(null)
  const inviteBtn = useRef<HTMLButtonElement>(null)
  /** The guest whose page is shown, as they were last known. */
  const [open, setOpen] = useState<GuestView | null>(null)
  const openNow = open && sharing.overview?.guests.find((g) => g.id === open.id)
  /** The guest whose page was asked for from elsewhere, until the list is there. */
  const [wanted, setWanted] = useState<string | null>(null)
  /** What a guest who is gone had taught, while it is looked through. */
  const [taught, setTaught] = useState<EndedShare | null>(null)

  useLayoutEffect(() => {
    const look = () => {
      const asked = takeJoin()
      if (!asked) return
      setOpen(null)
      setStep(null)
      setTaught(null)
      setTab('others')
      setJoin((n) => (asked.form ? n + 1 : 0))
    }
    look()
    return onJoin(look)
  }, [])
  useLayoutEffect(() => {
    const look = () => {
      const id = takeGuest()
      if (id === null) return
      setOpen(null)
      setStep(null)
      setTaught(null)
      setTab('mine')
      setWanted(id)
    }
    look()
    return onOpenGuest(look)
  }, [])
  useEffect(() => {
    if (wanted === null || !sharing.overview) return
    setWanted(null)
    const g = sharing.overview.guests.find((x) => x.id === wanted)
    if (g) setOpen(g)
  }, [wanted, sharing.overview])

  const closeGuest = useCallback(() => setOpen(null), [])
  const leave = () => {
    setStep(null)
    setDraft(null)
  }
  // The rules page took the place of the button that led to it.
  const wasRules = useRef(false)
  useEffect(() => {
    if (wasRules.current && step === null && !made) inviteBtn.current?.focus()
    wasRules.current = step === 'rules'
  }, [step, made])

  // Likewise a guest's page; the guest may be gone.
  const wasOpen = useRef<string | null>(null)
  useEffect(() => {
    if (wasOpen.current && !open) (document.getElementById(manageId(wasOpen.current)) ?? inviteBtn.current)?.focus()
    wasOpen.current = open?.id ?? null
  }, [open])
  useEffect(() => {
    if (openNow) setOpen(openNow)
  }, [openNow])

  if (open) return <GuestPage guest={openNow ?? open} on={sharing.overview?.on ?? true} gone={sharing.overview !== null && !sharing.overview.unreadable && !openNow} reload={sharing.reload} onBack={closeGuest} />
  if (taught) return <GuestMemories share={{ id: taught.share, botName: taught.botName }} guest={taught.guestName} back={t('sharing.section.label')} onBack={() => setTaught(null)} />
  if (step === 'rules' && draft) {
    return (
      <InviteRules
        door={sharing.overview?.door}
        draft={draft}
        onChange={setDraft}
        onBack={() => setStep('who')}
        onCancel={leave}
        onMade={(m) => {
          leave()
          setMade(m)
          void sharing.reload()
        }}
      />
    )
  }
  return (
    <>
      <div className="sh-tabs">
        <Seg
          label={t('sharing.tabs.label')}
          value={tab}
          options={[
            { value: 'mine', label: t('sharing.tabs.mine') },
            { value: 'others', label: t('sharing.tabs.others') }
          ]}
          onChange={(v) => {
            setTab(v)
            setJoin(0)
          }}
        />
      </div>
      {tab === 'mine' ? (
        <HostTab
          {...sharing}
          inviteBtn={inviteBtn}
          onManage={setOpen}
          onTaught={setTaught}
          onInvite={() => {
            setDraft(newDraft())
            setStep('who')
          }}
        />
      ) : (
        <GuestTab key={join} join={join > 0} />
      )}
      {step === 'who' && draft && (
        <InviteWho
          draft={draft}
          onChange={setDraft}
          onNext={(d) => {
            setDraft(d)
            setStep('rules')
          }}
          onClose={leave}
          returnTo={inviteBtn}
        />
      )}
      {made && <InviteDialog made={made} host={hostOf(sharing.overview?.address ?? null)} onClose={() => setMade(null)} returnTo={inviteBtn} />}
    </>
  )
}

function HostTab({
  overview: o,
  error: loadError,
  notHome,
  reload,
  take,
  inviteBtn,
  onInvite,
  onManage,
  onTaught
}: ReturnType<typeof useSharing> & { inviteBtn: RefObject<HTMLButtonElement | null>; onInvite: () => void; onManage: (g: GuestView) => void; onTaught: (e: EndedShare) => void }) {
  const { t, i18n } = useT()
  const lang = i18n.language as Lang
  const { busy, error, act } = useAct()
  const [dialog, setDialog] = useState<'ask' | 'help' | null>(null)
  const [joining, setJoining] = useState<JoinRequest | null>(null)
  /** What came of approvals whose screen was closed, until it is read. */
  const outcomes = useJoining().flatMap((j) => (j.state === 'running' || j.id === joining?.id ? [] : [j]))

  const setOn = (on: boolean) => act(async () => take(await window.nisso.sharingSetOn(on)))
  const cancelInvite = (id: string) =>
    act(async () => {
      await window.nisso.sharingCancelInvite(id)
      await reload()
    })

  if (notHome)
    return (
      <div className="st-card">
        <Note role="status">{loadError}</Note>
      </div>
    )
  if (!o) {
    if (!loadError) return <Note role="status">{t('common.loading')}</Note>
    return (
      <div className="st-card">
        <div role="alert">
          <Row label={t('sharing.host.unknown')} desc={loadError}>
            <Btn onClick={() => void reload()}>{t('sharing.host.again')}</Btn>
          </Row>
        </div>
      </div>
    )
  }

  const putAway = () => act(async () => take(await window.nisso.sharingPutAway()))
  /** `again`: what is tried again of one that keeps the guests out. */
  const problems = (again: () => unknown) =>
    [o.problem, o.also].map((p) => p && <Problem key={p.code} problem={p} busy={busy} onRetry={p.code === 'unpublish' ? () => setOn(o.on) : again} onPutAway={putAway} />)

  // Who may come in is not known, nor whether it is on: nothing of it is shown as if it were.
  if (o.unreadable)
    return (
      <Group title={t('sharing.host.join')}>
        {problems(reload)}
        <Row label={t('sharing.host.unreadable')} desc={t('sharing.host.unreadableDesc')}>
          {o.on && (
            <Btn danger disabled={busy} onClick={() => setOn(false)}>
              {busy ? t('sharing.host.working') : t('sharing.host.off')}
            </Btn>
          )}
        </Row>
        {error && (
          <Note tone="bad" role="alert">
            {error}
          </Note>
        )}
      </Group>
    )

  const impossible = o.problem !== null && IMPOSSIBLE.includes(o.problem.code)
  const keptOut = o.problem !== null && !isLeftover(o.problem.code)
  // Who comes in from the internet does not need the address on the tailnet.
  const canInvite = o.on && (!keptOut || (o.door !== undefined && o.problem?.code === 'serve'))
  /** Somebody comes in, or may, over Tailscale. */
  const hasTailnet = [...o.guests, ...o.requests, ...o.invites].some((x) => x.door !== 'public')
  return (
    <>
      {outcomes.map((j) => (
        <div key={j.id} className="st-card sh-problem" role="alert">
          <Row label={j.state === 'failed' ? t('sharing.join.failed', { guest: j.name, reason: errorText(j.error) }) : t('sharing.join.partly', { guest: j.name, bots: whyOf(j.bots, t).join(' ') })}>
            <Btn onClick={() => forgetJoining(j.id)}>{t('sharing.join.read')}</Btn>
          </Row>
        </div>
      ))}
      <Group title={t('sharing.host.join')}>
        {problems(() => (o.on ? setOn(true) : setDialog('ask')))}
        <Row label={t('sharing.host.switch')} desc={busy ? t('sharing.host.working') : t(o.door ? 'sharing.host.switchDescPublic' : 'sharing.host.switchDesc')}>
          <Switch label={t('sharing.host.switch')} checked={o.on} disabled={impossible && !o.on} onChange={() => (busy ? undefined : o.on ? setOn(false) : setDialog('ask'))} />
        </Row>
        {error && (
          <Note tone="bad" role="alert">
            {error}
          </Note>
        )}
        {o.door && canInvite && <DoorRow door={o.door} />}
        {!impossible && (
          <Row label={t('sharing.open.title')}>
            <Btn label={`${t('sharing.host.look')}: ${t('sharing.open.title')}`} onClick={() => setDialog('help')}>
              {t('sharing.host.look')}
            </Btn>
          </Row>
        )}
      </Group>

      {o.requests.length > 0 && (
        <Group title={t('sharing.host.waiting')}>
          {o.requests.map((r) => (
            <Row key={r.id} label={r.guestName} desc={[r.device, r.bots.join(', '), t('sharing.host.asked', { when: relativeTime(r.at / 1000) })].filter(Boolean).join(' · ')}>
              <button type="button" className="st-btn sh-primary" aria-label={`${t('sharing.host.look')}: ${r.guestName}`} onClick={() => setJoining(r)}>
                {t('sharing.host.look')}
              </button>
            </Row>
          ))}
        </Group>
      )}

      <Group
        title={t('sharing.host.guests')}
        desc={canInvite ? undefined : keptOut ? t('sharing.host.inviteProblem') : t('sharing.host.inviteOff')}
        action={
          <PrimaryBtn ref={inviteBtn} disabled={!canInvite} onClick={onInvite}>
            {t('sharing.invite.title')}
          </PrimaryBtn>
        }
      >
        {o.guests.length === 0 && <Note>{t('sharing.host.empty')}</Note>}
        {o.guests.map((g) => (
          <GuestRow key={g.id} guest={g} showWay={o.door !== undefined} onManage={() => onManage(g)} />
        ))}
      </Group>

      {o.invites.length > 0 && (
        <Group title={t('sharing.host.invites')} desc={t('sharing.host.invitesDesc')}>
          {o.invites.map((i) => (
            <Row key={i.id} label={i.guestName} desc={[o.door ? t(wayKey(i)) : '', i.bots.join(', '), t('sharing.host.inviteUntil', { date: momentText(i.expiresAt, lang) })].filter(Boolean).join(' · ')}>
              <Btn danger label={`${t('sharing.host.cancelInvite')}: ${i.guestName}`} onClick={() => cancelInvite(i.id)}>
                {t('sharing.host.cancelInvite')}
              </Btn>
            </Row>
          ))}
        </Group>
      )}

      <KeptGroup overview={o} />
      <EndedGroup overview={o} onOpen={onTaught} />

      {joining && (
        <JoinDialog
          request={joining}
          gone={!o.requests.some((r) => r.id === joining.id)}
          onClose={() => {
            setJoining(null)
            void reload()
          }}
        />
      )}
      {dialog === 'ask' && (
        <TailscaleDialog
          address={o.address}
          isPublic={o.door !== undefined}
          hasTailnet={hasTailnet}
          onClose={() => setDialog(null)}
          onYes={() => {
            setDialog(null)
            setOn(true)
          }}
        />
      )}
      {dialog === 'help' && <TailscaleDialog address={o.address} isPublic={o.door !== undefined} hasTailnet={hasTailnet} onClose={() => setDialog(null)} />}
    </>
  )
}

function guestLine(g: GuestView, t: TFunction, lang: Lang): string {
  const seen = g.state === 'active' && !g.connected && g.lastSeenAt !== null ? t('sharing.host.seen', { when: relativeTime(g.lastSeenAt / 1000) }) : ''
  return [
    g.shares.map((s) => s.botName).join(', ') || t('sharing.host.noBots'),
    g.expiresAt === null ? t('sharing.host.noExpiry') : t('sharing.host.expires', { date: dayText(g.expiresAt, lang) }),
    seen,
    g.notStopped ? t('sharing.host.notStopped') : ''
  ]
    .filter(Boolean)
    .join(' · ')
}

/** Not a `Row` with `bot`: that would ask the engine for the picture of a bot called like the guest. */
function GuestRow({ guest: g, showWay, onManage }: { guest: GuestView; /** There is more than one way in. */ showWay: boolean; onManage: () => void }) {
  const { t, i18n } = useT()
  return (
    <div className="st-row">
      <span className="st-avatar" style={{ background: botColor(g.id) }} aria-hidden="true">
        {[...g.name.trim()][0]?.toUpperCase()}
      </span>
      <span className="st-row-text">
        <span className="st-row-label">{g.name}</span>
        <span className="st-row-desc">{[showWay ? t(wayKey(g)) : '', guestLine(g, t, i18n.language as Lang)].filter(Boolean).join(' · ')}</span>
      </span>
      <span className={`st-meta st-meta-${stateTone(g)}`}>{t(stateKey(g))}</span>
      <button type="button" id={manageId(g.id)} className="st-btn" aria-label={`${t('sharing.host.manage')}: ${g.name}`} onClick={onManage}>
        {t('sharing.host.manage')}
      </button>
    </div>
  )
}

const open = (url: string) => void window.nisso.openExternal(url).catch(() => {})

/** What keeps the guests out, and what the owner can do about it. */
function Problem({ problem, busy, onRetry, onPutAway }: { problem: NonNullable<SharingOverview['problem']>; busy: boolean; onRetry: () => unknown; onPutAway: () => unknown }) {
  const { t } = useT()
  const { code } = problem
  return (
    <div role="alert" className="sh-problem">
      <Row
        label={t(PROBLEM_KEY[code])}
        desc={
          <>
            {isLeftover(code) ? null : t(PROBLEM_WHAT_KEY[code])}
            {problem.text && (isLeftover(code) ? errorText(problem.text) : <span className="sh-details">{errorText(problem.text)}</span>)}
          </>
        }
      >
        {(code === 'external' || code === 'engineOld') && <Btn onClick={() => setSettingsSection('engine')}>{t('sharing.problem.engine')}</Btn>}
        {code === 'noTailscale' && <Btn onClick={() => open('https://tailscale.com/download/mac')}>{t('sharing.problem.download')}</Btn>}
        {code === 'serve' && <Btn onClick={() => open('https://login.tailscale.com/admin/dns')}>{t('sharing.problem.https')}</Btn>}
        {/* Only the owner can do something about it, in Tailscale. */}
        {code === 'otherAccount' ? (
          <Btn disabled={busy} onClick={() => void onPutAway()}>
            {t('sharing.problem.putAway')}
          </Btn>
        ) : (
          !IMPOSSIBLE.includes(code) && (
            <Btn disabled={busy} onClick={() => void onRetry()}>
              {t('sharing.host.again')}
            </Btn>
          )
        )}
      </Row>
    </div>
  )
}
