// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import { dirname, join } from 'node:path'
import { decodeError } from '../../shared/i18n/errors'
import { readHindsightEnv, writeHindsightBridgeEnv, writeHindsightConfig, writeHindsightEnv } from './builtin-config'
import { builtinLayout, type BuiltinLayout } from './paths'
import { isolateHome, tempUserData } from './fixtures'

/** '/lent' and its spelling through the data volume. */
const LENT = ['/lent', '/System/Volumes/Data/lent']

const codeOf = (fn: () => unknown): string | null => {
  try {
    fn()
  } catch (e) {
    return decodeError(e)?.code ?? null
  }
  return null
}

describe('built-in config writers', () => {
  let HOME: string
  let layout: BuiltinLayout
  beforeEach(() => {
    HOME = isolateHome()
    layout = builtinLayout(tempUserData())
  })

  it('writes local_external config with the port and keeps unknown keys', () => {
    const f = join(layout.home, 'hindsight', 'config.json')
    fs.mkdirSync(join(layout.home, 'hindsight'), { recursive: true })
    fs.writeFileSync(f, JSON.stringify({ mode: 'cloud', api_url: 'http://127.0.0.1:8888', keep: { a: 1 } }))
    writeHindsightConfig(layout, 51234)
    expect(JSON.parse(fs.readFileSync(f, 'utf8'))).toEqual({
      mode: 'local_external', api_url: 'http://127.0.0.1:51234', bank_id: 'default-default', keep: { a: 1 }
    })
    writeHindsightConfig(layout, 51235, 'ember')
    const pf = join(layout.home, 'profiles', 'ember', 'hindsight', 'config.json')
    expect(JSON.parse(fs.readFileSync(pf, 'utf8'))).toEqual({ mode: 'local_external', api_url: 'http://127.0.0.1:51235', bank_id: 'ember-default' })
  })

  it('refuses a profile name that leaves the profile dir', () => {
    expect(codeOf(() => writeHindsightConfig(layout, 51234, '../../x'))).toBe('engine.pathOutside')
  })

  it('hindsight.env is 0600 and null removes it', () => {
    writeHindsightEnv(layout, { provider: 'openai', model: 'gpt-x', apiKey: 'sk-1=2 "q"' })
    expect(fs.statSync(layout.hindsightEnv).mode & 0o777).toBe(0o600)
    // The pinned hindsight-api 0.9.1 reads HINDSIGHT_API_LLM_* (hindsight_api/config.py:148-150).
    expect(readHindsightEnv(layout)).toEqual({
      HINDSIGHT_API_LLM_PROVIDER: 'openai', HINDSIGHT_API_LLM_MODEL: 'gpt-x', HINDSIGHT_API_LLM_API_KEY: 'sk-1=2 "q"'
    })
    writeHindsightEnv(layout, null)
    expect(fs.existsSync(layout.hindsightEnv)).toBe(false)
    expect(readHindsightEnv(layout)).toEqual({})
  })

  it('the bridge env: Hindsight\'s OpenAI provider on the loopback bridge, its token as the key, no provider key, 0600', () => {
    writeHindsightEnv(layout, { provider: 'anthropic', model: 'claude-haiku-5-5', apiKey: 'sk-ant-real' })
    const token = 'ab'.repeat(32)
    writeHindsightBridgeEnv(layout, { port: 51004, token })
    expect(fs.statSync(layout.hindsightEnv).mode & 0o777).toBe(0o600)
    expect(readHindsightEnv(layout)).toEqual({
      HINDSIGHT_API_LLM_PROVIDER: 'openai',
      HINDSIGHT_API_LLM_BASE_URL: 'http://127.0.0.1:51004/v1',
      HINDSIGHT_API_LLM_MODEL: 'nisso-aux',
      HINDSIGHT_API_LLM_API_KEY: token,
      HINDSIGHT_API_LLM_MAX_CONCURRENT: '4',
      // Above the bridge's 100 s total deadline per request (llm_bridge.py TOTAL_DEADLINE): no re-send while it works.
      HINDSIGHT_API_LLM_TIMEOUT: '150',
      HINDSIGHT_API_SKIP_LLM_VERIFICATION: 'true'
    })
    expect(fs.readFileSync(layout.hindsightEnv, 'utf8')).not.toContain('sk-ant-real')
    expect(codeOf(() => writeHindsightBridgeEnv(layout, { port: 0, token }))).toBe('engine.envValueInvalid')
    expect(codeOf(() => writeHindsightBridgeEnv(layout, { port: 51004, token: 'short' }))).toBe('engine.envValueInvalid')
  })

  it('refuses a value with a newline', () => {
    expect(codeOf(() => writeHindsightEnv(layout, { provider: 'openai', model: 'm', apiKey: 'a\nHERMES_HOME=/x' }))).toBe('engine.envValueInvalid')
    expect(fs.existsSync(layout.hindsightEnv)).toBe(false)
  })

  it('config writers refuse a layout inside the real engine home', () => {
    const bad = builtinLayout(join(HOME, '.hermes', 'userData'))
    expect(codeOf(() => writeHindsightConfig(bad, 51234))).toBe('engine.pathOutside')
    expect(codeOf(() => writeHindsightEnv(bad, { provider: 'p', model: 'm', apiKey: 'k' }))).toBe('engine.pathOutside')
    expect(fs.existsSync(join(HOME, '.hermes'))).toBe(false)
  })
})

