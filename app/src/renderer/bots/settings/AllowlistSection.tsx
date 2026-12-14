import { useCallback, useEffect, useState } from 'react'
import { adminErrorText } from '../../../shared/admin'
import { useManagedProfile } from '../../manage/ManagedProfile'
import { Btn, Group, Note } from '../../settings/ui'
import { useT } from '../../i18n/I18nProvider'

/** Always-allowed commands: the profile's `command_allowlist`, one `Remove` per row. */
export function AllowlistSection({ cards = false }: { cards?: boolean } = {}) {
  const { t } = useT()
  const { profile } = useManagedProfile()
  const [entries, setEntries] = useState<string[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)

  const load = useCallback(() => {
    setEntries(null)
    Promise.resolve()
      .then(() => window.nisso.allowlistGet(profile))
      .then((r) => {
        setEntries(r)
        setError(null)
      })
      .catch((e) => {
        setEntries([])
        setError(adminErrorText(e) || t('bots.usage.loadFailed'))
      })
  }, [profile, t])
  useEffect(load, [load])

  const remove = (entry: string) => {
    if (busy) return
    setBusy(entry)
    setError(null)
    Promise.resolve()
      .then(() => window.nisso.allowlistRemove(profile, entry))
      .then((r) => setEntries(r))
      .catch((e) => setError(adminErrorText(e) || t('bots.allowlist.removeFailed')))
      .finally(() => setBusy(null))
  }

  if (cards) {
    return (
      <>
        {error && (
          <Note tone="bad" role="alert">
            {error}
          </Note>
        )}
        <Group
          title={t('bots.allowlist.title')}
          desc={t('bots.allowlist.desc')}
        >
          {entries === null ? null : entries.length === 0 ? (
            !error && <Note>{t('bots.allowlist.none')}</Note>
          ) : (
            entries.map((e) => (
              <div key={e} className="st-row">
                <span className="st-row-text">
                  <code className="st-row-label bp-mono">{e}</code>
                </span>
                <Btn danger disabled={busy !== null} label={t('bots.allowlist.removeLabel', { cmd: e })} onClick={() => remove(e)}>
                  {t('bots.allowlist.remove')}
                </Btn>
              </div>
            ))
          )}
        </Group>
      </>
    )
  }

  return (
    <section className="mcp" aria-labelledby="allowlist-title">
      <header className="mcp-head">
        <h2 className="skill-title" id="allowlist-title">{t('bots.allowlist.title')}</h2>
        <p className="muted-line">{t('bots.allowlist.intro')}</p>
        {error && (
          <p className="muted-line bs-msg-bad" role="alert">
            {error}
          </p>
        )}
      </header>
      {entries === null ? null : entries.length === 0 ? (
        !error && <p className="muted-line">{t('bots.allowlist.none')}</p>
      ) : (
        <ul className="mcp-list">
          {entries.map((e) => (
            <li key={e} className="mcp-item">
              <div className="mcp-row">
                <code className="bs-row-title">{e}</code>
                <button type="button" className="btn-ghost" disabled={busy !== null} aria-label={t('bots.allowlist.removeLabel', { cmd: e })} onClick={() => remove(e)}>
                  {t('bots.allowlist.remove')}
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
