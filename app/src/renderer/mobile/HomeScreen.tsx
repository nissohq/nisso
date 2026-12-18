import { ChevronsUpDown, Search } from 'lucide-react'
import { IDENTITY } from '../../shared/identity'
import { useEngine } from '../hooks/useEngine'
import { useInboxState } from '../hooks/useInbox'
import { useT } from '../i18n/I18nProvider'
import { Home } from '../pages/Home'
import { hostPort } from './host'
import { pushRoute } from './routes'

/** The machine this phone is paired with, as its address names it: "mac" for mac.tail1.ts.net. */
export function machineName(host: string): string {
  if (host.endsWith('.ts.net')) return host.split('.')[0]
  return !host || host === 'localhost' || /^[\d.:[\]]+$/.test(host) ? IDENTITY.productName : host
}

/** The desktop's Home under a phone header: which machine this is, and the search. */
export function HomeScreen({ link }: { link: 'up' | 'down' }) {
  const { t } = useT()
  const { conn } = useEngine()
  const { items } = useInboxState()
  const up = link === 'up' && conn?.server !== 'down'
  const host = hostPort()
  const name = machineName(window.location.hostname)
  const isUp = t(up ? 'mobile.home.online' : 'mobile.home.offline')
  const machine = (
    <>
      <span className={up ? 'm-machine-dot' : 'm-machine-dot is-off'} role="img" aria-label={isUp} />
      <span className="m-machine-name">{name}</span>
    </>
  )
  return (
    <>
      <header className="m-home-bar">
        {host ? (
          <button type="button" className="m-machine" aria-label={`${name}, ${isUp}`} onClick={() => host.post({ type: 'machines' })}>
            {machine}
            <ChevronsUpDown size={14} strokeWidth={1.8} aria-hidden="true" />
          </button>
        ) : (
          <span className="m-machine">{machine}</span>
        )}
        <button type="button" className="m-icon-btn" aria-label={t('mobile.home.search')} onClick={() => pushRoute({ tab: 'chat' })}>
          <Search size={21} strokeWidth={1.8} aria-hidden="true" />
        </button>
      </header>
      <Home items={items} server={conn?.server} onSelect={(key) => key && pushRoute({ tab: 'inbox', item: key })} />
    </>
  )
}
