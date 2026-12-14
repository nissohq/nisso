import { useEffect, useMemo, useRef, useState } from 'react'
import { FACT_TYPES } from '../../../shared/hindsight'
import type { MemBank as HsBank, MemBucket as HsBucket, MemDailyLog, MemEntity as HsEntity, MemGraph as HsGraph, MemItem as HsMemory, MemStats as HsStats, MemViewInfo } from '../../../shared/memory-view'
import type { Lang } from '../../../shared/i18n'
import { formatDate, formatNumber, formatRelative } from '../../../shared/i18n/format'
import { useT } from '../../i18n/I18nProvider'
import { errorText } from '../../ui/errorText'
import { useManagedProfile } from '../ManagedProfile'
import { EntityMap } from './EntityMap'

type View = 'map' | 'list' | 'time' | 'daily'
const VIEWS: { id: View; labelKey: string }[] = [
  { id: 'map', labelKey: 'manage.hindsight.viewMap' },
  { id: 'list', labelKey: 'manage.hindsight.viewList' },
  { id: 'time', labelKey: 'manage.hindsight.viewTime' },
  { id: 'daily', labelKey: 'manage.memory.dailyLog' }
]
/** Labels of the known type keys: Hindsight's fact types and Nisso memory's tiers. An unknown key shows as is. */
export const TYPE_LABEL_KEYS: Record<string, string> = {
  world: 'manage.hindsight.type.world',
  experience: 'manage.hindsight.type.experience',
  observation: 'manage.hindsight.type.observation',
  hot: 'manage.memory.type.hot',
  warm: 'manage.memory.type.warm',
  cold: 'manage.memory.type.cold',
  shared: 'manage.memory.type.shared'
}
const hasKey = (o: Record<string, string>, k: string) => Object.prototype.hasOwnProperty.call(o, k)
/** The label of a type key (tier or fact type); an unknown key is shown as it is. */
export function typeLabel(t: (k: string) => string, key: string): string {
  return hasKey(TYPE_LABEL_KEYS, key) ? t(TYPE_LABEL_KEYS[key]) : key
}
/** The type keys of a stats record, known ones in their usual order first. */
export function typeKeys(byType: Record<string, number> | null | undefined, fallback: readonly string[] = FACT_TYPES): string[] {
  const keys = byType ? Object.keys(byType) : [...fallback]
  const order = Object.keys(TYPE_LABEL_KEYS)
  return keys.sort((a, b) => (order.indexOf(a) < 0 ? 99 : order.indexOf(a)) - (order.indexOf(b) < 0 ? 99 : order.indexOf(b)) || a.localeCompare(b))
}
const DENSITY = [
  { id: 150, labelKey: 'manage.hindsight.densityLow' },
  { id: 300, labelKey: 'manage.hindsight.densityMid' },
  { id: 600, labelKey: 'manage.hindsight.densityHigh' }
]
const PAGE = 50

/** Number, date and "ago" formatters bound to the UI language. */
function useFmt() {
  const { t, i18n } = useT()
  const lang = i18n.language as Lang
  return {
    fmtNum: (n: number) => formatNumber(n, lang),
    fmtDate: (iso: string | null) => (iso ? formatDate(new Date(iso), lang, 'shortYear') : ''),
    ago: (iso: string | null) => (iso ? formatRelative(new Date(iso), new Date(), lang, t) : '')
  }
}

const HINDSIGHT_INFO: MemViewInfo = { kind: 'hindsight', types: [...FACT_TYPES], dailyLog: false }

/** Read-only view of the active memory store (Nisso memory or a Hindsight server, through the mem* calls): an entity
 * map, the memory list, an ingestion timeline and, for Nisso memory, the daily log. */
