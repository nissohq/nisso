import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CSS_FILES, decls, readCss, rules, schemeTokens } from './test-utils/css-tokens'

const SRC = join(__dirname)
const read = (rel: string): string => readFileSync(join(SRC, rel), 'utf8')

describe('type', () => {
  it('no Inter left', () => {
    for (const f of CSS_FILES) expect(readCss(f), f).not.toMatch(/Inter/)
    expect(read('main.tsx')).not.toMatch(/Inter|inter'/)
    expect(read('mobile/main.tsx')).not.toMatch(/fontsource-variable\/inter/)
    const pkg = JSON.parse(readFileSync(join(SRC, '../../package.json'), 'utf8'))
    expect(Object.keys(pkg.dependencies ?? {}).join()).not.toMatch(/inter$|inter,|inter\b/)
  })

  it('Geist is loaded on desktop and mobile', () => {
    const d = read('main.tsx')
    expect(d).toContain("import '@fontsource-variable/geist'")
    expect(d).toContain("'@fontsource-variable/geist-mono'")
    const m = read('mobile/main.tsx')
    expect(m).toContain("import('@fontsource-variable/geist')")
    expect(m).toContain("import('@fontsource-variable/geist-mono')")
  })

  it('one mono stack', () => {
    for (const f of CSS_FILES)
      for (const r of rules(readCss(f)))
        for (const [k, v] of Object.entries(decls(r.body)))
          if (v.includes('ui-monospace')) expect(k, `${f} ${r.selector}`).toBe('--mono')
  })

  it('body type', () => {
    const body = rules(readCss('theme.css')).find((r) => r.selector === 'body')!
    const d = decls(body.body)
    expect(d['font']).toBe('var(--fw-regular) 13px/1.5 var(--font)')
    expect(d['letter-spacing']).toBe('.012em')
    expect(d['-webkit-font-smoothing']).toBe('antialiased')
    expect(d['-moz-osx-font-smoothing']).toBe('grayscale')
  })

  it('weights come from tokens', () => {
    for (const f of CSS_FILES)
      for (const r of rules(readCss(f)))
        for (const [k, v] of Object.entries(decls(r.body))) {
          if (k === 'font-weight') expect(v, `${f} ${r.selector}`).not.toMatch(/^(400|650|700)$/)
          if (k === 'font') expect(v, `${f} ${r.selector}`).not.toMatch(/^(400|650|700)\s/)
        }
  })
})

const isCardBg = (d: Record<string, string>): boolean =>
  ['background', 'background-color'].some((k) => /^var\(--(card|m-surface)\)$/.test(d[k] ?? ''))

describe('rings', () => {
  it('cards use the ring, not a 1px border', () => {
    let exempt = 0
    for (const f of CSS_FILES) {
      const raw = readFileSync(join(SRC, f), 'utf8')
      for (const r of rules(readCss(f))) {
        const d = decls(r.body)
        if (!isCardBg(d)) continue
        const border = d['border']
        const has = (border !== undefined && !/^(0|none)\b/.test(border)) || d['border-width'] === '1px'
        if (!has) continue
        const keep = raw.includes(r.selector) && new RegExp(`${r.selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{[^}]*keep-border`).test(raw)
        if (keep) exempt++
        else expect.fail(`${f} ${r.selector} has a card background and a border: ${border}`)
      }
    }
    expect(exempt).toBeLessThanOrEqual(3)
  })

  it('no 1px solid line borders', () => {
    for (const f of CSS_FILES)
      expect(readCss(f), f).not.toMatch(/1px solid var\(--(border|line|line-2|m-sep|input)\)/)
  })

  it('focus is 1.5px blue', () => {
    for (const f of CSS_FILES)
      for (const r of rules(readCss(f))) {
        if (!r.selector.includes(':focus-visible')) continue
        const d = decls(r.body)
        const where = `${f} ${r.selector}`
        if (d['outline'] !== undefined && !/^(none|0)$/.test(d['outline']))
          expect(d['outline'], where).toBe('1.5px solid var(--accent-blue)')
        if (d['outline'] === 'none' || d['outline'] === '0') {
          if (d['box-shadow'] === undefined) continue
        }
        if (d['box-shadow'] !== undefined && !/^(none|0)$/.test(d['box-shadow']))
          expect(d['box-shadow'], where).toMatch(/var\(--focus\)|1\.5px var\(--accent-blue\)/)
      }
  })

  it('--focus token exists', () => {
    expect(schemeTokens(readCss('theme.css'), 'light', { resolve: false })['--focus']).toBe('0 0 0 1.5px var(--accent-blue)')
  })

  it('no literal box-shadow on a card rule', () => {
    for (const f of CSS_FILES)
      for (const r of rules(readCss(f))) {
        const d = decls(r.body)
        if (!isCardBg(d) || d['box-shadow'] === undefined || d['box-shadow'].startsWith('inset') || d['box-shadow'].includes('100vmax')) continue
        expect(d['box-shadow'], `${f} ${r.selector}`).toMatch(/^(var\(--(shadow-card|shadow-pop|ring-edge)\)|none)$/)
      }
  })

  it('primary is reserved for the blue roles', () => {
    const allowed = /^(\.btn|\.composer-send|\.state-dot-fresh|\.rt-dot\.run|\.rb-live|\.rv-live|\.rail-badge|::selection|a\b)/
    for (const f of CSS_FILES)
      for (const r of rules(readCss(f)))
        for (const [k, v] of Object.entries(decls(r.body)))
          if (/var\(--primary(-foreground)?\)/.test(v) && !k.startsWith('--'))
            expect(allowed.test(r.selector.trim()), `${f} ${r.selector} { ${k}: ${v} }`).toBe(true)
  })
})

function tsxFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name)
    return e.isDirectory() ? tsxFiles(p) : p.endsWith('.tsx') ? [p] : []
  })
}

