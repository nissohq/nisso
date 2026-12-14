import { describe, expect, it } from 'vitest'
import { ASKED_MAX, askedParts, cutParts, hidesSome, visible } from './asked'

describe('visible', () => {
  it.each([
    ['a‮b', 'a\\u202Eb'],
    ['a⁦b⁩', 'a\\u2066b\\u2069'],
    ['a​b‍c﻿d', 'a\\u200Bb\\u200Dc\\uFEFFd'],
    ['a\u0000\u001Bb\u007F\u0085', 'a\\u0000\\u001Bb\\u007F\\u0085'],
    ['a\rb\tc', 'a\\u000Db\\u0009c'],
    ['a b　c d e', 'a\\u00A0b\\u3000c\\u2028d\\u2029e'],
    ['a­b؜c͏dᅟeㅤf⠀g️h', 'a\\u00ADb\\u061Cc\\u034Fd\\u115Fe\\u3164f\\u2800g\\uFE0Fh'],
    ['a\u{E0041}b', 'a\\u{E0041}b'],
    ['a\uD800b', 'a\\uD800b'],
    ['é́', 'é\\u0301'],
    ['⏎␠', '\\u23CE\\u2420'],
    ['a\nb', 'a⏎\nb'],
    ['a\n\nb', 'a⏎\n⏎\nb'],
    ['a\n\n \n\n\nb', 'a⏎×5\nb'],
    ['a' + ' '.repeat(40) + 'b', 'a␠×40b'],
    ['árvíztűrő tükörfúrógép 你好 👍 | x', 'árvíztűrő tükörfúrógép 你好 👍 | x']
  ])('%j', (from, to) => expect(visible(from)).toBe(to))
})

describe('askedParts', () => {
  it('names every part, drops none that occurs in another, and makes each visible', () => {
    expect(
      askedParts({
        session_id: 's', request_id: 'r', choices: ['once'], pattern_key: 'k', tool_name: 'x', command: 'x\nHost: y‮',
        args: { a: 'x', 'b‮': { c: 1 }, d: false }, path: 'x', odd: 'new', description: 'd​'
      })
    ).toEqual([
      { kind: 'tool', text: 'x' },
      { kind: 'command', text: 'x⏎\nHost: y\\u202E' },
      { kind: 'argument', name: 'a', text: 'x' },
      { kind: 'argument', name: 'b\\u202E', text: '{"c":1}' },
      { kind: 'argument', name: 'd', text: 'false' },
      { kind: 'argument', name: 'path', text: 'x' },
      { kind: 'argument', name: 'odd', text: 'new' },
      { kind: 'reason', text: 'd\\u200B' }
    ])
    expect(askedParts({ arguments: ['x'] })).toEqual([{ kind: 'argument', name: 'arguments', text: '["x"]' }])
    expect(askedParts(undefined)).toEqual([])
  })

  it('cuts at the limit of all parts together', () => {
    const p = (n: number) => [{ kind: 'command' as const, text: 'x'.repeat(n) }, { kind: 'reason' as const, text: 'yy' }]
    expect(cutParts(p(ASKED_MAX - 2))).toEqual({ asked: p(ASKED_MAX - 2) })
    expect(cutParts(p(ASKED_MAX - 1))).toEqual({ asked: [{ kind: 'command', text: 'x'.repeat(ASKED_MAX - 1) }, { kind: 'reason', text: 'y' }], cut: true })
    expect(cutParts(p(ASKED_MAX + 5))).toEqual({ asked: [{ kind: 'command', text: 'x'.repeat(ASKED_MAX) }], cut: true })
  })

  it.each(['export A=***', ": '[REDACTED PRIVATE KEY]'", '«redacted:ghp_…»', 'curl -H "Bearer sk-p12...7890"', '{\n  "a": 1\n... [arguments truncated]'])('masked: %j', (text) => {
    for (const kind of ['tool', 'command', 'argument', 'reason'] as const) expect(hidesSome([{ kind, text: visible(text) }])).toBe(true)
    expect(hidesSome([{ kind: 'argument', name: visible(text), text: 'x' }])).toBe(true)
  })

  it.each(['ls -la', 'const a = [...x]', 'echo "Loading..."', 'git diff a...b', 'redacted', '** bold **'])('not masked: %j', (text) => {
    expect(hidesSome([{ kind: 'command', text: visible(text) }])).toBe(false)
  })

  it('notes a name that mixes alphabets', () => {
    const mixed = (command: string) => askedParts({ command })[0].mixed
    expect(mixed('curl https://аpple.com/x pаypal.com')).toEqual(['аpple.com', 'pаypal.com'])
    expect(mixed('cat αа.txt')).toEqual(['αа.txt'])
    expect(mixed(Array.from({ length: 9 }, (_, i) => `а${i}b`).join(' '))).toHaveLength(9) // none hides behind others
    expect(mixed('cat рο')).toEqual(['рο'])
    expect(mixed('curl ｇoogle.com')).toEqual(['ｇoogle.com'])
    for (const ok of ['cat árvíztűrő-tükörfúrógép.pdf', 'cat árv.txt', 'echo привет мир', 'cat 你好', 'cat straße_2.pdf', 'echo a‮b']) expect(mixed(ok)).toBeUndefined()
    // a unit, and a file whose own letters cannot be taken for others
    for (const ok of ['echo 10µs', 'cat отчёт.pdf', 'cat план_2.docx', 'cat Ωμέγα.txt']) expect(mixed(ok)).toBeUndefined()
    // a double in front of a Latin ending is still one, and so is a distinct letter beside Latin ones
    for (const bad of ['раураl.com', 'раур.com', 'сосо.pdf', 'yйandex.ru', 'µTorrent.com', 'οκ.txt']) expect(mixed(bad)).toEqual([bad])
    expect(askedParts({ args: { 'аb': 'x' } })[0].mixed).toEqual(['аb'])
  })
})
