import { Plus, Search } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { InboxItem } from '../../shared/inbox'
import { VAULT_LOCKED, type VaultKey, type VaultSource } from '../../shared/vault'
import { botNamesOf, useBots } from '../hooks/useBotNames'
import { useInbox } from '../hooks/useInbox'
import { errorText } from '../ui/errorText'
import type { Lang } from '../../shared/i18n'
import { formatRelative } from '../../shared/i18n/format'
import { useT } from '../i18n/I18nProvider'
import { isMobile } from '../mobile/platform'
import { ConfirmRow } from './ConfirmRow'
import { VaultKeyDialog, type VaultKeySubmit } from './VaultKeyDialog'
import { Btn, Group, Note, Row } from '../settings/ui'
import { normalizeSignal } from '../../shared/signals'
import { addRequestedKey, MAIN_PROFILE } from './vaultRequest'

const OWN = 'engine vault'
const MAIN = MAIN_PROFILE
const MASK = '••••••••••'
/** The overview waits on the vault CLIs; past this it shows "Unavailable." instead of loading forever. */
export const VAULT_LOAD_TIMEOUT_MS = 15_000

/** `https://www.youtube.com/x` -> `youtube.com`; anything unparsable as is. */
function host(origin: string): string {
  try {
    return new URL(/^[a-z]+:\/\//i.test(origin) ? origin : `https://${origin}`).hostname.replace(/^www\./, '')
  } catch {
    return origin
  }
}

type Dlg =
  | { mode: 'new'; item?: InboxItem }
  | { mode: 'access'; key: VaultKey; profile: string; name: string }
  | { mode: 'password'; key: VaultKey }

/** `cards`: the Settings page look: key groups as card rows, a key opens in place of the list. */
export function VaultTab({ cards = false }: { cards?: boolean } = {}) {
  const { t, i18n } = useT()
  const lang = i18n.language as Lang
  const ago = (at: number): string => formatRelative(new Date(at * 1000), new Date(), lang, t)
  const mobile = isMobile()
  const [data, setData] = useState<{ keys: VaultKey[]; sources: VaultSource[] } | null>(null)
  const [failed, setFailed] = useState(false)
  const all = useBots()
  const bots = useMemo(() => all.filter((x) => x.name !== MAIN), [all])
  const [input, setInput] = useState('')
  const [selected, setSelected] = useState<string | null>(null)
  const [dlg, setDlg] = useState<Dlg | null>(null)
  const [confirming, setConfirming] = useState(false)
  const [searching, setSearching] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const inbox = useInbox()
  const alive = useRef(true)

  const load = useCallback(async () => {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), VAULT_LOAD_TIMEOUT_MS)
      })
      const r = await Promise.race([Promise.resolve(window.nisso.vaultOverview()), timeout])
      // A null or malformed answer (e.g. an unavailable service) is a failure, not an endless loading state.
      if (!r || !Array.isArray(r.keys)) throw new Error('no data')
      if (alive.current) (setData({ keys: r.keys, sources: Array.isArray(r.sources) ? r.sources : [] }), setFailed(false))
    } catch {
      if (alive.current) setFailed(true)
    } finally {
      clearTimeout(timer)
    }
  }, [])

  useEffect(() => {
    alive.current = true
    void load()
    return () => {
      alive.current = false
    }
  }, [load])

  const q = input.trim().toLowerCase()
  const match = (k: VaultKey) => !q || [k.label, k.origin, k.identifier].some((s) => s.toLowerCase().includes(q))
  const keys = data?.keys ?? []
  const own = keys.filter((k) => k.source === OWN && match(k))
  const sources = (data?.sources ?? []).filter((s) => s.name !== OWN)
  const current = keys.find((k) => k.id === selected) ?? null
  const requests = useMemo(() => inbox.filter((i) => normalizeSignal(i.signal)?.type === 'vault-key'), [inbox])
  const nameOf = botNamesOf(all)

  const run = async (fn: () => Promise<void>): Promise<void> => {
    setError(null)
    setBusy(true)
    try {
      await fn()
      await load()
    } catch (e) {
      if (alive.current) setError(errorText(e) || t('manage.failed'))
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  const toggle = (k: VaultKey, profile: string, on: boolean) => {
    if (on) return setDlg({ mode: 'access', key: k, profile, name: nameOf(profile) })
    void run(() => window.nisso.vaultSetAccess(k.id, profile, false))
  }

  const remove = (k: VaultKey) => {
    setConfirming(false)
    void run(async () => {
      await window.nisso.vaultRemove(k.id)
      if (alive.current) setSelected(null)
    })
  }

  // Throws on failure so the dialog stays open and shows the error; the secret is only ever in `v`.
  const submit = async (d: Dlg, v: VaultKeySubmit): Promise<void> => {
    if (d.mode === 'new') {
      if (d.item) await addRequestedKey(d.item, v, bots.map((b) => b.name))
      else await window.nisso.vaultAdd(v.input, [MAIN])
    } else if (d.mode === 'access') {
      await window.nisso.vaultSetAccess(d.key.id, d.profile, true, v.input.password, v.otp)
    } else {
      await window.nisso.vaultChangePassword(d.key.id, v.input.password, v.otp)
    }
    setDlg(null)
    await load()
  }

  const profilesFor = (k: VaultKey): string[] => {
    const names = bots.map((b) => b.name)
    return [...names, ...k.profiles.filter((p) => p !== MAIN && !names.includes(p))]
  }

  const hostOf = (k: VaultKey) => host(k.origin) || k.label
  const keyRow = (k: VaultKey) => (
    <li key={k.id}>
      <button
        type="button"
        className="vault-row"
        title={k.label}
        aria-current={k.id === selected ? 'true' : undefined}
        onClick={() => (setSelected(k.id), setConfirming(false), setError(null))}
      >
        <span className="vault-fav" aria-hidden="true">{(hostOf(k).replace(/^(www|business|accounts|app)\./, '')[0] ?? '?').toUpperCase()}</span>
        <span className="vault-row-title">{hostOf(k)}</span>
        <span className="vault-row-count">{k.source === OWN ? t('manage.vault.botCount', { count: k.profiles.length }) : ''}</span>
        <span className="vault-row-sub">{[k.identifier, k.kind].filter(Boolean).join(' · ')}</span>
      </button>
    </li>
  )
  const extRows = keys.filter((k) => k.source !== OWN && match(k))

  const detailFragment = current ? (
    <>
      <div className="vault-dhead">
        <div className="vault-dhead-text">
          <h2 className="vault-dtitle">{hostOf(current)}</h2>
          <div className="dt-chips">
            <span className="dt-chip">{current.source === OWN ? t('manage.vault.own') : current.source}</span>
            <span className="dt-chip">{current.kind}</span>
          </div>
        </div>
        {!mobile && current.source === OWN && !confirming && (
          <div className="dt-actions">
            <button type="button" className="btn-outline" disabled={busy} onClick={() => setDlg({ mode: 'password', key: current })}>
              {t('manage.vault.changePassword')}
            </button>
            <button type="button" className="btn-ghost" disabled={busy} onClick={() => setConfirming(true)}>
              {t('common.delete')}
            </button>
          </div>
        )}
      </div>
      {confirming && !mobile && (
        <ConfirmRow text={t('manage.vault.confirmDelete')} onYes={() => remove(current)} onNo={() => setConfirming(false)} />
      )}
      <section className="dt-card" aria-label={t('manage.vault.details')}>
        <h3 className="dt-h">{t('manage.vault.details')}</h3>
        <dl className="dt-kv">
          <dt>{t('manage.vault.fieldName')}</dt>
          <dd>{current.label}</dd>
          <dt>{t('manage.vault.fieldSite')}</dt>
          <dd className="vault-mono">{current.origin}</dd>
          <dt>{t('manage.vault.fieldUser')}</dt>
          <dd>{current.identifier}</dd>
          <dt>{t('manage.vault.fieldPassword')}</dt>
          <dd>
            <span className="vault-mono vault-mask">{MASK}</span>
            <span className="muted-line vault-note">{t('manage.vault.passwordNote')}</span>
          </dd>
          <dt>{t('manage.vault.field2fa')}</dt>
          <dd>{t('manage.vault.twofaNote')}</dd>
        </dl>
      </section>
      {current.source === OWN && (
        <section className="dt-card" aria-label={t('manage.vault.whichBot')}>
          <div className="vault-card-head">
            <h3 className="dt-h">{t('manage.vault.whichBot')}</h3>
            <span className="vault-note muted-line">{t('manage.vault.perProfile')}</span>
          </div>
          <ul className="vault-acc">
            {[MAIN, ...profilesFor(current)].map((p) => {
              const main = p === MAIN
              const on = main || current.profiles.includes(p)
              return (
                <li key={p}>
                  <span className={on ? 'vault-dot vault-dot-on' : 'vault-dot'} aria-hidden="true" />
                  <strong>{nameOf(p)}</strong>
                  <span className="vault-note muted-line">{main ? t('manage.vault.alwaysAccess') : on ? t('manage.vault.hasAccess') : t('manage.vault.noAccess')}</span>
                  {!mobile && (
                    <button
                      type="button"
                      role="switch"
                      aria-checked={on}
                      aria-label={nameOf(p)}
                      disabled={main || busy}
                      className="switch vault-switch"
                      onClick={() => toggle(current, p, !on)}
                    >
                      <span className="switch-knob" />
                    </button>
                  )}
                </li>
              )
            })}
          </ul>
        </section>
      )}
    </>
  ) : null
  const requestsBlock = (
  <section className="dt-card" aria-label={t('manage.vault.requests')}>
    <h3 className="dt-h">{t('manage.vault.requests')}</h3>
    {requests.length === 0 ? (
      <p className="vault-note muted-line">{t('manage.vault.noRequests')}</p>
    ) : (
      <ul className="vault-acc">
        {requests.map((i) => {
          const s = normalizeSignal(i.signal) as { origin: string; reason: string }
          return (
            <li key={i.key}>
              <span className="vault-dot vault-dot-warn" aria-hidden="true" />
              <strong>{s.origin}</strong>
              <span className="vault-note muted-line">
                {t('manage.vault.requestedAgo', { name: nameOf(i.who), when: ago(i.at), reason: s.reason })}
              </span>
              {!mobile && (
                <button type="button" className="btn-outline vault-sm" onClick={() => setDlg({ mode: 'new', item: i })}>
                  {t('manage.vault.add')}
                </button>
              )}
            </li>
          )
        })}
      </ul>
    )}
  </section>
  )
  const dialog =
    dlg && !mobile ? (
      <VaultKeyDialog
        mode={dlg.mode}
        title={dlg.mode === 'access' ? t('manage.vault.accessFor', { name: dlg.name }) : undefined}
        initial={
          dlg.mode === 'new'
            ? { origin: (() => { const g = normalizeSignal(dlg.item?.signal); return g?.type === 'vault-key' ? g.origin : '' })() }
            : { origin: dlg.key.origin, identifier: dlg.key.identifier, label: dlg.key.label }
        }
        onSubmit={(v) => submit(dlg, v)}
        onClose={() => setDlg(null)}
      />
    ) : null

  const requestsBlockCards = (
    <Group title={t('manage.vault.requests')}>
      {requests.length === 0 ? (
        <Note>{t('manage.vault.noRequests')}</Note>
      ) : (
        requests.map((i) => {
          const sig = normalizeSignal(i.signal) as { origin: string; reason: string }
          return (
            <Row key={i.key} label={sig.origin} desc={t('manage.vault.requestedAgo', { name: nameOf(i.who), when: ago(i.at), reason: sig.reason })}>
              {!mobile && <Btn onClick={() => setDlg({ mode: 'new', item: i })}>{t('manage.vault.add')}</Btn>}
            </Row>
          )
        })
      )}
    </Group>
  )

  if (cards) {
    const accessMeta = (k: VaultKey) => {
      if (k.source !== OWN) return ''
      const others = k.profiles.filter((p) => p !== MAIN)
      return others.length === 0 ? t('manage.vault.onlyMain', { name: nameOf(MAIN) }) : others.length <= 2 ? others.map(nameOf).join(', ') : t('manage.vault.botsAccess', { count: others.length })
    }
    const cardRow = (k: VaultKey) => (
      <div key={k.id} className="st-row">
        <button type="button" className="st-row-btn st-row-text" onClick={() => (setSelected(k.id), setConfirming(false), setError(null))}>
          <span className="st-row-label">{k.label || hostOf(k)}</span>
          <span className="st-row-desc">{[hostOf(k), k.identifier, k.kind === 'login' ? '' : k.kind].filter(Boolean).join(' · ')}</span>
        </button>
        {accessMeta(k) && <span className="st-meta">{accessMeta(k)}</span>}
      </div>
    )
    const err = error && <Note tone="bad" role="alert">{error}</Note>
    if (current)
      return (
        <div className="st-detail">
          <button type="button" className="st-back" onClick={() => setSelected(null)}>
            ‹ Vault
          </button>
          {mobile && <Note>{t('manage.vault.mobileNote')}</Note>}
          {err}
          {detailFragment}
          {dialog}
        </div>
      )
    return (
      <>
        {mobile && <Note>{t('manage.vault.mobileNote')}</Note>}
        {err}
        {failed ? (
          <Note>
            {t('common.unavailable')}{' '}
            <button type="button" className="st-link" onClick={() => (setData(null), setFailed(false), void load())}>
              {t('manage.vault.retry')}
            </button>
          </Note>
        ) : !data ? (
          <Note>{t('common.loading')}</Note>
        ) : (
          <>
            <Group
              title={t('manage.vault.own')}
              desc={t('manage.vault.editable')}
              action={
                <span className="st-actions">
                  <button type="button" className="st-link" onClick={() => setSearching((v) => !v)}>
                    {t('manage.search')}
                  </button>
                  {!mobile && (
                    <button type="button" className="st-link" onClick={() => setDlg({ mode: 'new' })}>
                      {t('manage.vault.newKeyPlus')}
                    </button>
                  )}
                </span>
              }
            >
              {(searching || input) && (
                <div className="st-row">
                  <input className="st-field" type="search" autoFocus value={input} placeholder={t('manage.search')} aria-label={t('manage.search')} onChange={(e) => setInput(e.target.value)} />
                </div>
              )}
              {own.length === 0 ? <Note>{q ? t('manage.noResults') : t('manage.vault.noKeys')}</Note> : own.map(cardRow)}
            </Group>
            <Group title="1Password · Bitwarden" desc={t('manage.vault.readOnly')}>
              {extRows.map(cardRow)}
              {sources
                .filter((s) => !keys.some((k) => k.source === s.name))
                .sort((a, b) => a.name.localeCompare(b.name, lang))
                .map((s) => (
                  <Row key={s.name} label={s.name} meta={s.status === VAULT_LOCKED ? t('manage.vault.locked') : t('manage.vault.notConnected')} metaTone={s.status === VAULT_LOCKED ? 'warn' : undefined} />
                ))}
            </Group>
          </>
        )}
        {requestsBlockCards}
        {dialog}
      </>
    )
  }

  return (
    <div className="vault">
      <aside className="vault-list" aria-label="Vault">
        <div className="vault-head">
          <label className="vault-search">
            <Search size={14} strokeWidth={1.7} aria-hidden="true" />
            <input type="search" value={input} placeholder={t('manage.search')} aria-label={t('manage.search')} onChange={(e) => setInput(e.target.value)} />
          </label>
          {!mobile && (
            <button type="button" className="btn vault-new" onClick={() => setDlg({ mode: 'new' })}>
              <Plus size={14} strokeWidth={1.8} aria-hidden="true" />
              {t('manage.vault.newKey')}
            </button>
          )}
        </div>
        {failed ? (
          <p className="vault-note-line">
            {t('common.unavailable')}{' '}
            <button type="button" className="btn-ghost" onClick={() => (setData(null), setFailed(false), void load())}>
              {t('manage.vault.retry')}
            </button>
          </p>
        ) : !data ? (
          <p className="vault-note-line">{t('common.loading')}</p>
        ) : (
          <>
            <section>
              <h3 className="vault-grp">
                {t('manage.vault.own')} <span className="rmv-n">{own.length}</span>
                <span className="vault-grp-hint">{t('manage.vault.editable')}</span>
              </h3>
              {own.length === 0 ? (
                <p className="vault-note-line">{q ? t('manage.noResults') : t('manage.vault.noKeys')}</p>
              ) : (
                <ul className="vault-rows">{own.map(keyRow)}</ul>
              )}
            </section>
            <section>
              <h3 className="vault-grp">
                1Password · Bitwarden {extRows.length > 0 && <span className="rmv-n">{extRows.length}</span>}
                <span className="vault-grp-hint">{t('manage.vault.readOnly')}</span>
              </h3>
              {extRows.length > 0 && <ul className="vault-rows">{extRows.map(keyRow)}</ul>}
              {sources
                .filter((s) => !keys.some((k) => k.source === s.name))
                .map((s) => (
                  <p key={s.name} className="vault-src-line">
                    <span>{s.name}</span>
                    <span>{s.status === VAULT_LOCKED ? t('manage.vault.locked') : t('manage.vault.notConnected')}</span>
                  </p>
                ))}
            </section>
          </>
        )}
      </aside>
      <div className="vault-detail">
        {mobile && <p className="muted-line vault-mobile-note">{t('manage.vault.mobileNote')}</p>}
        {error && (
          <p className="login-error" role="alert">
            {error}
          </p>
        )}
        {detailFragment ?? (
          <p className="vault-empty">{t('manage.vault.pick')}</p>
        )}
        {requestsBlock}
      </div>
      {dialog}
    </div>
  )
}
