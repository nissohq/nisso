import { Lock } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { adminErrorCode, adminErrorText, type AdminSkill, type SkillContent } from '../../shared/admin'
import type { Lang } from '../../shared/i18n'
import { useT } from '../i18n/I18nProvider'
import { Markdown } from '../ui/Markdown'
import { ConfirmRow } from './ConfirmRow'
import { useManagedProfile } from './ManagedProfile'
import { useReportUnsaved } from './UnsavedEdits'
import { Group, Note, Switch } from '../settings/ui'

const DEBOUNCE_MS = 200
/** Internal bucket for skills without a category (shown as `manage.skills.other`). */
const OTHER = '\u0000other'
const EMPTY: AdminSkill[] = []

/** The YAML frontmatter is metadata, not text: shown in the editor, hidden in the rendered view. */
const stripFrontmatter = (md: string): string => md.replace(/^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, '').replace(/^\s+/, '')

function group(skills: AdminSkill[], lang: Lang): [string, AdminSkill[]][] {
  const by = new Map<string, AdminSkill[]>()
  for (const s of skills) {
    const c = s.category?.trim() || OTHER
    by.set(c, [...(by.get(c) ?? []), s])
  }
  return [...by.entries()].sort(([a], [b]) => (a === OTHER ? 1 : b === OTHER ? -1 : a.localeCompare(b, lang)))
}

