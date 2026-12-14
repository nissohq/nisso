import { currentErrorCode, ENGINE_HTTP_ERROR } from '../legacy-names'
import { createI18n, isSupportedLang, SUPPORTED_LANGS, type Lang } from './index'

/** A translator as i18next's `t` (loosely typed so react-i18next's TFunction fits). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ErrorT = (key: string, options?: any) => string

export type ErrorParams = Record<string, string | number>

const CODE = /⟦([A-Za-z0-9_.]+)⟧/
/** A translation code: dotted segments (`area.name`). */
export const CODE_SHAPE = /^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)+$/

/** The JSON object starting at `from` (balanced braces, string-aware), so text after it does not matter. */
function jsonObjectAt(text: string, from: number): string | null {
  if (text[from] !== '{') return null
  let depth = 0
  let inStr = false
  for (let i = from; i < text.length; i++) {
    const c = text[i]
    if (inStr) {
      if (c === '\\') i++
      else if (c === '"') inStr = false
    } else if (c === '"') inStr = true
    else if (c === '{') depth++
    else if (c === '}' && --depth === 0) return text.slice(from, i + 1)
  }
  return null
}
const IPC_PREFIX = /^Error invoking remote method '[^']*': (?:[A-Za-z]*Error: )?/
/** Admin errors keep their `[code] ` tag (see shared/admin `adminErrorCode`). */
const ADMIN_TAG = /\[(?:plugin|confirm|notfound|conflict|refused|http)\] /

/** The wire form of a localized error: survives IPC (which keeps only the message) and the phone bridge. */
export function encodeError(code: string, params?: ErrorParams): string {
  return `⟦${code}⟧${JSON.stringify(params ?? {})}`
}

/** An error whose text is a translation code plus params; the renderer translates it (`errorMessage`). */
export class LocalizedError extends Error {
  constructor(
    readonly errorCode: string,
    readonly params: ErrorParams = {}
  ) {
    super(encodeError(errorCode, params))
    if (!CODE_SHAPE.test(errorCode) && typeof process !== 'undefined' && process.env.NODE_ENV !== 'production') {
      throw new TypeError(`LocalizedError code must look like "area.name", got: ${errorCode}`)
    }
    this.name = 'LocalizedError'
  }
}

const msgOf = (e: unknown): string => (e instanceof Error ? e.message : typeof e === 'string' ? e : String(e ?? ''))

/** The code and params carried by an error (or its message), also behind Electron's IPC prefix; null when it carries none. */
export function decodeError(e: unknown): { code: string; params: ErrorParams } | null {
  const text = msgOf(e)
  const m = CODE.exec(text)
  if (!m) return null
  let params: ErrorParams = {}
  const json = jsonObjectAt(text, m.index + m[0].length)
  if (json) {
    try {
      const p: unknown = JSON.parse(json)
      if (p && typeof p === 'object') params = p as ErrorParams
    } catch {
      /* keep {} */
    }
  }
  return { code: currentErrorCode(m[1]), params }
}

let registered: ErrorT | null = null
let fallback: ErrorT | null = null

/** The renderer provider registers the live translator so plain helpers (`errorText`, `adminErrorText`) follow the UI language. */
export function setErrorTranslator(t: ErrorT | null): void {
  registered = t
}

/** The live UI translator (else English) for plain helpers that build a display string outside React. */
export const translateLive: ErrorT = (key, options) => defaultT()(key, options)

function defaultT(): ErrorT {
  if (registered) return registered
  if (!fallback) {
    const inst = createI18n('en', { react: false })
    fallback = (k, o) => inst.t(k, o) as string
  }
  return fallback
}

/** Display text of an error from IPC / the phone bridge: a coded error is translated (`errors.<code>`), anything else
 * is the raw message without the IPC prefix. Without `t` the registered UI translator (else English) is used. */
export function errorMessage(e: unknown, t?: ErrorT): string {
  const d = decodeError(e)
  if (d) {
    const key = `errors.${d.code}`
    const s = (t ?? defaultT())(key, d.params)
    if (s && s !== key) return s
  }
  const raw = msgOf(e).replace(IPC_PREFIX, '').replace(ADMIN_TAG, '')
  // A raw transport error (main's EngineHttpError) never reaches the UI as it is.
  const http = ENGINE_HTTP_ERROR.exec(raw.trim())
  return http ? (t ?? defaultT())('errors.admin.engineHttp', { status: http[1] }) : raw
}

/** The live UI language for plain helpers (it follows the registered translator; English without one). */
export function liveLang(langs: readonly Lang[] = SUPPORTED_LANGS): Lang {
  const code = translateLive('common.langCode')
  return isSupportedLang(code, langs) ? code : 'en'
}
