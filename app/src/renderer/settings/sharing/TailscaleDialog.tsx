import type { RefObject } from 'react'
import { APP_PORTS } from '../../../shared/coexist'
import { useT } from '../../i18n/I18nProvider'
import { Btn } from '../ui'
import { CopyBtn, PrimaryBtn, ShDialog } from './parts'

/** The port the guests come in on: of the address when there is one, else the one it will be. */
function portOf(address: string | null): string {
  try {
    if (address) return new URL(address).port || '443'
  } catch {
    /* not a URL */
  }
  return String(APP_PORTS.sharingHttps)
}

/** In the tailnet's policy, instead of the line that lets everybody reach everything. */
const policy = (port: string): string =>
  ['{ "src": ["autogroup:member", "autogroup:tagged"],', '  "dst": ["*"], "ip": ["*"] },', '{ "src": ["autogroup:shared"],', `  "dst": ["*"], "ip": ["tcp:${port}"] },`].join('\n')

const open = (url: string) => void window.nisso.openExternal(url).catch(() => {})

/** What sharing opens on this Mac, and how to narrow it. With `onYes` it is the question before turning it on. */
export function TailscaleDialog({ address, isPublic = false, hasTailnet = true, onClose, onYes, returnTo }: { address: string | null; /** Guests come in from the internet. */ isPublic?: boolean; /** Some come in over Tailscale. */ hasTailnet?: boolean; onClose: () => void; onYes?: () => void; returnTo?: RefObject<HTMLElement | null> }) {
  const { t } = useT()
  const port = portOf(address)
  return (
    <ShDialog title={onYes ? t('sharing.open.ask') : t('sharing.open.title')} onClose={onClose} returnTo={returnTo} wide>
      {isPublic ? (
        <>
          <p className="st-dialog-body">{t('sharing.open.public')}</p>
          <p className="st-dialog-body">{t('sharing.open.publicWho')}</p>
          <p className="st-dialog-body">{t('sharing.open.publicName')}</p>
        </>
      ) : (
        <p className="st-dialog-body">{t('sharing.open.what')}</p>
      )}
      {/* Narrowing Tailscale is of no use where nobody comes in by it. */}
      {(!isPublic || (!onYes && hasTailnet)) && (
        <>
          <h3 className="sh-h3">{t('sharing.open.careTitle')}</h3>
          <p className="st-dialog-body">{t('sharing.open.care')}</p>
          <h3 className="sh-h3">{t('sharing.open.narrowTitle')}</h3>
          <ol className="sh-steps">
            <li>
              {t('sharing.open.step1')}{' '}
              <button type="button" className="st-link" onClick={() => open('https://login.tailscale.com/admin/acls/file')}>
                {t('sharing.open.step1Link')}
              </button>
            </li>
            <li>
              {t('sharing.open.step2')}
              <pre className="sh-code" tabIndex={0} aria-label={t('sharing.open.ruleLabel')}>
                {policy(port)}
              </pre>
              <CopyBtn text={policy(port)} label={t('sharing.open.copyRule')} />
            </li>
            <li>{t('sharing.open.step3')}</li>
          </ol>
          <p className="st-dialog-body">{t('sharing.open.own')}</p>
        </>
      )}
      <div className="st-dialog-actions">
        {onYes ? (
          <>
            <Btn onClick={onClose}>{t('common.cancel')}</Btn>
            <PrimaryBtn onClick={onYes}>{t('sharing.open.yes')}</PrimaryBtn>
          </>
        ) : (
          <Btn onClick={onClose}>{t('common.close')}</Btn>
        )}
      </div>
    </ShDialog>
  )
}
