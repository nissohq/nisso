import { Sparkles } from 'lucide-react'
import { useState } from 'react'
import { isMobile, isOnMac } from '../../mobile/platform'
import { errorText } from '../../ui/errorText'
import { useBots } from '../../hooks/useBotNames'
import type { TurnStep } from './TurnSteps'
import { useT } from '../../i18n/I18nProvider'

export interface LearnedSkill {
  name: string
  created: boolean
}

const MODIFY = new Set(['create', 'patch', 'edit', 'write_file', 'remove_file'])

/** One entry per skill; created wins over changed. */
export function mergeSkills(list: LearnedSkill[]): LearnedSkill[] {
  const out = new Map<string, LearnedSkill>()
  for (const { name, created } of list) out.set(name, { name, created: created || !!out.get(name)?.created })
  return [...out.values()]
}

/** The engine said no: `{success: false}`, as an object (live) or as JSON text (stored transcript). */
function refused(result: unknown): boolean {
  let r = result
  if (typeof r === 'string') {
    try {
      r = JSON.parse(r)
    } catch {
      return false
    }
  }
  return !!r && typeof r === 'object' && (r as { success?: unknown }).success === false
}

/** Skills a finished `skill_manage` call created or changed in this turn (one entry per skill; create wins). */
export function learnedSkills(steps: TurnStep[]): LearnedSkill[] {
  const out: LearnedSkill[] = []
  for (const s of steps) {
    if (s.name !== 'skill_manage' || s.result === undefined || s.isError || refused(s.result)) continue
    const a = s.args as { action?: unknown; name?: unknown; operations?: unknown } | undefined
    if (!a) continue
    // A batch call lists its steps in `operations`; a step without a name is about the call's own skill.
    const ops: unknown[] = Array.isArray(a.operations) ? a.operations : [a]
    for (const o of ops) {
      if (!o || typeof o !== 'object') continue
      const { action, name = a.name } = o as { action?: unknown; name?: unknown }
      if (typeof name !== 'string' || !name || typeof action !== 'string' || !MODIFY.has(action)) continue
      out.push({ name, created: action === 'create' })
    }
  }
  return mergeSkills(out)
}

type Note = { kind: 'ok' | 'error'; text: string }

export function SkillLearnedCard({ skill, profile, botName }: { skill: LearnedSkill; profile: string; botName: string }) {
  const { t } = useT()
  const bots = useBots()
  const [undone, setUndone] = useState(false)
  const [sharing, setSharing] = useState(false)
  const [picked, setPicked] = useState<string[]>([])
  const [exists, setExists] = useState<string[]>([])
  const [note, setNote] = useState<Note | null>(null)
  const others = bots.filter((b) => b.name !== profile)
  const label = (n: string) => bots.find((b) => b.name === n)?.displayName || n

  const run = async (fn: () => Promise<void>) => {
    try {
      await fn()
    } catch (e) {
      setNote({ kind: 'error', text: errorText(e) })
    }
  }
  const archive = () =>
    run(async () => {
      await window.nisso.skillArchive(profile, skill.name)
      setUndone(true)
      setNote({ kind: 'ok', text: t('chat.skill.archived') })
    })
  const copy = (to: string[], overwrite: boolean) =>
    run(async () => {
      const r = await window.nisso.skillCopy(profile, skill.name, to, overwrite)
      setExists(r.exists)
      if (r.copied.length) setNote({ kind: 'ok', text: t('chat.skill.copied', { list: r.copied.map(label).join(', ') }) })
      else setNote(null)
      if (!r.exists.length) setSharing(false)
    })

  return (
    <div className="skill-card" role="group" aria-label={t('chat.skill.label')}>
      <div className="skill-card-head">
        <Sparkles size={14} strokeWidth={1.6} aria-hidden />
        <span>
          {t(skill.created ? 'chat.skill.learned' : 'chat.skill.updated', { bot: botName })} <strong>{skill.name}</strong>
        </span>
      </div>
      {!undone && !isMobile() && (
        <div className="skill-card-actions">
          {skill.created && (
            <button type="button" className="btn-ghost" onClick={() => void archive()}>
              {t('chat.skill.undo')}
            </button>
          )}
          <button type="button" className="btn-ghost" aria-expanded={sharing} onClick={() => setSharing((s) => !s)}>
            {t('chat.skill.share')}
          </button>
          {isOnMac() && (
            <button type="button" className="btn-ghost" onClick={() => void run(() => window.nisso.skillOpen(profile, skill.name))}>
              {t('home.detail.open')}
            </button>
          )}
        </div>
      )}
      {sharing && !undone && !isMobile() && (
        <div className="skill-card-share">
          {others.length === 0 && <span>{t('chat.skill.noOthers')}</span>}
          {others.map((b) => (
            <label key={b.name}>
              <input
                type="checkbox"
                checked={picked.includes(b.name)}
                onChange={(e) => setPicked((p) => (e.target.checked ? [...p, b.name] : p.filter((x) => x !== b.name)))}
              />
              {b.displayName || b.name}
            </label>
          ))}
          {exists.length > 0 ? (
            <div className="skill-card-confirm">
              <span>{t('chat.skill.exists', { list: exists.map(label).join(', ') })}</span>
              <button type="button" className="btn-ghost" onClick={() => void copy(exists, true)}>
                {t('chat.skill.overwrite')}
              </button>
              <button type="button" className="btn-ghost" onClick={() => setExists([])}>
                {t('chat.skill.cancel')}
              </button>
            </div>
          ) : (
            <button type="button" className="btn-ghost" disabled={picked.length === 0} onClick={() => void copy(picked, false)}>
              {t('chat.skill.copy')}
            </button>
          )}
        </div>
      )}
      {note && (
        <p className={`skill-card-note${note.kind === 'error' ? ' is-error' : ''}`} role="status">
          {note.text}
        </p>
      )}
    </div>
  )
}