describe('disableExternalLogins (fix wave I1)', () => {
  let layout: BuiltinLayout
  beforeEach(() => {
    isolateHome()
    layout = builtinLayout(tempUserData())
  })

  it('sets auth.adopt_external_logins: false in the root and every profile config, keeping other keys and comments', async () => {
    const { disableExternalLogins } = await import('./builtin-config')
    const { parse } = await import('yaml')
    fs.mkdirSync(join(layout.home, 'profiles', 'work'), { recursive: true })
    fs.mkdirSync(join(layout.home, 'profiles', 'fresh'), { recursive: true })
    fs.writeFileSync(join(layout.home, 'config.yaml'), '# mine\nmodel:\n  provider: anthropic\nauth:\n  adopt_external_logins: true\n  other: 1\n')
    fs.writeFileSync(join(layout.home, 'profiles', 'work', 'config.yaml'), 'model:\n  default: x\n')
    disableExternalLogins(layout)
    const root = fs.readFileSync(join(layout.home, 'config.yaml'), 'utf8')
    expect(root).toContain('# mine')
    expect(parse(root)).toEqual({ model: { provider: 'anthropic' }, auth: { adopt_external_logins: false, other: 1 } })
    expect(parse(fs.readFileSync(join(layout.home, 'profiles', 'work', 'config.yaml'), 'utf8'))).toEqual({ model: { default: 'x' }, auth: { adopt_external_logins: false } })
    // A profile dir without config.yaml gets one too: the engine reads the profile's own config.yaml (hermes_cli/config.py).
    expect(parse(fs.readFileSync(join(layout.home, 'profiles', 'fresh', 'config.yaml'), 'utf8'))).toEqual({ auth: { adopt_external_logins: false } })
  })

  it('creates the root config when it is missing and leaves an already-off file byte-identical', async () => {
    const { disableExternalLogins } = await import('./builtin-config')
    disableExternalLogins(layout)
    const f = join(layout.home, 'config.yaml')
    const first = fs.readFileSync(f, 'utf8')
    expect(first).toContain('adopt_external_logins: false')
    const m = fs.statSync(f).mtimeMs
    disableExternalLogins(layout)
    expect(fs.readFileSync(f, 'utf8')).toBe(first)
    expect(fs.statSync(f).mtimeMs).toBe(m)
  })

  it('refuses a non-mapping config instead of clobbering it', async () => {
    const { disableExternalLogins } = await import('./builtin-config')
    fs.mkdirSync(layout.home, { recursive: true })
    fs.writeFileSync(join(layout.home, 'config.yaml'), '- a\n- b\n')
    expect(codeOf(() => disableExternalLogins(layout))).toBe('engine.configInvalid')
    expect(fs.readFileSync(join(layout.home, 'config.yaml'), 'utf8')).toBe('- a\n- b\n')
  })
})

