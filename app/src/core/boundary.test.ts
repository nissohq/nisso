// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import ts from 'typescript'
import { afterEach, describe, expect, it } from 'vitest'

/**
 * Core boundary: nothing under `src/core/` or `src/server/` may reach `electron` through its runtime imports (static
 * `import` / `export … from`, dynamic `import()`, `require()`), transitively. Type-only imports are ignored (they are
 * erased at build time). Test files are not part of the graph.
 */
const SRC = resolve(__dirname, '..')

/** Bare specifiers that load Electron (itself, or a package that requires it at runtime). */
const ELECTRON = /^(electron|electron-[\w-]+|@electron\/[\w-]+)(\/.*)?$/

function runtimeSpecifiers(file: string, text: string): string[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const out: string[] = []
  const visit = (n: ts.Node): void => {
    if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier)) {
      const c = n.importClause
      const typeOnly =
        !!c &&
        (c.isTypeOnly ||
          (!c.name && !!c.namedBindings && ts.isNamedImports(c.namedBindings) && c.namedBindings.elements.length > 0 && c.namedBindings.elements.every((e) => e.isTypeOnly)))
      if (!typeOnly) out.push(n.moduleSpecifier.text)
    } else if (ts.isExportDeclaration(n) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier)) {
      const typeOnly =
        n.isTypeOnly || (!!n.exportClause && ts.isNamedExports(n.exportClause) && n.exportClause.elements.length > 0 && n.exportClause.elements.every((e) => e.isTypeOnly))
      if (!typeOnly) out.push(n.moduleSpecifier.text)
    } else if (ts.isImportEqualsDeclaration(n) && !n.isTypeOnly && ts.isExternalModuleReference(n.moduleReference) && ts.isStringLiteral(n.moduleReference.expression)) {
      out.push(n.moduleReference.expression.text)
    } else if (ts.isCallExpression(n) && n.arguments.length > 0 && ts.isStringLiteralLike(n.arguments[0])) {
      const isImport = n.expression.kind === ts.SyntaxKind.ImportKeyword
      const isRequire = ts.isIdentifier(n.expression) && n.expression.text === 'require'
      if (isImport || isRequire) out.push(n.arguments[0].text)
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return out
}

/** The source file a relative (or `@shared/`) specifier points at; null for a bare package or an asset. */
function resolveLocal(from: string, spec: string, srcRoot: string): string | null {
  let base: string
  if (spec.startsWith('@shared/')) base = join(srcRoot, 'shared', spec.slice('@shared/'.length))
  else if (spec.startsWith('.')) base = resolve(dirname(from), spec)
  else return null
  const stem = base.replace(/\.(js|mjs|cjs)$/, '')
  for (const c of [base, `${stem}.ts`, `${stem}.tsx`, join(base, 'index.ts'), join(base, 'index.tsx')]) {
    if (/\.(ts|tsx)$/.test(c) && fs.existsSync(c) && fs.statSync(c).isFile()) return c
  }
  return null
}

/** Every import chain (root → … → electron specifier) that reaches Electron, one per offending root-reachable edge. */
export function electronChains(roots: string[], srcRoot: string): string[][] {
  const chains: string[][] = []
  const seen = new Set<string>()
  const queue: { file: string; chain: string[] }[] = roots.map((f) => ({ file: f, chain: [relative(srcRoot, f)] }))
  while (queue.length) {
    const { file, chain } = queue.shift()!
    if (seen.has(file)) continue
    seen.add(file)
    for (const spec of runtimeSpecifiers(file, fs.readFileSync(file, 'utf8'))) {
      if (ELECTRON.test(spec)) {
        chains.push([...chain, spec])
        continue
      }
      const next = resolveLocal(file, spec, srcRoot)
      if (next && !seen.has(next)) queue.push({ file: next, chain: [...chain, relative(srcRoot, next)] })
    }
  }
  return chains
}

function sourcesUnder(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) sourcesUnder(p, out)
    else if (/\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) && !e.name.endsWith('.d.ts')) out.push(p)
  }
  return out
}

const tmps: string[] = []
afterEach(() => {
  for (const d of tmps.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

describe('core boundary', () => {
  it('core and server never reach electron', () => {
    const roots = [...sourcesUnder(join(SRC, 'core')), ...sourcesUnder(join(SRC, 'server'))]
    expect(roots.length).toBeGreaterThan(0)
    const chains = electronChains(roots, SRC).map((c) => c.join(' -> '))
    expect(chains).toEqual([])
  })

  it('the server entry is one of the roots once it exists', () => {
    const entry = join(SRC, 'server', 'index.ts')
    if (fs.existsSync(entry)) expect(sourcesUnder(join(SRC, 'server'))).toContain(entry)
  })

  it('self-check: a transitive electron import is reported with its chain; type-only imports are not', () => {
    const root = fs.mkdtempSync(join(os.tmpdir(), 'boundary-'))
    tmps.push(root)
    const w = (rel: string, text: string) => {
      fs.mkdirSync(dirname(join(root, rel)), { recursive: true })
      fs.writeFileSync(join(root, rel), text)
    }
    w('core/a.ts', "import { b } from '../lib/b'\nimport type { BrowserWindow } from 'electron'\nexport const a = b\n")
    w('lib/b.ts', "export { c as b } from '../main/c'\n")
    w('main/c.ts', "import { app } from 'electron'\nexport const c = app\n")
    w('core/d.ts', "export async function d() { return import('../main/e') }\n")
    w('main/e.ts', "const { shell } = require('electron/main')\nexport { shell }\n")
    w('core/f.ts', "import { type X } from '../main/c'\nexport type { Y } from '../main/c'\nexport const f = 1 as unknown as X\n")
    w('core/g.ts', "import { x } from '@shared/x'\nexport const g = x\n")
    w('shared/x.ts', "import 'electron-updater'\nexport const x = 1\n")
    const chains = electronChains(sourcesUnder(join(root, 'core')).sort(), root).map((c) => c.join(' -> '))
    expect(chains.sort()).toEqual(
      [
        'core/a.ts -> lib/b.ts -> main/c.ts -> electron',
        'core/d.ts -> main/e.ts -> electron/main',
        'core/g.ts -> shared/x.ts -> electron-updater'
      ].sort()
    )
  })
})
