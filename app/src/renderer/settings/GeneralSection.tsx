import { useEffect, useRef, useState } from 'react'
import { adminErrorText, type AppPrefs, type AppPrefsPatch } from '../../shared/admin'
import { LANGUAGE_META, SUPPORTED_LANGS, type LanguageSetting } from '../../shared/i18n/lang'
import { formatDate } from '../../shared/i18n/format'
import { MAIN_BOT } from '../../shared/main-bot'
import { remoteBot } from '../../shared/sharing-guest'
import { hostOf, useGuestConnections } from '../guest/useGuest'
import { useBotNames, useBots } from '../hooks/useBotNames'
import { lendingHosts, setNewChatBot, useNewChatBot, usePrimaryBot } from '../hooks/usePrimaryBot'
import { ConfirmRow } from '../manage/ConfirmRow'
import { useManagedProfile } from '../manage/ManagedProfile'
import { ProfileSelect } from '../manage/ProfileSelect'
import { useT } from '../i18n/I18nProvider'
import { ImportProgress } from '../importer/ImportProgress'
import { isActive, openImport, useImport } from '../importer/importStore'
import { projectsSwitched, useProjects } from '../projects/useProjects'
import { errorText } from '../ui/errorText'
import { isMobile, isOnMac, isVpsView } from '../mobile/platform'
import { DictationGroup } from './DictationGroup'
import { Btn, Group, Note, Row, Select, Switch } from './ui'

const LANGUAGE_OPTIONS: LanguageSetting[] = ['auto', ...SUPPORTED_LANGS]

const folderName = (p: string): string => p.split('/').filter(Boolean).pop() ?? p

/** A folder list: one path per line with × to remove, and an add button (both hidden when read-only). */
function FolderList({
  label,
  addLabel,
  paths,
  readOnly,
  mayAdd = true,
  disabled,
  onAdd,
  onRemove
}: {
  label: string
  addLabel: string
  paths: string[] | null
  readOnly: boolean
  /** The folder is picked in macOS's own dialog. */
  mayAdd?: boolean
  disabled: boolean
  onAdd: () => void
  onRemove: (path: string) => void
}) {
  const { t } = useT()
  return (
    <div className="st-folders">
      <ul className="st-folder-list" aria-label={label}>
        {paths?.length === 0 && <li className="st-folder st-folder-empty">{t('settings.general.noFolders')}</li>}
        {paths?.map((p) => (
          <li key={p} className="st-folder">
            <span className="st-folder-path" title={p}>
              {p}
            </span>
            {!readOnly && (
              <button type="button" className="st-folder-x" aria-label={t('settings.general.remove', { path: p })} disabled={disabled} onClick={() => onRemove(p)}>
                ×
              </button>
            )}
          </li>
        ))}
      </ul>
      {!readOnly && mayAdd && (
        <Btn label={addLabel} disabled={disabled || paths === null} onClick={onAdd}>
          {t('settings.general.add')}
        </Btn>
      )}
    </div>
  )
}

/** 29: "Update launchers", only while some published-app launcher still uses the old bundle id or scheme (after a
 * rename). Today (legacy identity) the count is 0 and nothing renders. */
function LegacyLaunchers() {
  const { t } = useT()
  const [count, setCount] = useState(0)
  const [busy, setBusy] = useState(false)
  const [done, setDone] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    Promise.resolve()
      .then(() => window.nisso.appsLegacyLaunchers())
      .then((n) => live && setCount(typeof n === 'number' ? n : 0))
      .catch(() => {})
    return () => {
      live = false
    }
  }, [])
  const rewrite = () => {
    setBusy(true)
    setError(null)
    Promise.resolve()
      .then(() => window.nisso.appsRelaunchers())
      .then((r) => {
        setDone(r.rewritten)
        return window.nisso.appsLegacyLaunchers().then(setCount, () => setCount(0))
      })
      .catch(() => setError(t('settings.general.failed')))
      .finally(() => setBusy(false))
  }
  if (count === 0 && done === null) return null
  return (
    <>
      {count > 0 && (
        <Row label={t('apps.launchers.label')} desc={t('apps.launchers.desc')}>
          <Btn onClick={rewrite} disabled={busy}>
            {t('apps.launchers.button')}
          </Btn>
        </Row>
      )}
      {done !== null && <Note role="status">{t('apps.launchers.done', { count: done })}</Note>}
      {error && (
        <Note tone="bad" role="alert">
          {error}
        </Note>
      )}
    </>
  )
}

/** 29: after the switchover from the old app: where the old data stayed, the permissions macOS asks again, and the
 * old login item to switch off. Only with a marker (never for today's install). */
