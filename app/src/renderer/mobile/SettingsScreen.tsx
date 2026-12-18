import { ChevronRight, Smartphone, type LucideIcon } from 'lucide-react'
import { useMemo, useState } from 'react'
import { useT } from '../i18n/I18nProvider'
import { ManagedProfileContext } from '../manage/ManagedProfile'
import { ProfileSelect } from '../manage/ProfileSelect'
import { UnsavedEditsContext, useUnsavedEditsState } from '../manage/UnsavedEdits'
import { sectionDef, type SectionId } from '../settings/sections'
import { SECTION_ICONS, SectionContent } from '../settings/SettingsPage'
import { BackBar } from './BackBar'
import { hostPort } from './host'
import { PushSection } from './PushSection'
import { goBack, pushRoute, type MobileRoute } from './routes'
import { UnpairSection } from './UnpairSection'

/** The sections that work from the phone. The others (engine, updates, sharing, phone pairing) need the Mac. */
const GROUPS: SectionId[][] = [
  ['general', 'model', 'look', 'usage'],
  ['skills', 'mcp', 'memory', 'vault']
]
const THIS_PHONE = 'this-phone'

const route = (id?: string): MobileRoute => ({ tab: 'more', section: 'settings', ...(id && { path: [id] }) })

export function MenuRow({ label, Icon, onClick }: { label: string; Icon: LucideIcon; onClick: () => void }) {
  return (
    <button type="button" className="m-more-row" onClick={onClick}>
      <Icon size={20} strokeWidth={1.75} aria-hidden="true" />
      <span className="m-more-label">{label}</span>
      <ChevronRight size={18} aria-hidden="true" />
    </button>
  )
}

/** Settings on the phone: a list of sections, each a screen of its own with the Mac's cards. */
export function SettingsScreen({ path }: { path?: string[] }) {
  const { t } = useT()
  const [profile, setProfile] = useState('default')
  const ctx = useMemo(() => ({ profile, setProfile }), [profile])
  const unsaved = useUnsavedEditsState()
  const id = path?.[0]
  const back = () => goBack(route())
  const host = hostPort()

  if (id === THIS_PHONE && !host)
    return (
      <>
        <BackBar label={t('shell.routes.settings')} title={t('mobile.unpair.title')} onBack={back} />
        <PushSection />
        <UnpairSection />
      </>
    )

  const section = GROUPS.flat().find((s) => s === id)
  if (section) {
    const def = sectionDef(section)
    return (
      <ManagedProfileContext.Provider value={ctx}>
        <UnsavedEditsContext.Provider value={unsaved}>
          <BackBar label={t('shell.routes.settings')} title={t(def.labelKey)} onBack={back} />
          <div className="st m-st">
            <header className="m-st-head">
              {t(def.introKey)}
              {def.scope === 'profile' && section !== 'general' && <ProfileSelect variant="field" label={t('settings.general.activeProfile')} />}
            </header>
            <SectionContent id={section} />
          </div>
        </UnsavedEditsContext.Provider>
      </ManagedProfileContext.Provider>
    )
  }

  return (
    <>
      <BackBar label={t('mobile.back')} title={t('shell.routes.settings')} onBack={() => goBack({ tab: 'more' })} />
      <div className="m-more">
        <MenuRow label={t('mobile.unpair.title')} Icon={Smartphone} onClick={() => (host ? host.post({ type: 'settings' }) : pushRoute(route(THIS_PHONE)))} />
      </div>
      {GROUPS.map((ids) => (
        <div className="m-more" key={ids[0]}>
          {ids.map((s) => (
            <MenuRow key={s} label={t(sectionDef(s).labelKey)} Icon={SECTION_ICONS[s]} onClick={() => pushRoute(route(s))} />
          ))}
        </div>
      ))}
    </>
  )
}
