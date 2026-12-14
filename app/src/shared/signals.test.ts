import { describe, it, expect } from 'vitest'
import { parseSignal, SIGNAL_FENCE, stripSignal } from './signals'
import { IDENTITY } from './identity'

const fence = (json: string, f = SIGNAL_FENCE) => '```' + f + '\n' + json + '\n```'

describe('parseSignal', () => {
  it('a namespaced identity reads only its own fence', () => {
    expect(SIGNAL_FENCE).toBe(`${IDENTITY.name}-signal`)
    expect(parseSignal(fence('{"type":"2fa","origin":"https://x.hu"}', 'other-app-signal'))).toBeNull()
  })
  it('reads a vault-key block from a block reason with text around it', () => {
    const text = 'I need a key.\n' + fence('{"type":"vault-key","origin":"https://analytics.google.com","reason":"for the SEO report"}') + '\nThanks!'
    expect(parseSignal(text)).toEqual({ type: 'vault-key', origin: 'https://analytics.google.com', reason: 'for the SEO report' })
  })
  it('reads access and 2fa blocks', () => {
    expect(parseSignal(fence('{"type":"access","target":"GA4","reason":"report"}'))).toEqual({ type: 'access', target: 'GA4', reason: 'report' })
    expect(parseSignal(fence('{"type":"2fa","origin":"https://x.hu"}'))).toEqual({ type: '2fa', origin: 'https://x.hu' })
  })
  it('normalises legacy blocks (old keys and values) to the new shape', () => {
    const legacy = (j: string) => fence(j)
    expect(parseSignal(legacy('{"tipus":"vault-kulcs","origin":"https://a.hu","miert":"x"}'))).toEqual({ type: 'vault-key', origin: 'https://a.hu', reason: 'x' })
    expect(parseSignal(legacy('{"tipus":"hozzaferes","mihez":"GA4","miert":"report"}'))).toEqual({ type: 'access', target: 'GA4', reason: 'report' })
    expect(parseSignal(legacy('{"tipus":"2fa","origin":"https://x.hu"}'))).toEqual({ type: '2fa', origin: 'https://x.hu' })
  })
  it('parses an ask signal', () => {
    expect(parseSignal('I asked.\n\n' + fence('{"type":"ask","ask_id":"ask_1"}'))).toEqual({ type: 'ask', askId: 'ask_1' })
    expect(parseSignal(fence('{"type":"ask"}'))).toBeNull()
  })
  it('strips the fence from the display text', () => {
    expect(stripSignal('Hello\n' + fence('{"type":"2fa","origin":"x"}'))).toBe('Hello')
    expect(stripSignal('Hello\n' + fence('{"tipus":"2fa","origin":"x"}'))).toBe('Hello')
  })
  it('returns null for invalid JSON, an unknown type, a missing origin, or no fence', () => {
    expect(parseSignal(fence('{nem json'))).toBeNull()
    expect(parseSignal(fence('{"type":"something","origin":"https://x.hu"}'))).toBeNull()
    expect(parseSignal(fence('{"type":"vault-key","reason":"x"}'))).toBeNull()
    expect(parseSignal('only text')).toBeNull()
    expect(parseSignal(undefined)).toBeNull()
  })
})