export function MemoryView({ info = HINDSIGHT_INFO }: { info?: MemViewInfo } = {}) {
  const { t } = useT()
  const { fmtNum, ago } = useFmt()
  const { profile } = useManagedProfile()
  const [banks, setBanks] = useState<HsBank[] | null>(null)
  const [bank, setBank] = useState<string | null>(null)
  const [stats, setStats] = useState<HsStats | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [view, setView] = useState<View>('map')
  const [entity, setEntity] = useState<string | null>(null)

  useEffect(() => {
    let live = true
    setError(null)
    window.nisso
      .memBanks(profile)
      .then((r) => {
        if (!live) return
        setBanks(r.banks)
        const pick = r.banks.find((b) => b.id === r.defaultBank)?.id ?? r.banks.find((b) => b.id.includes(profile))?.id ?? r.banks[0]?.id ?? null
        setBank(pick)
      })
      .catch((e) => live && (setError(errorText(e)), setBanks([])))
    return () => {
      live = false
    }
  }, [profile])

  useEffect(() => {
    if (!bank) return
    let live = true
    setStats(null)
    setEntity(null)
    window.nisso.memStats(bank).then((s) => live && setStats(s)).catch(() => {})
    return () => {
      live = false
    }
  }, [bank])

  if (error) return <p className="muted-line bs-pad">{error}</p>
  if (!banks) return <p className="muted-line bs-pad">{t('common.loading')}</p>
  if (!bank) return <p className="muted-line bs-pad">{t('manage.hindsight.noBank')}</p>

  return (
    <div className="hs">
      <div className="hs-bar">
        <select className="sel sel-compact" aria-label={t('manage.hindsight.bank')} value={bank} onChange={(e) => setBank(e.target.value)}>
          {banks.map((b) => (
            <option key={b.id} value={b.id}>
              {b.name} · {fmtNum(b.factCount)}
            </option>
          ))}
        </select>
        {stats && (
          <div className="hs-stats" aria-label={t('manage.hindsight.summary')}>
            <span><b>{fmtNum(stats.memories)}</b> {t('manage.hindsight.statMemories')}</span>
            {typeKeys(stats.byType, info.types).map((k) => (
              <span key={k}>
                <b>{fmtNum(stats.byType[k] ?? 0)}</b> {typeLabel(t, k).toLowerCase()}
              </span>
            ))}
            <span><b>{fmtNum(stats.documents)}</b> {t('manage.hindsight.statDocuments')}</span>
            {stats.lastWriteAt && <span>{t('manage.hindsight.lastWrite', { when: ago(stats.lastWriteAt) })}</span>}
          </div>
        )}
        <span className="hs-spacer" />
        <div className="hs-views" role="tablist" aria-label={t('manage.hindsight.view')}>
          {VIEWS.filter((v) => v.id !== 'daily' || info.dailyLog).map((v) => (
            <button key={v.id} type="button" role="tab" aria-selected={view === v.id} className="tabbed-tab" onClick={() => setView(v.id)}>
              {t(v.labelKey)}
            </button>
          ))}
        </div>
      </div>
      <div className="hs-body">
        {view === 'map' ? (
          <MapView bank={bank} entity={entity} onEntity={setEntity} />
        ) : view === 'list' ? (
          <MemoryList bank={bank} types={typeKeys(stats?.byType, info.types)} />
        ) : view === 'daily' && info.dailyLog ? (
          <DailyLog bank={bank} />
        ) : (
          <Timeline bank={bank} types={typeKeys(stats?.byType, info.types)} />
        )}
      </div>
    </div>
  )
}

function MapView({ bank, entity, onEntity }: { bank: string; entity: string | null; onEntity: (id: string | null) => void }) {
  const { t } = useT()
  const { fmtNum } = useFmt()
  const [density, setDensity] = useState(300)
  const [graph, setGraph] = useState<HsGraph | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let live = true
    setGraph(null)
    setFailed(false)
    window.nisso
      .memGraph(bank, density, 1)
      .then((g) => live && setGraph(g))
      .catch(() => live && setFailed(true))
    return () => {
      live = false
    }
  }, [bank, density])
  return (
    <div className="hs-mapview">
      <div className="hs-mapcol">
        <div className="hs-subbar">
          <span className="muted-line">
            {graph ? t('manage.hindsight.mapSummary', { shown: graph.nodes.length, total: fmtNum(graph.totalEntities) }) : failed ? t('manage.hindsight.mapFailed') : t('manage.hindsight.mapLoading')}
          </span>
          <div className="hs-chips" role="radiogroup" aria-label={t('manage.hindsight.density')}>
            {DENSITY.map((d) => (
              <button key={d.id} type="button" role="radio" aria-checked={density === d.id} className="hs-chip" onClick={() => setDensity(d.id)}>
                {t(d.labelKey)}
              </button>
            ))}
          </div>
        </div>
        {graph && <EntityMap graph={graph} selected={entity} onSelect={onEntity} />}
      </div>
      {entity && <EntityPanel bank={bank} id={entity} onClose={() => onEntity(null)} />}
    </div>
  )
}

