import { useState, type ReactNode } from 'react'
import { useT } from '../i18n/I18nProvider'
import { Btn } from '../settings/ui'
import { errorText } from '../ui/errorText'
import { StrangerLinkContext } from '../ui/Markdown'
import { GuestDialog } from './parts'

/** The links of a lent bot's text inside open only after they have shown where they lead. */
export function StrangerLinks({ children }: { children: ReactNode }) {
  const { t } = useT()
  const [url, setUrl] = useState<URL | null>(null)
  const [error, setError] = useState<string | null>(null)
  const close = () => {
    setUrl(null)
    setError(null)
  }
  return (
    <StrangerLinkContext.Provider value={setUrl}>
      {children}
      {url && (
        <GuestDialog title={t('guest.link.title')} onClose={close}>
          <div className="st-dialog-body">{t('guest.link.leads')}</div>
          {/* The address as it is, not as the bot calls it; the machine it belongs to stands apart. */}
          <b className="gs-link-host">{url.host}</b>
          <p className="gs-link-url" tabIndex={0}>
            {url.href}
          </p>
          <div className="st-dialog-body">{t('guest.link.care')}</div>
          {error && (
            <p className="gs-bad" role="alert">
              {error}
            </p>
          )}
          <div className="st-dialog-actions">
            <Btn onClick={close}>{t('common.cancel')}</Btn>
            <Btn onClick={() => void window.nisso.openExternal(url.href).then(close, (e: unknown) => setError(errorText(e)))}>{t('guest.link.open')}</Btn>
          </div>
        </GuestDialog>
      )}
    </StrangerLinkContext.Provider>
  )
}
