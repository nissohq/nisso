import { Plus, Search } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { BOT_GROUP_LABEL_KEYS } from '../../../shared/bots'
import { readJson, writeJson } from '../../sessions/lastSession'
import { useNav } from '../../shell/Nav'
import { openBotCreate } from '../create/events'
import { BotRow } from './BotRow'
import { groupRows, matchesSearch, passesFilter, type BotFilter, type BotRowData } from './botRows'
import { OverviewPanel } from './OverviewPanel'
import { useBotRows } from './useBotRows'
import './bots-list.css'
import type { Lang } from '../../../shared/i18n'
import { formatTime } from '../../../shared/i18n/format'
import { useT } from '../../i18n/I18nProvider'

const BOT_KEY = 'nisso.lastBot'

const FILTERS: { id: BotFilter; labelKey: string }[] = [
  { id: 'all', labelKey: 'bots.list.filter.all' },
  { id: 'working', labelKey: 'bots.list.filter.working' },
  { id: 'stuck', labelKey: 'bots.list.filter.stuck' },
  { id: 'waiting', labelKey: 'bots.list.filter.waiting' }
]

const hhmm = (ms: number, lang: Lang): string => formatTime(new Date(ms), lang, '2-digit')

/** Bots: bots grouped by state, with the overview panel of the selected bot on the right. */
export function BotsListPage() {
  const { t, i18n } = useT()
  const nav = useNav()
  const { rows, loaded, failed, lastOkAt, retry, setBotHidden } = useBotRows()
  const [filter, setFilter] = useState<BotFilter>('all')
  const [query, setQuery] = useState('')
  const [manage, setManage] = useState(false)
  const [showHidden, setShowHidden] = useState(false)
  const [selected, setSelected] = useState<string | null>(() => readJson<string | null>(BOT_KEY, null))

  const pick = (name: string | null) => {
    setSelected(name)
    if (name) writeJson(BOT_KEY, name)
  }
  const current = selected ? rows.find((r) => r.name === selected) ?? null : null

  useEffect(() => {
    if (!current) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      // An open menu, question or dialog (⋯, pause, wizard, delete) takes this Esc; the panel stays.
      if (document.querySelector('[aria-modal="true"], [role="menu"], [role="alertdialog"], [role="dialog"]')) return
      const el = e.target as HTMLElement | null
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')) return
      setSelected(null)
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [current])

  const counts = useMemo(
    () => ({
      all: rows.length,
      working: rows.filter((r) => r.group === 'working').length,
      stuck: rows.filter((r) => r.group === 'stuck').length,
      waiting: rows.filter((r) => r.waiting > 0).length
    }),
    [rows]
  )

  const shown = useMemo(() => rows.filter((r) => passesFilter(r, filter) && matchesSearch(r, query)), [rows, filter, query])
  const visible = shown.filter((r) => !r.hidden)
  const hidden = shown.filter((r) => r.hidden)
  const groups = useMemo(() => groupRows(visible), [visible])
  const offline = failed

  const row = (r: BotRowData, tag = false) => (
    <BotRow
      key={r.name}
      row={r}
      selected={current?.name === r.name}
      manage={manage}
      offline={offline}
      hiddenTag={tag}
      onPick={() => pick(r.name)}
      onChat={() => nav.openSession('', r.name)}
      onToggleHidden={() => setBotHidden(r.name, !r.hidden)}
    />
  )

  const inSidebar = rows.filter((r) => !r.hidden).length

  return (
    <div className="bl">
      <div className="bl-main">
        <div className="bl-head">
          <h1 className="bl-title">{t('bots.list.title')}</h1>
          <span className="bl-count">{`${t('bots.list.count', { count: rows.length })} · ${offline ? t('bots.list.offline') : t('bots.list.working', { count: counts.working })}`}</span>
          <span className="bl-spacer" />
          <label className="bl-search">
            <Search size={13} strokeWidth={2} aria-hidden="true" />
            <input value={query} placeholder={t('bots.list.search')} aria-label={t('bots.list.search')} onChange={(e) => setQuery(e.target.value)} />
          </label>
          <button type="button" className={manage ? 'btn bl-done' : 'bl-btn'} onClick={() => setManage((m) => !m)}>
            {manage ? t('bots.list.done') : t('bots.list.manage')}
          </button>
          {/* Bots error: offline there is no New bot at all (the bots cannot be written). */}
          {!manage && !offline && (
            <button type="button" className="btn bl-add" onClick={openBotCreate}>
              <Plus size={13} strokeWidth={2.4} aria-hidden="true" />
              {t('bots.wizard.title')}
            </button>
          )}
        </div>
        {!manage && (
          <div role="tablist" aria-label={t('bots.list.filterLabel')} className="bl-chips">
            {FILTERS.map((f) => (
              <button key={f.id} type="button" role="tab" className="bl-chip" aria-selected={filter === f.id} onClick={() => setFilter(f.id)}>
                {t(f.labelKey)} <span>{counts[f.id]}</span>
              </button>
            ))}
          </div>
        )}
        {offline && (
          <div role="alert" className="bl-offline">
            <span>
              {t('bots.list.unreachable')}
              {lastOkAt ? ` ${t('bots.list.lastKnown', { time: hhmm(lastOkAt, i18n.language as Lang) })}` : ''}
            </span>
            <button type="button" className="bl-btn" onClick={retry}>
              {t('bots.progress.retry')}
            </button>
          </div>
        )}
        {manage && (
          <p className="bl-hint">
            {t('bots.list.manageHint')}
          </p>
        )}
        <div className="bl-scroll">
          {manage ? (
            <section className="bl-group">
              <div className="bl-group-head">
                {t('bots.list.inSidebar')} <small>{`· ${inSidebar} / ${rows.length}`}</small>
              </div>
              <div className="bl-card">{rows.filter((r) => matchesSearch(r, query)).map((r) => row(r))}</div>
            </section>
          ) : (
            <>
              {groups.map((g) => (
                <section key={g.group} className="bl-group" aria-label={t(BOT_GROUP_LABEL_KEYS[g.group])}>
                  <div className="bl-group-head">
                    {t(BOT_GROUP_LABEL_KEYS[g.group])} <small>{`· ${g.rows.length}`}</small>
                  </div>
                  <div className="bl-card">{g.rows.map((r) => row(r))}</div>
                </section>
              ))}
              {showHidden && hidden.length > 0 && (
                <section className="bl-group" aria-label={t('bots.list.hiddenGroup')}>
                  <div className="bl-group-head">
                    {t('bots.list.hiddenGroup')} <small>{`· ${hidden.length}`}</small>
                    <span className="bl-spacer" />
                    <button type="button" className="bl-link" onClick={() => setShowHidden(false)}>
                      {t('bots.list.collapse')}
                    </button>
                  </div>
                  <span className="bl-group-note">{t('bots.list.hiddenNote')}</span>
                  <div className="bl-card">{hidden.map((r) => row(r, true))}</div>
                </section>
              )}
              {!showHidden && hidden.length > 0 && (
                <button type="button" className="bl-more" onClick={() => setShowHidden(true)}>
                  ▸ {t('bots.list.showHidden', { count: hidden.length })}
                </button>
              )}
              {groups.length === 0 && hidden.length === 0 && loaded && <div className="bl-empty">{rows.length === 0 ? t('bots.list.empty') : t('bots.list.noMatch')}</div>}
              {!offline && (
                <button type="button" className="bl-new" onClick={openBotCreate}>
                  <span className="bl-new-plus" aria-hidden="true">
                    +
                  </span>
                  <span className="bl-new-text">
                    <b>{t('bots.wizard.title')}</b>
                    <span>{t('bots.list.newHint')}</span>
                  </span>
                </button>
              )}
            </>
          )}
        </div>
      </div>
      {current && !manage && !offline && <OverviewPanel key={current.name} row={current} onClose={() => setSelected(null)} />}
    </div>
  )
}
