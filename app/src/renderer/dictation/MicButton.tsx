import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Mic, Square, X } from 'lucide-react'
import type { DictationState } from '../../shared/dictation'
import { Popover, PopoverAnchor, PopoverContent } from '../components/ui/popover'
import { useT } from '../i18n/I18nProvider'
import { isHosted, isInMacApp, isMobile, isOnMac } from '../mobile/platform'
import { errorText } from '../ui/errorText'
import { intoField } from './field'
import { aboutMb, DownloadProgress, useSwitch, useTrouble } from './MachineState'
import type { Insert } from './takes'
import { useDictation, type Dictation } from './useDictation'
import { useMachine } from './useMachine'
import './dictation.css'

const clock = (seconds: number): string => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`

/**
 * Speak where you write: a press records, the next one puts the text in. `place` says what the text belongs to; without
 * one it belongs to this very button.
 */
export function MicButton({ insert, place, className = 'mic-btn' }: { insert: Insert; place?: string; className?: string }) {
  const { t } = useT()
  const d = useDictation(insert, place)
  const { state } = useMachine()
  const button = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  /** The card came by itself: the owner may be writing. */
  const [byItself, setByItself] = useState(false)

  const tells = d.state === 'failed' || d.note !== undefined
  useEffect(() => {
    setOpen(tells)
    setByItself(tells)
  }, [tells, d.note])

  if (!state || (state.state === 'cannot' && state.why === 'system')) return null
  const isStarting = d.state === 'starting'
  const isOn = isStarting || d.state === 'recording'
  const isWorking = d.state === 'working'

  const press = () => {
    if (isWorking) return
    if (isOn || (d.state === 'idle' && state.state === 'ready')) {
      setOpen(false)
      return d.toggle()
    }
    setByItself(false)
    setOpen(!open)
  }
  const onOpenChange = (to: boolean) => {
    setOpen(to)
    if (!to && d.note) d.cancel()
  }
  const says = d.note ? <NoteText note={d.note} /> : d.state === 'failed' ? t('dictation.card.failed') : null

  return (
    <span className="mic" data-state={d.state}>
      {isOn && (
        <span className="mic-live">
          {isStarting ? (
            <span className="mic-working">{t('dictation.mic.starting')}</span>
          ) : (
            <>
              <span className="mic-level" aria-hidden="true">
                <span style={{ transform: `scaleX(${d.level.toFixed(2)})` }} />
              </span>
              <span className="mic-still" aria-hidden="true">
                {t('dictation.mic.recording')}
              </span>
              <span className="mic-time">{clock(d.seconds)}</span>
            </>
          )}
          <button type="button" className="mic-x" aria-label={t('dictation.mic.cancel')} title={t('dictation.mic.cancel')} onMouseDown={keepFocus} onClick={d.cancel}>
            <X size={14} strokeWidth={1.8} aria-hidden="true" />
          </button>
        </span>
      )}
      {isWorking && <span className="mic-live mic-working">{t('dictation.mic.working')}</span>}
      <Popover open={open} onOpenChange={onOpenChange}>
        <PopoverAnchor asChild>
          <button
            ref={button}
            type="button"
            className={className}
            aria-label={t(d.state === 'failed' ? 'dictation.mic.failed' : 'dictation.mic.label')}
            aria-pressed={isOn}
            aria-disabled={isWorking || undefined}
            disabled={d.elsewhere}
            title={t(d.elsewhere ? 'dictation.mic.elsewhere' : isOn ? 'dictation.mic.stop' : d.state === 'failed' ? 'dictation.mic.failed' : isWorking ? 'dictation.mic.working' : 'dictation.mic.start')}
            onMouseDown={keepFocus}
            onClick={press}
          >
            {isOn ? <Square size={12} strokeWidth={1.6} fill="currentColor" aria-hidden="true" /> : <Mic size={15} strokeWidth={1.6} aria-hidden="true" />}
          </button>
        </PopoverAnchor>
        <PopoverContent
          className="mic-card"
          side="top"
          align="end"
          collisionPadding={12}
          aria-label={t('dictation.card.label')}
          onOpenAutoFocus={(e) => byItself && e.preventDefault()}
          onCloseAutoFocus={(e) => e.preventDefault()}
          // The button closes it itself.
          onInteractOutside={(e) => button.current?.contains(e.target as Node) && e.preventDefault()}
        >
          {tells ? <Trouble d={d} says={says} /> : <NotReady state={state} />}
        </PopoverContent>
      </Popover>
      <span className="sr-only" role="status">
        {isStarting ? t('dictation.mic.starting') : isOn ? t('dictation.mic.recording') : isWorking ? t('dictation.mic.working') : says}
      </span>
    </span>
  )
}

/** A mouse press leaves the cursor in the text field (and the phone's keyboard open). */
const keepFocus = (e: { preventDefault(): void }): void => e.preventDefault()

const NOTES = { nothing: 'dictation.card.nothing', refused: 'dictation.card.refused', missing: 'dictation.card.missing', insecure: 'dictation.card.insecure', broken: 'dictation.card.broken' } as const

function NoteText({ note }: { note: NonNullable<Dictation['note']> }) {
  const { t } = useT()
  if (note === 'refused' && isHosted()) return t('dictation.card.refusedPhone')
  if (note === 'refused' && isMobile() && !isInMacApp()) return t('dictation.card.refusedBrowser')
  return t(note === 'insecure' && isInMacApp() ? 'dictation.card.insecureApp' : NOTES[note])
}

function Trouble({ d, says }: { d: Dictation; says: ReactNode }) {
  const { t } = useT()
  return (
    <>
      <p>{says}</p>
      {d.state === 'failed' && (
        <>
          <p className="mic-why">{errorText(d.error)}</p>
          <div className="mic-actions">
            <button type="button" className="btn-outline" onClick={d.cancel}>
              {t('dictation.card.drop')}
            </button>
            <button type="button" className="btn" onClick={d.retry}>
              {t('dictation.card.retry')}
            </button>
          </div>
        </>
      )}
      {d.note === 'refused' && isOnMac() && (
        <div className="mic-actions">
          <button type="button" className="btn" onClick={() => void window.nisso.screenOpenSettings('microphone')}>
            {t('dictation.card.openSettings')}
          </button>
        </div>
      )}
    </>
  )
}

/** Why it does not record yet, and what the owner can do about it from here. */
function NotReady({ state }: { state: DictationState }) {
  const { t } = useT()
  const { maySwitch } = useMachine()
  const { press, busy, error } = useSwitch()
  const trouble = useTrouble(state)
  if (state.state === 'ready') return <p role="status">{t('dictation.card.ready')}</p>
  if (state.state === 'downloading')
    return (
      <>
        <DownloadProgress {...state} />
        <p className="mic-why">{t('dictation.card.later')}</p>
      </>
    )
  return (
    <>
      <p>{state.state === 'off' ? t(!isOnMac() ? 'dictation.card.downloadRemote' : 'dictation.card.download', { size: aboutMb(state.bytes) }) : trouble}</p>
      {maySwitch ? (
        <div className="mic-actions">
          <button type="button" className="btn" disabled={busy} onClick={() => void press(true)}>
            {t(state.state === 'off' ? 'dictation.card.downloadButton' : 'dictation.card.retry')}
          </button>
        </div>
      ) : (
        <p>{t('dictation.card.onTheMac')}</p>
      )}
      {error && (
        <p className="mic-why" role="alert">
          {error}
        </p>
      )}
    </>
  )
}

/** A microphone for the text field in the same `data-dictate` element. */
export function FieldMic({ place, className }: { place: string; className?: string }) {
  const at = useRef<HTMLSpanElement>(null)
  const insert = intoField(() => at.current?.closest('[data-dictate]')?.querySelector('textarea, input'))
  return (
    <span ref={at} className="mic-of-field">
      <MicButton insert={insert} place={place} className={className} />
    </span>
  )
}

/** A text field with its microphone beside it. */
export function WithMic({ place, children }: { place: string; children: ReactNode }) {
  return (
    <div className="mic-row" data-dictate="">
      {children}
      <FieldMic place={place} />
    </div>
  )
}
