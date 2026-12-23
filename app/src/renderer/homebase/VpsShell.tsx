import { Bot, SlidersHorizontal } from 'lucide-react'
import { useEffect, useState } from 'react'
import { isMacOnlyProvider } from '../../shared/onboarding'
import { useT } from '../i18n/I18nProvider'
import { MachineSwitcher } from '../machines/MachineSwitcher'
import { useHomeView, VPS_SIDEBAR_WIDTH } from '../machines/store'
import { isOnMac } from '../mobile/platform'
import { Btn, Group, Note, Row, Seg } from '../settings/ui'
import { errorText } from '../ui/errorText'
import { SharedHomeGroups } from './GatewayPlaces'
import { MemoryHomeGroup } from './MemoryHome'
import { OwnVpsApart, OwnVpsSetup } from './OwnVps'
import { VpsAccess } from './VpsAccess'
import { VpsClaudeGroup } from './VpsClaude'
import '../settings/settings.css'
import '../shell/sidebar.css'
import './vps-shell.css'

/** The VPS is on screen (shared mode): its own sidebar and page lie over this Mac's, which stays as it was below. */
export function useOnVps(): boolean {
  const home = useHomeView()
  return isOnMac() && home.shared && home.vpsShown
}

/** Bots whose model runs on this Mac: they cannot answer on the VPS. */
function useLocalBots(): string[] {
  const [names, setNames] = useState<string[]>([])
  useEffect(() => {
    let live = true
    const read = () =>
      void Promise.resolve()
        .then(() => window.nisso.adminProfiles())
        .then((all) => live && setNames((all ?? []).filter((b) => isMacOnlyProvider(b.provider)).map((b) => b.displayName || b.name)))
        .catch(() => undefined)
    read()
    const timer = setInterval(read, 20_000)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [])
  return names
}

/** The Mac's key to the VPS is missing: one press pairs them and copies the bots. */
function ConnectGroup({ onDone }: { onDone: () => void }) {
  const { t } = useT()
  const [keep, setKeep] = useState<'mac' | 'vps'>('mac')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const connect = () => {
    setBusy(true)
    setError(null)
    Promise.resolve()
      .then(() => window.nisso.homebaseRebuildVps(true, keep))
      .then(onDone)
      .catch((e) => setError(errorText(e)))
      .finally(() => setBusy(false))
  }
  return (
    <Group title={t('homebase.connect.title')} desc={t('homebase.connect.desc')}>
      <Row label={t('homebase.shared.keepTitle')} desc={t('homebase.connect.keepDesc')}>
        <Seg label={t('homebase.shared.keepTitle')} value={keep} onChange={setKeep} options={[{ value: 'mac', label: t('homebase.shared.keepMac') }, { value: 'vps', label: t('homebase.shared.keepVps') }]} />
      </Row>
      <Row label={t('homebase.connect.go')} desc={t('homebase.connect.password')}>
        <Btn disabled={busy} onClick={connect}>
          {t('homebase.connect.button')}
        </Btn>
      </Row>
      {busy && <Note role="status">{t('homebase.connect.busy')}</Note>}
      {error && (
        <Note tone="bad" role="alert">
          {error}
        </Note>
      )}
    </Group>
  )
}

export function VpsShell() {
  return useOnVps() ? <Shell /> : null
}

function Shell() {
  const { t } = useT()
  const home = useHomeView()
  const macBots = useLocalBots()
  // This Mac's bots are not on it.
  const localBots = home.separate ? [] : macBots
  const unpaired = home.vpsPaired === false
  const setup = unpaired || home.vpsPage === 'setup'
  return (
    <div className="vps-shell">
      <nav className="sess-sidebar sb is-vps" style={{ width: VPS_SIDEBAR_WIDTH }} aria-label={t('homebase.vpsNav.label')}>
        <div className="sb-head">
          <MachineSwitcher forVps />
        </div>
        <div className="sb-scroll">
          <button type="button" className="sb-row sb-tool" aria-current={setup ? undefined : 'page'} disabled={unpaired} onClick={() => home.setVpsPage('bots')}>
            <span className="sb-tool-ico">
              <Bot size={17} strokeWidth={1.8} aria-hidden="true" />
            </span>
            {t('homebase.vpsNav.bots')}
          </button>
          <button type="button" className="sb-row sb-tool" aria-current={setup ? 'page' : undefined} onClick={() => home.setVpsPage('setup')}>
            <span className="sb-tool-ico">
              <SlidersHorizontal size={17} strokeWidth={1.8} aria-hidden="true" />
            </span>
            {t('homebase.vpsNav.setup')}
          </button>
          {home.vpsUp === false && (
            <p className="vps-side-note is-down" role="status">
              {t('machines.strip.downTitle')} {t('machines.strip.retry')}
            </p>
          )}
          {localBots.length > 0 && <p className="vps-side-note">{t('machines.strip.localModels', { names: localBots.join(', ') })}</p>}
        </div>
      </nav>
      <main className="vps-main">
        {!setup && home.vpsUp !== false && (
          <p className="vps-opening" role="status">
            {t('homebase.vpsNav.opening')}
          </p>
        )}
        {setup && (
          <div className="st">
            <div className="st-main">
              <div className="st-col">
                <header className="st-head">
                  <h1 className="st-title">{t('homebase.vpsNav.setup')}</h1>
                  <span className="st-intro">{t('homebase.vpsNav.intro')}</span>
                </header>
                {unpaired && <ConnectGroup onDone={home.refresh} />}
                {home.separate ? <OwnVpsSetup /> : <VpsClaudeGroup />}
                {unpaired ? (
                  <Group title={t('manage.mobile.pairTitle')}>
                    <Note>{t('homebase.connect.phoneAfter')}</Note>
                  </Group>
                ) : (
                  <VpsAccess onChanged={home.refresh} />
                )}
                {home.separate ? (
                  <OwnVpsApart />
                ) : (
                  <>
                    <MemoryHomeGroup />
                    {!unpaired && <SharedHomeGroups />}
                  </>
                )}
              </div>
            </div>
          </div>
        )}
      </main>
    </div>
  )
}
