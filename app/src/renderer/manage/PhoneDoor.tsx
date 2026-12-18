import { useEffect, useRef, useState } from 'react'
import { decodeError } from '../../shared/i18n/errors'
import type { MobileStatus } from '../../shared/mobile'
import type { DoorProblem, DoorView } from '../../shared/sharing-host'
import { useT } from '../i18n/I18nProvider'
import { DoorProblemRow, portWords, ProblemRow, type DoorWords } from '../settings/sharing/PublicDoor'
import { Btn, Note, Row, Switch } from '../settings/ui'
import { errorText } from '../ui/errorText'

// The public address for phones without Tailscale: its switch, what is going on with it, and what the owner can do about it.

/** Where sharing's sentence speaks of guests, or would be wrong for the phone. */
const WHAT_KEY: Partial<Record<DoorProblem, string>> = {
  noTailscale: 'manage.mobile.public.problem.noTailscale',
  notAllowed: 'manage.mobile.public.problem.notAllowed',
  portTaken: 'manage.mobile.public.problem.portTaken'
}

const wordsFor = (problem: NonNullable<DoorView['problem']>): DoorWords =>
  problem.code === 'noFreePort' ? portWords(problem, 'manage.mobile.public.problem.noFreePort', 'manage.mobile.public.problem.allReserved') : { whatKey: WHAT_KEY[problem.code] }

/** Where the address on the tailnet is down too, so that no phone could come in: what has to be there first. */
const NO_PAIRING_KEY: Partial<Record<DoorProblem, string>> = {
  noTailscale: 'manage.mobile.public.pairNeedsTailscale',
  tailscaleOff: 'manage.mobile.public.pairNeedsTailscale',
  // Both addresses are https, with the tailnet's certificates.
  noCerts: 'manage.mobile.public.pairNeedsHttps'
}

/** What a refusal says of itself, else the general sentence: a system error is nothing for the owner. */
export const refusalText = (e: unknown, general: string): string => (decodeError(e) ? errorText(e) : general)

/** The switch as it was pressed last, and the state behind it. The last press counts, so none has to wait for another. */
export function usePhoneDoor(status: MobileStatus | null, take: (s: MobileStatus) => void) {
  const { t } = useT()
  /** Pressed, and not answered yet. */
  const [want, setWant] = useState<boolean | null>(null)
  const [retrying, setRetrying] = useState(false)
  /** Stays until the next press: the main process goes on telling how things are, also after a refusal. */
  const [error, setError] = useState<string | null>(null)
  const presses = useRef(0)
  useEffect(() => window.nisso.onMobileStatus?.(take), [take])

  const door = status?.enabled ? status.door : undefined
  const on = want ?? status?.publicOn ?? false
  const isClosing = want === false || (want === null && status?.doorClosing === true)
  const problem = on && want === null && !isClosing ? (door?.problem ?? null) : null
  const address = on && want === null && !isClosing && door?.state === 'open' ? door.address : null

  const refused = (e: unknown) => setError(refusalText(e, t('manage.failed')))
  const press = async (next: boolean) => {
    const mine = ++presses.current
    const isLast = () => mine === presses.current
    setWant(next)
    setError(null)
    try {
      take(await window.nisso.mobileSetPublic(next))
    } catch (e) {
      // It may be switched all the same, as what could not be done may be a part of it only.
      const now = await window.nisso.mobileStatus().catch(() => null)
      if (now) take(now)
      if (isLast()) refused(e)
    }
    if (isLast()) setWant(null)
  }
  const retry = async () => {
    setRetrying(true)
    setError(null)
    await window.nisso.mobileDoorRetry().catch(refused)
    setRetrying(false)
  }
  const closeChanged = () => {
    setError(null)
    window.nisso.mobileAddressSeen().catch(refused)
  }
  // Switched on again, an address that could not be taken back is wanted.
  const left = status?.doorLeft && !(status.doorLeft.code === 'unpublish' && door && on) ? status.doorLeft : null
  const isUnchecked = !!door && want === null && !isClosing && status?.publicUnchecked === true
  const isOpening = !!door && on && !isClosing && !isUnchecked && !problem && !address
  const noPairingKey = isOpening ? 'manage.mobile.public.pairWait' : problem && NO_PAIRING_KEY[problem.code]
  return {
    door, on, address, problem, left, error, isClosing, isUnchecked, isOpening,
    /** Why a phone may not find the address; null when it should. */
    fresh: address && status?.addressFresh ? t('manage.mobile.public.fresh') : null,
    isChanged: !!address && status?.addressChanged === true, closeChanged,
    /** Why no phone can be paired now; null when one can. */
    noPairing: noPairingKey ? t(noPairingKey) : null,
    clearError: () => setError(null),
    isBusy: retrying || isClosing,
    press, retry: () => void retry(), wentOff: !on && status?.publicWentOff === true
  }
}

export type PhoneDoor = ReturnType<typeof usePhoneDoor>

export function PhoneDoorRows({ d }: { d: PhoneDoor }) {
  const { t } = useT()
  const state = d.isClosing ? t('manage.mobile.public.closing') : d.isUnchecked ? t('manage.mobile.public.unchecked') : d.isOpening ? t('manage.mobile.public.opening') : d.address ? t('manage.mobile.public.open', { address: d.address }) : d.wentOff ? t('manage.mobile.public.wentOff') : ''
  return (
    <>
      {d.door && (
        <Row
          label={t('manage.mobile.public.title')}
          desc={
            <>
              {t('manage.mobile.public.desc')}
              <span role="status" className="st-row-state">
                {state}
                {d.fresh && <span className="st-row-fresh">{d.fresh}</span>}
              </span>
            </>
          }
        >
          <Switch label={t('manage.mobile.public.title')} checked={d.on} onChange={() => void d.press(!d.on)} />
        </Row>
      )}
      {d.door && d.problem && <DoorProblemRow problem={d.problem} words={wordsFor(d.problem)} onRetry={d.retry} isBusy={d.isBusy} />}
      {d.isChanged && (
        <ProblemRow label={t('manage.mobile.public.changed')} desc={t('manage.mobile.public.changedWhat')}>
          <Btn onClick={d.closeChanged}>{t('manage.mobile.public.changedOk')}</Btn>
        </ProblemRow>
      )}
      {d.left && (
        <ProblemRow label={t('manage.mobile.public.left')} desc={errorText(d.left.text)}>
          {d.left.code !== 'otherAccount' && (
            <Btn onClick={d.retry} isBusy={d.isBusy}>
              {d.isBusy ? t('sharing.host.working') : t('sharing.host.again')}
            </Btn>
          )}
        </ProblemRow>
      )}
      {d.error && (
        <Note tone="bad" role="alert">
          {d.error}
        </Note>
      )}
    </>
  )
}
