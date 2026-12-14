import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

/**
 * Literal guard: no Hungarian UI text (a string, template or JSX text literal with
 * a Hungarian accented letter) may live in code outside src/locales. Comments are
 * ignored. Data that must stay Hungarian carries `// i18n-ignore: <reason>` on the
 * same line as the literal. Files that still hold Hungarian for a known reason are
 * listed in PENDING; the list must shrink over time.
 */
const SRC = __dirname
const ROOTS = ['renderer', 'shared', 'main', 'core', 'server']
const HU = /[áéíóöőúüűÁÉÍÓÖŐÚÜŰ]/
/** Test-only helpers that are not named *.test.*. */
const TEST_SUPPORT = /^(test-setup|testApi|fixtures)\.tsx?$/
const IGNORE = /i18n-ignore:\s*\S/
/**
 * Hungarian without accented letters slips past HU. These are common unaccented Hungarian words that are not
 * English words or identifiers (ambiguous ones such as ide, van, az, meg, mp, ma, ez, oda, itt, sor, egy are left out on
 * purpose: they are ordinary English words or acronyms); they count only as whole words in prose: JSX text, a literal holding whitespace,
 * or a prose attribute (aria-label, title, placeholder, alt).
 */
const HU_WORDS = [
  'nincs', 'nincsenek', 'minden', 'mindig', 'hol', 'teljes', 'oldal', 'oldala', 'oldalon', 'rejtve', 'rejtett',
  'csapat', 'perc', 'perce', 'percre', 'napja', 'napok', 'ennek', 'annak', 'botnak', 'botok', 'botot',
  'feladat', 'feladata', 'feladatok', 'kimenet', 'csonkolva', 'karakter', 'nem', 'vagy', 'csak',
  'kell', 'lesz', 'ezt', 'azt', 'hogy', 'alap', 'hiba', 'sorok',
  'kattints', 'dolgozzon', 'tegnap', 'holnap'
]
const HU_WORD = new RegExp(`(?<![\\p{L}\\d_-])(?:${HU_WORDS.join('|')})(?![\\p{L}\\d_-])`, 'iu')
const PROSE_ATTR = /^(aria-label|title|placeholder|alt)$/

/** Path (relative to src) or directory prefix ending in "/" -> reason. Empty: every file is extracted or bot-facing English. */
const PENDING: Record<string, string> = {}

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, name.name)
    if (name.isDirectory()) walk(p, out)
    else if (/\.tsx?$/.test(name.name) && !/\.test\.tsx?$/.test(name.name) && !name.name.endsWith('.d.ts') && !TEST_SUPPORT.test(name.name)) out.push(p)
  }
  return out
}

