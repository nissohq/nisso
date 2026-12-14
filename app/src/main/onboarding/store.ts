import { z } from 'zod'
import { isEngineMode, type EngineMode } from '../../shared/engine'
import { DEFAULT_DRAFT, STEP_IDS, TEAM_TEMPLATE_IDS, TONES, type OnboardingDraft, type StepId, type TeamTemplateId } from '../../shared/onboarding'
import type { StateFile } from '../state-file'

/** What userData/onboarding.json holds: the step and non-secret choices. No key-like field exists here. */
export interface StoredOnboarding {
  step: StepId
  draft: OnboardingDraft
  chosenMode: EngineMode | null
  /** Team members the wizard already created (template id -> profile name), so a re-submit does not create them twice.
   * Present only when non-empty. */
  teamCreated?: { id: TeamTemplateId; profile: string }[]
  /** Started by the Settings re-run (present only when true). */
  rerun?: true
}

const MAX_TEXT = 2000

// One schema per field: a bad field falls back to its default without discarding the rest.
const stepSchema = z.enum(STEP_IDS as [StepId, ...StepId[]])
const modeSchema = z.enum(['external', 'builtin']).nullable()
const draftFields = {
  // A 28-era boolean (a wizard in progress at the upgrade): false → none, true → the default light memory (the
  // Hindsight pack is then chosen again on the mode step).
  memory: z.preprocess((v) => (v === false ? 'none' : v === true ? 'nisso' : v), z.enum(['nisso', 'hindsight', 'none'])),
  assistantName: z.string().max(MAX_TEXT),
  tone: z.enum(TONES as [string, ...string[]]).nullable(),
  business: z.string().max(MAX_TEXT),
  team: z.array(z.enum(TEAM_TEMPLATE_IDS as [string, ...string[]])).max(TEAM_TEMPLATE_IDS.length),
  firstMessage: z.string().max(MAX_TEXT).nullable()
} as const

const freshDraft = (): OnboardingDraft => ({ ...DEFAULT_DRAFT, team: [...DEFAULT_DRAFT.team] })

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {})

/** Field by field: only the known keys are copied, so anything else (an `apiKey`) never survives. */
function sanitizeDraft(v: unknown): OnboardingDraft {
  const o = obj(v)
  const out = freshDraft() as unknown as Record<string, unknown>
  for (const [k, schema] of Object.entries(draftFields)) {
    const r = schema.safeParse(o[k])
    if (r.success) out[k] = Array.isArray(r.data) ? [...new Set(r.data)] : r.data
  }
  return out as unknown as OnboardingDraft
}

const teamCreatedSchema = z
  .array(z.object({ id: z.enum(TEAM_TEMPLATE_IDS as [TeamTemplateId, ...TeamTemplateId[]]), profile: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/) }))
  .max(TEAM_TEMPLATE_IDS.length * 4)

function sanitize(v: unknown): StoredOnboarding {
  const o = obj(v)
  const step = stepSchema.safeParse(o.step)
  const mode = modeSchema.safeParse(o.chosenMode)
  const out: StoredOnboarding = {
    step: step.success ? step.data : STEP_IDS[0],
    draft: sanitizeDraft(o.draft),
    chosenMode: mode.success && (mode.data === null || isEngineMode(mode.data)) ? mode.data : null
  }
  // z.object strips unknown keys of each entry.
  const team = teamCreatedSchema.safeParse(o.teamCreated)
  if (team.success && team.data.length) out.teamCreated = team.data.map((t) => ({ id: t.id, profile: t.profile }))
  if (o.rerun === true) out.rerun = true
  return out
}

/** The resumable wizard state in userData/onboarding.json. A missing, corrupt or invalid file restarts at the first step,
 * and so does a run that an older version stored on its language step. */
export class OnboardingStore {
  constructor(private readonly file: StateFile) {}

  read(): StoredOnboarding {
    return sanitize(this.file.read<unknown>(null))
  }

  write(v: StoredOnboarding): void {
    this.file.write(sanitize(v))
  }

  clear(): void {
    this.file.remove()
  }
}
