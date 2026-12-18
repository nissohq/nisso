import { useState, type ReactNode } from 'react'
import type { DictationState } from '../../shared/dictation'
import { useT } from '../i18n/I18nProvider'
import { errorText } from '../ui/errorText'
import { useMachine } from './useMachine'

const MB = 1_000_000
/** "670": nobody needs more of it. */
export const aboutMb = (bytes: number): number => Math.round(bytes / MB / 10) * 10

/** Presses of the switch: one at a time, and why the last one failed. */
export function useSwitch() {
  const { switchTo } = useMachine()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const press = async (on: boolean): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await switchTo(on)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  return { press, busy, error }
}

export function DownloadProgress({ done, bytes }: { done: number; bytes: number }) {
  const { t } = useT()
  const percent = Math.floor((done / bytes) * 100)
  return (
    <span className="mic-download">
      <span>{t('dictation.card.downloading', { done: Math.round(done / MB), size: Math.round(bytes / MB) })}</span>
      <span className="mic-progress" role="progressbar" aria-label={t('dictation.card.progress')} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
        <span style={{ width: `${percent}%` }} />
      </span>
    </span>
  )
}

/** Why it cannot be used now, in a sentence; null when nothing is wrong. */
export function useTrouble(state: DictationState): ReactNode {
  const { t } = useT()
  if (state.state === 'failed') return errorText(new Error(state.error))
  if (state.state !== 'cannot') return null
  return t(state.why === 'memory' ? 'dictation.card.memory' : state.why === 'disk' ? 'dictation.card.disk' : 'dictation.settings.system')
}
