// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

/**
 * Engine guard: only `main/engine/` knows where the engine lives. No `.hermes` path literal (string, template or
 * no-substitution literal; comments ignored) outside `main/engine/` and `main/files/sensitive.ts` (which protects the
 * real home by intent), and no `*.env.HERMES_HOME` read outside `main/engine/`.
 */
const MAIN = join(__dirname, '..')
const DOT_HOME = /(^|[/'"\s])\.hermes($|[/'"\s])/
const LITERAL_ALLOWED = (rel: string) => rel.startsWith('engine/') || rel === 'files/sensitive.ts'
const ENV_ALLOWED = (rel: string) => rel.startsWith('engine/')

function walk(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) walk(p, out)
    else if (/\.ts$/.test(e.name) && !/\.test\.ts$/.test(e.name) && !e.name.endsWith('.d.ts')) out.push(p)
  }
  return out
}

/** Lines (1-based) with a `.hermes` path literal, and lines reading `<x>.env.HERMES_HOME` / `<x>.env['HERMES_HOME']`. */
export function scan(file: string, text: string): { literal: number[]; env: number[] } {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const literal = new Set<number>()
  const env = new Set<number>()
  const line = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1
  const isEnv = (x: ts.Expression) =>
    (ts.isPropertyAccessExpression(x) && x.name.text === 'env') || (ts.isIdentifier(x) && x.text === 'env')
  const visit = (n: ts.Node): void => {
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) {
      if (DOT_HOME.test(n.text)) literal.add(line(n))
    }
    if (ts.isPropertyAccessExpression(n) && n.name.text === 'HERMES_HOME' && isEnv(n.expression)) env.add(line(n))
    if (ts.isElementAccessExpression(n) && ts.isStringLiteralLike(n.argumentExpression) && n.argumentExpression.text === 'HERMES_HOME' && isEnv(n.expression)) env.add(line(n))
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return { literal: [...literal].sort((a, b) => a - b), env: [...env].sort((a, b) => a - b) }
}

const files = walk(MAIN).map((abs) => ({ abs, rel: relative(MAIN, abs).split('\\').join('/') }))

describe('.hermes literal guard', () => {
  it('the scan sees every form', () => {
    const sample = [
      "// ~/.hermes in a comment is fine",
      "const a = join(home, '.hermes')",
      'const b = `~/.hermes/profiles/${id}`',
      'const c = `${home}/.hermes`',
      "const d = process.env.HERMES_HOME || 'x'",
      "const e = env['HERMES_HOME']",
      "const f = 'com.example.hermesapp'",
      "console.info('a throwaway HERMES_HOME to try it')",
      '/* .hermes */ const g = "/x/.hermes/y"'
    ].join('\n')
    expect(scan('a.ts', sample)).toEqual({ literal: [2, 3, 4, 9], env: [5, 6] })
  })

  it('no .hermes path literal outside engine/ and files/sensitive.ts', () => {
    const hits = files
      .filter((f) => !LITERAL_ALLOWED(f.rel))
      .flatMap((f) => scan(f.abs, readFileSync(f.abs, 'utf8')).literal.map((l) => `main/${f.rel}:${l}`))
    expect(hits).toEqual([])
  })

  it('no HERMES_HOME env read outside engine/', () => {
    const hits = files
      .filter((f) => !ENV_ALLOWED(f.rel))
      .flatMap((f) => scan(f.abs, readFileSync(f.abs, 'utf8')).env.map((l) => `main/${f.rel}:${l}`))
    expect(hits).toEqual([])
  })
})
