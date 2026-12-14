import { useEffect, useState } from 'react'
import type { EngineInfo, MemoryBackend, Progress } from '../../shared/engine'
import { encodeError } from '../../shared/i18n/errors'
import { useT } from '../i18n/I18nProvider'
import { errorText } from '../ui/errorText'
import { MemoryInstall } from './MemoryInstall'

/** Label of each install phase. */
export const PHASE_KEYS: Record<Progress['phase'], string> = {
  download: 'onboarding.engine.phase.download',
  verify: 'onboarding.engine.phase.verify',
  extract: 'onboarding.engine.phase.extract',
  selftest: 'onboarding.engine.phase.selftest',
  done: 'onboarding.engine.phase.done'
}

/** The built-in engine download under every step (spec §3: it runs in the background while the user goes on).
 * Reuses 27's engineInfo / onEngineProgress; hidden once the core pack is installed. */
export function EngineFooter({ memory, step, notice }: { memory: MemoryBackend; step?: string; notice?: 'hindsightFailed' | null }) {
  const { t } = useT()
  const [info, setInfo] = useState<EngineInfo | null>(null)
  const [progress, setProgress] = useState<Progress | null>(null)

  useEffect(() => {
    let live = true
    Promise.resolve()
      .then(() => window.nisso.engineInfo())
      .then((i) => live && setInfo(i))
      .catch(() => undefined)
    const offInfo = window.nisso.onEngineInfo?.((i) => live && setInfo(i))
    const offProgress = window.nisso.onEngineProgress?.((p) => live && setProgress(p))
    return () => {
      live = false
      offInfo?.()
      offProgress?.()
    }
  }, [])

  if (!info || info.mode !== 'builtin') return null
  // Review I5: the Hindsight download did not finish, so the memory stayed Nisso memory.
  if (notice === 'hindsightFailed' && memory !== 'hindsight') {
    return (
      <div className="ob-engine" role="status" aria-label={t('onboarding.engine.label')}>
        <span>{t('onboarding.mode.hindsightFallback')}</span>
      </div>
    )
  }
  // After the core: a Hindsight download keeps its progress, Cancel and Retry on the later steps (the mode step shows its own).
  if (info.corePack.installed) return memory === 'hindsight' && step !== 'mode' ? <MemoryInstall kind="memory" retryKinds={['core', 'memory']} /> : null
  const error = info.install.error
  if (!error && !progress && !info.install.running) return null

  const retry = () => {
    void Promise.resolve()
      .then(() => window.nisso.engineInstall(memory === 'hindsight' ? ['core', 'memory'] : ['core']))
      .catch(() => undefined)
  }

  if (error) {
    return (
      <div className="ob-engine is-error" role="status" aria-label={t('onboarding.engine.label')}>
        <span className="bc-flex">{errorText(new Error(encodeError(error)))}</span>
        <button type="button" className="bc-btn is-xs" onClick={retry}>
          {t('onboarding.engine.retry')}
        </button>
      </div>
    )
  }
  const pct = progress && progress.total > 0 ? Math.min(100, Math.floor((progress.received / progress.total) * 100)) : 0
  const mb = progress && progress.total > 0 ? Math.max(0, Math.ceil((progress.total - progress.received) / 1_000_000)) : 0
  return (
    <div className="ob-engine" role="status" aria-label={t('onboarding.engine.label')}>
      <span>{progress ? t(PHASE_KEYS[progress.phase]) : t('onboarding.engine.starting')}</span>
      <span className="ob-engine-bar" aria-hidden="true">
        <span style={{ width: `${pct}%` }} />
      </span>
      {progress && progress.phase === 'download' ? <span>{t('onboarding.engine.progress', { pct, mb })}</span> : null}
    </div>
  )
}
