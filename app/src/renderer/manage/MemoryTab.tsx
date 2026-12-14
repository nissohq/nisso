import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { adminErrorCode, adminErrorText, type MemoryDetail, type MemoryEntry } from '../../shared/admin'
import type { Lang } from '../../shared/i18n'
import { formatDate } from '../../shared/i18n/format'
import { useT } from '../i18n/I18nProvider'
import { ConfirmRow } from './ConfirmRow'
import { useManagedProfile } from './ManagedProfile'
import { useReportUnsaved } from './UnsavedEdits'
import { Btn, Group, Note, Row } from '../settings/ui'

const DEBOUNCE_MS = 200
const ROW_H = 44
const WINDOW_ABOVE = 300
const OVERSCAN = 6
const FALLBACK_VIEW_H = 600

const SOURCE_FILE: Record<string, string> = { memory: 'MEMORY.md', profile: 'USER.md' }
const sourceOf = (id: string): string => id.split(':')[1] ?? ''
const fmtDate = (ts: number | null, lang: Lang): string => (ts ? formatDate(new Date(ts * 1000), lang, 'short') : '')
/** "Dec 4", with the year when it is not this year (the Settings rows). */
const shortDate = (ts: number | null, lang: Lang): string => {
  if (!ts) return ''
  const d = new Date(ts * 1000)
  return formatDate(d, lang, d.getFullYear() === new Date().getFullYear() ? 'shortMonth' : 'shortYear')
}

/** The saved entry's new id: the entry of the same source whose label is the start of the saved text. */
function findSaved(rows: MemoryEntry[], source: string, text: string): string | null {
  const t = text.trim()
  let best: MemoryEntry[] = []
  let bestLen = 0
  for (const e of rows) {
    if (e.source !== source) continue
    const l = e.label.split('\n')[0].replace(/(…|\.\.\.)$/, '')
    if (!l.length || !t.startsWith(l)) continue
    if (l.length > bestLen) (best = [e], (bestLen = l.length))
    else if (l.length === bestLen) best.push(e)
  }
  return best.length === 1 ? best[0].id : null
}

const EMPTY: MemoryEntry[] = []

const CARD_PAGE = 100

