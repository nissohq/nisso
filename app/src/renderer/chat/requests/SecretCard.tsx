import { useEffect, useRef, useState } from 'react'
import type { ServerRequest } from '../../../shared/chat'
import { translateLive as tr } from '../../../shared/i18n/errors'
import { useT } from '../../i18n/I18nProvider'

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null)

interface Copy {
  aria: string
  title: string
  label: string
  /** Lines under the title (command, prompt, site …). */
  detail: { text: string; pre?: boolean; muted?: boolean }[]
}

function copyOf(request: ServerRequest): Copy {
  const p = request.params ?? {}
  switch (request.method) {
    case 'sudo': {
      const command = str(p.command)
      return { aria: tr('chat.secret.sudo.aria'), title: tr('chat.secret.sudo.title'), label: tr('chat.secret.sudo.label'), detail: command ? [{ text: command, pre: true }] : [] }
    }
    case 'vault.save_login': {
      const site = str(p.site) ?? str(p.origin) ?? tr('chat.secret.login.thePage')
      return {
        aria: tr('chat.secret.login.aria'),
        title: tr('chat.secret.login.title'),
        label: tr('chat.secret.login.label'),
        detail: [{ text: site }, { text: tr('chat.secret.login.note'), muted: true }]
      }
    }
    case 'vault.unlock_prompt': {
      const name = str(p.display_name) ?? str(p.backend) ?? tr('chat.secret.unlock.manager')
      return { aria: tr('chat.secret.unlock.aria'), title: tr('chat.secret.unlock.title', { name }), label: tr('chat.secret.unlock.label', { name }), detail: [] }
    }
    case 'vault.code': {
      const site = str(p.site)
      const hint = str(p.hint)
      return {
        aria: tr('chat.secret.code.aria'),
        title: tr('chat.secret.code.title'),
        label: tr('chat.secret.code.label'),
        detail: [...(site ? [{ text: site }] : []), ...(hint ? [{ text: hint, muted: true }] : [])]
      }
    }
    default: {
      const prompt = str(p.prompt)
      const envVar = str(p.env_var)
      return {
        aria: tr('chat.secret.value.aria'),
        title: tr('chat.secret.value.title'),
        label: envVar ?? tr('chat.secret.value.label'),
        detail: [...(prompt ? [{ text: prompt }] : []), ...(envVar ? [{ text: tr('chat.secret.value.savesTo', { key: envVar }), muted: true }] : [])]
      }
    }
  }
}

/**
 * A password-like server request (sudo, secret, vault unlock / save_login / code): masked field(s), answered as `{value}`.
 * `vault.save_login` also asks for the identifier and sends `{identifier, password}` as a JSON string.
 * Values live only in this card's state and are cleared the moment they are handed over; "Deny" sends ''.
 */
export function SecretCard({ request, onRespond }: { request: ServerRequest; onRespond: (id: string, result: object) => Promise<void> }) {
  const { t: tr } = useT()
  const [identifier, setIdentifier] = useState('')
  const [value, setValue] = useState('')
  const [busy, setBusy] = useState(false)
  const first = useRef<HTMLInputElement>(null)
  const login = request.method === 'vault.save_login'
  const code = request.method === 'vault.code'
  const c = copyOf(request)
  const ready = !!value && (!login || !!identifier.trim())

  useEffect(() => first.current?.focus(), [])
  useEffect(
    () => () => {
      setValue('')
      setIdentifier('')
    },
    []
  )

  const run = async (v: string) => {
    setBusy(true)
    setValue('')
    setIdentifier('')
    try {
      await onRespond(request.id, { value: v })
    } finally {
      setBusy(false)
    }
  }

  return (
    <form
      className="request-card"
      aria-label={c.aria}
      autoComplete="off"
      onSubmit={(e) => {
        e.preventDefault()
        if (busy || !ready) return
        void run(login ? JSON.stringify({ identifier: identifier.trim(), password: value }) : value)
      }}
    >
      <span className="request-title">{c.title}</span>
      {c.detail.map((d, i) =>
        d.pre ? (
          <pre key={i} className="request-command">
            {d.text}
          </pre>
        ) : (
          <p key={i} className={d.muted ? 'muted-line' : 'request-text'}>
            {d.text}
          </p>
        )
      )}
      {login && (
        <input
          ref={first}
          className="request-input"
          type="text"
          autoComplete="off"
          spellCheck={false}
          aria-label={tr('chat.secret.identifier')}
          placeholder={tr('chat.secret.identifier')}
          value={identifier}
          disabled={busy}
          onChange={(e) => setIdentifier(e.target.value)}
        />
      )}
      <input
        ref={login ? undefined : first}
        className="request-input"
        type="password"
        autoComplete="off"
        inputMode={code ? 'numeric' : undefined}
        spellCheck={false}
        aria-label={c.label}
        placeholder={c.label}
        value={value}
        disabled={busy}
        onChange={(e) => setValue(e.target.value)}
      />
      <div className="request-actions">
        <button type="submit" className="btn" disabled={busy || !ready}>
          {tr('chat.secret.submit')}
        </button>
        <button type="button" className="btn-line" disabled={busy} onClick={() => void run('')}>
          {tr('chat.approval.deny')}
        </button>
      </div>
    </form>
  )
}
