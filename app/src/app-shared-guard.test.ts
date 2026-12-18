import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { builtinModules } from 'node:module'
import { dirname, join, relative } from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

/**
 * The iPhone app has a copy of `shared/bridge/**`, `shared/widget.ts` and all that they import, types included. It runs on
 * React Native: no Node, Electron or browser there, and nothing from the renderer or main may slip into the copy.
 */
const SRC = __dirname
const PACKAGES = ['i18next', 'react-i18next', 'zod']
const BROWSER = new Set(['window', 'document', 'localStorage', 'navigator'])
/** Also missing there, the types of such things included. */
const MISSING = new Set([...BROWSER, 'sessionStorage', 'indexedDB', 'crypto', 'Buffer', 'Storage', 'CryptoKey', 'SubtleCrypto'])

const parse = (text: string): ts.SourceFile => ts.createSourceFile('a.ts', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)

/** What a file imports, also as a type (`import('./x').Y`), by `export … from` and by a late `import()`. */
function importsOf(text: string): string[] {
  const out: string[] = []
  const visit = (n: ts.Node): void => {
    if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier) out.push((n.moduleSpecifier as ts.StringLiteral).text)
    else if (ts.isImportTypeNode(n) && ts.isLiteralTypeNode(n.argument)) out.push((n.argument.literal as ts.StringLiteral).text)
    else if (ts.isCallExpression(n) && (n.expression.kind === ts.SyntaxKind.ImportKeyword || n.expression.getText() === 'require'))
      out.push(n.arguments[0] && ts.isStringLiteralLike(n.arguments[0]) ? n.arguments[0].text : '(computed)')
    ts.forEachChild(n, visit)
  }
  visit(parse(text))
  return out
}

/** The globals of `names` that a file uses, and `AbortSignal.timeout` and its like, which React Native does not have either. */
function globalsIn(text: string, names: Set<string>): string[] {
  const out = new Set<string>()
  const visit = (n: ts.Node): void => {
    if (ts.isPropertyAccessExpression(n) && n.expression.getText() === 'AbortSignal') out.add(n.getText())
    if (ts.isIdentifier(n) && names.has(n.text)) {
      const p = n.parent
      const onlyAName = (ts.isPropertyAccessExpression(p) && p.name === n && p.expression.getText() !== 'globalThis') || ((ts.isPropertyAssignment(p) || ts.isPropertySignature(p)) && p.name === n)
      if (!onlyAName) out.add(n.text)
    }
    ts.forEachChild(n, visit)
  }
  visit(parse(text))
  return [...out]
}

/** The file that a relative import leads to; null = not one of `shared/`. */
function inShared(from: string, spec: string): string | null {
  const p = join(dirname(from), spec)
  if (relative(join(SRC, 'shared'), p).startsWith('..')) return null
  return [p, `${p}.ts`, join(p, 'index.ts')].find((f) => /\.(ts|json)$/.test(f) && existsSync(f)) ?? null
}

const allowed = (spec: string): boolean => PACKAGES.includes(spec) && !builtinModules.includes(spec)

function tree(roots: string[]): { files: string[]; outside: string[] } {
  const files = new Set<string>()
  const outside: string[] = []
  const todo = [...roots]
  for (let f = todo.pop(); f; f = todo.pop()) {
    if (files.has(f)) continue
    files.add(f)
    if (f.endsWith('.json')) continue
    for (const spec of importsOf(readFileSync(f, 'utf8'))) {
      const next = spec.startsWith('.') ? inShared(f, spec) : null
      if (next) todo.push(next)
      else if (!allowed(spec)) outside.push(`${relative(SRC, f)} -> ${spec}`)
    }
  }
  return { files: [...files].sort(), outside }
}

const BRIDGE = join(SRC, 'shared/bridge')
const bridge = existsSync(BRIDGE)
  ? (readdirSync(BRIDGE, { recursive: true }) as string[]).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts')).map((f) => join(BRIDGE, f))
  : []
const all = tree([...bridge, join(SRC, 'shared/widget.ts')])
const using = (files: string[], names: Set<string>): string[] =>
  files.filter((f) => f.endsWith('.ts')).flatMap((f) => globalsIn(readFileSync(f, 'utf8'), names).map((g) => `${relative(SRC, f)}: ${g}`))

describe('what the iPhone app has a copy of', () => {
  it('sees every way to import', () => {
    const src = "import a from 'a'\nimport type { B } from './b'\nexport * from './c'\nconst d = import('d')\ntype E = import('./e').E\nconst f = require('fs')\n// import g from 'g'\nimport 'h'"
    expect(importsOf(src)).toEqual(['a', './b', './c', 'd', './e', 'fs', 'h'])
  })

  it('tells what is outside', () => {
    const from = join(SRC, 'shared/widget.ts')
    for (const s of ['../renderer/mobile/platform', '../main/prefs', '../core/secret-box', './no-such-file']) expect(inShared(from, s), s).toBeNull()
    expect(inShared(from, './i18n')).toBe(join(SRC, 'shared/i18n/index.ts'))
    for (const s of ['fs', 'node:fs', 'electron', 'ws', 'react-dom']) expect(allowed(s), s).toBe(false)
  })

  it('sees a global, not a name, a text or a comment', () => {
    expect(globalsIn("window.open(u)\nglobalThis.crypto.subtle\nconst a = { signal: AbortSignal.timeout(5) }", MISSING)).toEqual(['window', 'crypto', 'AbortSignal.timeout'])
    expect(globalsIn("// window\nconst a = { document: 'window' }\na.document\ninterface B { navigator: string; s: AbortSignal }", MISSING)).toEqual([])
  })

  it('the bridge client and the sign-in are there', () => {
    expect(bridge.map((f) => relative(BRIDGE, f)).sort()).toEqual(['client.ts', 'device-auth.ts', 'host.ts', 'upload.ts'])
  })

  it('imports nothing from Node, Electron, the renderer or main, and no other package', () => {
    expect(all.outside).toEqual([])
  })

  it('shared/bridge uses no window, document, localStorage or navigator', () => {
    expect(using(bridge, BROWSER)).toEqual([])
  })

  it('nor does anything it imports use what React Native does not have', () => {
    expect(using(all.files, MISSING)).toEqual([])
  })
})