describe('writeManagedPolicy (re-review: no window for new profiles)', () => {
  // The data volume's spellings are macOS's: these tests are about that system, wherever they run.
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  const onPlatform = (p: NodeJS.Platform) => Object.defineProperty(process, 'platform', { ...platform, value: p })
  beforeEach(() => onPlatform('darwin'))
  afterEach(() => Object.defineProperty(process, 'platform', platform))

  it('writes <engine>/managed/config.yaml pinning auth.adopt_external_logins: false, idempotently', async () => {
    isolateHome()
    const layout = builtinLayout(tempUserData())
    const { writeManagedPolicy } = await import('./builtin-config')
    const { parse } = await import('yaml')
    writeManagedPolicy(layout)
    const f = join(layout.managedDir, 'config.yaml')
    expect(parse(fs.readFileSync(f, 'utf8'))).toEqual({ auth: { adopt_external_logins: false }, memory: { provider: 'nisso_memory' }, model_catalog: { enabled: false } })
    fs.writeFileSync(f, 'auth:\n  adopt_external_logins: true\n')
    writeManagedPolicy(layout)
    expect(parse(fs.readFileSync(f, 'utf8'))).toEqual({ auth: { adopt_external_logins: false }, memory: { provider: 'nisso_memory' }, model_catalog: { enabled: false } })
    expect(fs.existsSync(join(layout.managedDir, '.env'))).toBe(false)
  })

  it('keeps language servers out of every folder ever lent, with what the profiles exclude themselves', async () => {
    isolateHome()
    const layout = builtinLayout(tempUserData())
    const { writeManagedPolicy, lspExcludeFor, updateManagedLsp } = await import('./builtin-config')
    const { parse } = await import('yaml')
    const f = join(layout.managedDir, 'config.yaml')
    fs.mkdirSync(join(layout.home, 'profiles', 'kira'), { recursive: true })
    fs.writeFileSync(join(layout.home, 'profiles', 'kira', 'config.yaml'), 'lsp:\n  exclude_roots: [~/big]\n')
    // glob signs and ${...} stand for themselves
    const roots = lspExcludeFor(layout, ['/a/b[1]*?', '/x/${HOME}'])
    expect(roots).toEqual(['/a/b[[]1[]][*][?]', '/System/Volumes/Data/a/b[[]1[]][*][?]', '/x/[$]{HOME}', '/System/Volumes/Data/x/[$]{HOME}', '~/big'])
    updateManagedLsp(layout, ['/a'])
    expect(fs.existsSync(f)).toBe(false) // written at the start, with the rest
    writeManagedPolicy(layout, { lspExclude: roots })
    expect(parse(fs.readFileSync(f, 'utf8'))).toEqual({ auth: { adopt_external_logins: false }, memory: { provider: 'nisso_memory' }, model_catalog: { enabled: false }, lsp: { exclude_roots: roots } })
    updateManagedLsp(layout, ['/new'])
    expect(parse(fs.readFileSync(f, 'utf8'))).toEqual({ auth: { adopt_external_logins: false }, memory: { provider: 'nisso_memory' }, model_catalog: { enabled: false }, lsp: { exclude_roots: ['/new', '/System/Volumes/Data/new', '~/big'] } })
  })

  it('an owner who never lent a folder gets the managed file as before, whatever the profiles exclude', async () => {
    isolateHome()
    const layout = builtinLayout(tempUserData())
    const { writeManagedPolicy, lspExcludeFor, updateManagedLsp } = await import('./builtin-config')
    fs.mkdirSync(join(layout.home, 'profiles', 'kira'), { recursive: true })
    fs.writeFileSync(join(layout.home, 'profiles', 'kira', 'config.yaml'), 'lsp:\n  exclude_roots: [~/big]\n')
    fs.writeFileSync(join(layout.home, 'config.yaml'), 'lsp:\n  exclude_roots: [~/huge]\n')
    expect(lspExcludeFor(layout, [])).toEqual([])
    writeManagedPolicy(layout, { lspExclude: lspExcludeFor(layout, []) })
    const f = join(layout.managedDir, 'config.yaml')
    // as on main (197cf7d)
    const main = 'auth:\n  adopt_external_logins: false\nmemory:\n  provider: nisso_memory\nmodel_catalog:\n  enabled: false\n'
    expect(fs.readFileSync(f, 'utf8')).toBe(main)
    updateManagedLsp(layout, [])
    expect(fs.readFileSync(f, 'utf8')).toBe(main)
    // the lent folders cannot be read: nothing was pinned, nothing is
    writeManagedPolicy(layout, { lspExclude: 'keep' })
    expect(fs.readFileSync(f, 'utf8')).toBe(main)
  })

  it('keeps the managed lsp list when the lent folders cannot be read; a broken managed file is written whole again', async () => {
    isolateHome()
    const layout = builtinLayout(tempUserData())
    const { writeManagedPolicy } = await import('./builtin-config')
    const f = join(layout.managedDir, 'config.yaml')
    writeManagedPolicy(layout, { lspExclude: ['/lent'] })
    const pinned = fs.readFileSync(f, 'utf8')
    writeManagedPolicy(layout, { lspExclude: 'keep' })
    expect(fs.readFileSync(f, 'utf8')).toBe(pinned)
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    for (const broken of ['auth: [\n', '- a list\n']) {
      fs.writeFileSync(f, broken)
      writeManagedPolicy(layout, { lspExclude: 'keep' })
      expect(fs.readFileSync(f, 'utf8')).toBe('auth:\n  adopt_external_logins: false\nmemory:\n  provider: nisso_memory\nmodel_catalog:\n  enabled: false\n')
    }
    expect(err).toHaveBeenCalledTimes(2)
    err.mockRestore()
  })

  it('carries what a profile excludes itself, also after the engine dropped it from the profile', async () => {
    isolateHome()
    const layout = builtinLayout(tempUserData())
    const { lspExcludeFor, writeManagedPolicy } = await import('./builtin-config')
    const kira = join(layout.home, 'profiles', 'kira', 'config.yaml')
    fs.mkdirSync(dirname(kira), { recursive: true })
    fs.writeFileSync(kira, 'lsp:\n  exclude_roots: [~/big]\n')
    writeManagedPolicy(layout, { lspExclude: lspExcludeFor(layout, ['/lent']) })
    // save_config leaves out what the managed scope pins
    fs.writeFileSync(kira, 'model: x\n')
    expect(lspExcludeFor(layout, ['/lent'])).toEqual([...LENT, '~/big'])
    // changed by hand: the new list is the one
    fs.writeFileSync(kira, 'lsp:\n  exclude_roots: [~/other]\n')
    expect(lspExcludeFor(layout, ['/lent'])).toEqual([...LENT, '~/other'])
    // while the key is pinned, an empty list is how a profile clears its own
    fs.writeFileSync(kira, 'lsp:\n  exclude_roots: []\n')
    expect(lspExcludeFor(layout, ['/lent'])).toEqual([...LENT])
    fs.writeFileSync(kira, 'model: x\n')
    expect(lspExcludeFor(layout, ['/lent'])).toEqual([...LENT])
  })

  it('a list removed while nothing pins the key is gone, and so is a removed profile\'s', async () => {
    isolateHome()
    const layout = builtinLayout(tempUserData())
    const { lspExcludeFor, writeManagedPolicy } = await import('./builtin-config')
    const own = (): unknown => JSON.parse(fs.readFileSync(join(layout.root, 'lsp-own.json'), 'utf8'))
    const kira = join(layout.home, 'profiles', 'kira', 'config.yaml')
    const ember = join(layout.home, 'profiles', 'ember', 'config.yaml')
    for (const f of [kira, ember]) fs.mkdirSync(dirname(f), { recursive: true })
    fs.writeFileSync(kira, 'lsp:\n  exclude_roots: [~/big]\n')
    fs.writeFileSync(ember, 'lsp:\n  exclude_roots: [~/huge]\n')
    expect(lspExcludeFor(layout, ['/lent']).sort()).toEqual([...LENT, '~/big', '~/huge'].sort())
    // nothing pinned yet (written with the start): the engine cannot have dropped it, the user removed it
    fs.writeFileSync(kira, 'model: x\n')
    expect(lspExcludeFor(layout, ['/lent'])).toEqual([...LENT, '~/huge'])
    writeManagedPolicy(layout, { lspExclude: lspExcludeFor(layout, ['/lent']) })
    // a profile that is no more
    fs.rmSync(dirname(ember), { recursive: true })
    expect(lspExcludeFor(layout, ['/lent'])).toEqual([...LENT])
    expect(own()).toEqual({})
  })

  it('a broken lsp-own.json is kept aside, and what the engine dropped is taken back from the managed list', async () => {
    isolateHome()
    const layout = builtinLayout(tempUserData())
    const { lspExcludeFor, writeManagedPolicy } = await import('./builtin-config')
    const kira = join(layout.home, 'profiles', 'kira', 'config.yaml')
    const ember = join(layout.home, 'profiles', 'ember', 'config.yaml')
    fs.mkdirSync(dirname(kira), { recursive: true })
    fs.mkdirSync(dirname(ember), { recursive: true })
    fs.writeFileSync(kira, 'lsp:\n  exclude_roots: [~/big]\n')
    fs.writeFileSync(ember, 'model: x\n')
    writeManagedPolicy(layout, { lspExclude: lspExcludeFor(layout, ['/lent']) })
    // The engine dropped kira's list; then the record breaks
    fs.writeFileSync(kira, 'model: x\n')
    const own = join(layout.root, 'lsp-own.json')
    fs.writeFileSync(own, '{"profiles/kira/config.yaml": ["~/b')
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    expect(lspExcludeFor(layout, ['/lent'])).toEqual([...LENT, '~/big'])
    expect(err).toHaveBeenCalled()
    const aside = fs.readdirSync(layout.root).filter((n) => n.startsWith('lsp-own.json.broken'))
    expect(aside).toHaveLength(1)
    expect(fs.readFileSync(join(layout.root, aside[0]), 'utf8')).toBe('{"profiles/kira/config.yaml": ["~/b')
    // the lent folder is not taken for a profile's own; every profile that may have lost its list gets it back
    expect(JSON.parse(fs.readFileSync(own, 'utf8'))).toEqual({ 'profiles/kira/config.yaml': ['~/big'], 'profiles/ember/config.yaml': ['~/big'] })
    expect(lspExcludeFor(layout, ['/lent'])).toEqual([...LENT, '~/big'])
    err.mockRestore()
  })

  it('excludes a lent folder however it is spelt', async () => {
    isolateHome()
    const layout = builtinLayout(tempUserData())
    const { lspExcludeFor } = await import('./builtin-config')
    const real = fs.realpathSync.native(fs.mkdtempSync(join(os.tmpdir(), 'lent-')))
    const link = `${real}-link`
    fs.symlinkSync(real, link)
    // and through the data volume's second door: the engine matches the spelling it was given (fnmatchcase)
    const data = (p: string) => `/System/Volumes/Data${p}`
    expect(lspExcludeFor(layout, [link]).sort()).toEqual([link, real, data(link), data(real)].sort())
    expect(lspExcludeFor(layout, [real]).sort()).toEqual([real, data(real)].sort())
    expect(lspExcludeFor(layout, [data(real)]).sort()).toEqual([real, data(real)].sort())
    expect(lspExcludeFor(layout, ['/gone/x']).sort()).toEqual(['/gone/x', data('/gone/x')].sort())
    // elsewhere there is no data volume: only the plain spelling is added
    onPlatform('linux')
    expect(lspExcludeFor(layout, [real])).toEqual([real])
    expect(lspExcludeFor(layout, [data('/gone/x')]).sort()).toEqual(['/gone/x', data('/gone/x')].sort())
  })

  it('a record broken twice within one millisecond is kept aside twice', async () => {
    isolateHome()
    const layout = builtinLayout(tempUserData())
    const { lspExcludeFor } = await import('./builtin-config')
    const own = join(layout.root, 'lsp-own.json')
    fs.mkdirSync(layout.root, { recursive: true })
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const now = vi.spyOn(Date, 'now').mockReturnValue(1)
    for (const broken of ['{1', '{2']) {
      fs.writeFileSync(own, broken)
      lspExcludeFor(layout, ['/lent'])
    }
    const aside = fs.readdirSync(layout.root).filter((n) => n.startsWith('lsp-own.json.broken'))
    expect(aside.map((n) => fs.readFileSync(join(layout.root, n), 'utf8')).sort()).toEqual(['{1', '{2'])
    now.mockRestore()
    vi.restoreAllMocks()
  })

  it('policy rewrite only on change', async () => {
    isolateHome()
    const layout = builtinLayout(tempUserData())
    const { writeManagedPolicy } = await import('./builtin-config')
    const f = join(layout.managedDir, 'config.yaml')
    writeManagedPolicy(layout, { memoryProvider: 'builtin' })
    const old = new Date(2020, 0, 1)
    fs.utimesSync(f, old, old)
    writeManagedPolicy(layout, { memoryProvider: 'builtin' })
    expect(fs.statSync(f).mtime.getTime()).toBe(old.getTime())
    writeManagedPolicy(layout, { memoryProvider: 'hindsight' })
    expect(fs.readFileSync(f, 'utf8')).toBe('auth:\n  adopt_external_logins: false\nmemory:\n  provider: hindsight\nmodel_catalog:\n  enabled: false\n')
  })

  it('managedMemoryProvider: hindsight only with the bundled plugin and the pack', async () => {
    const { managedMemoryProvider: p } = await import('./builtin-config')
    const n = { nissoPlugin: true }
    expect(p('nisso', { ...n, hindsightPlugin: false, hindsightPack: false })).toBe('nisso_memory')
    expect(p('nisso', { nissoPlugin: false, hindsightPlugin: false, hindsightPack: false })).toBe('builtin')
    expect(p('none', { ...n, hindsightPlugin: true, hindsightPack: true })).toBe('builtin')
    expect(p('hindsight', { ...n, hindsightPlugin: true, hindsightPack: true })).toBe('hindsight')
    expect(p('hindsight', { ...n, hindsightPlugin: false, hindsightPack: true })).toBe('builtin')
    expect(p('hindsight', { ...n, hindsightPlugin: true, hindsightPack: false })).toBe('builtin')
  })
})

