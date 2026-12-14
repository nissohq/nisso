// @vitest-environment node
import { expect, it } from 'vitest'
import { splitTurn } from './turnParts'

const t = (text: string) => ({ type: 'text', text })
const r = (text: string) => ({ type: 'reasoning', text })
const c = (id: string) => ({ type: 'tool-call', toolCallId: id })
const img = { type: 'image', image: 'x' }
const s = (parts: any[], running = false) => {
  const x = splitTurn(parts, running)
  return [x.work, x.shown]
}

it('text after the last call is shown, the rest is work', () =>
  expect(s([r('g'), t('in between'), c('a'), t('Done.')])).toEqual([[r('g'), t('in between'), c('a')], [t('Done.')]]))
it('while running, commentary before a call is work', () =>
  expect(s([t('in between'), c('a')], true)).toEqual([[t('in between'), c('a')], []]))
it('a finished turn without a closing text keeps its last text visible', () =>
  expect(s([t('egy'), c('a'), t('two'), c('b')])).toEqual([[t('egy'), c('a'), c('b')], [t('two')]]))
it('reasoning after the last call is work', () =>
  expect(s([c('a'), r('g'), t('Done.')])).toEqual([[c('a'), r('g')], [t('Done.')]]))
it('images and texts with media stay visible', () =>
  expect(s([img, t('MEDIA:/tmp/a.png'), c('a'), t('Done.')])).toEqual([[c('a')], [img, t('MEDIA:/tmp/a.png'), t('Done.')]]))
it('a plain reply has no work', () => expect(s([t('Hello')])).toEqual([[], [t('Hello')]]))