/** Lines (1-based) holding a Hungarian literal that is not marked i18n-ignore. */
export function hungarianLiteralLines(file: string, text: string): number[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const lines = text.split('\n')
  const hits = new Set<number>()
  const visit = (n: ts.Node): void => {
    let literal: string | undefined
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) literal = n.text
    else if (ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) literal = n.text
    else if (ts.isJsxText(n)) literal = n.text
    if (literal !== undefined && HU.test(literal)) {
      const start = n.getStart(sf)
      const first = sf.getLineAndCharacterOfPosition(start).line
      const last = sf.getLineAndCharacterOfPosition(n.getEnd()).line
      let ignored = false
      for (let l = first; l <= last; l++) if (IGNORE.test(lines[l] ?? '')) ignored = true
      if (!ignored) hits.add(first + 1)
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return [...hits].sort((a, b) => a - b)
}

/** Lines (1-based) holding unaccented Hungarian prose (see HU_WORDS) that is not marked i18n-ignore. */
export function unaccentedHungarianLines(file: string, text: string): number[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const lines = text.split('\n')
  const hits = new Set<number>()
  const visit = (n: ts.Node): void => {
    let literal: string | undefined
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) literal = n.text
    else if (ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) literal = n.text
    else if (ts.isJsxText(n)) literal = n.text
    if (literal !== undefined) {
      const attr = n.parent && ts.isJsxAttribute(n.parent) ? n.parent.name.getText(sf) : ''
      const prose = ts.isJsxText(n) || /\s/.test(literal) || PROSE_ATTR.test(attr)
      if (prose && !HU.test(literal) && HU_WORD.test(literal)) {
        const first = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line
        const last = sf.getLineAndCharacterOfPosition(n.getEnd()).line
        let ignored = false
        for (let l = first; l <= last; l++) if (IGNORE.test(lines[l] ?? '')) ignored = true
        if (!ignored) hits.add(first + 1)
      }
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return [...hits].sort((a, b) => a - b)
}

/** Lines (1-based) where an `i18n-ignore` marker sits in JSX text: it renders as visible text, not a comment. */
export function jsxTextMarkerLines(file: string, text: string): number[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const hits = new Set<number>()
  const visit = (n: ts.Node): void => {
    if (ts.isJsxText(n) && /i18n-ignore/.test(n.text)) {
      const at = n.getStart(sf) + n.getText(sf).indexOf('i18n-ignore')
      hits.add(sf.getLineAndCharacterOfPosition(at).line + 1)
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return [...hits].sort((a, b) => a - b)
}

const pendingFor = (rel: string): string | undefined =>
  PENDING[rel] ?? Object.entries(PENDING).find(([k, _]) => k.endsWith('/') && rel.startsWith(k))?.[1]

const all = ROOTS.filter((r) => existsSync(join(SRC, r))).flatMap((r) => walk(join(SRC, r))).map((f) => ({ abs: f, rel: relative(SRC, f) }))

describe('i18n literal guard', () => {
  it('detects literals, not comments', () => {
    expect(hungarianLiteralLines('a.tsx', "// árvíz\nconst a = 'ő'\nconst b = `x ${1} ü`\nconst c = <b>é</b>\n/* ű */")).toEqual([2, 3, 4])
    expect(hungarianLiteralLines('a.ts', "const a = 'ő' // i18n-ignore: data")).toEqual([])
  })

  it('detects unaccented Hungarian prose, not code or English', () => {
    const src = [
      'const a = <p>Nincs bot.</p>',
      'const b = <i aria-label="Csapat" />',
      'const c = `${n} perc`',
      "const d = 'nincs'",
      "const e = 'No bot here, sorry'",
      "const f = 'Csak a Macen' // i18n-ignore: data",
      "const g = 'Nincs több.'"
    ].join('\n')
    expect(unaccentedHungarianLines('a.tsx', src)).toEqual([1, 2, 3])
  })

  it('catches typical unaccented Hungarian', () => {
    expect(unaccentedHungarianLines('a.ts', "const a = 'Hol dolgozzon'\nconst b = 'Nincs bot'")).toEqual([1, 2])
  })

  it('does not flag English that contains Hungarian-looking words', () => {
    const src = ['Open in IDE', 'Deliver the van', 'AZ region', 'Ask Meg to review', 'The MP of the team'].map((t, i) => `const s${i} = '${t}'`).join('\n')
    expect(unaccentedHungarianLines('a.ts', src)).toEqual([])
  })

  it('finds an i18n-ignore marker written as JSX text', () => {
    expect(jsxTextMarkerLines('a.tsx', "const a = (\n  <p>\n    <span>{x}</span> // i18n-ignore: data\n  </p>\n)")).toEqual([3])
    expect(jsxTextMarkerLines('a.tsx', "const a = <p>{x}</p> // i18n-ignore: data\nconst b = <p>{/* i18n-ignore: data */}</p>")).toEqual([])
  })

  it('no i18n-ignore marker is rendered as JSX text', () => {
    const offenders: string[] = []
    for (const { abs, rel } of all) {
      if (!rel.endsWith('.tsx')) continue
      const lines = jsxTextMarkerLines(abs, readFileSync(abs, 'utf8'))
      if (lines.length) offenders.push(`${rel}:${lines.join(',')}`)
    }
    expect(offenders, 'a // comment inside JSX is visible text: use {/* i18n-ignore: … */} or move the literal out of JSX').toEqual([])
  })

  it('has no Hungarian literals outside the locale files', () => {
    const offenders: string[] = []
    for (const { abs, rel } of all) {
      if (pendingFor(rel)) continue
      const lines = hungarianLiteralLines(abs, readFileSync(abs, 'utf8'))
      if (lines.length) offenders.push(`${rel}:${lines.join(',')}`)
    }
    expect(offenders, 'Hungarian literal: move it to src/locales or mark it // i18n-ignore: <reason>').toEqual([])
  })

  it('has no unaccented Hungarian prose outside the locale files', () => {
    const offenders: string[] = []
    for (const { abs, rel } of all) {
      if (pendingFor(rel)) continue
      const lines = unaccentedHungarianLines(abs, readFileSync(abs, 'utf8'))
      if (lines.length) offenders.push(`${rel}:${lines.join(',')}`)
    }
    expect(offenders, 'Hungarian without accents: move it to src/locales or mark it // i18n-ignore: <reason>').toEqual([])
  })

  it('every PENDING entry still exists and still contains Hungarian', () => {
    const stale: string[] = []
    for (const key of Object.keys(PENDING)) {
      const matches = all.filter(({ rel }) => (key.endsWith('/') ? rel.startsWith(key) : rel === key))
      const live = matches.some(({ abs }) => hungarianLiteralLines(abs, readFileSync(abs, 'utf8')).length > 0)
      if (!live) stale.push(key)
    }
    expect(stale, 'remove from PENDING: file gone or already clean').toEqual([])
  })
})