describe("writeManagedPolicy: the engine maker's model list is not downloaded", () => {
  const pinned = async (configs: Record<string, string>): Promise<unknown> => {
    isolateHome()
    const { parse } = await import('yaml')
    const { writeManagedPolicy } = await import('./builtin-config')
    const layout = builtinLayout(tempUserData())
    const file = (profile: string) => join(profile === 'default' ? layout.home : join(layout.home, 'profiles', profile), 'config.yaml')
    for (const [profile, text] of Object.entries(configs)) {
      fs.mkdirSync(dirname(file(profile)), { recursive: true })
      fs.writeFileSync(file(profile), text)
    }
    writeManagedPolicy(layout)
    for (const [profile, text] of Object.entries(configs)) expect(fs.readFileSync(file(profile), 'utf8')).toBe(text)
    return (parse(fs.readFileSync(join(layout.managedDir, 'config.yaml'), 'utf8')) as { model_catalog?: unknown }).model_catalog
  }

  it('off for new and existing installs and every bot, and no bot config is written', async () => {
    expect(await pinned({})).toEqual({ enabled: false })
    expect(await pinned({ default: 'model: {provider: anthropic}\n', work: 'model_catalog: {enabled: false}\n', odd: 'model_catalog: {ttl_minutes: 60}\n', broken: 'a: [\n' })).toEqual({ enabled: false })
  })
  it('left to the configs when one of them turned it on or names its own list', async () => {
    for (const own of ['{enabled: true}', '{url: "https://lists.example/models.json"}', '{providers: {openrouter: {url: "https://lists.example/or.json"}}}']) {
      expect(await pinned({ default: `model_catalog: ${own}\n` }), own).toBeUndefined()
      expect(await pinned({ work: `model_catalog: ${own}\n` }), own).toBeUndefined()
    }
    expect(await pinned({ default: 'model_catalog: {enabled: false, url: "https://lists.example/models.json"}\n' })).toEqual({ enabled: false })
  })
})