function EntityPanel({ bank, id, onClose }: { bank: string; id: string; onClose: () => void }) {
  const { t } = useT()
  const { fmtNum, fmtDate } = useFmt()
  const [e, setE] = useState<HsEntity | null>(null)
  const [items, setItems] = useState<HsMemory[] | null>(null)
  const [total, setTotal] = useState(0)
  useEffect(() => {
    let live = true
    setE(null)
    setItems(null)
    window.nisso.memEntity(bank, id).then((r) => live && setE(r)).catch(() => {})
    window.nisso
      .memItems(bank, { entityId: id, limit: 40 })
      .then((r) => live && (setItems(r.items), setTotal(r.total)))
      .catch(() => live && setItems([]))
    return () => {
      live = false
    }
  }, [bank, id])
  return (
    <aside className="hs-panel" aria-label={t('manage.hindsight.entityDetails')}>
      <button type="button" className="home-panel-close" aria-label={t('common.close')} title={t('common.close')} onClick={onClose}>
        ×
      </button>
      <h3 className="hs-panel-title">{e?.name ?? '…'}</h3>
      {e && (
        <p className="muted-line">
          {t('manage.hindsight.mentions', { count: e.mentions, n: fmtNum(e.mentions) })} · {fmtDate(e.firstSeen)} – {fmtDate(e.lastSeen)}
        </p>
      )}
      <h4 className="home-h hs-panel-h">{t('manage.hindsight.related')} {items ? `(${fmtNum(total)})` : ''}</h4>
      {items === null ? <p className="muted-line">{t('common.loading')}</p> : <MemoryRows items={items} />}
    </aside>
  )
}

function MemoryRows({ items }: { items: HsMemory[] }) {
  const { t } = useT()
  const { fmtDate } = useFmt()
  if (!items.length) return <p className="muted-line">{t('manage.noResults')}</p>
  return (
    <ul className="hs-mems">
      {items.map((m) => (
        <li key={m.id} className="hs-mem">
          <div className="hs-mem-text">{m.text}</div>
          <div className="hs-mem-meta">
            <span className={`hs-type hs-type-${m.type}`}>{typeLabel(t, m.type)}</span>
            {(m.when || m.date) && <span>{m.when ?? fmtDate(m.date)}</span>}
            {m.involving && <span>{m.involving}</span>}
          </div>
        </li>
      ))}
    </ul>
  )
}

function MemoryList({ bank, types }: { bank: string; types: string[] }) {
  const { t } = useT()
  const { fmtNum } = useFmt()
  const [input, setInput] = useState('')
  const [q, setQ] = useState('')
  const [type, setType] = useState<string>('all')
  const [items, setItems] = useState<HsMemory[] | null>(null)
  const [total, setTotal] = useState(0)
  const [busy, setBusy] = useState(false)
  const gen = useRef(0)
  useEffect(() => {
    const t = setTimeout(() => setQ(input.trim()), 300)
    return () => clearTimeout(t)
  }, [input])
  const load = (offset: number) => {
    const g = ++gen.current
    setBusy(true)
    window.nisso
      .memItems(bank, { q: q || undefined, type: type === 'all' ? undefined : type, limit: PAGE, offset })
      .then((r) => {
        if (g !== gen.current) return
        setItems((cur) => (offset ? [...(cur ?? []), ...r.items] : r.items))
        setTotal(r.total)
      })
      .catch(() => g === gen.current && setItems((cur) => cur ?? []))
      .finally(() => g === gen.current && setBusy(false))
  }
  useEffect(() => {
    setItems(null)
    load(0)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bank, q, type])
  return (
    <div className="hs-list">
      <div className="hs-subbar">
        <input className="sess-search hs-search" type="search" value={input} placeholder={t('manage.hindsight.searchMemories')} aria-label={t('manage.hindsight.searchMemoriesLabel')} onChange={(e) => setInput(e.target.value)} />
        <div className="hs-chips" role="radiogroup" aria-label={t('manage.hindsight.typeLabel')}>
          {['all', ...types].map((ty) => (
            <button key={ty} type="button" role="radio" aria-checked={type === ty} className="hs-chip" onClick={() => setType(ty)}>
              {ty === 'all' ? t('manage.hindsight.type.all') : typeLabel(t, ty)}
            </button>
          ))}
        </div>
        <span className="muted-line">{items ? t('manage.hindsight.hits', { count: total, n: fmtNum(total) }) : ''}</span>
      </div>
      <div className="hs-list-scroll">
        {items === null ? <p className="muted-line">{t('common.loading')}</p> : <MemoryRows items={items} />}
        {items && items.length < total && (
          <button type="button" className="btn-ghost hs-more" disabled={busy} onClick={() => load(items.length)}>
            {busy ? t('common.loading') : t('manage.hindsight.more')}
          </button>
        )}
      </div>
    </div>
  )
}

const PERIODS = [
  { id: '30d', days: 30 },
  { id: '90d', days: 90 }
]

