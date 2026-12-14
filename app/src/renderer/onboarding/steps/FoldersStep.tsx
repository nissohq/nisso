import { useEffect, useState } from 'react'
import { useT } from '../../i18n/I18nProvider'
import { Frame } from '../Frame'
import type { StepProps } from '../types'

const pick = (): Promise<string | null> =>
  Promise.resolve()
    .then(() => window.nisso.pickFolder())
    .catch(() => null)

/** The document folder (default: the first document root, ~/Documents/Nisso on a fresh install). */
export function FoldersStep(p: StepProps) {
  const { t } = useT()
  const [doc, setDoc] = useState<string | null>(null)
  useEffect(() => {
    if (doc === null && p.prefs) setDoc(p.prefs.documentRoots[0]?.path ?? '')
  }, [p.prefs, doc])

  const send = () => {
    if (doc) void p.advance({ step: 'folders', documentRoot: doc })
  }

  return (
    <Frame
      p={p}
      onNext={send}
      nextDisabled={!doc}
    >
      <div className="bc-field">
        <div className="bc-h">
          <b>{t('onboarding.folders.docTitle')}</b>
          <span>{t('onboarding.folders.docHint')}</span>
        </div>
        <div className="ob-row">
          <span className="ob-path bc-flex">{doc || t('onboarding.folders.none')}</span>
          <button
            type="button"
            className="bc-btn is-sm"
            onClick={() =>
              void pick().then((f) => {
                if (f) setDoc(f)
              })
            }
          >
            {t('onboarding.folders.change')}
          </button>
        </div>
      </div>
    </Frame>
  )
}
