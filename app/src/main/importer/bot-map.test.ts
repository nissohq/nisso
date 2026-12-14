// @vitest-environment node
import fs from 'node:fs'
import { join } from 'node:path'
import { beforeEach, expect, it } from 'vitest'
import type { ImportSource } from '../../shared/importer'
import { isolateHome, tempUserData } from '../engine/fixtures'
import { StateFile } from '../state-file'
import { createBotMap } from './bot-map'

const A: ImportSource = { kind: 'hermes', path: '/old/a' }
let file: string
const map = () => createBotMap(new StateFile(file))
beforeEach(() => {
  isolateHome()
  file = join(tempUserData(), 'import-bots.json')
})

it('remembers the bot of each agent of each source', () => {
  map().set(A, 'dev', 'dev-nisso')
  map().set({ ...A, path: '/old/b' }, 'dev', 'dev-nisso-2')
  map().set({ ...A, kind: 'openclaw' }, 'dev', 'claw')
  expect([map().get(A, 'dev'), map().get({ ...A, path: '/old/b/' }, 'dev'), map().get({ ...A, kind: 'openclaw' }, 'dev')]).toEqual(['dev-nisso', 'dev-nisso-2', 'claw'])
  expect(map().get(A, 'other')).toBeNull()
  expect(fs.statSync(file).mode & 0o777).toBe(0o600)
})

it('a bot that is being made does not count as the agent’s bot yet', () => {
  map().begin(A, 'dev', 'dev-nisso')
  expect([map().get(A, 'dev'), map().pending(A, 'dev')]).toEqual([null, 'dev-nisso'])
  map().set(A, 'dev', 'dev-nisso')
  expect([map().get(A, 'dev'), map().pending(A, 'dev')]).toEqual(['dev-nisso', null])
})

it('follows a renamed bot', () => {
  map().set(A, 'dev', 'dev-nisso')
  map().set(A, 'ops', 'ops-nisso')
  map().rename('dev-nisso', 'coder')
  expect([map().get(A, 'dev'), map().get(A, 'ops')]).toEqual(['coder', 'ops-nisso'])
})

it('a deleted bot is nobody’s any more, also when another one gets its id; the agent is still known', () => {
  map().set(A, 'dev', 'dev-nisso')
  map().begin(A, 'ops', 'ops-nisso')
  map().remove('dev-nisso')
  map().remove('ops-nisso')
  expect([map().get(A, 'dev'), map().isGone(A, 'dev')]).toEqual([null, true])
  expect([map().pending(A, 'ops'), map().isGone(A, 'ops'), map().isGone(A, 'other')]).toEqual([null, true, false])
  map().rename('dev-nisso', 'coder') // the other bot
  expect(map().get(A, 'dev')).toBeNull()
  map().set(A, 'dev', 'dev-nisso-2')
  expect([map().get(A, 'dev'), map().isGone(A, 'dev')]).toEqual(['dev-nisso-2', false])
})

it('ignores what is no bot id, and a broken file', () => {
  map().set(A, 'dev', 'dev-nisso')
  map().set(A, 'ops', 'ops-nisso')
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('dev-nisso', '../../x'))
  expect([map().get(A, 'dev'), map().get(A, 'ops')]).toEqual([null, 'ops-nisso'])
  fs.writeFileSync(file, '{')
  expect(map().get(A, 'ops')).toBeNull()
})
