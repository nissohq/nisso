import type { CreateDraft } from '../draft'
import type { WizardData } from '../useWizardData'

export interface StepProps {
  d: CreateDraft
  set(patch: Partial<CreateDraft>): void
  data: WizardData
}
