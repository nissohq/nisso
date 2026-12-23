// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Exec } from '../exec'
import { builtinLayout } from '../../main/engine/paths'
import { systemdEngine } from './systemd-engine'
import { cheapestModel } from '../../main/engine/cheap-models'
import { authOptionsFor } from '../../main/engine/create'
import { SERVE_TOKEN_FILE, VPS_PATHS } from './units'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

function setup(code = 0, plugins = false) {
  const d = fs.realpathSync(fs.mkdtempSync(join(os.tmpdir(), 'systemd-engine-')))
  dirs.push(d)
  const layout = builtinLayout(d)
  const pack = layout.runtime('e-core-1.0.0')
  fs.mkdirSync(pack, { recursive: true })
  fs.writeFileSync(
    join(pack, 'pack.json'),
    JSON.stringify({ id: 'e-core-1.0.0', kind: 'core', hermes: { version: '1.0.0', commit: 'abc', entry: 'bin/hermes' }, audit: { gatewayFleetIsolated: true }, updateMechanism: 'external' })
  )
  fs.mkdirSync(layout.root, { recursive: true })
  fs.writeFileSync(layout.stateFile, JSON.stringify({ core: { active: 'e-core-1.0.0', previous: null, activatedAt: 1, verifying: null, snapshot: null, rollingBack: false }, memory: { active: null }, ports: { serve: 47123, hindsight: 47124 }, lastHealthyAt: null, upgradeFailed: null, children: [] }))
  const calls: { file: string; args: string[]; env?: NodeJS.ProcessEnv; cwd?: string }[] = []
  const exec: Exec = async (file, args, o = {}) => {
    calls.push({ file, args, env: o.env, cwd: o.cwd })
    return { code, stdout: 'ok', stderr: code ? 'boom' : '' }
  }
  return { d, layout, pack, calls, engine: systemdEngine({ layout, exec, appId: 'hermesapp', ...(plugins ? { providerPluginsDir: join(process.cwd(), 'engine/plugins') } : {}) }) }
}

