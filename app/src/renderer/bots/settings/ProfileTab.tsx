import { useEffect, useRef, useState } from 'react'
import { adminErrorText } from '../../../shared/admin'
import { ConfirmRow } from '../../manage/ConfirmRow'
import { useManagedProfile } from '../../manage/ManagedProfile'
import { useReportUnsaved } from '../../manage/UnsavedEdits'
import { Btn, Group, Note } from '../../settings/ui'
import { Chip, Stack } from './cardParts'
import { HandsPlace } from './HandsPlace'
import { BotAvatar, saveBotAvatar, toAvatarDataUrl, useBotAvatar } from '../BotAvatar'
import { LIFECYCLE_EVENT } from '../../hooks/useBotNames'
import { useNav } from '../../shell/Nav'
import { useT } from '../../i18n/I18nProvider'

/** Personality: display name / rename, the role description and SOUL.md (the bot's persona and standing instructions). */
export function ProfileTab({ cards = false }: { cards?: boolean } = {}) {
  const { t } = useT()
  const { profile } = useManagedProfile()
  const nav = useNav()
  const [loaded, setLoaded] = useState(false)
  const [failed, setFailed] = useState(false)
  const [soul, setSoul] = useState('')
  const [soulBase, setSoulBase] = useState('')
  const [desc, setDesc] = useState('')
  const [descBase, setDescBase] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [nameInput, setNameInput] = useState('')
  const [confirmRename, setConfirmRename] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const gen = useRef(0)

  useEffect(() => {
    const g = ++gen.current
    setLoaded(false)
    setFailed(false)
    setMsg(null)
    // The profile list only fills name/description: a failure there must not block the SOUL editor.
    Promise.all([window.nisso.adminSoul(profile), window.nisso.adminProfiles().catch(() => null)])
      .then(([s, profiles]) => {
        if (g !== gen.current) return
        const p = profiles?.find((x) => x.name === profile)
        setSoul(s.content)
        setSoulBase(s.content)
        setDesc(p?.description ?? '')
        setDescBase(p?.description ?? '')
        setDisplayName(p?.displayName ?? profile)
        setNameInput(p?.displayName ?? profile)
        setLoaded(true)
      })
      .catch(() => g === gen.current && (setFailed(true), setLoaded(true)))
  }, [profile])

  useReportUnsaved('bot-profile', soul !== soulBase || desc !== descBase)

  const run = async (what: string, fn: () => Promise<unknown>, ok: string) => {
    setBusy(what)
    setMsg(null)
    try {
      await fn()
      setMsg({ ok: true, text: ok })
    } catch (e) {
      setMsg({ ok: false, text: adminErrorText(e) || t('manage.failed') })
    } finally {
      setBusy(null)
    }
  }

  if (failed) return <p className="muted-line bs-pad">{t('common.unavailable')}</p>
  if (!loaded) return <p className="muted-line bs-pad">{t('common.loading')}</p>

  const isDefault = profile === 'default'
  if (cards) {
    const soulDirty = soul !== soulBase
    return (
      <>
        {msg && <Note tone={msg.ok ? undefined : 'bad'} role={msg.ok ? 'status' : 'alert'}>{msg.text}</Note>}
        <CardAvatar profile={profile} label={displayName} busy={busy !== null} run={run} />
        <HandsPlace profile={profile} />
        <Group title={t('bots.wizard.basics.name')}>
          <Stack
            label={t('bots.profile.displayName')}
            field={<input className="bp-field" aria-label={t('bots.wizard.basics.name')} value={nameInput} onChange={(e) => setNameInput(e.target.value)} />}
            note={
              isDefault
                ? t('bots.profile.mainName')
                : t('bots.profile.renameNoteCard')
            }
            acts={
              <Btn disabled={!nameInput.trim() || nameInput.trim() === displayName || busy !== null} onClick={() => setConfirmRename(true)}>
                {t('bots.profile.rename')}
              </Btn>
            }
          />
          {confirmRename && (
            <ConfirmRow
              onYes={() => {
                setConfirmRename(false)
                void run(
                  'rename',
                  async () => {
                    const r = await window.nisso.adminRenameProfile(profile, nameInput.trim())
                    window.dispatchEvent(new CustomEvent(LIFECYCLE_EVENT))
                    setDisplayName(nameInput.trim())
                    // The profile has a new id: follow it, or the page shows "No such bot." at the next poll.
                    if (r?.name && r.name !== profile && nav.bot === profile) nav.openBot(r.name, 'personality')
                  },
                  t('bots.profile.renamed')
                )
              }}
              onNo={() => setConfirmRename(false)}
            />
          )}
        </Group>
        <Group title={t('bots.profile.description')}>
          <Stack
            label={t('bots.profile.role')}
            field={<textarea className="bp-field bp-field-area" aria-label={t('bots.profile.description')} rows={2} value={desc} onChange={(e) => setDesc(e.target.value)} />}
            note={t('bots.profile.roleNote')}
            acts={
              <button
                type="button"
                className="bp-primary"
                aria-label={t('bots.profile.saveDescription')}
                disabled={desc === descBase || busy !== null}
                onClick={() => run('desc', async () => { await window.nisso.adminSaveDescription(profile, desc); setDescBase(desc) }, t('bots.profile.descriptionSaved'))}
              >
                {t('common.save')}
              </button>
            }
          />
        </Group>
        <Group title={t('bots.profile.soulTitle')}>
          <Stack
            label={t('bots.profile.soulLabel')}
            chips={soulDirty ? <Chip tone="warn">{t('bots.profile.unsaved')}</Chip> : undefined}
            field={
              <textarea
                className="bp-field bp-field-area bp-field-mono bp-field-soul"
                aria-label="SOUL.md"
                spellCheck={false}
                placeholder={t('bots.profile.soulPlaceholder', { name: displayName })}
                value={soul}
                onChange={(e) => setSoul(e.target.value)}
              />
            }
            note={t('bots.profile.soulNote')}
            noteTone={soulDirty ? 'warn' : undefined}
            acts={
              <>
                {soulDirty && <Btn onClick={() => setSoul(soulBase)}>{t('bots.profile.discard')}</Btn>}
                <button
                  type="button"
                  className="bp-primary"
                  disabled={!soulDirty || busy !== null}
                  onClick={() => run('soul', async () => { await window.nisso.adminSaveSoul(profile, soul); setSoulBase(soul) }, t('bots.profile.soulSaved'))}
                >
                  {t('common.save')}
                </button>
              </>
            }
          />
        </Group>
      </>
    )
  }

  return (
    <div className="bs-page">
      {msg && (
        <p className={msg.ok ? 'bs-msg' : 'bs-msg bs-msg-bad'} role={msg.ok ? 'status' : 'alert'}>
          {msg.text}
        </p>
      )}

      <AvatarSection profile={profile} label={displayName} busy={busy !== null} run={run} />

      <section className="bs-sec">
        <h3 className="bs-h">{t('bots.wizard.basics.name')}</h3>
        <p className="muted-line">
          {isDefault
            ? t('bots.profile.mainName')
            : t('bots.profile.renameNote')}
        </p>
        <div className="bs-inline">
          <input className="bs-input" aria-label={t('bots.wizard.basics.name')} value={nameInput} onChange={(e) => setNameInput(e.target.value)} />
          <button
            type="button"
            className="btn"
            disabled={!nameInput.trim() || nameInput.trim() === displayName || busy !== null}
            onClick={() => setConfirmRename(true)}
          >
            {t('bots.profile.rename')}
          </button>
        </div>
        {confirmRename && (
          <ConfirmRow
            onYes={() => {
              setConfirmRename(false)
              void run(
                'rename',
                async () => {
                  await window.nisso.adminRenameProfile(profile, nameInput.trim())
                  window.dispatchEvent(new CustomEvent(LIFECYCLE_EVENT))
                  setDisplayName(nameInput.trim())
                },
                t('bots.profile.renamed')
              )
            }}
            onNo={() => setConfirmRename(false)}
          />
        )}
      </section>

      <section className="bs-sec">
        <h3 className="bs-h">{t('bots.profile.description')}</h3>
        <p className="muted-line">{t('bots.profile.roleIntro')}</p>
        <textarea className="bs-input bs-desc" aria-label={t('bots.profile.description')} rows={3} value={desc} onChange={(e) => setDesc(e.target.value)} />
        <div className="bs-actions">
          <button
            type="button"
            className="btn"
            disabled={desc === descBase || busy !== null}
            onClick={() =>
              run(
                'desc',
                async () => {
                  await window.nisso.adminSaveDescription(profile, desc)
                  setDescBase(desc)
                },
                t('bots.profile.descriptionSaved')
              )
            }
          >
            {t('bots.profile.saveDescription')}
          </button>
        </div>
      </section>

      <section className="bs-sec bs-grow">
        <h3 className="bs-h">{t('bots.profile.soulTitle')}</h3>
        <p className="muted-line">{t('bots.profile.soulIntro')}</p>
        <textarea className="bs-input bs-soul" aria-label="SOUL.md" spellCheck={false} value={soul} onChange={(e) => setSoul(e.target.value)} />
        <div className="bs-actions">
          <button
            type="button"
            className="btn"
            disabled={soul === soulBase || busy !== null}
            onClick={() =>
              run(
                'soul',
                async () => {
                  await window.nisso.adminSaveSoul(profile, soul)
                  setSoulBase(soul)
                },
                t('bots.profile.soulSaved')
              )
            }
          >
            {t('common.save')}
          </button>
          {soul !== soulBase && (
            <button type="button" className="btn-ghost" onClick={() => setSoul(soulBase)}>
              {t('bots.profile.discard')}
            </button>
          )}
        </div>
      </section>
    </div>
  )
}