/** `cards`: the Settings page look: grouped card rows, and a skill opens in place of the list. */
export function SkillsTab({ cards = false }: { cards?: boolean } = {}) {
  const { t, i18n } = useT()
  const lang = i18n.language as Lang
  const { profile } = useManagedProfile()
  // Rows carry the profile they were loaded for: after a profile switch the old rows are never shown or clickable.
  const [data, setData] = useState<{ profile: string; rows: AdminSkill[] } | null>(null)
  const skills = data?.profile === profile ? data.rows : EMPTY
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set())
  const [loaded, setLoaded] = useState(false)
  const [failed, setFailed] = useState(false)
  const [input, setInput] = useState('')
  const [q, setQ] = useState('')
  const [selected, setSelected] = useState<string | null>(null)
  const [searching, setSearching] = useState(false)
  const [toggleError, setToggleError] = useState<string | null>(null)
  const gen = useRef(0)

  useEffect(() => {
    const t = setTimeout(() => setQ(input.trim().toLowerCase()), DEBOUNCE_MS)
    return () => clearTimeout(t)
  }, [input])

  useEffect(() => {
    const g = ++gen.current
    setLoaded(false)
    setFailed(false)
    setSelected(null)
    setToggleError(null)
    setPending(new Set())
    window.nisso
      .adminSkills(profile)
      .then((r) => g === gen.current && (setData({ profile, rows: r ?? [] }), setFailed(r === null), setLoaded(true)))
      .catch(() => g === gen.current && (setData({ profile, rows: [] }), setFailed(true), setLoaded(true)))
  }, [profile])

  const toggle = (s: AdminSkill) => {
    if (pending.has(s.name)) return
    const g = gen.current
    const prev = s.enabled
    const next = !prev
    setToggleError(null)
    const set = (v: boolean) =>
      setData((d) => (d && d.profile === profile ? { ...d, rows: d.rows.map((x) => (x.name === s.name ? { ...x, enabled: v } : x)) } : d))
    const mark = (on: boolean) =>
      setPending((p) => {
        const n = new Set(p)
        if (on) n.add(s.name)
        else n.delete(s.name)
        return n
      })
    set(next)
    mark(true)
    window.nisso
      .adminSetSkillEnabled(s.name, next, profile)
      .catch((e) => {
        if (g !== gen.current) return // the profile changed meanwhile: the new list is not ours to touch
        set(prev)
        setToggleError(adminErrorText(e) || t('manage.failed'))
      })
      .finally(() => g === gen.current && mark(false))
  }

  const groups = useMemo(
    () => group(skills.filter((s) => !q || s.name.toLowerCase().includes(q) || (s.description ?? '').toLowerCase().includes(q)), lang),
    [skills, q, lang]
  )
  const catTitle = (cat: string): string => (cat === OTHER ? t('manage.skills.other') : cat)
  const current = skills.find((s) => s.name === selected) ?? null

  if (cards) {
    if (current)
      return (
        <div className="st-detail">
          <button type="button" className="st-back" onClick={() => setSelected(null)}>
            {t('manage.skills.back')}
          </button>
          <SkillDetail key={`${profile}/${current.name}`} skill={current} profile={profile} />
        </div>
      )
    return (
      <>
        {(searching || input) && (
          <input className="st-field" type="search" autoFocus value={input} placeholder={t('manage.search')} aria-label={t('manage.search')} onChange={(e) => setInput(e.target.value)} />
        )}
        {toggleError && (
          <Note tone="bad" role="alert">
            {toggleError}
          </Note>
        )}
        {failed ? (
          <Note>{t('common.unavailable')}</Note>
        ) : loaded && groups.length === 0 ? (
          <Note>{q ? t('manage.noResults') : t('manage.skills.none')}</Note>
        ) : (
          groups.map(([cat, rows], gi) => (
            <Group
              key={cat}
              title={catTitle(cat)}
              action={
                gi === 0 && !searching && !input ? (
                  <button type="button" className="st-link" onClick={() => setSearching(true)}>
                    {t('manage.search')}
                  </button>
                ) : undefined
              }
            >
              {rows.map((s) => (
                <div key={s.name} className="st-row" aria-current={s.name === selected ? 'true' : undefined}>
                  <button type="button" className="st-row-btn st-row-text" onClick={() => setSelected(s.name)}>
                    <span className="st-row-label">{s.name}</span>
                    {s.description && <span className="st-row-desc">{s.description}</span>}
                  </button>
                  <span className="st-meta">{s.usage}×{s.locked ? ` · ${t('manage.skills.locked')}` : ''}</span>
                  <Switch label={t('manage.mcp.enabledFor', { name: s.name })} checked={s.enabled} disabled={pending.has(s.name)} onChange={() => toggle(s)} />
                </div>
              ))}
            </Group>
          ))
        )}
      </>
    )
  }

  return (
    <div className="skills">
      <aside className="skills-list" aria-label={t('manage.skills.title')}>
        <div className="sess-head">
          <input
            className="sess-search"
            type="search"
            value={input}
            placeholder={t('manage.search')}
            aria-label={t('manage.search')}
            onChange={(e) => setInput(e.target.value)}
          />
        </div>
        {toggleError && (
          <p className="muted-line skills-error" role="alert">
            {toggleError}
          </p>
        )}
        <div className="sess-scroll">
          {failed ? (
            <p className="muted-line sess-note">{t('common.unavailable')}</p>
          ) : loaded && groups.length === 0 ? (
            <p className="muted-line sess-note">{q ? t('manage.noResults') : t('manage.skills.none')}</p>
          ) : (
            groups.map(([cat, rows]) => (
              <section key={cat}>
                <h3 className="skills-cat">{catTitle(cat)}</h3>
                <ul className="sess-rows">
                  {rows.map((s) => (
                    <li key={s.name} className="skill-row" aria-current={s.name === selected ? 'true' : undefined}>
                      <button type="button" className="skill-main" onClick={() => setSelected(s.name)}>
                        <span className="sess-title">{s.name}</span>
                        <span className="skill-desc">{s.description}</span>
                        <span className="skill-usage">{s.usage}×</span>
                      </button>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={s.enabled}
                        aria-label={t('manage.mcp.enabledFor', { name: s.name })}
                        disabled={pending.has(s.name)}
                        title={t('manage.mcp.enabled')}
                        className="switch"
                        onClick={() => toggle(s)}
                      >
                        <span className="switch-knob" />
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            ))
          )}
        </div>
      </aside>
      <div className="skills-detail">
        {current ? <SkillDetail key={`${profile}/${current.name}`} skill={current} profile={profile} /> : <p className="muted-line">{t('manage.skills.choose')}</p>}
      </div>
    </div>
  )
}

function SkillDetail({ skill, profile }: { skill: AdminSkill; profile: string }) {
  const { t } = useT()
  const [doc, setDoc] = useState<SkillContent | null>(null)
  const [failed, setFailed] = useState(false)
  const [editing, setEditing] = useState(false)
  const [text, setText] = useState('')
  const [confirming, setConfirming] = useState(false)
  const [error, setError] = useState<{ text: string; conflict: boolean } | null>(null)
  const [notice, setNotice] = useState(false)
  const [busy, setBusy] = useState(false)
  const gen = useRef(0)
  useReportUnsaved(`skill:${profile}/${skill.name}`, editing && !!doc && text !== doc.content)

  const load = useCallback(() => {
    const g = ++gen.current
    setFailed(false)
    return window.nisso
      .adminSkillContent(skill.name, profile)
      .then((d) => g === gen.current && (setDoc(d), true))
      .catch(() => (g === gen.current && setFailed(true), false))
  }, [skill.name, profile])

  useEffect(() => {
    void load()
  }, [load])

  const save = async () => {
    if (!doc) return
    setConfirming(false)
    setBusy(true)
    setError(null)
    try {
      await window.nisso.adminSaveSkillContent(skill.name, text, doc.content, profile)
      setEditing(false)
      await load()
    } catch (e) {
      setError({ text: adminErrorText(e) || t('manage.failed'), conflict: adminErrorCode(e) === 'conflict' })
    } finally {
      setBusy(false)
    }
  }

  // Refreshes the base (`doc`) only: the user's edited text stays in the editor so it can be re-saved.
  const reload = async () => {
    setError(null)
    if (await load()) setNotice(true)
  }

  return (
    <div className="skill-detail">
      <header className="skill-head">
        <h2 className="skill-title">{skill.name}</h2>
        {skill.locked && <Lock size={14} strokeWidth={1.6} aria-label={t('manage.skills.locked')} role="img" />}
        {!skill.locked && doc && !editing && (
          <button
            type="button"
            className="btn"
            onClick={() => {
              setText(doc.content)
              setError(null)
              setNotice(false)
              setEditing(true)
            }}
          >
            {t('manage.edit')}
          </button>
        )}
      </header>
      {failed ? (
        <p className="muted-line">{t('common.unavailable')}</p>
      ) : !doc ? null : editing ? (
        <>
          <textarea
            className="skill-editor"
            aria-label="SKILL.md"
            value={text}
            spellCheck={false}
            onChange={(e) => setText(e.target.value)}
          />
          {error && (
            <p className="muted-line" role="alert">
              {error.text}
              {error.conflict && (
                <>
                  {' '}
                  <button type="button" className="btn-ghost" onClick={() => void reload()}>
                    {t('manage.skills.reload')}
                  </button>
                </>
              )}
            </p>
          )}
          {notice && !error && (
            <p className="muted-line" role="status">
              {t('manage.skills.changed')}
            </p>
          )}
          {confirming ? (
            <ConfirmRow onYes={() => void save()} onNo={() => setConfirming(false)} />
          ) : (
            <div className="skill-actions">
              <button type="button" className="btn" disabled={busy || text === doc.content} onClick={() => setConfirming(true)}>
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
        <Markdown>{stripFrontmatter(doc.content)}</Markdown>
      )}
    </div>
  )
}
