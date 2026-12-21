// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { decodeError } from '../../shared/i18n/errors'
import { llmBridgeEntry, parsePackManifest } from './pack-manifest'

const codeOf = (fn: () => unknown): string | null => {
  try {
    fn()
  } catch (e) {
    return decodeError(e)?.code ?? null
  }
  return null
}

const core = {
  id: 'e-0.23.6-1',
  kind: 'core',
  hermes: { version: '0.23.6', commit: 'fe1a921', entry: 'hermes/bin/hermes' },
  audit: { gatewayFleetIsolated: false },
  updateMechanism: 'external'
}
const memory = {
  id: 'e-mem-0.9.1',
  kind: 'memory',
  hindsight: { version: '0.9.1', python: 'hindsight/bin/python3', cmd: ['{python}', '-m', 'hindsight_api', '--port', '{port}'], health: '/health' },
  audit: { gatewayFleetIsolated: false },
  updateMechanism: 'external'
}

describe('pack manifest', () => {
  it('accepts a core and a memory manifest', () => {
    expect(parsePackManifest(core).hermes?.entry).toBe('hermes/bin/hermes')
    expect(parsePackManifest(memory).hindsight?.cmd[0]).toBe('{python}')
  })

  it('rejects ../ and absolute entries', () => {
    for (const entry of ['../bin/hermes', 'hermes/../../x', '/usr/bin/hermes', '', 'hermes\\..\\x']) {
      expect(codeOf(() => parsePackManifest({ ...core, hermes: { ...core.hermes, entry } })), entry).toBe('engine.packInvalid')
    }
    expect(codeOf(() => parsePackManifest({ ...memory, hindsight: { ...memory.hindsight, python: '/usr/bin/python3' } }))).toBe('engine.packInvalid')
  })

  it('accepts bundled model dirs inside the pack, rejects ones that leave it', () => {
    const models = { hfHubCache: 'hindsight/models/hf-hub', flashrankCache: 'hindsight/models/flashrank', tiktokenCache: 'hindsight/models/tiktoken' }
    expect(parsePackManifest({ ...memory, hindsight: { ...memory.hindsight, models } }).hindsight?.models).toEqual(models)
    for (const bad of ['/abs/hub', '../hub', 'a/../../b', '']) {
      expect(codeOf(() => parsePackManifest({ ...memory, hindsight: { ...memory.hindsight, models: { ...models, hfHubCache: bad } } })), bad).toBe('engine.packInvalid')
      expect(codeOf(() => parsePackManifest({ ...memory, hindsight: { ...memory.hindsight, models: { ...models, flashrankCache: bad } } })), bad).toBe('engine.packInvalid')
      expect(codeOf(() => parsePackManifest({ ...memory, hindsight: { ...memory.hindsight, models: { ...models, tiktokenCache: bad } } })), bad).toBe('engine.packInvalid')
    }
    // A pack without bundled models stays valid (the earlier packs).
    expect(parsePackManifest(memory).hindsight?.models).toBeUndefined()
  })

  it('plugins.llmBridge: a flag beside the bundled nisso_memory, whose dir holds the bridge', () => {
    const plugins = { nissoMemory: 'hermes/hermes-agent/plugins/memory/nisso_memory', llmBridge: true }
    const m = parsePackManifest({ ...core, hermes: { ...core.hermes, python: 'hermes/venv/bin/python3' }, plugins })
    expect(m.plugins?.llmBridge).toBe(true)
    expect(llmBridgeEntry('/p', m)).toEqual({ python: '/p/hermes/venv/bin/python3', script: '/p/hermes/hermes-agent/plugins/memory/nisso_memory/__main__.py' })
    // An older core: no flag, no bridge.
    expect(llmBridgeEntry('/p', parsePackManifest({ ...core, plugins: { nissoMemory: plugins.nissoMemory } }))).toBeNull()
    expect(llmBridgeEntry('/p', parsePackManifest(core))).toBeNull()
    // The flag without the plugin it lives in is not a valid core.
    expect(codeOf(() => parsePackManifest({ ...core, plugins: { llmBridge: true } }))).toBe('engine.packInvalid')
    expect(codeOf(() => parsePackManifest({ ...core, plugins: { ...plugins, llmBridge: 'yes' } }))).toBe('engine.packInvalid')
  })

  it('rejects missing audit', () => {
    const { audit: _a, ...noAudit } = core
    expect(codeOf(() => parsePackManifest(noAudit))).toBe('engine.packInvalid')
    expect(codeOf(() => parsePackManifest({ ...core, audit: {} }))).toBe('engine.packInvalid')
  })

  it('rejects a self-updating pack, a bad id and a kind without its entry point', () => {
    expect(codeOf(() => parsePackManifest({ ...core, updateMechanism: 'self' }))).toBe('engine.packInvalid')
    expect(codeOf(() => parsePackManifest({ ...core, id: 'nope' }))).toBe('engine.packInvalid')
    const { hermes: _h, ...noEntry } = core
    expect(codeOf(() => parsePackManifest(noEntry))).toBe('engine.packInvalid')
    const { hindsight: _s, ...noHindsight } = memory
    expect(codeOf(() => parsePackManifest(noHindsight))).toBe('engine.packInvalid')
  })

  it('memory-local requires local block', () => {
    const local = { id: 'e-0.23.6-0.9.1-memory-local-1', kind: 'memory-local', local: { site: 'local/site', model: 'local/model', python: '3.14' }, audit: { gatewayFleetIsolated: false }, updateMechanism: 'external' }
    expect(parsePackManifest(local).local?.site).toBe('local/site')
    const { local: _l, ...noLocal } = local
    expect(codeOf(() => parsePackManifest(noLocal))).toBe('engine.packInvalid')
    for (const bad of [{ ...local.local, site: '../site' }, { ...local.local, model: '/abs' }, { ...local.local, python: 'py3' }]) {
      expect(codeOf(() => parsePackManifest({ ...local, local: bad }))).toBe('engine.packInvalid')
    }
  })

  it('core may declare nissoMemory', () => {
    const plugins = { nissoMemory: 'hermes/hermes-agent/plugins/memory/nisso_memory' }
    const m = parsePackManifest({ ...core, hermes: { ...core.hermes, python: 'hermes/venv/bin/python3' }, plugins })
    expect(m.plugins?.nissoMemory).toBe(plugins.nissoMemory)
    expect(m.hermes?.python).toBe('hermes/venv/bin/python3')
    expect(parsePackManifest(core).plugins).toBeUndefined()
    expect(codeOf(() => parsePackManifest({ ...core, plugins: { nissoMemory: '../x' } }))).toBe('engine.packInvalid')
    // Only the core bundles engine plugins.
    expect(codeOf(() => parsePackManifest({ ...memory, plugins }))).toBe('engine.packInvalid')
  })

  it('core may declare nissoProjects; older packs without it still parse', () => {
    const plugins = { nissoProjects: 'hermes/hermes-agent/plugins/nisso_projects' }
    expect(parsePackManifest({ ...core, plugins }).plugins?.nissoProjects).toBe(plugins.nissoProjects)
    expect(codeOf(() => parsePackManifest({ ...core, plugins: { nissoProjects: '../x' } }))).toBe('engine.packInvalid')
  })

  it('core may declare nissoFetch; older packs without it still parse', () => {
    const plugins = { nissoFetch: 'hermes/hermes-agent/plugins/web/nisso_fetch' }
    expect(parsePackManifest({ ...core, plugins }).plugins?.nissoFetch).toBe(plugins.nissoFetch)
    expect(codeOf(() => parsePackManifest({ ...core, plugins: { nissoFetch: '../x' } }))).toBe('engine.packInvalid')
  })

  it('core may declare nissoJail; older packs without it still parse', () => {
    const plugins = { nissoJail: 'hermes/hermes-agent/plugins/nisso_jail' }
    expect(parsePackManifest({ ...core, plugins }).plugins?.nissoJail).toBe(plugins.nissoJail)
    expect(parsePackManifest({ ...core, plugins: { nissoMemory: 'hermes/hermes-agent/plugins/memory/nisso_memory' } }).plugins?.nissoJail).toBeUndefined()
    expect(parsePackManifest(core).plugins).toBeUndefined()
    expect(codeOf(() => parsePackManifest({ ...core, plugins: { nissoJail: '../x' } }))).toBe('engine.packInvalid')
    expect(codeOf(() => parsePackManifest({ ...memory, plugins }))).toBe('engine.packInvalid')
  })

  it('unknown kind refused', () => {
    expect(codeOf(() => parsePackManifest({ ...core, kind: 'models' }))).toBe('engine.packInvalid')
  })
})
