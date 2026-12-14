import { useState } from 'react'
import type { MemoryBackend } from '../../../shared/engine'
import { useT } from '../../i18n/I18nProvider'
import { Frame } from '../Frame'
import { MemoryInstall, toMb, useEngineInstall } from '../MemoryInstall'
import type { StepProps } from '../types'

/** The engine step: the app's own engine is downloaded from here on; the user only picks its memory. */
export function ModeStep(p: StepProps) {
  const [memory, setMemory] = useState(p.state.draft.memory)
  return (
    <Frame p={p} onNext={() => void p.advance({ step: 'mode', memory })}>
      <BuiltinInfo />
      <MemoryChoice memory={memory} onChange={setMemory} />
    </Frame>
  )
}

const MEMORY_OPTIONS: MemoryBackend[] = ['nisso', 'hindsight', 'none']

/** The engine download note, with the pinned core pack's size from the lock when there is one. */
function BuiltinInfo() {
  const { t } = useT()
  const { info } = useEngineInstall()
  const mb = toMb(info?.corePack.size)
  return <p className="ob-note">{mb !== null ? t('onboarding.mode.builtinInfo', { mb }) : t('onboarding.mode.builtinInfoNoSize')}</p>
}

/** The built-in engine's memory (spec §3.6): the light default, Hindsight (downloaded only when chosen) or none. */
function MemoryChoice({ memory, onChange }: { memory: MemoryBackend; onChange: (m: MemoryBackend) => void }) {
  const { t } = useT()
  const { info } = useEngineInstall()
  const mb = toMb(info?.memoryPack.size)
  const label = (m: MemoryBackend): string =>
    m === 'nisso'
      ? t('onboarding.mode.memoryNisso')
      : m === 'hindsight'
        ? mb !== null
          ? t('onboarding.mode.memoryHindsight', { mb })
          : t('onboarding.mode.memoryHindsightNoSize')
        : t('onboarding.mode.memoryNone')
  const hint = (m: MemoryBackend): string =>
    t(m === 'nisso' ? 'onboarding.mode.memoryNissoHint' : m === 'hindsight' ? 'onboarding.mode.memoryHindsightHint' : 'onboarding.mode.memoryNoneHint')
  return (
    <div className="ob-memory">
      <b>{t('onboarding.mode.memoryTitle')}</b>
      <div className="ob-choices" role="radiogroup" aria-label={t('onboarding.mode.memoryTitle')}>
        {MEMORY_OPTIONS.map((m) => (
          <label key={m} className={`ob-choice${memory === m ? ' is-on' : ''}`}>
            <input type="radio" name="ob-memory" checked={memory === m} onChange={() => onChange(m)} />
            <span className="ob-choice-text">
              <b>{label(m)}</b>
              <span className="bc-hint">{hint(m)}</span>
            </span>
          </label>
        ))}
      </div>
      {memory === 'hindsight' ? <MemoryInstall kind="memory" retryKinds={['core', 'memory']} /> : null}
    </div>
  )
}
