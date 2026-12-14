import { useEffect, useState } from 'react'
import type { VpsSetupState } from '../../shared/homebase'
import { useT } from '../i18n/I18nProvider'

/** The set-up's state, live; null until main has answered. */
export function useVpsSetup(): VpsSetupState | null {
  const [state, setState] = useState<VpsSetupState | null>(null)
  useEffect(() => {
    let live = true
    let pushed = false
    const off = window.nisso?.onHomebaseVpsSetup?.((s) => {
      pushed = true
      if (live) setState(s)
    })
    Promise.resolve()
      .then(() => window.nisso?.homebaseVpsSetup?.())
      .then((s) => live && !pushed && s && setState(s))
      .catch(() => {})
    return () => {
      live = false
      off?.()
    }
  }, [])
  return state
}

/** "Now: Copying the bots" under a running install (the form shows it too). */
export function VpsInstallStep({ step }: { step: string | null | undefined }) {
  const { t } = useT()
  return step ? <p role="status">{t('homebase.setup.step', { step: t(step) })}</p> : null
}
