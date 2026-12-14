import { describe, expect, it } from 'vitest'
import { WORK_PLACES, placeToToolsets, toolsetsToPlace } from './screen'

describe('where the bot works ↔ toolsets', () => {
  it('maps each place to the two toolsets', () => {
    expect(placeToToolsets('auto')).toEqual({ browser: true, computer_use: true })
    expect(placeToToolsets('browser')).toEqual({ browser: true, computer_use: false })
    expect(placeToToolsets('local')).toEqual({ browser: false, computer_use: true })
    expect(placeToToolsets('off')).toEqual({ browser: false, computer_use: false })
  })
  it('reads the place back from the toolsets', () => {
    expect(toolsetsToPlace({ browser: true, computer_use: true })).toBe('auto')
    expect(toolsetsToPlace({ browser: true, computer_use: false })).toBe('browser')
    expect(toolsetsToPlace({ browser: false, computer_use: true })).toBe('local')
    expect(toolsetsToPlace({ browser: false, computer_use: false })).toBe('off')
  })
  it('round-trips every selectable place', () => {
    for (const p of WORK_PLACES) expect(toolsetsToPlace(placeToToolsets(p))).toBe(p)
  })
})
