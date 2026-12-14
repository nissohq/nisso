import type { HighlighterCore } from 'shiki/core'

/** One highlighted token: text plus its light/dark colours (CSS variables, the theme follows the system). */
export interface Tok {
  content: string
  light?: string
  dark?: string
}

// Only these grammars ship, each in its own lazy chunk (keys = the `language` main reports).
const LANGS: Record<string, () => Promise<unknown>> = {
  typescript: () => import('shiki/langs/typescript.mjs'),
  tsx: () => import('shiki/langs/tsx.mjs'),
  javascript: () => import('shiki/langs/javascript.mjs'),
  jsx: () => import('shiki/langs/jsx.mjs'),
  json: () => import('shiki/langs/json.mjs'),
  yaml: () => import('shiki/langs/yaml.mjs'),
  toml: () => import('shiki/langs/toml.mjs'),
  python: () => import('shiki/langs/python.mjs'),
  ruby: () => import('shiki/langs/ruby.mjs'),
  go: () => import('shiki/langs/go.mjs'),
  rust: () => import('shiki/langs/rust.mjs'),
  java: () => import('shiki/langs/java.mjs'),
  kotlin: () => import('shiki/langs/kotlin.mjs'),
  swift: () => import('shiki/langs/swift.mjs'),
  c: () => import('shiki/langs/c.mjs'),
  cpp: () => import('shiki/langs/cpp.mjs'),
  css: () => import('shiki/langs/css.mjs'),
  scss: () => import('shiki/langs/scss.mjs'),
  sql: () => import('shiki/langs/sql.mjs'),
  bash: () => import('shiki/langs/bash.mjs'),
  xml: () => import('shiki/langs/xml.mjs'),
  ini: () => import('shiki/langs/ini.mjs'),
  docker: () => import('shiki/langs/docker.mjs'),
  make: () => import('shiki/langs/make.mjs'),
  markdown: () => import('shiki/langs/markdown.mjs'),
  html: () => import('shiki/langs/html.mjs')
}

let core: Promise<HighlighterCore> | null = null

function highlighter(): Promise<HighlighterCore> {
  core ??= (async () => {
    const [{ createHighlighterCore }, { createJavaScriptRegexEngine }] = await Promise.all([
      import('shiki/core'),
      import('shiki/engine/javascript')
    ])
    // JavaScript regex engine: no WASM, so no 'wasm-unsafe-eval' in the CSP.
    return createHighlighterCore({
      themes: [import('shiki/themes/github-light.mjs'), import('shiki/themes/github-dark.mjs')],
      langs: [],
      engine: createJavaScriptRegexEngine()
    })
  })()
  core.catch(() => {
    core = null
  })
  return core
}

export function canHighlight(language: string | undefined): boolean {
  return !!language && language in LANGS
}

/** Tokens per line, or null when the language has no grammar here. */
export async function highlight(text: string, language: string | undefined): Promise<Tok[][] | null> {
  if (!language || !(language in LANGS)) return null
  const h = await highlighter()
  if (!h.getLoadedLanguages().includes(language)) {
    const mod = (await LANGS[language]()) as { default: Parameters<HighlighterCore['loadLanguage']>[0] }
    await h.loadLanguage(mod.default)
  }
  // A minified line or a pathological grammar case must not freeze the renderer: lines over 2000
  // characters stay plain, and tokenizing a line gives up after 500 ms.
  const { tokens } = h.codeToTokens(text, {
    lang: language,
    themes: { light: 'github-light', dark: 'github-dark' },
    defaultColor: false,
    tokenizeMaxLineLength: 2000,
    tokenizeTimeLimit: 500
  })
  return tokens.map((line) =>
    line.map((t) => ({ content: t.content, light: t.htmlStyle?.['--shiki-light'], dark: t.htmlStyle?.['--shiki-dark'] }))
  )
}
