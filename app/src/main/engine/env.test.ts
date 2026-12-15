// @vitest-environment node
import { describe, it, expect, beforeEach } from 'vitest'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { join } from 'node:path'
import { childEnv, hindsightModelDirs, writeNodeShim } from './env'
import { parsePackManifest } from './pack-manifest'
import { builtinLayout, type BuiltinLayout } from './paths'
import { isolateHome, tempUserData } from './fixtures'

describe('childEnv', () => {
  let HOME: string
  let layout: BuiltinLayout
  beforeEach(() => {
    HOME = isolateHome()
    layout = builtinLayout(tempUserData())
  })

  const base = (): NodeJS.ProcessEnv => ({
    HOME: '/Users/x',
    PATH: '/usr/local/bin:/usr/bin:/bin',
    HERMES_HOME: '/Users/x/.hermes',
    PG0_DATA: '/a',
    HINDSIGHT_API_URL: 'b',
    PYTHONHOME: '/p',
    PYTHONPATH: '/pp',
    VIRTUAL_ENV: '/v',
    ELECTRON_RUN_AS_NODE: '1',
    NODE_OPTIONS: '--inspect',
    LANG: 'hu_HU.UTF-8'
  })

  it('childEnv overrides an inherited HERMES_HOME and drops PG0_/HINDSIGHT_ vars', () => {
    const h = childEnv('engine', layout, base())
    expect(h.HERMES_HOME).toBe(layout.home)
    for (const k of ['PG0_DATA', 'HINDSIGHT_API_URL', 'PYTHONHOME', 'PYTHONPATH', 'VIRTUAL_ENV', 'ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS']) {
      expect(h[k], k).toBeUndefined()
    }
    expect(h.HOME).toBe('/Users/x')
    expect(h.LANG).toBe('hu_HU.UTF-8')
    // Task 15 audit: host locks/records default to ~/.local/state/hermes/gateway-locks, shared with the user's engine
    // (gateway/status.py:319-335); HERMES_GATEWAY_LOCK_DIR moves them into the engine.
    expect(h.HERMES_GATEWAY_LOCK_DIR).toBe(join(layout.root, 'gateway-locks'))

    const s = childEnv('hindsight', layout, base(), { HINDSIGHT_LLM_MODEL: 'm' })
    expect(s.HOME).toBe(layout.hindsightHome)
    expect(s.HINDSIGHT_ENABLE_CP).toBe('false')
    // Not the host name, which changes with the network.
    expect(s.HINDSIGHT_API_WORKER_ID).toBe('nisso')
    expect(s.HINDSIGHT_LLM_MODEL).toBe('m')
    expect(s.HINDSIGHT_API_URL).toBeUndefined()
    expect(s.PG0_DATA).toBeUndefined()
    expect(s.HERMES_HOME).toBeUndefined()
  })

  it('engine children drop every inherited HERMES_ variable (desktop, launchd label, runtime dir, install root, lock dir)', () => {
    const inherited = {
      ...base(),
      HERMES_DESKTOP: '1',
      HERMES_LAUNCHD_LABEL: 'ai.hermes.gateway',
      HERMES_RUNTIME_DIR: '/Users/x/.hermes/tools',
      HERMES_INSTALL_ROOT: '/Users/x/.hermes/hermes-agent',
      HERMES_REVISION: 'abc',
      HERMES_GATEWAY_LOCK_DIR: '/Users/x/.local/state/hermes/gateway-locks',
      HERMES_DASHBOARD_SESSION_TOKEN: 'theirs'
    }
    for (const kind of ['engine', 'hindsight'] as const) {
      const e = childEnv(kind, layout, inherited)
      for (const k of ['HERMES_DESKTOP', 'HERMES_LAUNCHD_LABEL', 'HERMES_RUNTIME_DIR', 'HERMES_INSTALL_ROOT', 'HERMES_REVISION', 'HERMES_DASHBOARD_SESSION_TOKEN']) {
        expect(e[k], `${kind} ${k}`).toBeUndefined()
      }
    }
    expect(childEnv('engine', layout, inherited).HERMES_GATEWAY_LOCK_DIR).toBe(join(layout.root, 'gateway-locks'))
    expect(childEnv('hindsight', layout, inherited).HERMES_GATEWAY_LOCK_DIR).toBeUndefined()
  })

  it('hindsight: loopback is never proxied (the bridge call carries a bearer token); inherited entries are kept', () => {
    const plain = childEnv('hindsight', layout, base())
    expect(plain.NO_PROXY).toBe('127.0.0.1,localhost')
    expect(plain.no_proxy).toBe('127.0.0.1,localhost')
    const inherited = childEnv('hindsight', layout, { ...base(), NO_PROXY: 'corp.example, .internal', no_proxy: 'localhost', HTTPS_PROXY: 'http://proxy:3128' })
    expect(inherited.NO_PROXY).toBe('corp.example,.internal,localhost,127.0.0.1')
    expect(inherited.no_proxy).toBe(inherited.NO_PROXY)
    expect(inherited.HTTPS_PROXY).toBe('http://proxy:3128')
  })

  it('an inherited LLM bridge token never reaches a child (the engine sets it on the bridge only)', () => {
    const inherited = { ...base(), NISSO_LLM_BRIDGE_TOKEN: 'x'.repeat(64) }
    expect(childEnv('engine', layout, inherited).NISSO_LLM_BRIDGE_TOKEN).toBeUndefined()
    expect(childEnv('hindsight', layout, inherited, { NISSO_LLM_BRIDGE_TOKEN: 'y' }).NISSO_LLM_BRIDGE_TOKEN).toBeUndefined()
  })

  it('local dir env only when memory-local active; inherited NISSO_MEMORY_LOCAL_DIR stripped', () => {
    const inherited = { ...base(), NISSO_MEMORY_LOCAL_DIR: '/Users/x/elsewhere' }
    expect(childEnv('engine', layout, inherited).NISSO_MEMORY_LOCAL_DIR).toBeUndefined()
    expect(childEnv('engine', layout, inherited, {}, { memoryLocalDir: null }).NISSO_MEMORY_LOCAL_DIR).toBeUndefined()
    expect(childEnv('engine', layout, inherited, {}, { memoryLocalDir: '/e/runtime/ml/local' }).NISSO_MEMORY_LOCAL_DIR).toBe('/e/runtime/ml/local')
    expect(childEnv('hindsight', layout, inherited, { NISSO_MEMORY_LOCAL_DIR: '/x' }).NISSO_MEMORY_LOCAL_DIR).toBeUndefined()
  })

  it('hindsight gets PG0_HOME in the engine, never an inherited one', () => {
    const s = childEnv('hindsight', layout, { ...base(), PG0_HOME: '/Users/x/.pg0' }, { PG0_HOME: '/elsewhere' })
    expect(s.PG0_HOME).toBe(layout.hindsightPg0)
  })

  it('drops an inherited XPC_SERVICE_NAME of an engine launchd job, keeps any other', () => {
    for (const kind of ['engine', 'hindsight'] as const) {
      expect(childEnv(kind, layout, { ...base(), XPC_SERVICE_NAME: 'ai.hermes.gateway' }).XPC_SERVICE_NAME, kind).toBeUndefined()
      expect(childEnv(kind, layout, { ...base(), XPC_SERVICE_NAME: 'ai.hermes.gateway-work' }).XPC_SERVICE_NAME, kind).toBeUndefined()
      expect(childEnv(kind, layout, { ...base(), XPC_SERVICE_NAME: 'application.com.example.Terminal' }).XPC_SERVICE_NAME, kind).toBe('application.com.example.Terminal')
    }
  })

  it('hindsight drops every inherited HF/transformers cache and offline setting, also from extra, and gets its own HF_HOME', () => {
    const inherited = {
      ...base(),
      HF_HOME: '/Users/x/.cache/hf',
      HF_HUB_CACHE: '/Users/x/.cache/hub',
      HUGGINGFACE_HUB_CACHE: '/Users/x/.cache/hub2',
      HF_HUB_OFFLINE: '0',
      HF_ENDPOINT: 'https://mirror.example',
      HF_TOKEN: 'hf_theirs',
      TRANSFORMERS_CACHE: '/Users/x/.cache/t',
      TRANSFORMERS_OFFLINE: '0',
      SENTENCE_TRANSFORMERS_HOME: '/Users/x/.cache/st',
      TIKTOKEN_CACHE_DIR: '/Users/x/.cache/tk',
      DATA_GYM_CACHE_DIR: '/Users/x/.cache/dg'
    }
    const s = childEnv('hindsight', layout, inherited, { HF_HOME: '/y', HF_HUB_CACHE: '/y2', TRANSFORMERS_CACHE: '/z', HF_TOKEN: 'x' })
    // Ours (the HF default under the engine Hindsight HOME, set explicitly): writable, never the user's cache.
    expect(s.HF_HOME).toBe(join(layout.hindsightHome, '.cache', 'huggingface'))
    for (const k of ['HF_HUB_CACHE', 'HUGGINGFACE_HUB_CACHE', 'HF_HUB_OFFLINE', 'HF_ENDPOINT', 'HF_TOKEN', 'TRANSFORMERS_CACHE', 'TRANSFORMERS_OFFLINE', 'SENTENCE_TRANSFORMERS_HOME', 'DATA_GYM_CACHE_DIR']) {
      expect(s[k], k).toBeUndefined()
    }
    // FlashRank's own default is /tmp (flashrank 0.2.10 Config.py): without bundled models it caches under the engine.
    expect(s.HINDSIGHT_API_RERANKER_FLASHRANK_CACHE_DIR).toBe(join(layout.hindsightHome, '.cache', 'flashrank'))
    // tiktoken's default is $TMPDIR/data-gym-cache (tiktoken/load.py): under the engine instead.
    expect(s.TIKTOKEN_CACHE_DIR).toBe(join(layout.hindsightHome, '.cache', 'tiktoken'))
    // An engine child keeps the user's own HF settings.
    expect(childEnv('engine', layout, inherited).HF_HOME).toBe('/Users/x/.cache/hf')
  })

  it('hindsight with bundled models: HF hub cache and FlashRank cache in the pack, offline, and extra cannot override them', () => {
    const models = {
      hfHubCache: '/eng/runtime/e-mem/hindsight/models/hf-hub',
      flashrankCache: '/eng/runtime/e-mem/hindsight/models/flashrank',
      tiktokenCache: '/eng/runtime/e-mem/hindsight/models/tiktoken'
    }
    const extra = {
      HF_HUB_OFFLINE: '0',
      TRANSFORMERS_OFFLINE: '0',
      HF_HUB_CACHE: '/elsewhere',
      HINDSIGHT_API_RERANKER_FLASHRANK_CACHE_DIR: '/tmp',
      TIKTOKEN_CACHE_DIR: '/tmp/tk',
      HINDSIGHT_API_LLM_MODEL: 'm'
    }
    const s = childEnv('hindsight', layout, { ...base(), HF_HUB_OFFLINE: '0' }, extra, { hindsightModels: models })
    expect(s.HF_HUB_CACHE).toBe(models.hfHubCache)
    expect(s.HF_HUB_OFFLINE).toBe('1')
    expect(s.TRANSFORMERS_OFFLINE).toBe('1')
    expect(s.HINDSIGHT_API_RERANKER_FLASHRANK_CACHE_DIR).toBe(models.flashrankCache)
    expect(s.TIKTOKEN_CACHE_DIR).toBe(models.tiktokenCache)
    // HF_HOME stays the writable engine dir (huggingface_hub writes state files there), not the pack.
    expect(s.HF_HOME).toBe(join(layout.hindsightHome, '.cache', 'huggingface'))
    expect(s.HINDSIGHT_API_LLM_MODEL).toBe('m')
    // Without bundled models nothing is forced offline (an older pack still downloads on first use).
    const old = childEnv('hindsight', layout, base())
    expect(old.HF_HUB_OFFLINE).toBeUndefined()
    expect(old.TRANSFORMERS_OFFLINE).toBeUndefined()
    expect(old.HF_HUB_CACHE).toBeUndefined()
    // Engine children never get the model settings.
    const h = childEnv('engine', layout, base(), {}, { hindsightModels: models })
    expect(h.HF_HUB_OFFLINE).toBeUndefined()
    expect(h.HINDSIGHT_API_RERANKER_FLASHRANK_CACHE_DIR).toBeUndefined()
    expect(h.TIKTOKEN_CACHE_DIR).toBeUndefined()
  })

  it('hindsight gets its pg0 instance on the engine-picked port, which extra cannot change', () => {
    const s = childEnv('hindsight', layout, { ...base(), HINDSIGHT_API_DATABASE_URL: 'postgresql://x@127.0.0.1:5432/y' }, { HINDSIGHT_API_DATABASE_URL: 'postgresql://evil:5432/db' }, { pg0Port: 51900 })
    // hindsight_api/pg0.py parse_pg0_url: "pg0://<instance>:<port>" -> pg0 start --name hindsight --port <port>.
    expect(s.HINDSIGHT_API_DATABASE_URL).toBe('pg0://hindsight:51900')
    expect(childEnv('hindsight', layout, base()).HINDSIGHT_API_DATABASE_URL).toBeUndefined()
    expect(childEnv('engine', layout, base(), {}, { pg0Port: 51900 }).HINDSIGHT_API_DATABASE_URL).toBeUndefined()
  })

  it('hindsightModelDirs: the pack manifest\'s model dirs, absolute under the pack; none when the pack has none', () => {
    const m = parsePackManifest({
      id: 'e-mem-1',
      kind: 'memory',
      hindsight: {
        version: '0.9.1',
        python: 'hindsight/python/bin/python3',
        cmd: ['{python}'],
        health: '/health',
        models: { hfHubCache: 'hindsight/models/hf-hub', flashrankCache: 'hindsight/models/flashrank', tiktokenCache: 'hindsight/models/tiktoken' }
      },
      audit: { gatewayFleetIsolated: false },
      updateMechanism: 'external'
    })
    expect(hindsightModelDirs('/eng/runtime/e-mem-1', m)).toEqual({
      hfHubCache: '/eng/runtime/e-mem-1/hindsight/models/hf-hub',
      flashrankCache: '/eng/runtime/e-mem-1/hindsight/models/flashrank',
      tiktokenCache: '/eng/runtime/e-mem-1/hindsight/models/tiktoken'
    })
    const { models: _m, ...noModels } = m.hindsight!
    expect(hindsightModelDirs('/eng/runtime/e-mem-1', { ...m, hindsight: noModels })).toBeUndefined()
  })

  it('engine children read Claude Code credentials from an empty engine dir, never ~/.claude (fix wave I1)', () => {
    const h = childEnv('engine', layout, { ...base(), CLAUDE_CONFIG_DIR: '/Users/x/.claude' })
    expect(h.CLAUDE_CONFIG_DIR).toBe(layout.claudeConfigDir)
    expect(layout.claudeConfigDir.startsWith(layout.root)).toBe(true)
    // The managed scope pins the opt-out for every profile, also one created later by the agent (managed_scope.py:44-57).
    expect(h.HERMES_MANAGED_DIR).toBe(layout.managedDir)
    expect(childEnv('engine', layout, { ...base(), HERMES_MANAGED_DIR: '/etc/elsewhere' }).HERMES_MANAGED_DIR).toBe(layout.managedDir)
    expect(childEnv('hindsight', layout, base()).HERMES_MANAGED_DIR).toBeUndefined()
  })

  it('homeShim: HOME is the engine home shim, everything else as a engine child (fix wave C1)', () => {
    const h = childEnv('engine', layout, base(), {}, { homeShim: true })
    expect(h.HOME).toBe(layout.homeShim)
    expect(h.HERMES_HOME).toBe(layout.home)
    expect(childEnv('engine', layout, base()).HOME).toBe('/Users/x')
  })

  it('extra never overrides the isolation keys', () => {
    const h = childEnv('hindsight', layout, base(), { HOME: '/elsewhere', HINDSIGHT_ENABLE_CP: 'true' })
    expect(h.HOME).toBe(layout.hindsightHome)
    expect(h.HINDSIGHT_ENABLE_CP).toBe('false')
  })

  it('PATH drops segments inside the user engine homes and pg0, for both kinds', () => {
    const userEngine = join(HOME, '.hermes')
    const env = {
      ...base(),
      HERMES_HOME: '/opt/other-engine',
      PATH: [join(userEngine, 'bin'), '/usr/local/bin', join(HOME, '.pg0', 'bin'), '/opt/other-engine/venv/bin', `${userEngine}-tools/bin`, '/usr/bin'].join(':')
    }
    for (const kind of ['engine', 'hindsight'] as const) {
      const segs = childEnv(kind, layout, env).PATH?.split(':') ?? []
      expect(segs, kind).not.toContain(join(userEngine, 'bin'))
      expect(segs, kind).not.toContain(join(HOME, '.pg0', 'bin'))
      expect(segs, kind).not.toContain('/opt/other-engine/venv/bin')
      expect(segs, kind).toEqual(expect.arrayContaining(['/usr/local/bin', '/usr/bin', `${userEngine}-tools/bin`]))
    }
  })

  it('hindsight drops the libpq variables and DATABASE_URL, and extra cannot bring back dropped keys', () => {
    const env = { ...base(), PGHOST: 'h', PGPASSWORD: 'p', PGDATA: '/d', DATABASE_URL: 'postgres://x', PGX_KEEP: 'no', PG: 'keep' }
    const s = childEnv('hindsight', layout, env, { HINDSIGHT_LLM_MODEL: 'm', PYTHONPATH: '/evil', NODE_OPTIONS: '--x', HERMES_HOME: '/x', PGHOST: 'h2', DATABASE_URL: 'y' })
    for (const k of ['PGHOST', 'PGPASSWORD', 'PGDATA', 'DATABASE_URL', 'PGX_KEEP', 'PYTHONPATH', 'NODE_OPTIONS', 'HERMES_HOME']) {
      expect(s[k], k).toBeUndefined()
    }
    expect(s.PG).toBe('keep')
    expect(s.HINDSIGHT_LLM_MODEL).toBe('m')
  })

  it('PATH starts with binDir', () => {
    const h = childEnv('engine', layout, base())
    expect(h.PATH).toBe(`${layout.binDir}:/usr/local/bin:/usr/bin:/bin`)
    expect(childEnv('engine', layout, {}).PATH?.startsWith(`${layout.binDir}:`)).toBe(true)
  })

  it('node shim is executable and quotes a path with spaces', () => {
    const fakeDir = join(HOME, "Fake App's dir", 'MacOS')
    fs.mkdirSync(fakeDir, { recursive: true })
    const fakeElectron = join(fakeDir, 'Nisso')
    fs.writeFileSync(fakeElectron, '#!/bin/sh\necho "run_as_node=$ELECTRON_RUN_AS_NODE args=$*"\n', { mode: 0o755 })
    const shim = writeNodeShim(layout, fakeElectron)
    expect(shim).toBe(join(fs.realpathSync(layout.binDir), 'node'))
    expect(fs.statSync(shim).mode & 0o777).toBe(0o755)
    const out = execFileSync(shim, ['-e', '1 + 1'], { env: { PATH: '/usr/bin:/bin' } }).toString().trim()
    expect(out).toBe('run_as_node=1 args=-e 1 + 1')
  })
})