function MigratedNote({ prefs }: { prefs: AppPrefs | null }) {
  const { t } = useT()
  const m = prefs?.migratedFrom
  if (!prefs || !m) return null
  const date = formatDate(new Date(m.at), prefs.languageResolved, 'long')
  return (
    <>
      <Note role="status">{t('migration.done', { date, path: m.from })}</Note>
      <Row label={t('migration.perms.title')} />
      <ul className="st-folder-list" aria-label={t('migration.perms.title')}>
        {PERM_KEYS.map((k) => (
          <li key={k} className="st-folder">
            {t(k)}
          </li>
        ))}
      </ul>
      <Note>{t('migration.loginItem')}</Note>
    </>
  )
}

const PERM_KEYS = ['migration.perms.screen', 'migration.perms.notifications', 'migration.perms.automation'] as const

/** 28: Run the setup again, behind a confirm. Only re-opens the wizard (status in-progress, store at language);
 * the engine mode and the user's engine change only through the wizard's own confirmed steps. Mac only. */
function RerunWizard() {
  const { t } = useT()
  const [asking, setAsking] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const run = () => {
    setAsking(false)
    setError(null)
    Promise.resolve()
      .then(() => window.nisso.onboardingRestart())
      .catch(() => setError(t('onboarding.rerunFailed')))
  }
  return (
    <Group title={t('onboarding.title')}>
      <Row label={t('onboarding.rerun')} desc={t('onboarding.rerunDesc')}>
        <Btn onClick={() => setAsking(true)} disabled={asking}>
          {t('onboarding.rerun')}
        </Btn>
      </Row>
      {asking && <ConfirmRow text={t('onboarding.rerunConfirm')} onYes={run} onNo={() => setAsking(false)} />}
      {error && (
        <Note tone="bad" role="alert">
          {error}
        </Note>
      )}
    </Group>
  )
}

/** Whether there are projects. The answer that every screen shares tells it, so that a switch on another device shows too. */
function ProjectsGroup() {
  const { t } = useT()
  const { loaded, enabled } = useProjects()
  const [wanted, setWanted] = useState<boolean | null>(null)
  const [error, setError] = useState('')
  // An older app has none.
  if (!loaded) return null
  const toggle = async () => {
    const on = !enabled
    setWanted(on)
    setError('')
    try {
      await window.nisso.projectsSetEnabled(on)
      await projectsSwitched(on)
    } catch (e) {
      setError(errorText(e) || t('projects.setting.failed'))
    }
    setWanted(null)
  }
  return (
    <Group title={t('projects.title')}>
      <Row label={t('projects.setting.use')} desc={t('projects.setting.useDesc')}>
        <Switch label={t('projects.setting.use')} checked={wanted ?? enabled} disabled={wanted !== null} onChange={() => void toggle()} />
      </Row>
      {error && (
        <Note tone="bad" role="alert">
          {error}
        </Note>
      )}
    </Group>
  )
}

/** Bringing things over from another assistant: the choice, the run that goes on, and what the last one brought. Mac only. */
function ImportGroup() {
  const { t } = useT()
  const v = useImport()
  const isOn = v.isStarting || isActive(v.run)
  return (
    <Group title={t('importer.dialog.title')}>
      <Row label={t('importer.settings.bring')} desc={t('importer.settings.bringDesc')}>
        <Btn label={t('importer.settings.bring')} disabled={isOn} onClick={() => openImport('panel')}>
          {t('importer.settings.open')}
        </Btn>
      </Row>
      {isOn && (
        <div className="st-row">
          <ImportProgress isQuiet hasResultLink={false} />
        </div>
      )}
      {v.run?.result && (
        <Row label={t('importer.settings.last')}>
          <Btn label={t('importer.settings.last')} onClick={() => openImport('result')}>
            {t('importer.settings.open')}
          </Btn>
        </Row>
      )}
    </Group>
  )
}

