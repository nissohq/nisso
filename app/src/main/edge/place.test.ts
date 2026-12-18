// @vitest-environment node
import { expect, test } from 'vitest'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StateFile } from '../state-file'
import { DEFAULT_PLACE } from './geometry'
import { EdgePlaceStore } from './place'

const file = (): string => join(mkdtempSync(join(tmpdir(), 'edge-')), 'edge-tab.json')

test('nothing saved: the default place', () => {
  expect(new EdgePlaceStore(new StateFile(file())).get()).toEqual(DEFAULT_PLACE)
})

test('the place is there after a restart', () => {
  const f = file()
  const p = { displayId: 2, side: 'left' as const, y: 0.25, chat: { x: 10, y: 20 } }
  new EdgePlaceStore(new StateFile(f)).set(p)
  expect(new EdgePlaceStore(new StateFile(f)).get()).toEqual(p)
})

test('a damaged file gives usable values', () => {
  const f = file()
  writeFileSync(f, JSON.stringify({ displayId: 'a', side: 'up', y: 'x', chat: { x: 'no' } }))
  expect(new EdgePlaceStore(new StateFile(f)).get()).toEqual(DEFAULT_PLACE)
  writeFileSync(f, JSON.stringify({ y: 7 }))
  expect(new EdgePlaceStore(new StateFile(f)).get().y).toBe(1)
  writeFileSync(f, 'null')
  expect(new EdgePlaceStore(new StateFile(f)).get()).toEqual(DEFAULT_PLACE)
})

test('a place that cannot be written is still used until the app quits', () => {
  const s = new EdgePlaceStore({ read: () => null, write: () => { throw new Error('disk full') } } as unknown as StateFile)
  s.set({ ...DEFAULT_PLACE, side: 'left' })
  expect(s.get().side).toBe('left')
})