describe('radius', () => {
  const light = schemeTokens(readCss('theme.css'), 'light')

  it('the scale exists', () => {
    expect(
      Object.fromEntries(Object.entries(light).filter(([k]) => k.startsWith('--r-')))
    ).toEqual({
      '--r-xs': '2px',
      '--r-sm': '4px',
      '--r-md': '6px',
      '--r-lg': '8px',
      '--r-xl': '12px',
      '--r-2xl': '16px',
      '--r-card': '18px',
      '--r-full': '999px'
    })
    expect(light['--radius']).toBe('8px')
    expect(readCss('mobile/mobile.css')).toMatch(/--m-radius:\s*var\(--r-xl\)/)
  })

  it('no literal radius left', () => {
    for (const f of CSS_FILES)
      for (const r of rules(readCss(f)))
        for (const [k, v] of Object.entries(decls(r.body))) {
          if (!/^border(-(top|bottom)-(left|right))?-radius$/.test(k)) continue
          const rest = v.replace(/var\([^)]*\)/g, '')
          expect(rest, `${f} ${r.selector} { ${k}: ${v} }`).not.toMatch(/[1-9]\d*(\.\d+)?(px|%|rem|em|vmax)|0\.\d+/)
        }
  })

  it('no legacy radius-lg', () => {
    for (const f of CSS_FILES) expect(readCss(f), f).not.toMatch(/var\(--radius-lg\)/)
    const root = rules(readCss('theme.css')).find((r) => r.selector === ':root')!
    expect(decls(root.body)['--radius-lg']).toBeUndefined()
  })

  it('no arbitrary Tailwind radius', () => {
    for (const p of tsxFiles(SRC)) expect(readFileSync(p, 'utf8'), p).not.toMatch(/rounded-\[/)
  })
})

describe('motion', () => {
  const theme = (): string => readCss('theme.css')

  it('motion tokens have the spec values', () => {
    const root = rules(theme()).find((r) => r.selector === ':root')!
    const d = decls(root.body)
    expect(d['--ease-out']).toBe('cubic-bezier(.22,1,.36,1)')
    expect(d['--dur-fast']).toBe('.12s')
    expect(d['--dur']).toBe('.18s')
    expect(d['--dur-panel']).toBe('.24s')
    expect(d['--dur-sheet']).toBe('.26s')
    expect(d['--dur-rise']).toBe('.32s')
  })

  it('the four keyframes exist', () => {
    const css = theme()
    expect(css).toMatch(/@keyframes msg-in\s*\{[^}]*translateY\(4px\)/)
    expect(css).toMatch(/@keyframes panel-in\s*\{[^}]*translateX\(28px\)/)
    expect(css).toMatch(/@keyframes sheet-in\s*\{[^}]*translateY\(100%\)/)
    expect(css).toMatch(/@keyframes rise\s*\{[^}]*translateY\(8px\)/)
  })

  it('reduced motion switches everything off', () => {
    const css = theme()
    const at = css.lastIndexOf('@media (prefers-reduced-motion: reduce)')
    expect(at).toBeGreaterThan(css.lastIndexOf('@keyframes'))
    const block = css.slice(at)
    expect(block).toContain('animation-duration: .01ms !important')
    expect(block).toContain('animation-iteration-count: 1 !important')
    expect(block).toContain('transition-duration: .01ms !important')
    expect(block).toContain(':active { transform: none !important; }')
  })

  it('no stray easing', () => {
    const kept = /^(chat-spin|chat-blink|slash-in|state-pulse)\b/
    for (const f of CSS_FILES)
      for (const r of rules(readCss(f)))
        for (const [k, v] of Object.entries(decls(r.body))) {
          if (k !== 'animation' && k !== 'transition') continue
          if (k === 'animation' && kept.test(v.trim())) continue
          const rest = v.replace(/cubic-bezier\([^)]*\)|var\([^)]*\)/g, '')
          expect(rest, `${f} ${r.selector} { ${k}: ${v} }`).not.toMatch(/\bease(-in|-out|-in-out)?\b/)
        }
  })

  it('session-tasks-in is gone', () => {
    expect(readCss('chat/chat.css')).not.toContain('session-tasks-in')
  })
})

// "Sunday, December 13" and the clock do not fit beside the name and the title on a phone.
it('the phone summary card has the date and time on a line of their own', () => {
  const css = rules(readCss('mobile/mobile.css'))
  const of = (sel: string) => css.find((r) => r.selector === `.m-shell ${sel}`)?.body ?? ''
  expect(of('.brief-head')).toMatch(/display:\s*grid/)
  for (const sel of ['.brief-date', '.brief-time']) expect(of(sel)).toMatch(/grid-row:\s*2/)
})

it('a time on Home stays on one line ("08:00 AM")', () => {
  expect(rules(readCss('pages/home-today.css')).find((r) => r.selector === '.ht-time')?.body).toMatch(/white-space:\s*nowrap/)
})

describe('press feedback', () => {
  // `:active` also matches every ancestor of the pressed element: a rule on it would take the centering transform off a
  // dialog while a field in it is pressed, so the release lands on the backdrop (Reduce Motion on the Mac).
  it('no rule sets transform on a bare :active', () => {
    for (const f of CSS_FILES)
      for (const r of rules(readCss(f)))
        if ('transform' in decls(r.body))
          for (const part of r.selector.split(','))
            expect(part.trim(), `${f}: ${r.selector}`).not.toMatch(/^(\*|::?[\w-]+)?:active\b/)
  })
})