type Run = (what: string, fn: () => Promise<unknown>, ok: string) => Promise<void>

/** Avatar: shown in the Bots list and on Home. Stored in the profile (assets/avatar.png). */
function AvatarSection({ profile, label, busy, run }: { profile: string; label: string; busy: boolean; run: Run }) {
  const { t } = useT()
  const url = useBotAvatar(profile)
  const input = useRef<HTMLInputElement>(null)
  return (
    <section className="bs-sec">
      <h3 className="bs-h">{t('bots.profile.avatar')}</h3>
      <p className="muted-line">{t('bots.profile.avatarIntro')}</p>
      <div className="bs-avatar-row">
        <BotAvatar profile={profile} label={label} size={64} />
        <input
          ref={input}
          type="file"
          accept="image/png,image/jpeg,image/webp"
          hidden
          aria-label={t('bots.profile.avatarImage')}
          onChange={(e) => {
            const file = e.target.files?.[0]
            e.target.value = ''
            if (file) void run('avatar', async () => saveBotAvatar(profile, await toAvatarDataUrl(file)), t('bots.profile.avatarSaved'))
          }}
        />
        <button type="button" className="btn" disabled={busy} onClick={() => input.current?.click()}>
          {url ? t('bots.profile.replaceImage') : t('bots.wizard.basics.pickImage')}
        </button>
        {url && (
          <button type="button" className="btn-ghost" disabled={busy} onClick={() => void run('avatar', () => saveBotAvatar(profile, null), t('bots.profile.avatarRemoved'))}>
            {t('bots.allowlist.remove')}
          </button>
        )}
      </div>
    </section>
  )
}

