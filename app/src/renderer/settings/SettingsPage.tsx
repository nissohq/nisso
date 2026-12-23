import { CircleDollarSign, Contrast, Cpu, House, Server, Plug, RefreshCw, ShieldCheck, Smartphone, Sparkles, Brain, KeyRound, Bot, Settings as Cog, Share2, type LucideIcon } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { ManagedProfileContext } from '../manage/ManagedProfile'
import { useT } from '../i18n/I18nProvider'
import { McpTab } from '../manage/McpTab'
import { MemorySourceTab } from '../manage/MemorySourceTab'
import { MobileSection } from '../manage/MobileSection'
import { ModelSection } from '../manage/ModelSection'
import { ProfileSelect } from '../manage/ProfileSelect'
import { SkillsTab } from '../manage/SkillsTab'
import { UnsavedEditsContext, useUnsavedEditsState } from '../manage/UnsavedEdits'
import { VaultTab } from '../manage/VaultTab'
import { useBots } from '../hooks/useBotNames'
import { useInbox } from '../hooks/useInbox'
import { useSharingAvailable } from '../hooks/useSharingAvailable'
import { IDENTITY } from '../../shared/identity'
import { normalizeSignal } from '../../shared/signals'
import { BotsSection, PermsSection } from './BotsSections'
import { EngineSection } from './EngineSection'
import { GeneralSection } from './GeneralSection'
import { HomebaseSection } from './HomebaseSection'
import { LookSection } from './LookSection'
import { isVpsView } from '../mobile/platform'
import { DEFAULT_SECTION, GROUPS, MAC_SECTIONS, sectionDef, type SectionId } from './sections'
import { useSettingsSection } from './sectionStore'
import { SharingSection } from './sharing/SharingSection'
import { UpdatesSection } from './UpdatesSection'
import { UsageSection } from './UsageSection'
import { Btn, Group, Row } from './ui'
import './settings.css'

export const SECTION_ICONS: Record<SectionId, LucideIcon> = {
  general: Cog,
  model: Cpu,
  phone: Smartphone,
  look: Contrast,
  engine: Server,
  homebase: House,
  sharing: Share2,
  updates: RefreshCw,
  skills: Sparkles,
  mcp: Plug,
  memory: Brain,
  vault: KeyRound,
  bots: Bot,
  perms: ShieldCheck,
  usage: CircleDollarSign
}

/** One settings section as card rows. */
export function SectionContent({ id }: { id: SectionId }) {
  switch (id) {
    case 'general':
      return <GeneralSection />
    case 'model':
      return <ModelSection cards />
    case 'phone':
      return <MobileSection cards />
    case 'look':
      return <LookSection />
    case 'engine':
      return <EngineSection />
    case 'homebase':
      return isVpsView() ? <VpsHere /> : <HomebaseSection />
    case 'sharing':
      return <SharingSection />
    case 'updates':
      return <UpdatesSection />
    case 'skills':
      return <SkillsTab cards />
    case 'mcp':
      return <McpTab cards />
    case 'memory':
      return <MemorySourceTab cards />
    case 'vault':
      return <VaultTab cards />
    case 'bots':
      return <BotsSection />
    case 'perms':
      return <PermsSection />
    case 'usage':
      return <UsageSection />
  }
}

/** The connection, the phones and the memory of the VPS are set up from this Mac, on a page of the app's own. */
function VpsHere() {
  const { t } = useT()
  return (
    <Group title={t('homebase.vpsNav.setup')}>
      <Row label={t('homebase.vpsNav.setup')} desc={t('homebase.vpsNav.here')}>
        <Btn onClick={() => window.nissoHost?.go('setup')}>{t('homebase.vpsNav.open')}</Btn>
      </Row>
    </Group>
  )
}

const SCOPE_KEYS = { mac: 'settings.sections.scope.mac', 'all-profiles': 'settings.sections.scope.allProfiles', 'all-bots': 'settings.sections.scope.allBots' } as const

