// Settings › MCP: whether the selected bot may use the app's doc_write / doc_append tools (default on).
import { useEffect, useState } from 'react'
import { errorText } from '../ui/errorText'
import { useT } from '../i18n/I18nProvider'
import { Group, Note, Row, Switch } from '../settings/ui'
import { IDENTITY } from '../../shared/identity'

export function DocToolsSetting({ profile }: { profile: string }) {
  const { t } = useT()
  const [on, setOn] = useState<boolean | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let live = true
    setOn(null)
    setError(null)
    Promise.resolve()
      .then(() => window.nisso.docToolsEnabled(profile))
      .then((v) => live && setOn(v))
      .catch(() => live && setOn(null))
    return () => {
      live = false
    }
  }, [profile])

  const toggle = () => {
    if (on === null || busy) return
    const next = !on
    setBusy(true)
    setError(null)
    setOn(next)
    window.nisso
      .docSetToolsEnabled(profile, next)
      .then(setOn)
      .catch((e) => {
        setOn(!next)
        setError(errorText(e))
      })
      .finally(() => setBusy(false))
  }

  return (
    <Group title={IDENTITY.productName}>
      {error && (
        <Note tone="bad" role="alert">
          {error}
        </Note>
      )}
      <Row label={t('docs.tools.label')} desc={t('docs.tools.desc')}>
        {on !== null && <Switch label={t('docs.tools.switchLabel')} checked={on} disabled={busy} onChange={toggle} />}
      </Row>
    </Group>
  )
}
