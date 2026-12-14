import { describe, expect, it } from 'vitest'
import type { ModelProviderOption } from '../shared/admin'
import { trayUsage, usageBarPng } from './tray-usage'

const NOW = Date.parse('2026-12-12T09:00:00Z')
const plan = (usage: ModelProviderOption['usage'], name = 'Anthropic'): ModelProviderOption => ({ slug: name.toLowerCase(), name, isCurrent: true, models: [], usage })

describe('trayUsage', () => {
  it('nothing to show without a reading', () => {
    expect(trayUsage(null)).toBeNull()
    expect(trayUsage(plan([]))).toBeNull()
  })

  it('one row per window, the 5-hour one first, with the time left', () => {
    const u = trayUsage(plan([
      { label: 'Opus week', usedPercent: 0, resetsAt: null, scope: 'model' },
      { label: 'Current week', usedPercent: 81.6, resetsAt: '2026-12-13T22:30:00Z', scope: 'account' },
      { label: 'Current session', usedPercent: 47, resetsAt: '2026-12-12T11:10:00Z', scope: 'account' }
    ]), NOW)!
    expect(u.rows.map((r) => r.pct)).toEqual([47, 82, 0])
    expect(u.rows.map((r) => r.level)).toEqual(['ok', 'warn', 'ok'])
    expect(u.rows[0].label).toMatch(/: 47% · 2\S+ 10\S+$/)
    expect(u.rows[1].label).toMatch(/: 82% · 1\S+ 13\S+$/)
    expect(u.rows[2].label).toMatch(/: 0%$/)
  })

  it('another provider goes by its own name', () => {
    expect(trayUsage(plan([{ label: 'Daily', usedPercent: 5, resetsAt: null, scope: 'account' }], 'OpenAI'), NOW)).toMatchObject({ title: 'OpenAI', rows: [{ label: 'Daily: 5%' }] })
  })
})

it('the bar is a PNG of the scaled size', () => {
  const png = usageBarPng(50, 'ok', 2)
  expect(png.subarray(1, 4).toString()).toBe('PNG')
  expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([112, 24])
})
