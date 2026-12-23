import { useEffect, useState } from 'react'
import type { VpsUpdateStatus } from '../../shared/homebase'
import { useT } from '../i18n/I18nProvider'
import { Btn, Note, Row } from '../settings/ui'
import { errorText } from '../ui/errorText'

const TEXT_KEY: Record<VpsUpdateStatus, string> = {
  current: 'homebase.vpsVersion.current',
  waiting: 'homebase.vpsVersion.waiting',
  updating: 'homebase.vpsVersion.updating',
  failed: 'homebase.vpsVersion.failed',
  manual: 'homebase.vpsVersion.manual'
}

/** Whether the VPS has what this Mac's Nisso carries. It gets it by itself; the button is for now, or for an older server. */
export function VpsUpdateRow() {
  const { t } = useT()
  const [status, setStatus] = useState<VpsUpdateStatus | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    let isPushed = false
    const off = window.nisso.onHomebaseVpsUpdate?.((s) => {
      isPushed = true
      setStatus(s)
    })
    void Promise.resolve()
      .then(() => window.nisso.homebaseVpsUpdate())
      .then((s) => void (live && !isPushed && setStatus(s)), () => undefined)
    return () => {
      live = false
      off?.()
    }
  }, [])
  const update = () => {
    setBusy(true)
    setError(null)
    Promise.resolve()
      .then(() => window.nisso.homebaseUpdateVps())
      .then(() => window.nisso.homebaseVpsUpdate())
      .then(setStatus)
      .catch((e) => setError(errorText(e)))
      .finally(() => setBusy(false))
  }
  if (!status) return null
  const now = busy ? 'updating' : status
  return (
    <>
      <Row label={t('homebase.vpsVersion.label')} desc={t(TEXT_KEY[now])}>
        {now !== 'updating' && (
          <Btn onClick={update}>{t(now === 'current' ? 'homebase.vpsVersion.again' : 'homebase.vpsVersion.go')}</Btn>
        )}
      </Row>
      {error && (
        <Note tone="bad" role="alert">
          {error}
        </Note>
      )}
    </>
  )
}
