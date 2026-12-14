// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import { dirname, join } from 'node:path'
import { resetCurrentEngineForTests, setCurrentEngine } from './current'
import { createExternalEngine } from './external'
import { isolateHome, snapshotTree } from './fixtures'
import { conversationBytes, findImportSources, identifySource } from './import-sources'
import { builtinLayout } from './paths'

let HOME: string
const put = (...path: string[]): string => {
  const file = join(HOME, ...path)
  fs.mkdirSync(dirname(file), { recursive: true })
  fs.writeFileSync(file, '')
  return file
}

beforeEach(() => {
  HOME = isolateHome()
  resetCurrentEngineForTests()
})
afterEach(() => resetCurrentEngineForTests())

describe('findImportSources', () => {
  it.each(['state.db', 'config.yaml'])('finds ~/.hermes by its %s, and writes nothing', (file) => {
    put('.hermes', file)
    const before = snapshotTree(HOME)
    expect(findImportSources(HOME, {})).toEqual([{ kind: 'hermes', path: join(HOME, '.hermes') }])
    expect(snapshotTree(HOME)).toEqual(before)
  })

  it('finds the first of .openclaw, .clawdbot, .moltbot', () => {
    const found = () => findImportSources(HOME, {}).map((s) => s.path)
    put('.moltbot', 'moltbot.json')
    expect(found()).toEqual([join(HOME, '.moltbot')])
    put('.clawdbot', 'clawdbot.json')
    expect(found()).toEqual([join(HOME, '.clawdbot')])
    fs.mkdirSync(join(HOME, '.openclaw')) // empty: not the first that holds an install
    expect(found()).toEqual([join(HOME, '.clawdbot')])
    put('.openclaw', 'openclaw.json')
    expect(found()).toEqual([join(HOME, '.openclaw')])
  })

  it('finds both kinds, and nothing on a clean Mac', () => {
    expect(findImportSources(HOME, {})).toEqual([])
    put('.hermes', 'state.db')
    put('.openclaw', 'openclaw.json')
    expect(findImportSources(HOME, {}).map((s) => s.kind)).toEqual(['hermes', 'openclaw'])
  })

  it('HERMES_HOME wins, and the usual place is the second try', () => {
    put('.hermes', 'state.db')
    const env = { HERMES_HOME: join(HOME, 'elsewhere') }
    expect(findImportSources(HOME, env)).toEqual([{ kind: 'hermes', path: join(HOME, '.hermes') }])
    put('elsewhere', 'state.db')
    expect(findImportSources(HOME, env)).toEqual([{ kind: 'hermes', path: join(HOME, 'elsewhere') }])
  })

  it('OPENCLAW_STATE_DIR is the folder itself, OPENCLAW_HOME stands in for the home, ~ is allowed', () => {
    const at = (env: NodeJS.ProcessEnv) => findImportSources(HOME, env).map((s) => s.path)
    put('.openclaw', 'openclaw.json')
    put('other', '.openclaw', 'openclaw.json')
    put('state', 'openclaw.json')
    expect(at({ OPENCLAW_HOME: join(HOME, 'other') })).toEqual([join(HOME, 'other', '.openclaw')])
    expect(at({ OPENCLAW_HOME: '~/other' })).toEqual([join(HOME, 'other', '.openclaw')])
    expect(at({ OPENCLAW_HOME: '~/other', OPENCLAW_STATE_DIR: join(HOME, 'state') })).toEqual([join(HOME, 'state')])
    expect(at({ OPENCLAW_HOME: '~/other', OPENCLAW_STATE_DIR: '~/.openclaw' })).toEqual([join(HOME, 'other', '.openclaw')])
    expect(at({ OPENCLAW_STATE_DIR: 'state' })).toEqual([join(HOME, '.openclaw')])
  })

  it("never offers the engine's own home, nor the pack, also through a link", () => {
    const layout = builtinLayout(join(HOME, 'ud'))
    put('ud', 'engine', 'home', 'state.db')
    put('ud', 'engine', 'runtime', 'e-core', 'config.yaml')
    fs.symlinkSync(layout.home, join(HOME, '.hermes'))
    fs.symlinkSync(join(HOME, 'ud'), join(HOME, 'link'))
    setCurrentEngine({ ...createExternalEngine({ home: layout.home }), mode: 'builtin', owned: true })
    expect(findImportSources(HOME, {})).toEqual([])
    expect(findImportSources(HOME, { HERMES_HOME: layout.home })).toEqual([])
    for (const dir of [layout.home, layout.runtime('e-core'), join(HOME, 'link', 'engine', 'home')]) expect(identifySource(dir), dir).toBeNull()
  })
})

describe('identifySource', () => {
  it('an empty folder is not a source, nor is a file or nothing', () => {
    fs.mkdirSync(join(HOME, 'empty'))
    for (const p of [join(HOME, 'empty'), put('file'), join(HOME, 'missing')]) expect(identifySource(p), p).toBeNull()
  })

  it('tells the kind of a chosen folder', () => {
    put('a', 'config.yaml')
    put('b', 'clawdbot.json')
    put('c', 'agents', 'main', 'sessions', '1.jsonl')
    put('d', 'agents', 'main', 'agent', 'openclaw-agent.sqlite')
    put('e', 'agents', 'README.md')
    expect(['a', 'b', 'c', 'd', 'e'].map((n) => identifySource(join(HOME, n))?.kind ?? null)).toEqual(['hermes', 'openclaw', 'openclaw', 'openclaw', null])
  })
})

it('conversationBytes counts the databases with their logs, and the files of OpenClaw', () => {
  const fill = (n: number, ...path: string[]) => fs.writeFileSync(put(...path), Buffer.alloc(n))
  fill(10, 'h', 'state.db')
  fill(5, 'h', 'state.db-wal')
  fill(7, 'h', 'profiles', 'dev', 'state.db')
  fill(20, 'o', 'agents', 'dev', 'agent', 'openclaw-agent.sqlite')
  fill(3, 'o', 'agents', 'dev', 'sessions', 'a.jsonl')
  fill(4, 'o', 'agents', 'dev', 'sessions', 'b.jsonl')
  const engine = { kind: 'hermes', path: join(HOME, 'h') } as const
  expect(['default', 'dev', 'none'].map((id) => conversationBytes(engine, id))).toEqual([15, 7, 0])
  expect(['dev', 'none'].map((id) => conversationBytes({ kind: 'openclaw', path: join(HOME, 'o') }, id))).toEqual([27, 0])
})
