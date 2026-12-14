// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { IDENTITY, LEGACY_IDENTITY, allSchemes } from './shared/identity'

/**
 * Identity guard: the app's appId, URL scheme and VAPID subject come only from `shared/identity.*`. No string literal
 * (string, template or no-substitution literal; comments ignored) in a non-test file under `src/` holds one of them,
 * and `shared/apps.ts` does not assign a literal to `APP_PROTOCOL`.
 */
const SRC = __dirname
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
/** The appIds (current and legacy), `<scheme>://` and the VAPID subject's `mailto:<local>@`, from identity.json. */
const IDENTITY_LITERAL = new RegExp(
  [
    ...new Set([IDENTITY.appId, LEGACY_IDENTITY.appId]),
    ...allSchemes().map((s) => `${s}://`),
    ...new Set([IDENTITY.vapidSubject, LEGACY_IDENTITY.vapidSubject].map((v) => v.slice(0, v.indexOf('@') + 1)))
  ].map(esc).join('|')
)
const ALLOWED = (rel: string) => /^shared\/identity\.[a-z]+$/.test(rel)

function walk(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) walk(p, out)
    else if (/\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) && !e.name.endsWith('.d.ts')) out.push(p)
  }
  return out
}

/** Lines (1-based) with an identity literal, and lines assigning a literal to `APP_PROTOCOL`. */
export function scan(file: string, text: string): { literal: number[]; protocol: number[] } {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const literal = new Set<number>()
  const protocol = new Set<number>()
  const line = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1
  const visit = (n: ts.Node): void => {
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) {
      if (IDENTITY_LITERAL.test(n.text)) literal.add(line(n))
    }
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === 'APP_PROTOCOL' && n.initializer && ts.isStringLiteralLike(n.initializer)) {
      protocol.add(line(n))
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return { literal: [...literal].sort((a, b) => a - b), protocol: [...protocol].sort((a, b) => a - b) }
}

const files = walk(SRC).map((abs) => ({ abs, rel: relative(SRC, abs).split('\\').join('/') }))

describe('identity literal guard', () => {
  it('the scan sees every form', () => {
    const sample = [
      `// ${LEGACY_IDENTITY.scheme}://apps/x in a comment is fine`,
      `const a = '${LEGACY_IDENTITY.appId}'`,
      'const b = `' + LEGACY_IDENTITY.scheme + '://apps/${slug}`',
      `const c = \`\${x}${LEGACY_IDENTITY.vapidSubject}\``,
      "export const APP_PROTOCOL = 'some-app'",
      "const d = { author: 'some-app' }",
      `/* ${LEGACY_IDENTITY.appId} */ const e = "x"`
    ].join('\n')
    expect(scan('a.ts', sample)).toEqual({ literal: [2, 3, 4], protocol: [5] })
  })

  it('no identity literal outside shared/identity.*', () => {
    const hits = files
      .filter((f) => !ALLOWED(f.rel))
      .flatMap((f) => scan(f.abs, readFileSync(f.abs, 'utf8')).literal.map((l) => `${f.rel}:${l}`))
    expect(hits).toEqual([])
  }, 30_000) // reads the whole source

  it('APP_PROTOCOL is not a literal', () => {
    const f = join(SRC, 'shared', 'apps.ts')
    expect(scan(f, readFileSync(f, 'utf8')).protocol).toEqual([])
  })
})