describe('pinMemoryAuxModels (carry-over: side tasks on the cheapest model)', () => {
  let layout: BuiltinLayout
  beforeEach(() => {
    isolateHome()
    layout = builtinLayout(tempUserData())
  })
  const write = (rel: string, text: string) => {
    const f = join(layout.home, rel)
    fs.mkdirSync(join(f, '..'), { recursive: true })
    fs.writeFileSync(f, text)
    return f
  }

  it('leaves a private config private', async () => {
    const { pinMemoryAuxModels, disableExternalLogins } = await import('./builtin-config')
    const f = write('profiles/share-0123456789abcdef/config.yaml', 'model:\n  provider: openai\n  default: gpt-5\n')
    fs.chmodSync(f, 0o600)
    pinMemoryAuxModels(layout)
    expect(fs.readFileSync(f, 'utf8')).toContain('nisso_memory_extract')
    expect(fs.statSync(f).mode & 0o777).toBe(0o600)
    disableExternalLogins(layout)
    expect(fs.readFileSync(f, 'utf8')).toContain('adopt_external_logins')
    expect(fs.statSync(f).mode & 0o777).toBe(0o600)
  })

  it('pins both tasks per profile to its own provider, keeping other keys and comments', async () => {
    const { pinMemoryAuxModels } = await import('./builtin-config')
    const { parse } = await import('yaml')
    const root = write('config.yaml', '# mine\nmodel:\n  provider: openai\n  default: gpt-5\nauxiliary:\n  vision:\n    provider: auto\n')
    const p1 = write('profiles/p1/config.yaml', 'model:\n  provider: openrouter\n  default: x/y\n')
    const p2 = write('profiles/p2/config.yaml', 'model:\n  provider: ollama\n  default: llama\n')
    pinMemoryAuxModels(layout)
    const r = parse(fs.readFileSync(root, 'utf8'))
    expect(fs.readFileSync(root, 'utf8')).toContain('# mine')
    expect(r.auxiliary.vision).toEqual({ provider: 'auto' })
    expect(r.auxiliary.nisso_memory_extract).toEqual({ provider: 'openai', model: 'gpt-5-mini' })
    expect(r.auxiliary.nisso_memory_digest).toEqual({ provider: 'openai', model: 'gpt-5-mini' })
    expect(parse(fs.readFileSync(p1, 'utf8')).auxiliary.nisso_memory_extract).toEqual({ provider: 'openrouter', model: 'anthropic/claude-haiku-4.5' })
    // No cheap model known for the provider: left to the engine (auto = main model).
    expect(parse(fs.readFileSync(p2, 'utf8')).auxiliary).toBeUndefined()
  })

  it('keeps a same-provider pin, replaces a stale one, and does not rewrite an unchanged file', async () => {
    const { pinMemoryAuxModels } = await import('./builtin-config')
    const { parse } = await import('yaml')
    const f = write('config.yaml', 'model:\n  provider: anthropic\nauxiliary:\n  nisso_memory_extract:\n    provider: anthropic\n    model: claude-sonnet-5\n  nisso_memory_digest:\n    provider: openai\n    model: gpt-5-mini\n')
    pinMemoryAuxModels(layout)
    const a = parse(fs.readFileSync(f, 'utf8')).auxiliary
    expect(a.nisso_memory_extract).toEqual({ provider: 'anthropic', model: 'claude-sonnet-5' })
    expect(a.nisso_memory_digest).toEqual({ provider: 'anthropic', model: 'claude-haiku-5-5' })
    const old = new Date(2020, 0, 1)
    fs.utimesSync(f, old, old)
    pinMemoryAuxModels(layout)
    expect(fs.statSync(f).mtime.getTime()).toBe(old.getTime())
  })

  it('review C: our pin is removed when the main provider has no cheap model; a user pin is kept', async () => {
    const { pinMemoryAuxModels } = await import('./builtin-config')
    const { parse } = await import('yaml')
    const f = write('config.yaml', 'model:\n  provider: openai\n')
    pinMemoryAuxModels(layout)
    expect(parse(fs.readFileSync(f, 'utf8')).auxiliary.nisso_memory_extract).toEqual({ provider: 'openai', model: 'gpt-5-mini' })
    // The main provider moves to one without a cheap entry: our stale pin goes (the engine's auto again).
    fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('provider: openai\n', 'provider: ollama\n'))
    pinMemoryAuxModels(layout)
    expect(parse(fs.readFileSync(f, 'utf8')).auxiliary).toBeUndefined()

    // A deliberate user choice (another model, even of a table provider) survives any provider change.
    const g = write('profiles/p1/config.yaml', 'model:\n  provider: openai\nauxiliary:\n  nisso_memory_extract:\n    provider: openrouter\n    model: google/gemini-flash\n')
    pinMemoryAuxModels(layout)
    fs.writeFileSync(g, fs.readFileSync(g, 'utf8').replace('  provider: openai\n', '  provider: ollama\n'))
    pinMemoryAuxModels(layout)
    const a = parse(fs.readFileSync(g, 'utf8')).auxiliary
    expect(a.nisso_memory_extract).toEqual({ provider: 'openrouter', model: 'google/gemini-flash' })
    expect(a.nisso_memory_digest).toBeUndefined()
  })

  it('review C: a pin the user edited after ours is theirs; enabled: false removes only our pins', async () => {
    const { pinMemoryAuxModels } = await import('./builtin-config')
    const { parse } = await import('yaml')
    const f = write('config.yaml', 'model:\n  provider: anthropic\n')
    pinMemoryAuxModels(layout)
    // The user changes the extract pin to the table's openai model: it is not what we wrote, so it is theirs.
    fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace(/nisso_memory_extract:\n    provider: anthropic\n    model: claude-haiku-5-5/, 'nisso_memory_extract:\n    provider: openai\n    model: gpt-5-mini'))
    pinMemoryAuxModels(layout, { enabled: false })
    const a = parse(fs.readFileSync(f, 'utf8')).auxiliary
    expect(a.nisso_memory_extract).toEqual({ provider: 'openai', model: 'gpt-5-mini' })
    expect(a.nisso_memory_digest).toBeUndefined()
  })

  it('nisso_hindsight (the LLM bridge\'s task) is pinned only with hindsight: true, and dropped again without it', async () => {
    const { pinMemoryAuxModels, NISSO_AUX_TASKS } = await import('./builtin-config')
    const { parse } = await import('yaml')
    expect(NISSO_AUX_TASKS).toContain('nisso_hindsight')
    const f = write('config.yaml', 'model:\n  provider: anthropic\n')
    pinMemoryAuxModels(layout)
    expect(parse(fs.readFileSync(f, 'utf8')).auxiliary.nisso_hindsight).toBeUndefined()
    pinMemoryAuxModels(layout, { enabled: false, hindsight: true })
    let a = parse(fs.readFileSync(f, 'utf8')).auxiliary
    expect(a.nisso_hindsight).toEqual({ provider: 'anthropic', model: 'claude-haiku-5-5' })
    expect(a.nisso_memory_extract).toBeUndefined()
    expect(JSON.parse(fs.readFileSync(join(layout.root, 'aux-pins.json'), 'utf8'))).toEqual({ 'config.yaml': { nisso_hindsight: { provider: 'anthropic', model: 'claude-haiku-5-5' }, nisso_task_cards: { provider: 'anthropic', model: 'claude-haiku-5-5' } } })
    // Back to nisso: our Hindsight pin goes, the nisso pins come; a user's own nisso_hindsight pin would stay.
    pinMemoryAuxModels(layout, { enabled: true, hindsight: false })
    a = parse(fs.readFileSync(f, 'utf8')).auxiliary
    expect(a.nisso_hindsight).toBeUndefined()
    expect(a.nisso_memory_digest).toEqual({ provider: 'anthropic', model: 'claude-haiku-5-5' })
    const g = write('profiles/p1/config.yaml', 'model:\n  provider: openai\nauxiliary:\n  nisso_hindsight:\n    provider: openrouter\n    model: google/gemini-flash\n')
    pinMemoryAuxModels(layout, { enabled: false, hindsight: true })
    pinMemoryAuxModels(layout, { enabled: false, hindsight: false })
    expect(parse(fs.readFileSync(g, 'utf8')).auxiliary.nisso_hindsight).toEqual({ provider: 'openrouter', model: 'google/gemini-flash' })
  })

  it('the task cards have their small model whatever the memory is', async () => {
    const { pinMemoryAuxModels } = await import('./builtin-config')
    const { parse } = await import('yaml')
    const f = write('config.yaml', 'model:\n  provider: anthropic\n')
    for (const o of [{}, { enabled: false }, { enabled: false, hindsight: true }]) {
      pinMemoryAuxModels(layout, o)
      expect(parse(fs.readFileSync(f, 'utf8')).auxiliary.nisso_task_cards).toEqual({ provider: 'anthropic', model: 'claude-haiku-5-5' })
    }
  })

  it('no config yet: nothing written; a non-mapping auxiliary is refused', async () => {
    const { pinMemoryAuxModels } = await import('./builtin-config')
    pinMemoryAuxModels(layout)
    expect(fs.existsSync(join(layout.home, 'config.yaml'))).toBe(false)
    write('config.yaml', 'model:\n  provider: anthropic\nauxiliary: [1]\n')
    expect(codeOf(() => pinMemoryAuxModels(layout))).toBe('engine.configInvalid')
  })
})

