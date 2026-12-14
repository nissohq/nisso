import { useEffect, useMemo, useRef, useState } from 'react'
import { adminErrorText, type EnvKey } from '../../../shared/admin'
import { ConfirmRow } from '../../manage/ConfirmRow'
import { useManagedProfile } from '../../manage/ManagedProfile'
import { isMobile } from '../../mobile/platform'
import { Btn, Group, Note, Row } from '../../settings/ui'
import { Stack } from './cardParts'
import { useT } from '../../i18n/I18nProvider'

/** Keys: the bot's .env (API keys and other variables). Values are write-only: only a redacted preview is shown. */
export function KeysTab({ cards = false }: { cards?: boolean } = {}) {
  const { t } = useT()
  const { profile } = useManagedProfile()
  const [rows, setRows] = useState<EnvKey[]>([])
  const [loaded, setLoaded] = useState(false)
  const [failed, setFailed] = useState(false)
  const [filter, setFilter] = useState('')
  const [showUnset, setShowUnset] = useState(false)
  const [editing, setEditing] = useState<string | null>(null)
  const [value, setValue] = useState('')
  const [confirmDel, setConfirmDel] = useState<string | null>(null)
  const [newKey, setNewKey] = useState('')
  const [newValue, setNewValue] = useState('')
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const gen = useRef(0)

  const load = () => {
    const g = ++gen.current
    window.nisso
      .adminEnvKeys(profile)
      .then((r) => g === gen.current && (setRows(r ?? []), setFailed(r === null), setLoaded(true)))
      .catch(() => g === gen.current && (setFailed(true), setLoaded(true)))
  }
  useEffect(() => {
    setLoaded(false)
    setEditing(null)
    setMsg(null)
    load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profile])

  const run = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true)
    setMsg(null)
    try {
      await fn()
      setMsg({ ok: true, text: ok })
      load()
      return true
    } catch (e) {
      setMsg({ ok: false, text: adminErrorText(e) || t('manage.failed') })
      return false
    } finally {
      setBusy(false)
    }
  }

  const shown = useMemo(() => {
    const f = filter.trim().toLowerCase()
    return rows
      // A search also finds a known-but-unset key (e.g. the FAL_KEY an Tools badge asks for).
      .filter((r) => (showUnset || r.isSet || (cards && !!f)) && (!f || r.key.toLowerCase().includes(f) || r.description.toLowerCase().includes(f) || r.provider.toLowerCase().includes(f)))
      .sort((a, b) => Number(b.isSet) - Number(a.isSet) || a.key.localeCompare(b.key))
  }, [rows, filter, showUnset, cards])

  // Env-key writes are Mac-only: on the phone the tab is a read-only list.
  const readOnly = isMobile()
  const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
  if (cards) {
    return (
      <>
        {msg && (
          <Note tone={msg.ok ? undefined : 'bad'} role={msg.ok ? 'status' : 'alert'}>
            {msg.text}
          </Note>
        )}
        {failed ? (
          <Note>{t('common.unavailable')}</Note>
        ) : !loaded ? null : (
          <>
            <Group
              title={t('bots.section.keys')}
              action={
                <span className="bp-keys-tools">
                  <label className="bp-check">
                    <input type="checkbox" checked={showUnset} onChange={(e) => setShowUnset(e.target.checked)} />
                    {t('bots.keys.showUnset')}
                  </label>
                  <label className="bp-inline-search">
                    <input type="search" placeholder={t('bots.keys.search')} aria-label={t('bots.keys.searchLabel')} value={filter} onChange={(e) => setFilter(e.target.value)} />
                  </label>
                </span>
              }
            >
              {shown.length === 0 && <Note>{rows.some((r) => r.isSet) || filter ? t('bots.keys.noMatch') : t('bots.keys.none')}</Note>}
              {shown.map((r) => (
                <div key={r.key}>
                  <Row
                    label={<span className="bp-mono">{r.key}</span>}
                    desc={[r.provider, r.description].filter(Boolean).join(' · ') || (r.custom ? t('bots.keys.custom') : '')}
                    meta={r.isSet ? r.redacted || '••••' : t('bots.wizard.channel.notSet')}
                    metaTone={r.isSet ? undefined : 'warn'}
                  >
                    {!readOnly &&
                      (r.isSet ? (
                        <Btn onClick={() => (setEditing(editing === r.key ? null : r.key), setValue(''))}>{t('bots.keys.replace')}</Btn>
                      ) : (
                        <button type="button" className="bp-primary" onClick={() => (setEditing(editing === r.key ? null : r.key), setValue(''))}>
                          {t('bots.wizard.summary.setUp')}
                        </button>
                      ))}
                    {!readOnly && r.isSet && (
                      <Btn danger disabled={busy} onClick={() => setConfirmDel(r.key)}>
                        {t('common.delete')}
                      </Btn>
                    )}
                  </Row>
                  {editing === r.key && (
                    <form
                      className="st-row bp-edit-row"
                      onSubmit={(e) => {
                        e.preventDefault()
                        if (!value) return
                        void run(() => window.nisso.adminSetEnvKey(r.key, value, profile), t('bots.keys.saved', { key: r.key })).then((ok) => ok && setEditing(null))
                      }}
                    >
                      <input className="bp-field" type={r.isPassword ? 'password' : 'text'} autoFocus autoComplete="off" aria-label={t('bots.keys.newValue', { key: r.key })} value={value} onChange={(e) => setValue(e.target.value)} />
                      <button type="submit" className="bp-primary" disabled={!value || busy}>
                        {t('common.save')}
                      </button>
                    </form>
                  )}
                  {confirmDel === r.key && (
                    <ConfirmRow
                      text={t('bots.keys.confirmDelete', { key: r.key })}
                      onYes={() => {
                        setConfirmDel(null)
                        void run(() => window.nisso.adminDeleteEnvKey(r.key, profile), t('bots.channels.cleared', { key: r.key }))
                      }}
                      onNo={() => setConfirmDel(null)}
                    />
                  )}
                </div>
              ))}
            </Group>
            <Group title={t('bots.keys.newKey')}>
              <form
                onSubmit={(e) => {
                  e.preventDefault()
                  const k = newKey.trim()
                  if (readOnly || !KEY_RE.test(k) || !newValue) return
                  void run(() => window.nisso.adminSetEnvKey(k, newValue, profile), t('bots.keys.added', { key: k })).then((ok) => {
                    if (ok) {
                      setNewKey('')
                      setNewValue('')
                    }
                  })
                }}
              >
                <Stack
                  label={t('bots.keys.nameValue')}
                  field={
                    readOnly ? undefined : (
                      <div className="bp-two">
                        <input className="bp-field bp-field-mono" placeholder="NAME_API_KEY" aria-label={t('bots.keys.newKeyName')} value={newKey} onChange={(e) => setNewKey(e.target.value.toUpperCase())} />
                        <input className="bp-field" type="password" autoComplete="off" placeholder="••••••••" aria-label={t('bots.keys.newKeyValue')} value={newValue} onChange={(e) => setNewValue(e.target.value)} />
                      </div>
                    )
                  }
                  note={t('bots.keys.macOnly')}
                  acts={
                    readOnly ? undefined : (
                      <button type="submit" className="bp-primary" disabled={!KEY_RE.test(newKey.trim()) || !newValue || busy}>
                        {t('bots.keys.add')}
                      </button>
                    )
                  }
                />
              </form>
            </Group>
          </>
        )}
      </>
    )
  }

  return (
    <div className="mcp">
      <header className="mcp-head">
        <h2 className="skill-title">{t('bots.section.keys')}</h2>
        <p className="muted-line">{t('bots.keys.intro')}</p>
      </header>
      {msg && (
        <p className={msg.ok ? 'bs-msg' : 'bs-msg bs-msg-bad'} role={msg.ok ? 'status' : 'alert'}>
          {msg.text}
        </p>
      )}
      {failed ? (
        <p className="muted-line">{t('common.unavailable')}</p>
      ) : !loaded ? null : (
        <>
          <div className="bs-inline bs-toolbar">
            <input className="bs-input" type="search" placeholder={t('bots.keys.search')} aria-label={t('bots.keys.searchLabel')} value={filter} onChange={(e) => setFilter(e.target.value)} />
            <label className="bs-check">
              <input type="checkbox" checked={showUnset} onChange={(e) => setShowUnset(e.target.checked)} /> {t('bots.keys.showUnset')}
            </label>
          </div>
          {shown.length === 0 && <p className="muted-line">{rows.some((r) => r.isSet) || filter ? t('bots.keys.noMatch') : t('bots.keys.none')}</p>}
          <ul className="mcp-list">
            {shown.map((r) => (
              <li key={r.key} className="mcp-item bs-key-row">
                <div className="mcp-row">
                  <span className="bs-row-text">
                    <code className="bs-row-title">{r.key}</code>
                    <span className="muted-line bs-row-desc">{[r.provider, r.description].filter(Boolean).join(' · ') || (r.custom ? t('bots.keys.custom') : '')}</span>
                  </span>
                  <span className={r.isSet ? 'bs-redacted' : 'muted-line'}>{r.isSet ? r.redacted || '••••' : t('bots.wizard.channel.notSet')}</span>
                  {!readOnly && (
                    <button
                      type="button"
                      className="btn-ghost"
                      onClick={() => {
                        setEditing(editing === r.key ? null : r.key)
                        setValue('')
                      }}
                    >
                      {r.isSet ? t('bots.keys.replace') : t('bots.wizard.summary.setUp')}
                    </button>
                  )}
                  {!readOnly && r.isSet && (
                    <button type="button" className="btn-ghost" disabled={busy} onClick={() => setConfirmDel(r.key)}>
                      {t('common.delete')}
                    </button>
                  )}
                </div>
                {editing === r.key && (
                  <form
                    className="bs-inline bs-edit"
                    onSubmit={(e) => {
                      e.preventDefault()
                      if (!value) return
                      void run(() => window.nisso.adminSetEnvKey(r.key, value, profile), t('bots.keys.saved', { key: r.key })).then((ok) => ok && setEditing(null))
                    }}
                  >
                    <input className="bs-input" type={r.isPassword ? 'password' : 'text'} autoFocus autoComplete="off" aria-label={t('bots.keys.newValue', { key: r.key })} value={value} onChange={(e) => setValue(e.target.value)} />
                    <button type="submit" className="btn" disabled={!value || busy}>
                      {t('common.save')}
                    </button>
                  </form>
                )}
                {confirmDel === r.key && (
                  <ConfirmRow
                    text={t('bots.keys.confirmDelete', { key: r.key })}
                    onYes={() => {
                      setConfirmDel(null)
                      void run(() => window.nisso.adminDeleteEnvKey(r.key, profile), t('bots.channels.cleared', { key: r.key }))
                    }}
                    onNo={() => setConfirmDel(null)}
                  />
                )}
              </li>
            ))}
          </ul>
          {readOnly ? (
            <p className="muted-line" title={t('bots.channels.macOnly')}>{t('bots.channels.macOnly')}</p>
          ) : (
          <form
            className="bs-sec bs-add"
            onSubmit={(e) => {
              e.preventDefault()
              const k = newKey.trim()
              if (!KEY_RE.test(k) || !newValue) return
              void run(() => window.nisso.adminSetEnvKey(k, newValue, profile), t('bots.keys.added', { key: k })).then((ok) => {
                if (ok) {
                  setNewKey('')
                  setNewValue('')
                }
              })
            }}
          >
            <h3 className="bs-h">{t('bots.keys.newKey')}</h3>
            <div className="bs-inline">
              <input className="bs-input bs-mono" placeholder="NAME_API_KEY" aria-label={t('bots.keys.newKeyName')} value={newKey} onChange={(e) => setNewKey(e.target.value.toUpperCase())} />
              <input className="bs-input" type="password" autoComplete="off" placeholder={t('bots.keys.valuePlaceholder')} aria-label={t('bots.keys.newKeyValue')} value={newValue} onChange={(e) => setNewValue(e.target.value)} />
              <button type="submit" className="btn" disabled={!KEY_RE.test(newKey.trim()) || !newValue || busy}>
                {t('bots.keys.add')}
              </button>
            </div>
          </form>
          )}
        </>
      )}
    </div>
  )
}
