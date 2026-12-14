import { EFFORT_LABEL_KEYS, type CreateDraft, type ModelRow } from '../draft'
import { Chip, Head, Note, Row, Rows } from '../ui'
import type { StepProps } from './types'
import { useT } from '../../../i18n/I18nProvider'
import type { RelativeT } from '../../../../shared/i18n/format'

const descFor = (rows: readonly ModelRow[], tr: RelativeT): string => {
  const s = rows.find((r) => r.suggested)
  if (!s) return tr('bots.wizard.model.descNone')
  // "Same as the engine" stays preselected (no surprise cost): the template's model is offered, not chosen.
  if (/sonnet/i.test(s.label)) return tr('bots.wizard.model.descSonnet')
  if (/opus/i.test(s.label)) return tr('bots.wizard.model.descOpus')
  return tr('bots.wizard.model.descOther')
}

export function StepModel({ d, set, data, rows }: StepProps & { rows: readonly ModelRow[] }) {
  const { t: tr } = useT()
  const other = d.otherModel ? `${d.otherModel.provider}/${d.otherModel.model}` : ''
  return (
    <>
      <Head title={tr('bots.wizard.step.model')} desc={descFor(rows, tr)} />
      <Rows>
        {rows.map((r) => (
          <Row
            key={r.key}
            radio={d.model === r.key}
            sel={d.model === r.key}
            onPick={() => set({ model: r.key })}
            label={r.label}
            chips={r.suggested ? <Chip tone="blue">{tr('bots.wizard.model.suggestedChip')}</Chip> : undefined}
            desc={r.key === 'other' && d.otherModel ? `${d.otherModel.model} · ${data.providerNames[d.otherModel.provider] ?? d.otherModel.provider}` : r.desc}
            meta={r.meta}
          />
        ))}
      </Rows>
      {d.model === 'other' && (
        <label className="bc-field">
          <span className="bc-label">{tr('bots.wizard.step.model')}</span>
          <select
            className="bc-input"
            aria-label={tr('bots.wizard.model.otherModel')}
            value={other}
            onChange={(e) => {
              const m = data.models.find((x) => `${x.provider}/${x.model}` === e.target.value)
              set({ otherModel: m ?? null })
            }}
          >
            <option value="">{tr('bots.wizard.model.pickModel')}</option>
            {Object.entries(data.providerNames).map(([slug, name]) => (
              <optgroup key={slug} label={name}>
                {data.models
                  .filter((m) => m.provider === slug)
                  .map((m) => (
                    <option key={m.model} value={`${m.provider}/${m.model}`}>
                      {m.model}
                    </option>
                  ))}
              </optgroup>
            ))}
          </select>
        </label>
      )}
      <Rows title={tr('bots.wizard.model.thinking')}>
        <Row
          label={tr('bots.wizard.model.effort')}
          desc={tr('bots.wizard.model.effortDesc')}
          end={
            <select className="bc-sel" aria-label={tr('bots.wizard.model.effort')} value={d.effort} onChange={(e) => set({ effort: e.target.value as CreateDraft['effort'] })}>
              {(Object.keys(EFFORT_LABEL_KEYS) as CreateDraft['effort'][]).map((k) => (
                <option key={k} value={k}>
                  {tr(EFFORT_LABEL_KEYS[k])}
                </option>
              ))}
            </select>
          }
        />
      </Rows>
      <Note>{tr('bots.wizard.model.costNote')}</Note>
    </>
  )
}
