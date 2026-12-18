import { useLayoutEffect, useRef, type ReactNode } from 'react'
import type { DoorProblem, DoorView } from '../../../shared/sharing-host'
import { useT } from '../../i18n/I18nProvider'
import { errorText } from '../../ui/errorText'
import { Btn, Row } from '../ui'
import { PrimaryBtn, ShDialog } from './parts'

// The door through which guests come in from the internet: its state, and what the owner can do about it.

const TITLE_KEY: Record<DoorProblem, string> = {
  noTailscale: 'sharing.door.problem.noTailscale.title',
  tailscaleOff: 'sharing.door.problem.tailscaleOff.title',
  notAllowed: 'sharing.door.problem.notAllowed.title',
  noCerts: 'sharing.door.problem.noCerts.title',
  noFreePort: 'sharing.door.problem.noFreePort.title',
  portTaken: 'sharing.door.problem.portTaken.title',
  failed: 'sharing.door.problem.failed.title',
  timeout: 'sharing.door.problem.timeout.title'
}
const WHAT_KEY: Record<DoorProblem, string> = {
  noTailscale: 'sharing.door.problem.noTailscale.what',
  tailscaleOff: 'sharing.door.problem.tailscaleOff.what',
  notAllowed: 'sharing.door.problem.notAllowed.what',
  noCerts: 'sharing.door.problem.noCerts.what',
  noFreePort: 'sharing.door.problem.noFreePort.what',
  portTaken: 'sharing.door.problem.portTaken.what',
  failed: 'sharing.door.problem.failed.what',
  timeout: 'sharing.door.problem.timeout.what'
}
/** Where the owner can do something about it. */
const PAGE: Partial<Record<DoorProblem, { url: string; label: string }>> = {
  noTailscale: { url: 'https://tailscale.com/download/mac', label: 'sharing.problem.download' },
  notAllowed: { url: 'https://tailscale.com/kb/1223/funnel', label: 'sharing.door.allow' },
  noCerts: { url: 'https://login.tailscale.com/admin/dns', label: 'sharing.problem.https' }
}

const open = (url: string) => void window.nisso.openExternal(url).catch(() => {})
const retry = () => void window.nisso.sharingDoorRetry().catch(() => {})

/** Words for another door than the guests': `ports` and `page` too, where they differ. */
export interface DoorWords {
  whatKey?: string
  ports?: number[]
  page?: { url: string; labelKey: string }
}

/** No port is free. Only those are named that the owner can free: those of the app's other door are not. `reservedKey`: when there are no others. */
export function portWords(problem: NonNullable<DoorView['problem']>, whatKey: string, reservedKey: string): DoorWords {
  const ports = (problem.ports ?? []).filter((p) => !problem.reserved?.includes(p))
  if (ports.length > 0) return { whatKey, ports }
  return { whatKey: reservedKey, page: { url: 'https://login.tailscale.com/admin/acls', labelKey: 'sharing.problem.https' } }
}

const guestWords = (problem: DoorView['problem']): DoorWords =>
  problem?.code === 'noFreePort' ? portWords(problem, WHAT_KEY.noFreePort, 'sharing.door.problem.noFreePort.reserved') : {}

function useProblem(problem: DoorView['problem'], words: DoorWords = guestWords(problem)): { title: string; what: ReactNode; page: { url: string; label: string } | null } | null {
  const { t } = useT()
  if (!problem) return null
  const page = words.page ? { url: words.page.url, label: words.page.labelKey } : PAGE[problem.code]
  return {
    title: t(TITLE_KEY[problem.code]),
    what: (
      <>
        {t(words.whatKey ?? WHAT_KEY[problem.code], { ports: (words.ports ?? problem.ports)?.join(', ') ?? '' })}
        {problem.text && <span className="sh-details">{errorText(problem.text)}</span>}
      </>
    ),
    // Tailscale's own link leads to the very switch.
    page: page ? { url: problem.link ?? page.url, label: t(page.label) } : null
  }
}

/** A row with a problem. When it goes while one of its buttons has the keyboard focus, the switch above it gets that. */
export function ProblemRow({ label, desc, children }: { label: string; desc: ReactNode; children?: ReactNode }) {
  const row = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = row.current
    return () => {
      if (!el?.contains(document.activeElement)) return
      const switches = el.parentElement?.querySelectorAll<HTMLElement>('[role=switch]') ?? []
      switches[switches.length - 1]?.focus()
    }
  }, [])
  return (
    <div ref={row} role="alert" className="sh-problem">
      <Row label={label} desc={desc}>
        {children}
      </Row>
    </div>
  )
}

/** What is wrong with a door, with what can be done about it. */
export function DoorProblemRow({ problem, words, onRetry, isBusy }: { problem: NonNullable<DoorView['problem']>; words?: DoorWords; onRetry: () => void; isBusy?: boolean }) {
  const { t } = useT()
  const bad = useProblem(problem, words)
  if (!bad) return null
  return (
    <ProblemRow label={bad.title} desc={bad.what}>
      {bad.page && <Btn onClick={() => open(bad.page!.url)}>{bad.page.label}</Btn>}
      <Btn onClick={onRetry} isBusy={isBusy}>
        {t('sharing.host.again')}
      </Btn>
    </ProblemRow>
  )
}

/** Its line in the settings. */
export function DoorRow({ door }: { door: DoorView }) {
  const { t } = useT()
  if (door.problem) return <DoorProblemRow problem={door.problem} onRetry={retry} />
  const desc = door.state === 'open' ? t('sharing.door.open', { address: door.address ?? '' }) : t(door.state === 'closed' ? 'sharing.door.closed' : 'sharing.door.opening')
  return <Row label={t('sharing.door.title')} desc={desc} />
}

/** While an invite waits until the door is open. `onTailnet`: the owner would rather invite over Tailscale. */
export function PrepareDialog({ guest, door, onCancel, onTailnet }: { guest: string; door: DoorView; onCancel: () => void; onTailnet: () => void }) {
  const { t } = useT()
  const bad = useProblem(door.problem)
  const mayAllow = door.problem?.code === 'notAllowed'
  return (
    <ShDialog title={t('sharing.made.title', { guest })} onClose={onCancel}>
      {bad ? (
        <div className="sh-prepare" role="alert">
          <h3 className="sh-h3">{bad.title}</h3>
          <p className="sh-text">{bad.what}</p>
        </div>
      ) : (
        <div className="sh-prepare" role="status">
          <h3 className="sh-h3">{t('sharing.door.preparing')}</h3>
          <p className="sh-text">{t('sharing.door.preparingLong')}</p>
        </div>
      )}
      {mayAllow && <p className="sh-text">{t('sharing.door.goesOn')}</p>}
      <div className="st-dialog-actions">
        <Btn onClick={onCancel}>{t('common.cancel')}</Btn>
        {bad && !mayAllow && <Btn onClick={retry}>{t('sharing.host.again')}</Btn>}
        {bad?.page && <PrimaryBtn onClick={() => open(bad.page!.url)}>{bad.page.label}</PrimaryBtn>}
      </div>
      {mayAllow && (
        <button type="button" className="st-link sh-other-way" onClick={onTailnet}>
          {t('sharing.door.tailnet')}
        </button>
      )}
    </ShDialog>
  )
}
