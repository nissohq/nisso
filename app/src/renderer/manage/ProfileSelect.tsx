import { useEffect, useState } from 'react'
import type { TFunction } from 'i18next'
import type { AdminProfile } from '../../shared/admin'
import { translateLive } from '../../shared/i18n/errors'
import { useT } from '../i18n/I18nProvider'
import { ConfirmRow } from './ConfirmRow'
import { useManagedProfile } from './ManagedProfile'
import { useUnsavedEdits } from './UnsavedEdits'
import { Select } from '../settings/ui'
import { botLabel, MAIN_BOT } from '../../shared/main-bot'

/** `t` defaults to the live instance, for callers outside a component. */
export const profileLabel = (p: AdminProfile, t: TFunction = translateLive as unknown as TFunction): string =>
  p.isDefault || p.name === 'default' ? t('manage.profile.main', { name: botLabel(MAIN_BOT, p.displayName) }) : p.displayName || p.name

/** Native select over the server's profiles; changing it sets the page-wide profile, every tab reloads.
 * With an editor holding unsaved text it asks first (inline ConfirmRow); the select keeps the old value meanwhile. */
export function ProfileSelect({ compact = false, label, variant }: { compact?: boolean; label?: string; /** Settings page looks: 'scope' = the text-like picker in the page header, 'field' = a card-row select. */ variant?: 'scope' | 'field' }) {
  const { t } = useT()
  const { profile, setProfile } = useManagedProfile()
  const fieldLabel = label ?? t('manage.profile.label')
  const [profiles, setProfiles] = useState<AdminProfile[]>([])
  const { dirty } = useUnsavedEdits()
  const [ask, setAsk] = useState<string | null>(null)

  useEffect(() => {
    let live = true
    Promise.resolve()
      .then(() => window.nisso.adminProfiles())
      .then((r) => live && setProfiles(r ?? []))
      .catch(() => live && setProfiles([]))
    return () => {
      live = false
    }
  }, [])

  const known = profiles.some((p) => p.name === profile)
  const pick = (next: string) => {
    if (next === profile) setAsk(null)
    else if (dirty) setAsk(next)
    else setProfile(next)
  }
  const options = (
    <>
      {!known && <option value={profile}>{profile === 'default' ? t('manage.profile.main', { name: botLabel(MAIN_BOT) }) : profile}</option>}
      {profiles.map((p) => (
        <option key={p.name} value={p.name}>
          {profileLabel(p, t)}
        </option>
      ))}
    </>
  )
  const confirm =
    ask !== null ? (
      <ConfirmRow
        text={t('manage.profile.unsavedSwitch')}
        onYes={() => {
          setAsk(null)
          setProfile(ask)
        }}
        onNo={() => setAsk(null)}
      />
    ) : null
  if (variant === 'scope')
    return (
      <div className="profile-select">
        <span>{t('manage.profile.scope')}</span>
        <select className="st-scope-sel" aria-label={fieldLabel} value={profile} onChange={(e) => pick(e.target.value)}>
          {options}
        </select>
        <span className="st-scope-caret" aria-hidden="true">
          ▾
        </span>
        {confirm}
      </div>
    )
  if (variant === 'field')
    return (
      <div className="profile-select">
        <Select aria-label={fieldLabel} value={profile} onChange={(e) => pick(e.target.value)}>
          {options}
        </Select>
        {confirm}
      </div>
    )
  return (
    <div className={compact ? 'profile-select profile-select-compact' : 'profile-select'}>
      <select className={compact ? 'sel sel-compact' : 'sel'} aria-label={fieldLabel} value={profile} onChange={(e) => pick(e.target.value)}>
        {options}
      </select>
      {confirm}
    </div>
  )
}
