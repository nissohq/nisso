import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { adminErrorCode, adminErrorText } from '../admin'
import { createI18n } from './index'
import { CODE_SHAPE, LocalizedError, decodeError, errorMessage } from './errors'

describe('LocalizedError', () => {
  it('round-trips code and params', () => {
    const e = new LocalizedError('docs.exists', { name: 'a.md' })
    expect(e.message).toBe('⟦docs.exists⟧{"name":"a.md"}')
    expect(decodeError(e)).toEqual({ code: 'docs.exists', params: { name: 'a.md' } })
    expect(decodeError(new LocalizedError('docs.crossDevice'))).toEqual({ code: 'docs.crossDevice', params: {} })
  })

  it('decodes code behind the IPC prefix', () => {
    const raw = "Error invoking remote method 'nisso:x': Error: ⟦docs.crossDevice⟧{}"
    expect(decodeError(new Error(raw))).toEqual({ code: 'docs.crossDevice', params: {} })
    expect(decodeError(raw)).toEqual({ code: 'docs.crossDevice', params: {} })
  })

  it('unknown errors return raw text', () => {
    expect(decodeError(new Error('boom'))).toBeNull()
    expect(errorMessage(new Error("Error invoking remote method 'nisso:x': Error: boom"))).toBe('boom')
    expect(errorMessage('plain')).toBe('plain')
    expect(errorMessage(new Error('⟦no.such.code⟧{}'), (k) => k)).toBe('⟦no.such.code⟧{}')
  })

  it('translates per language with params', () => {
    const e = new Error("Error invoking remote method 'x': Error: ⟦docs.exists⟧{\"name\":\"a.md\"}")
    const hu = createI18n('hu', { react: false })
    const en = createI18n('en', { react: false })
    expect(errorMessage(e, (k, o) => hu.t(k, o) as string)).toBe('Már van ilyen nevű elem a célmappában: a.md')
    expect(errorMessage(e, (k, o) => en.t(k, o) as string)).toBe('An item with that name already exists in the destination folder: a.md')
    expect(errorMessage(new LocalizedError('docs.crossDevice'))).toContain('another disk')
  })
})

describe('adminErrorText', () => {
  it('keeps its [code] tag behaviour', () => {
    const e = new Error("Error invoking remote method 'x': Error: [notfound] Not found.")
    expect(adminErrorCode(e)).toBe('notfound')
    expect(adminErrorText(e)).toBe('Not found.')
    const c = new Error('[conflict] ⟦admin.skillChanged⟧{}')
    expect(adminErrorCode(c)).toBe('conflict')
    expect(adminErrorText(c)).toContain('skill')
  })
})

describe('error codes', () => {
  it('decodes params even when text follows the JSON', () => {
    expect(decodeError(new Error('⟦a.b⟧{"x":"}{"} trailing {text}'))).toEqual({ code: 'a.b', params: { x: '}{' } })
  })

  it('rejects a code that is not area.name', () => {
    expect(() => new LocalizedError('Only in the places of Documents')).toThrow(/area\.name/)
    expect(() => new LocalizedError('nodots')).toThrow(/area\.name/)
  })

  it('every code literal used in source exists in hu/errors.json', () => {
    const hu = JSON.parse(readFileSync(join(__dirname, '../../locales/hu/errors.json'), 'utf8')).errors as Record<string, unknown>
    const has = (code: string): boolean => {
      let cur: unknown = hu
      for (const p of code.split('.')) {
        if (typeof cur !== 'object' || cur === null || !(p in cur)) return false
        cur = (cur as Record<string, unknown>)[p]
      }
      return typeof cur === 'string'
    }
    const walk = (dir: string, out: string[] = []): string[] => {
      for (const n of readdirSync(dir)) {
        const p = join(dir, n)
        if (statSync(p).isDirectory()) walk(p, out)
        else if (/\.(ts|tsx)$/.test(n) && !/\.test\.tsx?$/.test(n)) out.push(p)
      }
      return out
    }
    const re = /(?:LocalizedError|DocsError|PublishError|encodeError|HttpError\(\d+,\s*encodeError|\bbad)\(\s*'([^']+)'|AdminError\(\s*'\w+',\s*'([^']+)'|const BOT_SCOPE = '([^']+)'/g
    const bad: string[] = []
    for (const f of walk(join(__dirname, '../..'))) {
      if (/\/mcp\//.test(f)) continue // bot-facing `bad()` helpers take plain text
      const text = readFileSync(f, 'utf8')
      for (const m of text.matchAll(re)) {
        const code = m[1] ?? m[2] ?? m[3]
        if (/^[a-z]+\.[A-Za-z]+$/.test(code) && !has(code)) bad.push(`${code} (${f})`)
        if (!CODE_SHAPE.test(code) && !/class |extends/.test(m[0])) bad.push(`not a code: ${code} (${f})`)
      }
    }
    expect(bad).toEqual([])
  })
})

describe('liveLang', () => {
  it('follows the registered translator for any supported language, not only hu/en', async () => {
    const { liveLang, setErrorTranslator } = await import('./errors')
    try {
      setErrorTranslator((k) => (k === 'common.langCode' ? 'de' : k))
      expect(liveLang(['hu', 'en', 'de'])).toBe('de')
      expect(liveLang(['hu', 'en'])).toBe('en') // unknown code: English, as without a translator
      setErrorTranslator(null)
      expect(liveLang()).toBe('en')
    } finally {
      setErrorTranslator(null)
    }
  })
})

it('a raw transport error is translated, without the engine name', () => {
  const t = (key: string, p?: Record<string, unknown>) => `${key}:${p?.status}`
  expect(errorMessage(new Error("Error invoking remote method 'x': EngineHttpError: Engine HTTP 500"), t as never)).toBe('errors.admin.engineHttp:500')
})
