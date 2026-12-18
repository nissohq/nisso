import { App } from '../App'
import { EdgeTab } from './EdgeTab'
import { EdgeWindow } from './EdgeWindow'
import { rootFor } from './rootFor'

test('the address tells which window this is', () => {
  expect(rootFor('?view=edge-tab')).toBe(EdgeTab)
  expect(rootFor('?view=edge-chat')).toBe(EdgeWindow)
  expect(rootFor('')).toBe(App)
  expect(rootFor('?view=other')).toBe(App)
})
