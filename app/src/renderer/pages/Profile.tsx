import { useEffect, useRef, useState } from 'react'
import type { AppPrefs, AppPrefsPatch } from '../../shared/admin'
import { LANGUAGE_META, SUPPORTED_LANGS, type LanguageSetting } from '../../shared/i18n/lang'
import { useBotList } from '../hooks/useBotNames'
import { useT } from '../i18n/I18nProvider'
import { Btn, Group, Note, Row, Select, Switch } from '../settings/ui'
import { useNav } from '../shell/Nav'
import '../settings/settings.css'
import './profile.css'

const LANGUAGE_OPTIONS: LanguageSetting[] = ['auto', ...SUPPORTED_LANGS]

/** Profile (from the name at the foot of the sidebar): who the owner is to the app and the bots, and their daily rhythm. */
export function Profile() {
  const { t } = useT()
  const nav = useNav()
  const { bots } = useBotList()
  const [prefs, setPrefs] = useState<AppPrefs | null>(null)
  const [account, setAccount] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [nameDraft, setNameDraft] = useState<string | null>(null)
  const [timeDraft, setTimeDraft] = useState<string | null>(null)
  const lastBriefTime = useRef('08:00')
  if (prefs?.briefTime) lastBriefTime.current = prefs.briefTime

  useEffect(() => {
    let live = true
    Promise.resolve()
      .then(() => window.nisso.getAppPrefs())
      .then((p) => live && setPrefs(p))
      .catch(() => live && setError(t('pages.profile.loadFailed')))
    Promise.resolve()
      .then(() => window.nisso.userName?.())
      .then((n) => live && typeof n === 'string' && setAccount(n))
      .catch(() => {})
    return () => {
      live = false
    }
  }, [t])

  const setPref = (patch: AppPrefsPatch) => {
    if (busy) return
    setError(null)
    setBusy(true)
    setPrefs((p) => (p ? { ...p, ...patch } : p))
    window.nisso
      .setAppPrefs(patch)
      .then((p) => setPrefs(p))
      .catch(() => {
        setError(t('pages.profile.saveFailed'))
        window.nisso.getAppPrefs().then(setPrefs).catch(() => {})
      })
      .finally(() => setBusy(false))
  }

  const saveName = () => {
    const next = nameDraft?.trim() ?? ''
    if (prefs && next && next !== prefs.ownerName) setPref({ ownerName: next })
    setNameDraft(null)
  }

  const shown = prefs?.ownerName || account
  const teamSize = bots?.length ?? null

  return (
    <div className="pf">
      <header className="pf-head">
        <span className="pf-ava" aria-hidden="true">
          {shown ? [...shown][0].toUpperCase() : ''}
        </span>
        <div className="pf-who">
          <h1 className="pf-name">{shown || t('pages.profile.title')}</h1>
          <p className="pf-meta">
            {[account && account !== shown ? t('pages.profile.account', { name: account }) : '', teamSize !== null ? t('pages.profile.team', { count: teamSize }) : '']
              .filter(Boolean)
              .join(' · ')}
          </p>
        </div>
      </header>

      <Group title={t('pages.profile.aboutTitle')}>
        <Row label={t('settings.general.ownerName')} desc={t('settings.general.ownerNameDesc')}>
          <input
            type="text"
            className="st-text"
            aria-label={t('settings.general.ownerName')}
            maxLength={60}
            value={nameDraft ?? prefs?.ownerName ?? ''}
            disabled={!prefs}
            onChange={(e) => setNameDraft(e.target.value)}
            onBlur={saveName}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.currentTarget.blur()
            }}
          />
        </Row>
        <Row label={t('settings.general.language')} desc={t('settings.general.languageDesc')}>
          <Select aria-label={t('settings.general.language')} value={prefs?.language ?? 'auto'} disabled={!prefs || busy} onChange={(e) => setPref({ language: e.target.value as LanguageSetting })}>
            {LANGUAGE_OPTIONS.map((v) => (
              <option key={v} value={v}>
                {v === 'auto' ? t('common.language.auto') : LANGUAGE_META[v].name}
              </option>
            ))}
          </Select>
        </Row>
      </Group>

      <Group title={t('pages.profile.rhythmTitle')}>
        <Row label={t('settings.general.brief')} desc={t('settings.general.briefDesc')}>
          <input
            type="time"
            className="st-time"
            aria-label={t('settings.general.briefTime')}
            value={timeDraft ?? prefs?.briefTime ?? ''}
            disabled={!prefs || !prefs.briefTime}
            onChange={(e) => setTimeDraft(e.target.value)}
            onBlur={() => {
              if (timeDraft && timeDraft !== prefs?.briefTime) setPref({ briefTime: timeDraft })
              setTimeDraft(null)
            }}
          />
          <Switch label={t('settings.general.brief')} checked={!!prefs?.briefTime} disabled={!prefs || busy} onChange={() => prefs && setPref({ briefTime: prefs.briefTime ? '' : lastBriefTime.current })} />
        </Row>
        <Row label={t('settings.general.notifications')}>
          <Switch label={t('settings.general.notifications')} checked={prefs?.notificationsEnabled ?? false} disabled={!prefs || busy} onChange={() => prefs && setPref({ notificationsEnabled: !prefs.notificationsEnabled })} />
        </Row>
      </Group>

      {error && (
        <Note tone="bad" role="alert">
          {error}
        </Note>
      )}

      <div className="pf-more">
        <Btn onClick={() => nav.navigate('settings')}>{t('pages.profile.allSettings')}</Btn>
      </div>
    </div>
  )
}
