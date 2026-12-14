import { useState } from 'react'
import { TEAM_TEMPLATE_IDS, type OnboardingState, type TeamTemplateId } from '../../../shared/onboarding'
import { TEAM_TEMPLATES } from '../../../shared/team-templates'
import { useT } from '../../i18n/I18nProvider'
import { errorText } from '../../ui/errorText'
import { Frame } from '../Frame'
import type { StepProps } from '../types'

/** Built-in only (the machine skips it in external mode). None selected by default; the bundle toggles all three. */
export function TeamStep(p: StepProps) {
  const { t } = useT()
  const [picked, setPicked] = useState<TeamTemplateId[]>(p.state.draft.team)
  const [creating, setCreating] = useState(false)
  /** After a create with failures: the state to move on to, and the failed templates. */
  const [result, setResult] = useState<{ state: OnboardingState; failed: TeamTemplateId[] } | null>(null)

  const all = picked.length === TEAM_TEMPLATE_IDS.length
  const toggle = (id: TeamTemplateId) => setPicked((l) => (l.includes(id) ? l.filter((x) => x !== id) : TEAM_TEMPLATE_IDS.filter((x) => x === id || l.includes(x))))
  const titleOf = (id: TeamTemplateId) => t(TEAM_TEMPLATES.find((x) => x.id === id)?.titleKey ?? id)

  const send = async (team: TeamTemplateId[]) => {
    setCreating(true)
    p.setError(null)
    try {
      // Called directly (not through the container): failures stay on this step until Next.
      const r = await window.nisso.onboardingAdvance({ step: 'team', team })
      if (!r.ok) return
      const failed = team.filter((id) => !r.state.teamCreated.includes(id))
      if (failed.length) setResult({ state: r.state, failed })
      else p.apply(r.state)
    } catch (e) {
      p.setError(errorText(e))
    } finally {
      setCreating(false)
    }
  }

  if (result) {
    return (
      <Frame p={p} onNext={() => p.apply(result.state)}>
        <p className="ob-note ob-err" role="alert">
          {t('onboarding.team.failed', { names: result.failed.map(titleOf).join(', ') })}
        </p>
      </Frame>
    )
  }

  return (
    <Frame
      p={{ ...p, busy: p.busy || creating }}
      onNext={() => void send(picked)}
      sub={t('onboarding.team.hint')}
      actions={
        <button type="button" className="bc-btn" onClick={() => void send([])} disabled={creating || p.busy}>
          {t('onboarding.team.skip')}
        </button>
      }
    >
      <div className="bc-h">
        <b>{t('onboarding.team.question')}</b>
      </div>
      <div className="ob-team">
        {TEAM_TEMPLATES.map((tpl) => (
          <button key={tpl.id} type="button" className="bc-tpl" aria-pressed={picked.includes(tpl.id)} disabled={creating} onClick={() => toggle(tpl.id)}>
            <span className="bc-tpl-top">
              <b>{t(tpl.titleKey)}</b>
            </span>
            <span className="bc-tpl-d">{t(tpl.descKey)}</span>
            <span className="bc-tpl-m">{creating && picked.includes(tpl.id) ? t('onboarding.team.creating') : t(tpl.toolsKey)}</span>
          </button>
        ))}
        <button type="button" className="bc-tpl" aria-pressed={all} disabled={creating} onClick={() => setPicked(all ? [] : [...TEAM_TEMPLATE_IDS])}>
          <span className="bc-tpl-top">
            <b>{t('onboarding.team.bundle.title')}</b>
          </span>
          <span className="bc-tpl-d">{t('onboarding.team.bundle.desc')}</span>
        </button>
      </div>
    </Frame>
  )
}