/** Language, Your name, Project folders, Document folders. Read-only on the phone (folders are Mac paths). */
function BasicsGroup({ prefs, busy, setPref }: { prefs: AppPrefs | null; busy: boolean; setPref: (patch: AppPrefsPatch) => void }) {
  const { t } = useT()
  const readOnly = isMobile()
  const [ownerDraft, setOwnerDraft] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const pick = (then: (path: string) => void) => {
    setError(null)
    Promise.resolve()
      .then(() => window.nisso.pickFolder())
      .then((p) => p && then(p))
      .catch(() => setError(t('settings.general.failed')))
  }

  const addDocumentRoot = () =>
    pick((p) => {
      const cur = prefs?.documentRoots ?? []
      if (!cur.some((r) => r.path === p)) setPref({ documentRoots: [...cur, { label: folderName(p), path: p }] })
    })

  const saveOwner = () => {
    const next = ownerDraft?.trim() ?? ''
    if (prefs && next && next !== prefs.ownerName) setPref({ ownerName: next })
    setOwnerDraft(null)
  }

  return (
    <Group title={t('settings.general.title')} desc={readOnly ? t('settings.general.macOnly') : undefined}>
      {/* The VPS's page speaks as the app around it (desk/start.ts). */}
      {!isVpsView() && (
        <Row label={t('settings.general.language')} desc={t('settings.general.languageDesc')}>
          <Select
            aria-label={t('settings.general.language')}
            value={prefs?.language ?? 'auto'}
            disabled={!prefs || busy || readOnly}
            onChange={(e) => setPref({ language: e.target.value as LanguageSetting })}
          >
            {LANGUAGE_OPTIONS.map((v) => (
              <option key={v} value={v}>
                {v === 'auto' ? t('common.language.auto') : LANGUAGE_META[v].name}
              </option>
            ))}
          </Select>
        </Row>
      )}
      <Row label={t('settings.general.ownerName')} desc={t('settings.general.ownerNameDesc')}>
        <input
          type="text"
          className="st-text"
          aria-label={t('settings.general.ownerName')}
          maxLength={60}
          value={ownerDraft ?? prefs?.ownerName ?? ''}
          disabled={!prefs || readOnly}
          onChange={(e) => setOwnerDraft(e.target.value)}
          onBlur={saveOwner}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.currentTarget.blur()
          }}
        />
      </Row>
      <Row label={t('settings.general.documentRoots')} desc={t('settings.general.documentRootsDesc')} />
      <FolderList
        label={t('settings.general.documentRoots')}
        addLabel={t('settings.general.addDocumentRoot')}
        paths={prefs ? (prefs.documentRoots ?? []).map((r) => r.path) : null}
        readOnly={readOnly}
        mayAdd={!isVpsView()}
        disabled={!prefs || busy}
        onAdd={addDocumentRoot}
        onRemove={(p) => prefs && setPref({ documentRoots: prefs.documentRoots.filter((r) => r.path !== p) })}
      />
      {error && (
        <Note tone="bad" role="alert">
          {error}
        </Note>
      )}
    </Group>
  )
}

/** Who the new-conversation button starts with: an own bot, or one that somebody lent. */
function NewChatGroup() {
  const { t } = useT()
  const bots = useBots()
  const nameOf = useBotNames()
  const current = useNewChatBot()
  const primary = usePrimaryBot()
  const { list } = useGuestConnections()
  const [wanted, setWanted] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  const choose = (id: string) => {
    setWanted(id)
    setFailed(false)
    setNewChatBot(id)
      .catch(() => setFailed(true))
      .finally(() => setWanted(null))
  }
  const own = [...new Set([MAIN_BOT, primary, ...bots.map((b) => b.name)])]
  const hosts = lendingHosts(list)
  const ownOptions = own.map((p) => (
    <option key={p} value={p}>
      {nameOf(p)}
    </option>
  ))
  return (
    <Group title={t('settings.general.newChatTitle')}>
      <Row label={t('settings.general.newChatBot')} desc={t('settings.general.newChatBotDesc')}>
        <Select aria-label={t('settings.general.newChatBot')} value={wanted ?? current} disabled={wanted !== null} onChange={(e) => choose(e.target.value)}>
          {hosts.length === 0 ? ownOptions : <optgroup label={t('settings.general.ownBots')}>{ownOptions}</optgroup>}
          {hosts.map((c) => (
            <optgroup key={c.id} label={t('guest.hostGroup', { host: hostOf(c) })}>
              {c.bots.map((b) => (
                <option key={b.share} value={remoteBot(c.id, b.share)}>
                  {b.name}
                </option>
              ))}
            </optgroup>
          ))}
        </Select>
      </Row>
      {failed && (
        <Note tone="bad" role="alert">
          {t('settings.general.failed')}
        </Note>
      )}
    </Group>
  )
}