/** Avatar card: the picture, what it is for, Replace… / Remove. */
function CardAvatar({ profile, label, busy, run }: { profile: string; label: string; busy: boolean; run: Run }) {
  const { t } = useT()
  const url = useBotAvatar(profile)
  const input = useRef<HTMLInputElement>(null)
  return (
    <Group title={t('bots.profile.avatar')}>
      <div className="st-row">
        <BotAvatar profile={profile} label={label} size={36} />
        <span className="st-row-text">
          <span className="st-row-label bp-wrap">{t('bots.profile.avatarWhere')}</span>
          <span className="st-row-desc">{t('bots.profile.avatarFormats')}</span>
        </span>
        <input
          ref={input}
          type="file"
          accept="image/png,image/jpeg,image/webp"
          hidden
          aria-label={t('bots.profile.avatarImage')}
          onChange={(e) => {
            const file = e.target.files?.[0]
            e.target.value = ''
            if (file) void run('avatar', async () => saveBotAvatar(profile, await toAvatarDataUrl(file)), t('bots.profile.avatarSaved'))
          }}
        />
        <Btn disabled={busy} onClick={() => input.current?.click()}>
          {url ? t('bots.profile.replaceImage') : t('bots.wizard.basics.pickImage')}
        </Btn>
        {url && (
          <Btn danger disabled={busy} onClick={() => void run('avatar', () => saveBotAvatar(profile, null), t('bots.profile.avatarRemoved'))}>
            {t('bots.allowlist.remove')}
          </Btn>
        )}
      </div>
    </Group>
  )
}
