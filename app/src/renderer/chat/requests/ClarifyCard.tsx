import { useState } from 'react'
import type { ServerRequest } from '../../../shared/chat'
import { WithMic } from '../../dictation/MicButton'
import { useT } from '../../i18n/I18nProvider'

interface Question {
  qid: string
  question: string
  choices: string[]
}

/** `{questions:[{qid, question, choices?}]}`, or a single `{question, choices?}`. */
export function clarifyQuestions(params: any): Question[] {
  const raw: any[] = Array.isArray(params?.questions) ? params.questions : params?.question ? [params] : []
  return raw.map((q, i) => ({
    qid: String(q?.qid ?? q?.id ?? `q${i + 1}`),
    question: String(q?.question ?? ''),
    choices: Array.isArray(q?.choices) ? q.choices.map(String) : []
  }))
}

/** A server `clarify` request: choice buttons or a text field per question. */
export function ClarifyCard({ request, onRespond }: { request: ServerRequest; onRespond: (id: string, result: object) => Promise<void> }) {
  const { t } = useT()
  const questions = clarifyQuestions(request.params)
  const [answers, setAnswers] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const set = (qid: string, v: string) => setAnswers((a) => ({ ...a, [qid]: v }))
  const complete = questions.length > 0 && questions.every((q) => (answers[q.qid] ?? '').trim())
  const run = async (result: object) => {
    setBusy(true)
    try {
      await onRespond(request.id, result)
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className="request-card" aria-label={t('chat.clarify.label')}>
      {questions.map((q) => (
        <div key={q.qid} className="request-question">
          <p className="request-text">{q.question}</p>
          {q.choices.length ? (
            <div className="request-choices">
              {q.choices.map((c) => (
                <button
                  key={c}
                  type="button"
                  className="choice"
                  aria-pressed={answers[q.qid] === c}
                  disabled={busy}
                  onClick={() => set(q.qid, c)}
                >
                  {c}
                </button>
              ))}
            </div>
          ) : (
            <WithMic place={`clarify:${request.id}:${q.qid}`}>
              <input
                className="request-input"
                aria-label={q.question}
                value={answers[q.qid] ?? ''}
                disabled={busy}
                onChange={(e) => set(q.qid, e.target.value)}
              />
            </WithMic>
          )}
        </div>
      ))}
      <div className="request-actions">
        <button
          type="button"
          className="btn"
          disabled={busy || !complete}
          onClick={() => {
            const out: Record<string, string> = {}
            for (const q of questions) out[q.qid] = answers[q.qid].trim()
            void run({ answers: out, outcome: 'submitted' })
          }}
        >
          {t('chat.clarify.send')}
        </button>
        <button type="button" className="btn-line" disabled={busy} onClick={() => void run({})}>
          {t('chat.clarify.skip')}
        </button>
      </div>
    </section>
  )
}
