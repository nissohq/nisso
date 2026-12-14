// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { nextStep, prevStep, STEPS } from './machine'

describe('onboarding step machine', () => {
  it('order', () => {
    expect(STEPS).toEqual(['owner', 'mode', 'model', 'import', 'folders', 'assistant', 'team'])
  })

  it('the import is between the model and the folders, unless it is skipped', () => {
    expect([nextStep('model', []), nextStep('import', []), prevStep('folders', [])]).toEqual(['import', 'folders', 'import'])
    expect([nextStep('model', ['import']), nextStep('import', ['import']), prevStep('folders', ['import'])]).toEqual(['folders', 'folders', 'model'])
  })

  it('the team is the last step: no phone, no first task', () => {
    expect(nextStep('assistant', [])).toBe('team')
    expect(nextStep('team', [])).toBe('done')
    expect(nextStep('phone', [])).toBe('done')
    expect(prevStep('firstTask', [])).toBe('team')
  })

  it('the name is the first step: the language is not asked', () => {
    expect(prevStep('owner', [])).toBeNull()
    expect(prevStep('mode', [])).toBe('owner')
  })
})
