import { useState } from 'react'
import { ImportPanel } from '../../importer/ImportPanel'
import { isActive, useImport } from '../../importer/importStore'
import { Frame } from '../Frame'
import type { StepProps } from '../types'

/** Brings things over from an earlier assistant. The rest of the import goes on while the wizard does. */
export function ImportStep(p: StepProps) {
  const v = useImport()
  const [foot, setFoot] = useState<HTMLElement | null>(null)
  const next = () => void p.advance({ step: 'import' })
  // While the bots are being made the panel moves the wizard on by itself.
  const canGoOn = !v.isStarting && (isActive(v.run) || v.ended !== null)
  return (
    <Frame p={p} onNext={canGoOn ? next : undefined} actions={<span className="ob-row" ref={setFoot} />}>
      <ImportPanel onStarted={next} onSkip={next} memory={p.state.draft.memory} actionsIn={foot} />
    </Frame>
  )
}
