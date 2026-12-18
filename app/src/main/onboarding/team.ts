import { checkProfileName, type CreateBotInput, type CreateBotResult } from '../../shared/bots'
import type { TeamTemplateId } from '../../shared/onboarding'
import { TEAM_TEMPLATES, type TeamTemplate } from '../../shared/team-templates'

export interface TeamDeps {
  createBot: (input: CreateBotInput) => Promise<CreateBotResult>
  /** Profile names that exist now. */
  existing: () => Promise<string[]>
}

export interface TeamResult {
  created: { id: TeamTemplateId; profile: string }[]
  failed: { id: TeamTemplateId; error: string }[]
}

const fill = (soul: string, v: { name: string; owner: string }): string =>
  soul.replace(/\{(name|owner)\}/g, (_, k: 'name' | 'owner') => v[k])

/** The template's name, or "Name 2", "Name 3", … when it is taken. */
function freeName(t: TeamTemplate, existing: readonly string[]): { id: string; displayName: string } | null {
  for (let n = 1; n <= 20; n++) {
    const displayName = n === 1 ? t.displayName : `${t.displayName} ${n}`
    const c = checkProfileName(displayName, existing)
    if (c.ok) return { id: c.id, displayName }
  }
  return null
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/** Creates the chosen team members one after the other (built-in only; the caller checks the mode). A failure does not stop the rest.
 * Own decision: the "empty" source plus the template's SOUL and toolsets, not 24's `template` kind (the owner's own templates). */
export async function createTeam(d: TeamDeps, ids: TeamTemplateId[], owner: string): Promise<TeamResult> {
  const out: TeamResult = { created: [], failed: [] }
  for (const id of ids) {
    const t = TEAM_TEMPLATES.find((x) => x.id === id)
    if (!t) {
      out.failed.push({ id, error: 'unknown template' })
      continue
    }
    try {
      const name = freeName(t, await d.existing())
      if (!name) throw new Error('no free name')
      const input: CreateBotInput = {
        id: name.id,
        displayName: name.displayName,
        role: t.role,
        blurb: '',
        source: { kind: 'empty' },
        avatar: t.avatar,
        soul: fill(t.soul, { name: name.displayName, owner }),
        model: null,
        reasoningEffort: null,
        toolsets: { ...t.toolsets },
        keepSkills: null,
        mcpEnabled: {},
        appMcp: true,
        telegram: null,
        routine: null,
        shareKeys: true
      }
      const r = await d.createBot(input)
      if (r.created) out.created.push({ id, profile: r.id || name.id })
      else out.failed.push({ id, error: r.warnings.join('; ') || 'not created' })
    } catch (e) {
      out.failed.push({ id, error: errText(e) })
    }
  }
  return out
}