/** General: the active profile, the app's own switches and sign-out. */
export function GeneralSection() {
  const { t } = useT()
  const { profile } = useManagedProfile()
  const [prefs, setPrefs] = useState<AppPrefs | null>(null)
  const [prefError, setPrefError] = useState<string | null>(null)
  const [prefBusy, setPrefBusy] = useState(false)
  const [signingOut, setSigningOut] = useState(false)
  const [signBusy, setSignBusy] = useState(false)
  const [signError, setSignError] = useState<string | null>(null)
  // The time field is edited segment by segment: keep a draft and save on blur, not on every partial change.
  const [timeDraft, setTimeDraft] = useState<string | null>(null)
  const lastBriefTime = useRef('08:00')
  if (prefs?.briefTime) lastBriefTime.current = prefs.briefTime

  useEffect(() => {
    setPrefBusy(false)
    setSigningOut(false)
    setSignBusy(false)
    setSignError(null)
  }, [profile])

  useEffect(() => {
    let live = true
    let pushed = false
    // The other machine can change a setting while this is open.
    const off = window.nisso.onAppPrefs?.((p) => {
      pushed = true
      setPrefs(p)
    })
    Promise.resolve()
      .then(() => window.nisso.getAppPrefs())
      .then((p) => live && !pushed && setPrefs(p))
      .catch(() => {})
    return () => {
      live = false
      off?.()
    }
  }, [])

  const setPref = (patch: AppPrefsPatch) => {
    if (prefBusy) return
    setPrefError(null)
    setPrefBusy(true)
    setPrefs((p) => (p ? { ...p, ...patch } : p))
    window.nisso
      .setAppPrefs(patch)
      .then((p) => setPrefs(p))
      .catch(() => {
        setPrefError(t('settings.general.failed'))
        window.nisso.getAppPrefs().then(setPrefs).catch(() => {})
      })
      .finally(() => setPrefBusy(false))
  }

  const doSignOut = () => {
    if (signBusy) return
    setSignBusy(true)
    setSignError(null)
    window.nisso
      .signOut()
      .catch((e) => {
        setSignError(adminErrorText(e) || t('settings.general.failed'))
        setSigningOut(false)
      })
      .finally(() => setSignBusy(false))
  }

  return (
    <>
      <BasicsGroup prefs={prefs} busy={prefBusy} setPref={setPref} />
      {!isMobile() && <NewChatGroup />}

      {!isMobile() && (
        <Group title={t('settings.general.profileTitle')} desc={t('settings.general.profileDesc')}>
          <Row label={t('settings.general.activeProfile')}>
            <ProfileSelect variant="field" label={t('settings.general.activeProfile')} />
          </Row>
        </Group>
      )}

      <Group title={t('settings.general.appTitle')}>
        {!isVpsView() && (
          <Row label={t('settings.general.launchAtLogin')} desc={prefs && !prefs.launchAtLoginAvailable ? t('settings.general.launchUnavailable') : undefined}>
            <Switch
              label={t('settings.general.launchAtLogin')}
              checked={prefs?.launchAtLogin ?? false}
              disabled={!prefs || prefBusy || !prefs.launchAtLoginAvailable}
              onChange={() => prefs && setPref({ launchAtLogin: !prefs.launchAtLogin })}
            />
          </Row>
        )}
        <Row label={t('settings.general.notifications')}>
          <Switch label={t('settings.general.notifications')} checked={prefs?.notificationsEnabled ?? false} disabled={!prefs || prefBusy} onChange={() => prefs && setPref({ notificationsEnabled: !prefs.notificationsEnabled })} />
        </Row>
        <Row label={t('settings.general.kanban')} desc={t('settings.general.kanbanDesc')}>
          <Switch label={t('settings.general.kanban')} checked={prefs ? prefs.kanban !== false : false} disabled={!prefs || prefBusy} onChange={() => prefs && setPref({ kanban: prefs.kanban === false })} />
        </Row>
        <Row label={t('settings.general.botsAnswer')} desc={t('settings.general.botsAnswerDesc')}>
          <Switch label={t('settings.general.botsAnswer')} checked={prefs?.botsAnswerQuestions === true} disabled={!prefs || prefBusy} onChange={() => prefs && setPref({ botsAnswerQuestions: prefs.botsAnswerQuestions !== true })} />
        </Row>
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
          <Switch
            label={t('settings.general.brief')}
            checked={!!prefs?.briefTime}
            disabled={!prefs || prefBusy}
            onChange={() => prefs && setPref({ briefTime: prefs.briefTime ? '' : lastBriefTime.current })}
          />
        </Row>
        {prefError && (
          <Note tone="bad" role="alert">
            {prefError}
          </Note>
        )}
        {isOnMac() && <LegacyLaunchers />}
        {isOnMac() && <MigratedNote prefs={prefs} />}
      </Group>

      <DictationGroup />
      <ProjectsGroup />
      {isOnMac() && <ImportGroup />}
      {isOnMac() && <RerunWizard />}

      {isOnMac() && (
        <Group title={t('settings.general.accountTitle')}>
          <Row label={t('settings.general.signOut')} desc={t('settings.general.signOutDesc')}>
            <Btn danger onClick={() => setSigningOut(true)} disabled={signingOut}>
              {t('settings.general.signOut')}
            </Btn>
          </Row>
          {signingOut && !signBusy && <ConfirmRow text={t('settings.general.signOutConfirm')} onYes={doSignOut} onNo={() => setSigningOut(false)} />}
          {signError && (
            <Note tone="bad" role="alert">
              {signError}
            </Note>
          )}
        </Group>
      )}
    </>
  )
}
