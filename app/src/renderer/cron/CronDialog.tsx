import { ChevronRight, Clock, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { TFunction } from 'i18next'
import { adminErrorText, type AdminProfile } from '../../shared/admin'
import type { CronJob, CronJobInput, DeliveryTarget } from '../../shared/cron'
import type { Lang } from '../../shared/i18n'
import { useT } from '../i18n/I18nProvider'
import { useManagedProfile } from '../manage/ManagedProfile'
import { profileLabel } from '../manage/ProfileSelect'
import { ProjectPicker } from '../projects/ProjectPicker'
import { refreshProjects, useProjects } from '../projects/useProjects'
import { buildCron, describePick, nextOccurrences, parsePick, type SchedulePick } from './cronExpr'
import { hhmm, shortDate, WEEKDAY_SHORT_KEYS, weekdayOf } from './dateLabels'
import './cron.css'

const KINDS: { id: SchedulePick['kind']; labelKey: string }[] = [
  { id: 'minutes', labelKey: 'cron.dialog.kind.minutes' },
  { id: 'hourly', labelKey: 'cron.dialog.kind.hourly' },
  { id: 'daily', labelKey: 'cron.dialog.kind.daily' },
  { id: 'weekly', labelKey: 'cron.dialog.kind.weekly' },
  { id: 'monthly', labelKey: 'cron.dialog.kind.monthly' },
  { id: 'custom', labelKey: 'cron.dialog.kind.custom' }
]
/** Monday first; values are cron weekday numbers (0 = Sunday). */
const DAYS: number[] = [1, 2, 3, 4, 5, 6, 0]

/** The prompt of a template is prefilled text the user may edit; it is written in the UI language. */
const TEMPLATES: { labelKey: string; promptKey: string; pick: SchedulePick }[] = [
  { labelKey: 'cron.dialog.tpl.morning', promptKey: 'cron.dialog.tpl.morningPrompt', pick: { kind: 'daily', time: '08:00' } },
  { labelKey: 'cron.dialog.tpl.weekly', promptKey: 'cron.dialog.tpl.weeklyPrompt', pick: { kind: 'weekly', days: [1], time: '09:00' } },
  { labelKey: 'cron.dialog.tpl.watch', promptKey: 'cron.dialog.tpl.watchPrompt', pick: { kind: 'minutes', every: 15 } }
]

/** Name suggestion: the first four words of the prompt, ASCII-folded, joined with hyphens. */
export function suggestName(prompt: string): string {
  return prompt
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean)
    .slice(0, 4)
    .join('-')
}

const defaultPick = (kind: SchedulePick['kind'], prev: SchedulePick): SchedulePick => {
  const time = 'time' in prev ? prev.time : '09:00'
  switch (kind) {
    case 'minutes': return { kind, every: 15 }
    case 'hourly': return { kind, minute: 0 }
    case 'daily': return { kind, time }
    case 'weekly': return { kind, days: [1], time }
    case 'monthly': return { kind, day: 1, time }
    case 'custom': return { kind, expr: buildCron(prev) }
  }
}

function nextText(expr: string, t: TFunction, lang: Lang): string {
  const ds = nextOccurrences(expr, new Date(), 3)
  if (ds.length === 0) return ''
  const short = (d: Date) => shortDate(d.getTime(), lang)
  const first = ds[0]
  const sameDay = ds.every((d) => d.toDateString() === first.toDateString())
  const rest = ds.slice(1).map((d) => (sameDay ? hhmm(d.getTime(), lang) : short(d)))
  const at = t('cron.dialog.fireAt', { date: short(first), weekday: weekdayOf(first.getTime(), lang), time: hhmm(first.getTime(), lang) })
  return rest.length ? t('cron.dialog.nextThen', { first: at, rest: rest.join(', ') }) : t('cron.dialog.next', { first: at })
}