/** Settings: a 220 px section menu (three groups, searchable) and one section at a time in a 640 px column. */
export function SettingsPage() {
  const { t } = useT()
  const [picked, setSection] = useSettingsSection()
  const sharing = useSharingAvailable()
  const section = (picked === 'sharing' && !sharing) || (isVpsView() && MAC_SECTIONS.has(picked)) ? DEFAULT_SECTION : picked
  const [profile, setProfile] = useState('default')
  const ctx = useMemo(() => ({ profile, setProfile }), [profile])
  const unsaved = useUnsavedEditsState()
  const [query, setQuery] = useState('')
  const search = useRef<HTMLInputElement>(null)
  const main = useRef<HTMLDivElement>(null)
  const botCount = useBots().length
  // Menu dots: the phone is reachable / a bot asked for a vault key that is missing.
  const inbox = useInbox()
  const [phoneOn, setPhoneOn] = useState(false)
  useEffect(() => {
    let live = true
    Promise.resolve()
      .then(() => window.nisso.mobileStatus())
      .then((st) => live && setPhoneOn(!!st?.enabled))
      .catch(() => {})
    return () => {
      live = false
    }
    // Look again whenever the section changes: the phone switch lives on its own page.
  }, [section])
  const vaultAsks = inbox.some((i) => normalizeSignal(i.signal)?.type === 'vault-key')
  const dotOf = (id: SectionId): 'ok' | 'warn' | undefined => (id === 'phone' && phoneOn ? 'ok' : id === 'vault' && vaultAsks ? 'warn' : undefined)

  // "/" jumps to the menu search, unless a field has the keyboard already.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey) return
      const t = e.target as HTMLElement | null
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return
      e.preventDefault()
      search.current?.focus()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  useEffect(() => {
    main.current?.scrollTo?.({ top: 0 })
  }, [section])

  const q = query.trim().toLowerCase()
  const groups = GROUPS.map((g) => ({ ...g, items: g.items.filter((i) => (i.id !== 'sharing' || sharing) && !(isVpsView() && MAC_SECTIONS.has(i.id)) && (!q || t(i.labelKey).toLowerCase().includes(q))) })).filter((g) => g.items.length > 0)
  const def = sectionDef(section)

  return (
    <ManagedProfileContext.Provider value={ctx}>
      <UnsavedEditsContext.Provider value={unsaved}>
        <div className="st">
          <nav className="st-menu" aria-label={t('settings.page.navLabel')}>
            <div className="st-search-wrap">
              <label className="st-search">
                <input
                  ref={search}
                  type="search"
                  value={query}
                  placeholder={t('settings.page.search')}
                  aria-label={t('settings.page.search')}
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') (setQuery(''), e.currentTarget.blur())
                    if (e.key === 'Enter' && groups[0]) setSection(groups[0].items[0].id)
                  }}
                />
                <kbd aria-hidden="true">/</kbd>
              </label>
            </div>
            <div className="st-nav">
              {groups.length === 0 && <p className="st-nav-empty">{t('settings.page.noResults')}</p>}
              {groups.map((g) => (
                <section key={g.id} aria-label={t(g.labelKey)}>
                  <div className="st-ghead">
                    <span className={g.accent ? 'st-badge st-badge-accent' : 'st-badge'}>{t(g.badgeKey)}</span>
                    <span className="st-ghead-text">
                      <b>{t(g.labelKey)}</b>
                      <span>{g.id === 'bots' ? t('settings.page.botCount', { count: botCount }) : g.id === 'app' && isVpsView() ? t('settings.sections.groups.app.subVps') : g.subKey ? t(g.subKey) : ''}</span>
                    </span>
                  </div>
                  {g.items.map((i) => {
                    const Icon = SECTION_ICONS[i.id]
                    return (
                      <button key={i.id} type="button" className="st-item" aria-current={i.id === section ? 'page' : undefined} onClick={() => setSection(i.id)}>
                        <span className="st-item-ico">
                          <Icon size={16} strokeWidth={1.7} aria-hidden="true" />
                        </span>
                        {t(i.labelKey)}
                        {dotOf(i.id) && <span className={dotOf(i.id) === 'warn' ? 'st-item-dot st-item-dot-warn' : 'st-item-dot'} aria-hidden="true" />}
                      </button>
                    )
                  })}
                </section>
              ))}
            </div>
          </nav>
          <div className="st-main" ref={main} role="region" aria-label={t(def.labelKey)}>
            <div className="st-col">
              <header className="st-head">
                <h2 className="st-title">{t(def.labelKey)}</h2>
                <span className="st-scope">
                  <span className="st-scope-badge" aria-hidden="true">
                    {IDENTITY.productName[0]}
                  </span>
                  {def.scope === 'profile' ? <ProfileSelect variant="scope" /> : t(def.scope === 'mac' && isVpsView() ? 'settings.sections.scope.vps' : SCOPE_KEYS[def.scope])}
                </span>
                <span className="st-intro">{t(def.id === 'general' && isVpsView() ? 'settings.sections.general.introVps' : def.introKey)}</span>
              </header>
              <SectionContent id={section} />
            </div>
          </div>
        </div>
      </UnsavedEditsContext.Provider>
    </ManagedProfileContext.Provider>
  )
}
