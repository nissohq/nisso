// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

/**
 * Coexistence guard: two builds of this codebase (under two identities) may run on one macOS
 * account. Every machine-global name and port comes from `shared/coexist.ts` (derived from the identity), so:
 * - no string literal outside it names the app MCP server or the inbox-signals skill;
 * - no numeric literal outside it is one of the legacy fixed ports (MCP, relay, phone bridge, apps, Tailscale HTTPS);
 * - nothing registers an Electron globalShortcut (a machine-wide key binding the other app would fight over). If one
 *   is ever needed: register it per identity, catch a failed register() and show a notice; then update this guard.
 */
const SRC = __dirname
/** The source of the names, and test-only support files (never loaded by the app). */
const ALLOWED = (rel: string) => rel === 'shared/coexist.ts' || /(^|\/)test-support\.ts$/.test(rel)
const NAME_LITERAL = /^(nisso-goals|nisso-inbox-signals|mcp_servers\.nisso-goals)$/
const PORTS = new Set([9131, 9137, 9781, 9782, 8781])

function walk(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) walk(p, out)
    else if (/\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) && !e.name.endsWith('.d.ts')) out.push(p)
  }
  return out
}

export function scan(file: string, text: string): { name: number[]; port: number[]; shortcut: number[]; env: number[] } {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const name = new Set<number>()
  const port = new Set<number>()
  const shortcut = new Set<number>()
  const env = new Set<number>()
  const line = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1
  const visit = (n: ts.Node): void => {
    if ((ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) && NAME_LITERAL.test(n.text)) name.add(line(n))
    if (ts.isNumericLiteral(n) && PORTS.has(Number(n.text.replace(/_/g, '')))) port.add(line(n))
    if (ts.isIdentifier(n) && n.text === 'globalShortcut') shortcut.add(line(n))
    // A read of an env switch of the app (`<x>.env.NISSO_*` / `NISSO_MOBILE_*`): use appEnv/mobileEnv (main/app-env.ts).
    if (ts.isPropertyAccessExpression(n) && /^NISSO_(?!LLM_BRIDGE|MEMORY_)/.test(n.name.text) && /(^|\.)env$/.test(n.expression.getText(sf))) env.add(line(n))
    ts.forEachChild(n, visit)
  }
  visit(sf)
  const sorted = (s: Set<number>) => [...s].sort((a, b) => a - b)
  return { name: sorted(name), port: sorted(port), shortcut: sorted(shortcut), env: sorted(env) }
}

const files = walk(SRC)
  .map((abs) => ({ abs, rel: relative(SRC, abs).split('\\').join('/') }))
  .filter((f) => !ALLOWED(f.rel))
const hits = (k: 'name' | 'port' | 'shortcut' | 'env') => files.flatMap((f) => scan(f.abs, readFileSync(f.abs, 'utf8'))[k].map((l) => `${f.rel}:${l}`))

/** Each of these reads the whole source. */
const SLOW = 30_000

describe('coexistence guard', () => {
  it('the scan sees every form', () => {
    const sample = ["const a = 'nisso-goals'", 'const b = 9781', "import { globalShortcut } from 'electron'", "const c = 'nisso-inbox-signals-x'", 'const d = 9_131', 'const e = process.env.NISSO_DIAG', 'const f = env.NISSO_MOBILE_PORT'].join('\n')
    expect(scan('a.ts', sample)).toEqual({ name: [1], port: [2, 5], shortcut: [3], env: [6, 7] })
  })
  it('no goals-MCP or skill name literal outside shared/coexist.ts', () => expect(hits('name')).toEqual([]), SLOW)
  it('no legacy fixed port literal outside shared/coexist.ts', () => expect(hits('port')).toEqual([]), SLOW)
  it('no globalShortcut registration', () => expect(hits('shortcut')).toEqual([]), SLOW)
  it('no private-named env switch read outside main/app-env.ts', () => expect(hits('env')).toEqual([]), SLOW)
})