/** "New routine" / edit dialog: templates, name, prompt, schedule buttons with live preview, delivery, advanced. */
export function CronDialog({ job, projectId, onClose, onSaved }: { job?: CronJob; /** A new job begins with this project. */ projectId?: string; onClose(): void; onSaved(): void }) {
  const { t, i18n } = useT()
  const lang = i18n.language as Lang
  const edit = !!job
  const { profile: active } = useManagedProfile()
  const [profile, setProfile] = useState(job?.profile ?? active)
  const [profiles, setProfiles] = useState<AdminProfile[]>([])
  const [targets, setTargets] = useState<DeliveryTarget[]>([])
  const [name, setName] = useState(job?.name ?? '')
  const [nameTouched, setNameTouched] = useState(edit)
  const [prompt, setPrompt] = useState(job?.prompt ?? '')
  const [pick, setPick] = useState<SchedulePick>(() => (job ? parsePick(job.schedule?.expr || job.schedule_display) : { kind: 'daily', time: '09:00' }))
  const [deliver, setDeliver] = useState('local')
  const [deliverTouched, setDeliverTouched] = useState(false)
  const [runNow, setRunNow] = useState(false)
  const [advanced, setAdvanced] = useState(false)
  const [model, setModel] = useState('')
  const [provider, setProvider] = useState('')
  const [skills, setSkills] = useState('')
  const [timezone, setTimezone] = useState('')
  const [repeat, setRepeat] = useState('')
  const { enabled: hasProjects, byId, jobIn } = useProjects()
  // Undefined: it is not known, so it cannot be changed here either.
  const current = job ? jobIn(job.profile, job.id) : (projectId ?? null)
  const [picked, setPicked] = useState<{ id: string | null } | null>(null)
  const project = byId(picked ? picked.id : current)?.id ?? null
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [done, setDone] = useState(false)
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    let live = true
    Promise.resolve()
      .then(() => window.nisso.adminProfiles())
      .then((r) => live && setProfiles(r ?? []))
      .catch(() => {})
    return () => {
      live = false
    }
  }, [])
  useEffect(() => {
    let live = true
    Promise.resolve()
      .then(() => window.nisso.cronDeliveryTargets(profile))
      .then((r) => live && setTargets(r ?? []))
      .catch(() => live && setTargets([]))
    return () => {
      live = false
    }
  }, [profile])
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // One that closed a list in here is not for the dialog.
      if (e.key === 'Escape' && !e.defaultPrevented) onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])
  useEffect(() => ref.current?.focus(), [])

  const expr = buildCron(pick)
  const initialExpr = useMemo(() => (job ? buildCron(parsePick(job.schedule?.expr || job.schedule_display)) : ''), [job])
  const preview = useMemo(() => nextText(expr, t, lang), [expr, t, lang])
  const title = edit ? t('cron.dialog.editTitle') : t('cron.dialog.newTitle')

  const setPrompting = (v: string) => {
    setPrompt(v)
    if (!nameTouched) setName(suggestName(v))
  }
  const patch = (p: Partial<SchedulePick>) => setPick((cur) => ({ ...cur, ...p }) as SchedulePick)
  const known = profiles.some((p) => p.name === profile)

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (busy) return
    if (done) return onClose()
    if (!expr) return setError(t('cron.dialog.errSchedule'))
    if (pick.kind === 'weekly' && pick.days.length === 0) return setError(t('cron.dialog.errDay'))
    if (!prompt.trim()) return setError(t('cron.dialog.errPrompt'))
    setError(null)
    setBusy(true)
    const extra: Partial<CronJobInput> = {
      ...(model.trim() && { model: model.trim() }),
      ...(provider.trim() && { provider: provider.trim() }),
      ...(timezone.trim() && { timezone: timezone.trim() }),
      ...(skills.trim() && { skills: skills.split(',').map((x) => x.trim()).filter(Boolean) }),
      ...(repeat.trim() && Number(repeat) > 0 && { repeat: Number(repeat) })
    }
    try {
      if (job) {
        await window.nisso.cronUpdate(job.id, { ...(expr !== initialExpr && { schedule: expr }), name: name.trim() || undefined, prompt, ...(deliverTouched && { deliver }), ...extra }, job.profile)
        if (hasProjects && picked && current !== undefined && project !== (byId(current)?.id ?? null)) {
          try {
            await window.nisso.projectLink({ kind: 'job', key: `${job.profile}/${job.id}` }, project)
            await refreshProjects()
          } catch (err) {
            onSaved()
            setError(adminErrorText(err) ? t('cron.dialog.linkFailedWhy', { why: adminErrorText(err) }) : t('cron.dialog.linkFailed'))
            return
          }
        }
        onSaved()
        onClose()
        return
      }
      const input = { schedule: expr, name: name.trim() || undefined, prompt, deliver, ...extra }
      const created = await (project ? window.nisso.cronCreate(input, profile, project) : window.nisso.cronCreate(input, profile))
      onSaved()
      const failed = created.notLinked ? [t('cron.dialog.createdNotLinked')] : []
      if (runNow) {
        try {
          await window.nisso.cronTrigger(created.id, profile)
        } catch (err) {
          failed.push(adminErrorText(err) ? t('cron.dialog.createdNotRunWhy', { why: adminErrorText(err) }) : t('cron.dialog.createdNotRun'))
        }
      }
      if (!failed.length) return onClose()
      setDone(true)
      setError(failed.join(' '))
    } catch (err) {
      setError(adminErrorText(err) || t('cron.dialog.failed'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="cd-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="cd" role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} ref={ref}>
        <form onSubmit={submit}>
          <div className="cd-head">
            <h1>{title}</h1>
            <button type="button" className="cd-x" aria-label={t('common.close')} onClick={onClose}>
              <X size={16} aria-hidden="true" />
            </button>
          </div>
          <div className="cd-body">
            {!edit && (
              <div className="cd-tmpls">
                <span className="cd-muted">{t('cron.dialog.templates')}</span>
                {TEMPLATES.map((tpl) => (
                  <button
                    key={tpl.labelKey}
                    type="button"
                    className="cd-chip"
                    onClick={() => {
                      setPick(tpl.pick)
                      if (!prompt.trim()) setPrompting(t(tpl.promptKey))
                    }}
                  >
                    {t(tpl.labelKey)}
                  </button>
                ))}
              </div>
            )}
            <label className="cd-field">
              <span className="cd-lab">{t('cron.dialog.name')}{!nameTouched && name && <span className="cd-muted"> · {t('cron.dialog.nameSuggested')}</span>}</span>
              <input className="cd-inp" value={name} onChange={(e) => { setName(e.target.value); setNameTouched(true) }} />
            </label>
            <label className="cd-field">
              <span className="cd-lab">{t('cron.dialog.prompt')}</span>
              <textarea className="cd-ta" rows={4} value={prompt} onChange={(e) => setPrompting(e.target.value)} />
            </label>

            <div className="cd-when">
              <span className="cd-lab">{t('cron.dialog.when')}</span>
              <div className="cd-seg" role="group" aria-label={t('cron.dialog.kindLabel')}>
                {KINDS.map((k) => (
                  <button key={k.id} type="button" className={pick.kind === k.id ? 'on' : ''} aria-pressed={pick.kind === k.id} onClick={() => pick.kind !== k.id && setPick(defaultPick(k.id, pick))}>
                    {t(k.labelKey)}
                  </button>
                ))}
              </div>
              <div className="cd-row">
                {pick.kind === 'minutes' && (
                  <label className="cd-inline">
                    <span>{t('cron.dialog.everyMinutes')}</span>
                    <input className="cd-inp cd-narrow" type="number" min={1} max={59} aria-label={t('cron.dialog.minutes')} value={pick.every} onChange={(e) => patch({ every: Math.min(59, Math.max(1, Number(e.target.value) || 1)) })} />
                  </label>
                )}
                {pick.kind === 'hourly' && (
                  <label className="cd-inline">
                    <span>{t('cron.dialog.atMinute')}</span>
                    <input className="cd-inp cd-narrow" type="number" min={0} max={59} aria-label={t('cron.dialog.minute')} value={pick.minute} onChange={(e) => patch({ minute: Math.min(59, Math.max(0, Number(e.target.value) || 0)) })} />
                  </label>
                )}
                {pick.kind === 'weekly' && (
                  <div className="cd-days" role="group" aria-label={t('cron.dialog.days')}>
                    {DAYS.map((d) => {
                      const on = pick.days.includes(d)
                      return (
                        <button key={d} type="button" className={`cd-day${on ? ' on' : ''}`} aria-pressed={on} onClick={() => patch({ days: on ? pick.days.filter((x) => x !== d) : [...pick.days, d] })}>
                          {t(WEEKDAY_SHORT_KEYS[d])}
                        </button>
                      )
                    })}
                  </div>
                )}
                {pick.kind === 'monthly' && (
                  <label className="cd-inline">
                    <span>{t('cron.dialog.monthDayPre')}</span>
                    <input className="cd-inp cd-narrow" type="number" min={1} max={31} aria-label={t('cron.dialog.day')} value={pick.day} onChange={(e) => patch({ day: Math.min(31, Math.max(1, Number(e.target.value) || 1)) })} />
                    <span>{t('cron.dialog.monthDayPost')}</span>
                  </label>
                )}
                {(pick.kind === 'daily' || pick.kind === 'weekly' || pick.kind === 'monthly') && (
                  <label className="cd-inline">
                    <span>{t('cron.dialog.time')}</span>
                    <input className="cd-inp cd-time" type="time" aria-label={t('cron.dialog.timeLabel')} value={pick.time} onChange={(e) => patch({ time: e.target.value || '00:00' })} />
                  </label>
                )}
                {pick.kind === 'custom' && (
                  <input className="cd-inp cd-mono" aria-label={t('cron.dialog.expr')} placeholder="0 9 * * 1-5" value={pick.expr} onChange={(e) => patch({ expr: e.target.value })} />
                )}
              </div>
              <div className="cd-preview">
                <Clock size={14} aria-hidden="true" />
                <b>{describePick(pick, t, lang)}</b>
                {preview && <span className="cd-muted">· {preview}</span>}
                <code className="cd-code">{expr}</code>
              </div>
            </div>

            {hasProjects && current !== undefined && (
              <div className="cd-field">
                <span className="cd-lab">{t('projects.pick')}</span>
                <ProjectPicker isField allowNone value={project} onChange={(id) => setPicked({ id })} />
                <span className="cd-muted">{t('cron.dialog.projectHint')}</span>
              </div>
            )}

            <div className="cd-grid">
              <label className="cd-field">
                <span className="cd-lab">{t('cron.dialog.deliver')}</span>
                <select className="cd-inp" value={deliver} onChange={(e) => { setDeliver(e.target.value); setDeliverTouched(true) }}>
                  {!targets.some((t) => t.id === 'local') && <option value="local">local</option>}
                  {targets.map((t) => (
                    <option key={t.id} value={t.id}>{t.name || t.id}</option>
                  ))}
                </select>
              </label>
              <label className="cd-field">
                <span className="cd-lab">{t('cron.dialog.who')}</span>
                <select className="cd-inp" value={profile} disabled={edit} onChange={(e) => setProfile(e.target.value)}>
                  {!known && <option value={profile}>{profile}</option>}
                  {profiles.map((p) => (
                    <option key={p.name} value={p.name}>{profileLabel(p)}</option>
                  ))}
                </select>
              </label>
            </div>
            <button type="button" className="cd-adv" aria-expanded={advanced} onClick={() => setAdvanced((a) => !a)}>
              <ChevronRight size={13} aria-hidden="true" style={{ transform: advanced ? 'rotate(90deg)' : undefined }} /> {t('cron.dialog.advanced')}
            </button>
            {advanced && (
              <div className="cd-grid">
                <label className="cd-field"><span className="cd-lab">{t('cron.dialog.model')}</span><input className="cd-inp" value={model} onChange={(e) => setModel(e.target.value)} /></label>
                <label className="cd-field"><span className="cd-lab">{t('cron.dialog.provider')}</span><input className="cd-inp" value={provider} onChange={(e) => setProvider(e.target.value)} /></label>
                <label className="cd-field"><span className="cd-lab">{t('cron.dialog.skills')}</span><input className="cd-inp" value={skills} onChange={(e) => setSkills(e.target.value)} /></label>
                <label className="cd-field"><span className="cd-lab">{t('cron.dialog.timezone')}</span><input className="cd-inp" placeholder={Intl.DateTimeFormat().resolvedOptions().timeZone} value={timezone} onChange={(e) => setTimezone(e.target.value)} /></label>
                <label className="cd-field"><span className="cd-lab">{t('cron.dialog.repeat')}</span><input className="cd-inp" type="number" min={1} value={repeat} onChange={(e) => setRepeat(e.target.value)} /></label>
              </div>
            )}
            {error && <div className="cron-error" role="alert">{error}</div>}
          </div>
          <div className="cd-foot">
            {!edit && !done ? (
              <label className="cd-run">
                <input type="checkbox" checked={runNow} onChange={(e) => setRunNow(e.target.checked)} />
                {t('cron.dialog.runNow')}
              </label>
            ) : (
              <span className="cd-run" />
            )}
            {!done && <button type="button" className="cd-btn" onClick={onClose}>{t('common.cancel')}</button>}
            <button type="submit" className="cd-btn pri" disabled={busy}>{done ? t('common.close') : edit ? t('common.save') : t('cron.dialog.create')}</button>
          </div>
        </form>
      </div>
    </div>
  )
}