function Timeline({ bank, types }: { bank: string; types: string[] }) {
  const { t } = useT()
  const { fmtNum, fmtDate } = useFmt()
  const [period, setPeriod] = useState('30d')
  const [buckets, setBuckets] = useState<HsBucket[] | null>(null)
  useEffect(() => {
    let live = true
    setBuckets(null)
    window.nisso.memTimeseries(bank, period).then((b) => live && setBuckets(b)).catch(() => live && setBuckets([]))
    return () => {
      live = false
    }
  }, [bank, period])
  const total = (b: HsBucket) => Object.values(b.counts).reduce((a, n) => a + n, 0)
  const max = useMemo(() => Math.max(1, ...(buckets ?? []).map(total)), [buckets])
  const sum = (k: string) => (buckets ?? []).reduce((a, b) => a + (b.counts[k] ?? 0), 0)
  return (
    <div className="hs-time">
      <div className="hs-subbar">
        <span className="muted-line">{t('manage.hindsight.daily')}</span>
        <div className="hs-chips" role="radiogroup" aria-label={t('manage.hindsight.period')}>
          {PERIODS.map((p) => (
            <button key={p.id} type="button" role="radio" aria-checked={period === p.id} className="hs-chip" onClick={() => setPeriod(p.id)}>
              {t('manage.hindsight.periodDays', { count: p.days })}
            </button>
          ))}
        </div>
      </div>
      {buckets === null ? (
        <p className="muted-line">{t('common.loading')}</p>
      ) : (
        <>
          <div className="hs-legend">
            {types.map((k) => (
              <span key={k}>
                <i className={`hs-dot hs-type-${k}`} /> {typeLabel(t, k)} <b>{fmtNum(sum(k))}</b>
              </span>
            ))}
          </div>
          <div className="hs-bars" role="img" aria-label={t('manage.hindsight.chartLabel')}>
            {buckets.map((b) => {
              const tot = total(b)
              const parts = types.map((k) => `${typeLabel(t, k).toLowerCase()} ${b.counts[k] ?? 0}`).join(', ')
              return (
                <div key={b.time} className="hs-barcol" title={t('manage.hindsight.barTitle', { date: fmtDate(b.time), total: fmtNum(tot), parts })}>
                  <div className="hs-stack" style={{ height: `${(tot / max) * 100}%` }}>
                    {[...types].reverse().map((k) => (
                      <span key={k} className={`hs-type-${k}`} style={{ flexGrow: b.counts[k] ?? 0 }} />
                    ))}
                  </div>
                </div>
              )
            })}
          </div>
          <div className="hs-axis">
            <span>{fmtDate(buckets[0]?.time ?? null)}</span>
            <span>{fmtDate(buckets[buckets.length - 1]?.time ?? null)}</span>
          </div>
        </>
      )}
    </div>
  )
}

/** Nisso memory's daily log: the dates on the left, that day's entries and digest on the right. */
function DailyLog({ bank }: { bank: string }) {
  const { t } = useT()
  const [dates, setDates] = useState<string[] | null>(null)
  const [date, setDate] = useState<string | null>(null)
  const [log, setLog] = useState<MemDailyLog | null>(null)
  useEffect(() => {
    let live = true
    window.nisso
      .memDailyLog(bank, date)
      .then((r) => {
        if (!live) return
        setDates(r.dates)
        setLog(r.log)
      })
      .catch(() => live && (setDates((d) => d ?? []), setLog(null)))
    return () => {
      live = false
    }
  }, [bank, date])
  if (dates === null) return <p className="muted-line">{t('common.loading')}</p>
  if (!dates.length) return <p className="muted-line">{t('manage.memory.noDailyLog')}</p>
  const entries = log?.entries.filter((e) => e.kind === 'entry') ?? []
  const digest = log?.entries.find((e) => e.kind === 'digest') ?? null
  return (
    <div className="hs-mapview">
      <ul className="hs-mems hs-daily-dates" aria-label={t('manage.memory.dailyDates')}>
        {dates.map((d) => (
          <li key={d}>
            <button type="button" className="hs-chip" aria-pressed={(log?.date ?? null) === d} onClick={() => setDate(d)}>
              {d}
            </button>
          </li>
        ))}
      </ul>
      <div className="hs-list-scroll">
        <h4 className="home-h hs-panel-h">{log?.date}</h4>
        <ul className="hs-mems">
          {entries.map((e, i) => (
            <li key={i} className="hs-mem">
              <div className="hs-mem-text">{e.content}</div>
              <div className="hs-mem-meta">
                <span>{e.time}</span>
              </div>
            </li>
          ))}
        </ul>
        <h4 className="home-h hs-panel-h">{t('manage.memory.digest')}</h4>
        {digest ? <p className="hs-mem-text">{digest.content}</p> : <p className="muted-line">{t('manage.memory.noDigest')}</p>}
      </div>
    </div>
  )
}
