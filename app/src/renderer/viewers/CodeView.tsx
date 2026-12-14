import { useEffect, useMemo, useState, type CSSProperties } from 'react'
import { highlight, type Tok } from './highlight'

/** Highlighting only below this size; larger files stay a plain <pre>. */
export const HIGHLIGHT_LIMIT = 200 * 1024

/**
 * Source text with line numbers. shiki (github-light / github-dark, by the system mode) loads lazily
 * and only for files under 200 KB; until then, and above it, the text is shown plain.
 */
export function CodeView({ text, language }: { text: string; language?: string }) {
  const [tokens, setTokens] = useState<Tok[][] | null>(null)
  const big = text.length > HIGHLIGHT_LIMIT

  useEffect(() => {
    setTokens(null)
    if (big) return
    let live = true
    highlight(text, language)
      .then((t) => {
        if (live) setTokens(t)
      })
      .catch(() => {})
    return () => {
      live = false
    }
  }, [text, language, big])

  const plain = useMemo(() => (tokens ? null : text.replace(/\n$/, '').split('\n')), [text, tokens])

  if (big) {
    return (
      <pre className="code-view code-plain" data-testid="code-view">
        {text}
      </pre>
    )
  }
  return (
    <pre className="code-view" data-testid="code-view">
      <code>
        {tokens
          ? tokens.map((line, i) => (
              <span className="code-line" key={i}>
                {line.map((t, j) =>
                  t.light || t.dark ? (
                    <span key={j} style={{ '--tok-light': t.light, '--tok-dark': t.dark } as CSSProperties}>
                      {t.content}
                    </span>
                  ) : (
                    t.content
                  )
                )}
                {'\n'}
              </span>
            ))
          : plain!.map((line, i) => (
              <span className="code-line" key={i}>
                {line}
                {'\n'}
              </span>
            ))}
      </code>
    </pre>
  )
}
