import { useEffect, useState } from 'react'
import type { EngineInfo, EnginePackKind, Progress } from '../../shared/engine'
import { encodeError } from '../../shared/i18n/errors'
import { useT } from '../i18n/I18nProvider'
import { errorText } from '../ui/errorText'

/** The engine info and the latest install progress, kept fresh by the engine pushes. */
export function useEngineInstall(): { info: EngineInfo | null; progress: Progress | null; setInfo: (i: EngineInfo) => void } {
  const [info, setInfo] = useState<EngineInfo | null>(null)
  const [progress, setProgress] = useState<Progress | null>(null)
  useEffect(() => {
    let live = true
    // A push is newer than the first answer still on its way.
    let pushed = false
    Promise.resolve()
      .then(() => window.nisso.engineInfo())
      .then((i) => live && !pushed && i && setInfo(i))
      .catch(() => undefined)
    const offInfo = window.nisso.onEngineInfo?.((i) => {
      pushed = true
      if (live) setInfo(i)
    })
    const offProgress = window.nisso.onEngineProgress?.((p) => live && setProgress(p))
    return () => {
      live = false
      offInfo?.()
      offProgress?.()
    }
  }, [])
  return { info, progress, setInfo }
}

const installedOf = (info: EngineInfo, kind: EnginePackKind): string | null =>
  kind === 'memory' ? info.memoryPack.installed : kind === 'memory-local' ? info.memoryLocalPack.installed : info.corePack.installed

/**
 * Progress, Cancel and Retry of one on-demand memory pack (Hindsight or the local embedder). Shown only while that
 * pack downloads or after its install failed; nothing once it is installed. Retry installs `retryKinds`.
 */
export function MemoryInstall({ kind, retryKinds }: { kind: Exclude<EnginePackKind, 'core'>; retryKinds: EnginePackKind[] }) {
  const { t } = useT()
  const { info, progress } = useEngineInstall()
  const [cancelled, setCancelled] = useState(false)
  if (!info || info.mode !== 'builtin' || installedOf(info, kind)) return null

  const mine = progress && progress.kind === kind && progress.phase !== 'done' ? progress : null
  const running = info.install.running && !!mine
  // Only this pack's failure: the last progress seen was its own.
  const error = progress?.kind === kind ? info.install.error : null
  const label = kind === 'memory' ? 'onboarding.mode.memoryDownloading' : 'onboarding.mode.localDownloading'

  const retry = () => {
    setCancelled(false)
    void Promise.resolve()
      .then(() => window.nisso.engineInstall(retryKinds))
      .catch(() => undefined)
  }
  const cancel = () => {
    setCancelled(true)
    void Promise.resolve()
      .then(() => window.nisso.engineInstallCancel?.())
      .catch(() => undefined)
  }

  if (running) {
    const pct = mine.total > 0 ? Math.min(100, Math.floor((mine.received / mine.total) * 100)) : 0
    return (
      <div className="ob-engine" role="status" aria-label={t(label, { pct })}>
        <span>{t(label, { pct })}</span>
        <span className="ob-engine-bar" aria-hidden="true">
          <span style={{ width: `${pct}%` }} />
        </span>
        <button type="button" className="bc-btn is-xs" onClick={cancel}>
          {t('onboarding.mode.memoryCancel')}
        </button>
      </div>
    )
  }
  if (error && !cancelled && !info.install.running) {
    return (
      <div className="ob-engine is-error" role="status">
        <span className="bc-flex">{errorText(new Error(encodeError(error)))}</span>
        <button type="button" className="bc-btn is-xs" onClick={retry}>
          {t('onboarding.mode.memoryRetry')}
        </button>
      </div>
    )
  }
  if (cancelled && !info.install.running) {
    return (
      <div className="ob-engine" role="status">
        <span className="bc-flex">{t('onboarding.mode.memoryCancelled')}</span>
        <button type="button" className="bc-btn is-xs" onClick={retry}>
          {t('onboarding.mode.memoryRetry')}
        </button>
      </div>
    )
  }
  return null
}

/** Megabytes for the UI from a byte count; null stays null. */
export const toMb = (bytes: number | null | undefined): number | null => (typeof bytes === 'number' && bytes > 0 ? Math.max(1, Math.round(bytes / 1_000_000)) : null)