describe('systemd engine', () => {
  it('puts the app\'s providers into the bots\' homes at a start, and into a bot that has just come', async () => {
    const { layout, engine, d, calls } = setup(0, true)
    const has = (home: string) => fs.existsSync(join(home, 'plugins/model-providers/claude-subscription-directsdk/plugin.yaml')) || fs.readdirSync(join(home, 'plugins'), { recursive: true }).some((f) => String(f).endsWith('claude-subscription-directsdk/plugin.yaml'))
    fs.mkdirSync(layout.home, { recursive: true })
    await engine.start()
    expect(has(layout.home), d).toBe(true)
    fs.mkdirSync(join(layout.home, 'profiles/kati'), { recursive: true })
    await engine.cli(['profile', 'create', 'kati', '--no-alias'])
    expect(calls.at(-1)!.args[0]).toBe('profile')
    expect(has(join(layout.home, 'profiles/kati'))).toBe(true)
  })

  it('systemd engine maps start/stop/cli to the expected argv', async () => {
    const { layout, pack, calls, engine } = setup()
    expect(engine.mode).toBe('builtin')
    expect(engine.owned).toBe(true)
    await engine.start()
    expect(engine.status()).toBe('running')
    await engine.restartBackend()
    await engine.stop()
    expect(engine.status()).toBe('stopped')
    await engine.start({ gateway: false })
    expect(calls.map((c) => [c.file, ...c.args])).toEqual([
      ['sudo', '-n', '/usr/bin/systemctl', 'start', 'hermesapp-engine', 'hermesapp-gateway'],
      ['sudo', '-n', '/usr/bin/systemctl', 'restart', 'hermesapp-engine', 'hermesapp-gateway'],
      ['sudo', '-n', '/usr/bin/systemctl', 'stop', 'hermesapp-gateway', 'hermesapp-engine'],
      // I9: a move's trial never starts the gateway.
      ['sudo', '-n', '/usr/bin/systemctl', 'start', 'hermesapp-engine']
    ])
    calls.length = 0
    const r = await engine.cli(['skills', 'list'])
    expect(r.code).toBe(0)
    expect(calls[0].file).toBe(join(pack, 'bin/hermes'))
    expect(calls[0].args).toEqual(['skills', 'list'])
    expect(calls[0].env?.HERMES_HOME).toBe(layout.home)
    // The same command for a terminal (the vault's hidden password prompt).
    const c = engine.cliCommand!()!
    expect(c.file).toBe(join(pack, 'bin/hermes'))
    expect(c.cwd).toBe(layout.home)
    expect(c.env.HERMES_HOME).toBe(layout.home)
    expect(await engine.baseUrl()).toBe('http://127.0.0.1:47123')
    expect(await engine.hindsight('coder')).toEqual({ apiUrl: 'http://127.0.0.1:47124', bankId: 'coder-default' })
    expect(await engine.version()).toEqual({ engine: '1.0.0', hindsight: null })
    expect(engine.profileDir('coder')).toBe(join(layout.home, 'profiles', 'coder'))
  })

  it('a failing systemctl is a localized error and degrades the status', async () => {
    const { engine } = setup(1)
    await expect(engine.start()).rejects.toThrow(/homebase\.engineCli/)
    expect(engine.status()).toBe('degraded')
    const seen: string[] = []
    engine.on('status', (s) => seen.push(s))
    await expect(engine.stop()).rejects.toThrow(/homebase\.engineCli/)
  })

  it('Hindsight mode adds the Hindsight unit, read per call', async () => {
    let backend: 'nisso' | 'hindsight' = 'hindsight'
    const calls: string[][] = []
    const { layout } = setup()
    const engine = systemdEngine({ layout, exec: async (f, a) => (calls.push([f, ...a]), { code: 0, stdout: '', stderr: '' }), appId: 'hermesapp', memoryBackend: () => backend })
    await engine.start({ gateway: false })
    backend = 'nisso'
    await engine.stop()
    expect(calls).toEqual([
      ['sudo', '-n', '/usr/bin/systemctl', 'start', 'hermesapp-engine', 'hermesapp-hindsight'],
      ['sudo', '-n', '/usr/bin/systemctl', 'stop', 'hermesapp-gateway', 'hermesapp-engine']
    ])
  })

  it('review I1: start writes the managed policy (nisso_memory) and pins the side tasks, from the pack dir too', async () => {
    const d = fs.realpathSync(fs.mkdtempSync(join(os.tmpdir(), 'systemd-engine-')))
    dirs.push(d)
    const layout = builtinLayout(d)
    // No runtime pack in state: the VPS's engine-pack dir declares the plugin.
    const packDir = join(d, 'engine-pack')
    fs.mkdirSync(packDir, { recursive: true })
    fs.writeFileSync(join(packDir, 'pack.json'), JSON.stringify({ id: 'e-core-1.0.0', kind: 'core', hermes: { version: '1.0.0', commit: 'abc', entry: 'bin/hermes' }, plugins: { nissoMemory: 'p/nisso_memory' }, audit: { gatewayFleetIsolated: true }, updateMechanism: 'external' }))
    fs.mkdirSync(layout.home, { recursive: true })
    fs.writeFileSync(join(layout.home, 'config.yaml'), 'model:\n  provider: anthropic\n  default: x\n')
    let backend: 'nisso' | 'hindsight' = 'nisso'
    const engine = systemdEngine({ layout, exec: async () => ({ code: 0, stdout: '', stderr: '' }), appId: 'hermesapp', memoryBackend: () => backend, packDir })
    await engine.start()
    const managed = fs.readFileSync(join(layout.managedDir, 'config.yaml'), 'utf8')
    expect(managed).toContain('provider: nisso_memory')
    expect(managed).toContain('adopt_external_logins: false')
    const cfg = fs.readFileSync(join(layout.home, 'config.yaml'), 'utf8')
    expect(cfg).toContain(`model: ${cheapestModel('anthropic')}`)
    // Hindsight mode: the pins go, the managed provider follows (no Hindsight plugin declared here: builtin).
    backend = 'hindsight'
    await engine.start()
    expect(fs.readFileSync(join(layout.managedDir, 'config.yaml'), 'utf8')).toContain('provider: builtin')
    expect(fs.readFileSync(join(layout.home, 'config.yaml'), 'utf8')).not.toContain('nisso_memory_extract')
    expect(await engine.version()).toEqual({ engine: '1.0.0', hindsight: null })
  })

  describe('B1: the brain authenticates to its own serve with the token the engine unit reads', () => {
    const tokenFile = (layout: ReturnType<typeof builtinLayout>) => join(layout.root, SERVE_TOKEN_FILE)

    it('the token file is the engine unit\'s EnvironmentFile on the VPS', () => {
      expect(join(builtinLayout(VPS_PATHS.brainData).root, SERVE_TOKEN_FILE)).toBe(VPS_PATHS.serveToken)
    })

    it('reads the token the install wrote; authOptionsFor gives it to the brain as the static token', () => {
      const { layout, engine } = setup()
      const t = 'a'.repeat(64)
      fs.writeFileSync(tokenFile(layout), `HERMES_DASHBOARD_SESSION_TOKEN=${t}\n`, { mode: 0o600 })
      expect(authOptionsFor(engine)).toEqual({ staticToken: t })
    })

    it('no (or a broken) file: the brain makes one, 0600, before it starts the engine; the token is never in argv', async () => {
      const { layout, engine, calls } = setup()
      fs.writeFileSync(tokenFile(layout), 'HERMES_DASHBOARD_SESSION_TOKEN=short\n')
      await engine.start()
      const text = fs.readFileSync(tokenFile(layout), 'utf8')
      const m = /^HERMES_DASHBOARD_SESSION_TOKEN=([0-9a-f]{64})\n$/.exec(text)
      expect(m).not.toBeNull()
      expect(fs.statSync(tokenFile(layout)).mode & 0o777).toBe(0o600)
      expect(authOptionsFor(engine)).toEqual({ staticToken: m![1] })
      expect(calls.flatMap((c) => c.args).join(' ')).not.toContain(m![1])
      // A second engine over the same layout (the move CLI, the brain after a restart) keeps it.
      expect(authOptionsFor(systemdEngine({ layout, exec: async () => ({ code: 0, stdout: '', stderr: '' }), appId: 'hermesapp' }))).toEqual({ staticToken: m![1] })
    })

    it('the file is put back from the token in use before every start and restart (deleted, or changed by hand)', async () => {
      const { layout, engine } = setup()
      await engine.start()
      const { staticToken } = authOptionsFor(engine) as { staticToken: string }
      fs.rmSync(tokenFile(layout))
      await engine.restartBackend()
      expect(fs.readFileSync(tokenFile(layout), 'utf8')).toBe(`HERMES_DASHBOARD_SESSION_TOKEN=${staticToken}\n`)
      fs.writeFileSync(tokenFile(layout), `HERMES_DASHBOARD_SESSION_TOKEN=${'c'.repeat(64)}\n`)
      await engine.start()
      expect(fs.readFileSync(tokenFile(layout), 'utf8')).toBe(`HERMES_DASHBOARD_SESSION_TOKEN=${staticToken}\n`)
      expect(fs.statSync(tokenFile(layout)).mode & 0o777).toBe(0o600)
    })
  })
})