/** `cards`: the Settings page look: one card of entries, an entry opens in place of the list. */
export function MemoryTab({ cards = false }: { cards?: boolean } = {}) {
  const { t, i18n } = useT()
  const lang = i18n.language as Lang
  const { profile } = useManagedProfile()
  const [data, setData] = useState<{ profile: string; rows: MemoryEntry[] } | null>(null)
  const entries = data?.profile === profile ? data.rows : EMPTY
  const [loaded, setLoaded] = useState(false)
  const [failed, setFailed] = useState(false)
  const [input, setInput] = useState('')
  const [q, setQ] = useState('')
  const [selId, setSelId] = useState<string | null>(null)
  const [editFirst, setEditFirst] = useState(false)
  const [searching, setSearching] = useState(false)
  const [confirmDel, setConfirmDel] = useState<string | null>(null)
  const [delBusy, setDelBusy] = useState(false)
  const [delErr, setDelErr] = useState<string | null>(null)
  const [shown, setShown] = useState(CARD_PAGE)
  const [scrollTop, setScrollTop] = useState(0)
  const [viewH, setViewH] = useState(FALLBACK_VIEW_H)
  const scroller = useRef<HTMLDivElement>(null)
  const gen = useRef(0)
  const profileRef = useRef(profile)
  profileRef.current = profile

  useEffect(() => {
    const t = setTimeout(() => setQ(input.trim().toLowerCase()), DEBOUNCE_MS)
    return () => clearTimeout(t)
  }, [input])

  /** Bound to the profile it was created for: a result that arrives after a profile switch is dropped (null). */
  const reload = useCallback(async (): Promise<MemoryEntry[] | null> => {
    if (profileRef.current !== profile) return null // an old-profile closure must not touch the current load
    const g = ++gen.current
    try {
      const r = await window.nisso.adminMemoryEntries(profile)
      if (g !== gen.current || profileRef.current !== profile) return null
      setData({ profile, rows: r ?? [] })
      setFailed(r === null) // null = fallback handlers: unavailable, not empty
      setLoaded(true)
      return r
    } catch {
      if (g === gen.current && profileRef.current === profile) (setData({ profile, rows: [] }), setFailed(true), setLoaded(true))
      return null
    }
  }, [profile])

  useEffect(() => {
    setLoaded(false)
    setFailed(false)
    setSelId(null)
    void reload()
  }, [reload])

  useEffect(() => {
    setScrollTop(0)
    if (scroller.current) scroller.current.scrollTop = 0
  }, [q, profile])

  useEffect(() => {
    const el = scroller.current
    if (!el) return
    if (el.clientHeight) setViewH(el.clientHeight)
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => el.clientHeight && setViewH(el.clientHeight))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const filtered = useMemo(() => entries.filter((e) => !q || e.label.toLowerCase().includes(q)), [entries, q])
  const current = entries.find((e) => e.id === selId) ?? null

  const windowed = filtered.length > WINDOW_ABOVE
  const first = windowed ? Math.max(0, Math.floor(scrollTop / ROW_H) - OVERSCAN) : 0
  const last = windowed ? Math.min(filtered.length, Math.ceil((scrollTop + viewH) / ROW_H) + OVERSCAN) : filtered.length
  const slice = filtered.slice(first, last)

  const onScroll = () => {
    const el = scroller.current
    if (!el) return
    setScrollTop(el.scrollTop)
    if (el.clientHeight) setViewH(el.clientHeight)
  }

  const afterWrite = async (kind: 'save' | 'delete', id: string, source: string, text: string) => {
    const rows = await reload()
    if (!rows) return
    if (kind === 'save') setSelId(findSaved(rows, source, text))
    // The user may have picked another entry while the delete ran: keep that one.
    else setSelId((cur) => (cur === id ? null : cur))
  }

  const row = (e: MemoryEntry) => (
    <li key={e.id} className="mem-row" style={windowed ? { height: ROW_H } : undefined} aria-current={e.id === selId ? 'true' : undefined}>
      <button type="button" className="mem-main" onClick={() => setSelId(e.id)}>
        <span className="sess-title">{e.label.split('\n')[0]}</span>
        <span className="mem-meta">
          <span className="mem-src">{SOURCE_FILE[e.source] ?? e.source}</span>
          <span>{fmtDate(e.timestamp, lang)}</span>
        </span>
      </button>
    </li>
  )

  if (cards) {
    if (current)
      return (
        <div className="st-detail">
          <button type="button" className="st-back" onClick={() => setSelId(null)}>
            {t('manage.memory.back')}
          </button>
          <MemoryDetailView
            key={`${profile}/${current.id}`}
            entry={current}
            profile={profile}
            startEditing={editFirst}
            onSaved={(text) => afterWrite('save', current.id, current.source, text)}
            onDeleted={() => afterWrite('delete', current.id, current.source, '')}
            onStale={() => void reload()}
          />
        </div>
      )
    return (
      <>
        {(searching || input) && (
          <input className="st-field" type="search" autoFocus value={input} placeholder={t('manage.search')} aria-label={t('manage.search')} onChange={(e) => setInput(e.target.value)} />
        )}
        {delErr && (
          <Note tone="bad" role="alert">
            {delErr}
          </Note>
        )}
        {failed ? (
          <Note>{t('common.unavailable')}</Note>
        ) : loaded && filtered.length === 0 ? (
          <Note>{q ? t('manage.noResults') : t('manage.memory.none')}</Note>
        ) : (
          <Group
            title={t('manage.memory.entries')}
            desc={t('manage.memory.entriesDesc')}
            action={
              !searching && !input ? (
                <button type="button" className="st-link" onClick={() => setSearching(true)}>
                  {t('manage.search')}
                </button>
              ) : undefined
            }
          >
            {filtered.slice(0, shown).map((e) => {
              const first = e.label.split('\n')[0]
              return (
                <div key={e.id} className="st-row">
                  <button
                    type="button"
                    className="st-row-btn st-row-text"
                    onClick={() => {
                      setEditFirst(false)
                      setSelId(e.id)
                    }}
                  >
                    <span className="st-row-label">{first}</span>
                    <span className="st-row-desc">{[SOURCE_FILE[e.source] ?? e.source, shortDate(e.timestamp, lang)].filter(Boolean).join(' · ')}</span>
                  </button>
                  <Btn
                    label={t('manage.memory.editFor', { name: first })}
                    onClick={() => {
                      setEditFirst(true)
                      setSelId(e.id)
                    }}
                  >
                    {t('manage.edit')}
                  </Btn>
                  <Btn danger label={t('manage.memory.deleteOne', { name: first })} disabled={delBusy} onClick={() => (setDelErr(null), setConfirmDel(e.id))}>
                    {t('common.delete')}
                  </Btn>
                  {confirmDel === e.id && (
                    <ConfirmRow
                      text={t('manage.memory.confirmDelete')}
                      onYes={() => {
                        setConfirmDel(null)
                        setDelBusy(true)
                        void window.nisso
                          .adminDeleteMemory(e.id, profile)
                          .then(() => afterWrite('delete', e.id, e.source, ''))
                          .catch((err) => {
                            setDelErr(adminErrorText(err) || t('manage.memory.deleteFailed'))
                            if (adminErrorCode(err) === 'notfound') void reload()
                          })
                          .finally(() => setDelBusy(false))
                      }}
                      onNo={() => setConfirmDel(null)}
                    />
                  )}
                </div>
              )
            })}
            {filtered.length > shown && (
              <Row label={t('manage.memory.more', { count: filtered.length - shown })}>
                <Btn onClick={() => setShown((n) => n + CARD_PAGE)}>{t('manage.memory.show')}</Btn>
              </Row>
            )}
          </Group>
        )}
      </>
    )
  }

  return (
    <div className="skills">
      <aside className="skills-list" aria-label={t('manage.memory.entries')}>
        <div className="sess-head">
          <input className="sess-search" type="search" value={input} placeholder={t('manage.search')} aria-label={t('manage.search')} onChange={(e) => setInput(e.target.value)} />
        </div>
        <div className="sess-scroll mem-scroll" ref={scroller} onScroll={onScroll}>
          {failed ? (
            <p className="muted-line sess-note">{t('common.unavailable')}</p>
          ) : loaded && filtered.length === 0 ? (
            <p className="muted-line sess-note">{q ? t('manage.noResults') : t('manage.memory.none')}</p>
          ) : (
            <ul className="sess-rows" style={windowed ? { paddingTop: first * ROW_H, paddingBottom: (filtered.length - last) * ROW_H } : undefined}>
              {slice.map(row)}
            </ul>
          )}
        </div>
      </aside>
      <div className="skills-detail">
        {current ? (
          <MemoryDetailView
            key={`${profile}/${current.id}`}
            entry={current}
            profile={profile}
            onSaved={(text) => afterWrite('save', current.id, current.source, text)}
            onDeleted={() => afterWrite('delete', current.id, current.source, '')}
            onStale={() => void reload()}
          />
        ) : (
          <p className="muted-line">{t('manage.memory.choose')}</p>
        )}
      </div>
    </div>
  )
}

function MemoryDetailView({ entry, profile, startEditing = false, onSaved, onDeleted, onStale }: { entry: MemoryEntry; profile: string; startEditing?: boolean; onSaved: (text: string) => Promise<void>; onDeleted: () => Promise<void>; onStale: () => void }) {
  const { t } = useT()
  const [doc, setDoc] = useState<MemoryDetail | null>(null)
  const [failed, setFailed] = useState(false)
  const [editing, setEditing] = useState(false)
  const [text, setText] = useState('')
  const [confirm, setConfirm] = useState<'save' | 'delete' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const gen = useRef(0)
  const alive = useRef(true)
  useEffect(() => () => void (alive.current = false), [])
  const id = entry.id
  useReportUnsaved(`memory:${profile}/${id}`, editing && !!doc && text !== doc.content)

  const load = useCallback(() => {
    const g = ++gen.current
    setFailed(false)
    return window.nisso
      .adminMemoryEntry(id, profile)
      .then((d) => g === gen.current && setDoc(d))
      .catch(() => g === gen.current && setFailed(true))
  }, [id, profile])

  useEffect(() => {
    setDoc(null)
    void load()
  }, [load])
  const started = useRef(false)
  useEffect(() => {
    if (!startEditing || !doc || started.current) return
    started.current = true
    setText(doc.content)
    setEditing(true)
  }, [startEditing, doc])

  const run = async (fn: () => Promise<void>, after: () => void | Promise<void>) => {
    setConfirm(null)
    setBusy(true)
    setError(null)
    try {
      await fn()
      await after() // profile-bound in the parent, so it is safe even when this detail is already gone
    } catch (e) {
      const m = adminErrorText(e)
      if (adminErrorCode(e) === 'notfound' || /elavult|stale/i.test(m)) onStale()
      if (alive.current) setError(m || t('manage.failed'))
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  const save = () =>
    run(
      () => window.nisso.adminSaveMemory(id, text, profile),
      async () => {
        if (alive.current) setEditing(false)
        await onSaved(text)
      }
    )
  const del = () =>
    run(
      () => window.nisso.adminDeleteMemory(id, profile),
      () => onDeleted()
    )

  return (
    <div className="skill-detail">
      <header className="skill-head">
        <h2 className="skill-title">{SOURCE_FILE[entry.source] ?? entry.source}</h2>
        {doc && !editing && (
          <>
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={() => {
                setText(doc.content)
                setError(null)
                setConfirm(null)
                setEditing(true)
              }}
            >
              {t('manage.edit')}
            </button>
            <button type="button" className="btn-ghost" disabled={busy} onClick={() => setConfirm('delete')}>
              {t('common.delete')}
            </button>
          </>
        )}
      </header>
      {error && (
        <p className="muted-line" role="alert">
          {error}
        </p>
      )}
      {failed ? (
        <p className="muted-line">{t('common.unavailable')}</p>
      ) : !doc ? null : editing ? (
        <>
          <textarea className="skill-editor" aria-label="Memory" value={text} spellCheck={false} onChange={(e) => setText(e.target.value)} />
          {confirm === 'save' ? (
            <ConfirmRow onYes={() => void save()} onNo={() => setConfirm(null)} />
          ) : (
            <div className="skill-actions">
              <button type="button" className="btn" disabled={busy || text === doc.content} onClick={() => setConfirm('save')}>
                {t('common.save')}
              </button>
              <button
                type="button"
                className="btn-ghost"
                disabled={busy}
                onClick={() => {
                  setEditing(false)
                  setError(null)
                }}
              >
                {t('common.cancel')}
              </button>
            </div>
          )}
        </>
      ) : (
        <>
          <p className="mem-content">{doc.content}</p>
          {confirm === 'delete' && <ConfirmRow onYes={() => void del()} onNo={() => setConfirm(null)} />}
        </>
      )}
    </div>
  )
}
