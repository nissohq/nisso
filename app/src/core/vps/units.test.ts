// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { childEnv } from '../../main/engine/env'
import { builtinLayout } from '../../main/engine/paths'
import { BRAIN_CLI, brainEnv, brainEnvFile, brainWrapper, engineSystemctl, serverPackUnits, sudoersDropIn, units, VPS_PATHS } from './units'

describe('vps systemd units', () => {
  it('units run as hermesapp and bind loopback', () => {
    const u = units('hermesapp', { hindsight: true })
    expect(Object.keys(u).sort()).toEqual(['hermesapp-brain.service', 'hermesapp-edge.service', 'hermesapp-engine.service', 'hermesapp-gateway.service', 'hermesapp-hindsight.service'])
    for (const [name, text] of Object.entries(u)) {
      expect(text, name).toContain('User=hermesapp')
      expect(text, name).toContain(name === 'hermesapp-edge.service' ? 'Restart=always' : 'Restart=on-failure')
      expect(text, name).not.toMatch(/0\.0\.0\.0|::\/0|--host (?!127\.0\.0\.1)/)
    }
    const engine = u['hermesapp-engine.service']
    expect(engine).toMatch(/ExecStart=\S+ serve --host 127\.0\.0\.1 --port \d+/)
    expect(engine).toContain('Environment=HERMES_APP_HOME_KIND=vps')
    expect(engine).toContain(`Environment=HERMES_HOME=${VPS_PATHS.engineHome}`)
    expect(engine).not.toContain('Wants=hermesapp-gateway.service')
    const gw = u['hermesapp-gateway.service']
    expect(gw).toMatch(/ExecStart=\S+ gateway run --external-supervisor/)
    expect(gw).toContain('PartOf=hermesapp-engine.service')
    expect(gw).toContain('Environment=HERMES_APP_HOME_KIND=vps')
    const brain = u['hermesapp-brain.service']
    expect(brain).toContain('ExecStart=/home/hermesapp/node/bin/node /home/hermesapp/brain-app/index.mjs serve')
    expect(brain).toContain('EnvironmentFile=/etc/default/hermesapp-brain')
  })

  it('C2: only the brain is enabled at boot; gateway and brain start only when home.json says home', () => {
    const u = units('hermesapp', { hindsight: true })
    for (const s of ['engine', 'gateway', 'hindsight']) expect(u[`hermesapp-${s}.service`], s).not.toContain('[Install]')
    expect(u['hermesapp-brain.service']).toContain('[Install]\nWantedBy=multi-user.target')
    const cond = 'ExecCondition=/usr/bin/env HERMESAPP_DATA=/home/hermesapp/brain /home/hermesapp/node/bin/node /home/hermesapp/brain-app/index.mjs homebase is-home'
    expect(u['hermesapp-gateway.service']).toContain(cond)
    expect(u['hermesapp-brain.service']).toContain(cond)
    expect(u['hermesapp-engine.service']).not.toContain('ExecCondition')
    expect(u['hermesapp-hindsight.service']).not.toContain('ExecCondition')
  })

  it('a child killed for memory does not take the brain or the memory service with it', () => {
    const u = units('hermesapp', { hindsight: true })
    expect(u['hermesapp-brain.service']).toMatch(/\[Service\]\n(?:.+\n)*OOMPolicy=continue\n/)
    expect(u['hermesapp-hindsight.service']).toContain('OOMPolicy=continue')
    for (const s of ['engine', 'gateway', 'edge']) expect(u[`hermesapp-${s}.service`], s).not.toContain('OOMPolicy')
  })

  it('the memory service is run by the brain app, stops its own Postgres, and no engine restart touches it', () => {
    const m = units('hermesapp', { hindsight: true })['hermesapp-hindsight.service']
    expect(m).toContain('ExecStart=/home/hermesapp/node/bin/node /home/hermesapp/brain-app/index.mjs memory run')
    expect(m).toContain('EnvironmentFile=/etc/default/hermesapp-brain')
    expect(m).toContain('KillMode=mixed')
    expect(engineSystemctl('hermesapp', { hindsight: true }).restart.join(' ')).not.toContain('hindsight')
    expect(engineSystemctl('hermesapp', { hindsight: true }).stop.join(' ')).toContain('hermesapp-hindsight')
  })

  it('the brain env file carries the systemd engine, the app id, the ports and the owner login (gate 1)', () => {
    const env = brainEnv({ appId: 'hermesapp', ownerLogin: 'anna@example.com' })
    expect(env).toContain('HERMESAPP_DATA=/home/hermesapp/brain\n')
    expect(env).toContain('HERMESAPP_ENGINE=systemd\n')
    expect(env).toContain('HERMESAPP_APP_ID=hermesapp\n')
    expect(env).toContain('HERMESAPP_OWNER_LOGIN=anna@example.com\n')
    expect(brainEnvFile('hermesapp')).toBe('/etc/default/hermesapp-brain')
    expect(() => brainEnv({ appId: 'hermesapp', ownerLogin: 'x\nHERMESAPP_ENGINE=builtin' })).toThrow()
  })

  it('the edge runs as hermesapp with only the port capability, and the brain env knows its public origins', () => {
    const e = units('hermesapp')['hermesapp-edge.service']
    for (const l of ['User=hermesapp', 'AmbientCapabilities=CAP_NET_BIND_SERVICE', 'CapabilityBoundingSet=CAP_NET_BIND_SERVICE', 'NoNewPrivileges=yes', 'ProtectSystem=strict', 'WantedBy=multi-user.target']) expect(e).toContain(l)
    expect(e).toContain('/home/hermesapp/edge/caddy run --config /etc/hermesapp-edge.caddyfile --adapter caddyfile')
    const env = brainEnv({ appId: 'hermesapp', publicOrigins: ['https://203.0.113.7'] })
    expect(env).toContain('HERMESAPP_PUBLIC_ORIGINS=https://203.0.113.7\n')
    expect(env).toContain('HERMESAPP_PUBLIC_PORT=47805\n')
    expect(env).not.toContain('HERMESAPP_OWNER_LOGIN')
    expect(() => brainEnv({ appId: 'hermesapp' })).toThrow()
    expect(() => brainEnv({ appId: 'hermesapp', publicOrigins: ['https://x\nA=b'] })).toThrow()
    // 0.3.0's tailnet env is byte for byte what it was.
    expect(brainEnv({ appId: 'hermesapp', ownerLogin: 'anna@example.com' })).not.toContain('PUBLIC')
  })

  it('the server pack carries the units, the wrapper, the sudoers drop-in and the tunnel installer', () => {
    expect(Object.keys(serverPackUnits('hermesapp')).sort()).toEqual([
      'hermesapp-brain',
      'hermesapp-brain.service',
      'hermesapp-edge.service',
      'hermesapp-engine.service',
      'hermesapp-gateway.service',
      'hermesapp-hands-tunnel',
      'hermesapp-hindsight.service',
      'hermesapp.sudoers'
    ])
  })

  it('the sudoers drop-in allows exactly the engine and brain systemctl calls', () => {
    const lines = sudoersDropIn('hermesapp').trim().split('\n').filter((l) => !l.startsWith('#'))
    expect(lines).toEqual([
      // Nisso memory (no Hindsight unit) and, for a later switch, the Hindsight variant.
      'hermesapp ALL=(root) NOPASSWD: /usr/bin/systemctl start hermesapp-engine',
      'hermesapp ALL=(root) NOPASSWD: /usr/bin/systemctl start hermesapp-engine hermesapp-gateway',
      'hermesapp ALL=(root) NOPASSWD: /usr/bin/systemctl stop hermesapp-gateway hermesapp-engine',
      'hermesapp ALL=(root) NOPASSWD: /usr/bin/systemctl restart hermesapp-engine hermesapp-gateway',
      'hermesapp ALL=(root) NOPASSWD: /usr/bin/systemctl stop hermesapp-brain',
      'hermesapp ALL=(root) NOPASSWD: /usr/bin/systemctl restart hermesapp-brain',
      'hermesapp ALL=(root) NOPASSWD: /usr/bin/systemctl start hermesapp-engine hermesapp-hindsight',
      'hermesapp ALL=(root) NOPASSWD: /usr/bin/systemctl start hermesapp-engine hermesapp-hindsight hermesapp-gateway',
      'hermesapp ALL=(root) NOPASSWD: /usr/bin/systemctl stop hermesapp-gateway hermesapp-engine hermesapp-hindsight'
    ])
    expect(Object.values(engineSystemctl('hermesapp')).length + 3).toBe(lines.length)
    expect(() => units('x y')).toThrow()
  })

  it('the brain CLI wrapper runs as hermesapp with the data dir', () => {
    const w = brainWrapper('hermesapp')
    expect(BRAIN_CLI).toBe('/usr/local/bin/hermesapp-brain')
    expect(w.startsWith('#!/bin/sh\n')).toBe(true)
    expect(w).toContain('exec sudo -n "$0" "$@"')
    expect(w).toContain(`exec runuser -u hermesapp -- /bin/sh -c 'set -a; . /etc/default/hermesapp-brain; set +a; exec ${VPS_PATHS.node} ${VPS_PATHS.brainApp} "$@"' hermesapp-brain "$@"`)
  })

  it('C2: the wrapper hands the CLI the brain unit\'s environment (run for real with a fake node, minus the sudo line)', async () => {
    const { execFileSync } = await import('node:child_process')
    const fs = (await import('node:fs')).default
    const os = (await import('node:os')).default
    const { join } = await import('node:path')
    const d = fs.mkdtempSync(join(os.tmpdir(), 'brain-wrapper-'))
    try {
      const envFile = join(d, 'brain.env')
      fs.writeFileSync(envFile, brainEnv({ appId: 'hermesapp', ownerLogin: 'anna@example.com' }))
      const node = join(d, 'node')
      fs.writeFileSync(node, '#!/bin/sh\necho "$HERMESAPP_DATA|$HERMESAPP_ENGINE|$HERMESAPP_APP_ID|$HERMESAPP_OWNER_LOGIN|$1|$2|$3"\n', { mode: 0o755 })
      const w = brainWrapper('hermesapp', { envFile, node, brainApp: 'index.mjs', runAs: '/usr/bin/env' })
        .split('\n')
        .filter((l) => !l.includes('sudo'))
        .join('\n')
      const script = join(d, 'wrapper')
      fs.writeFileSync(script, w, { mode: 0o755 })
      const out = execFileSync('/bin/sh', [script, 'move', 'state', '{"a b":1}'], { env: { PATH: '/usr/bin:/bin' } }).toString().trim()
      expect(out).toBe('/home/hermesapp/brain|systemd|hermesapp|anna@example.com|index.mjs|move|state')
    } finally {
      fs.rmSync(d, { recursive: true, force: true })
    }
  })

  it('units without hindsight by default', () => {
    const u = units('hermesapp')
    expect(Object.keys(u).sort()).toEqual(['hermesapp-brain.service', 'hermesapp-edge.service', 'hermesapp-engine.service', 'hermesapp-gateway.service'])
    expect(u['hermesapp-engine.service']).not.toContain('hindsight')
    expect(units('hermesapp', { hindsight: true })['hermesapp-engine.service']).toContain('After=network-online.target hermesapp-hindsight.service')
  })

  it('startCore/start/stop omit hindsight unless chosen', () => {
    const plain = engineSystemctl('hermesapp')
    for (const argv of Object.values(plain)) expect(argv.join(' ')).not.toContain('hindsight')
    const hs = engineSystemctl('hermesapp', { hindsight: true })
    expect(hs.startCore).toEqual(['/usr/bin/systemctl', 'start', 'hermesapp-engine', 'hermesapp-hindsight'])
    expect(hs.stop).toEqual(['/usr/bin/systemctl', 'stop', 'hermesapp-gateway', 'hermesapp-engine', 'hermesapp-hindsight'])
    expect(plain.start).toEqual(['/usr/bin/systemctl', 'start', 'hermesapp-engine', 'hermesapp-gateway'])
  })

  it('review I1: the engine units point at the managed scope the brain writes (same layout as the move side)', () => {
    const layout = builtinLayout(VPS_PATHS.brainData)
    expect(VPS_PATHS.managedDir).toBe(layout.managedDir)
    expect(VPS_PATHS.engineHome).toBe(layout.home)
    const u = units('hermesapp')
    for (const s of ['engine', 'gateway']) expect(u[`hermesapp-${s}.service`]).toContain(`Environment=HERMES_MANAGED_DIR=${layout.managedDir}`)
  })

  it('the units give the engine the same lock and Claude dirs as the CLI env (childEnv), never a shared ~/.local/state/hermes', () => {
    const layout = builtinLayout(VPS_PATHS.brainData)
    const env = childEnv('engine', layout, { PATH: '/usr/bin:/bin' })
    expect(VPS_PATHS.gatewayLocks).toBe(env.HERMES_GATEWAY_LOCK_DIR)
    expect(VPS_PATHS.claudeConfig).toBe(env.CLAUDE_CONFIG_DIR)
    const u = units('hermesapp')
    for (const s of ['engine', 'gateway']) {
      expect(u[`hermesapp-${s}.service`]).toContain(`Environment=HERMES_GATEWAY_LOCK_DIR=${VPS_PATHS.gatewayLocks}`)
      expect(u[`hermesapp-${s}.service`]).toContain(`Environment=CLAUDE_CONFIG_DIR=${VPS_PATHS.claudeConfig}`)
      expect(u[`hermesapp-${s}.service`]).toContain(`Environment=HERMES_HOME=${layout.home}`)
    }
  })

  it('the engine the units start is the core pack entry under engine-pack/ (pack.json hermes.entry)', () => {
    expect(VPS_PATHS.engineBin).toBe(`${VPS_PATHS.enginePack}/hermes/bin/hermes`)
  })

  it('B1: serve gets its stable token from an EnvironmentFile only; the unit text carries no token, the gateway none at all', () => {
    const u = units('hermesapp', { hindsight: true })
    const engine = u['hermesapp-engine.service']
    expect(engine).toContain(`EnvironmentFile=${VPS_PATHS.serveToken}`)
    expect(VPS_PATHS.serveToken).toBe('/home/hermesapp/brain/engine/serve-token.env')
    for (const [name, text] of Object.entries(u)) expect(text, name).not.toContain('HERMES_DASHBOARD_SESSION_TOKEN')
    for (const s of ['gateway', 'brain', 'hindsight', 'edge']) expect(u[`hermesapp-${s}.service`], s).not.toContain(VPS_PATHS.serveToken)
  })

  it('B3: every gateway start first takes the channels out of the bots\' files (also right after an update)', () => {
    const u = units('hermesapp', { hindsight: true })
    const gw = u['hermesapp-gateway.service']
    const pre = '-/usr/bin/env HERMESAPP_DATA=/home/hermesapp/brain /home/hermesapp/node/bin/node /home/hermesapp/brain-app/index.mjs channels clean-files'
    expect(gw).toContain(`ExecStartPre=${pre}`)
    expect(gw.indexOf('ExecCondition=')).toBeLessThan(gw.indexOf('ExecStartPre='))
    expect(gw.indexOf('ExecStartPre=')).toBeLessThan(gw.indexOf('ExecStart='))
    for (const s of ['brain', 'hindsight', 'edge']) expect(u[`hermesapp-${s}.service`], s).not.toContain('ExecStartPre')
  })

  it('every engine start first gets the app\'s model providers, and starts without them when that fails', () => {
    const e = units('hermesapp', { hindsight: true })['hermesapp-engine.service']
    const pre = 'ExecStartPre=-/usr/bin/env -u HERMES_HOME HERMESAPP_DATA=/home/hermesapp/brain /home/hermesapp/node/bin/node /home/hermesapp/brain-app/index.mjs engine providers'
    expect(e).toContain(pre)
    expect(e.indexOf(pre)).toBeLessThan(e.indexOf('ExecStart='))
  })

  it('B7: every gateway start first holds the runs it missed while away, after the channels step and before the gateway', () => {
    const gw = units('hermesapp', {})['hermesapp-gateway.service']
    const hold = 'ExecStartPre=-/usr/bin/env HERMESAPP_DATA=/home/hermesapp/brain /home/hermesapp/node/bin/node /home/hermesapp/brain-app/index.mjs cron hold-missed'
    expect(gw).toContain(hold)
    expect(gw.indexOf('channels clean-files')).toBeLessThan(gw.indexOf(hold))
    expect(gw.indexOf(hold)).toBeLessThan(gw.indexOf('ExecStart='))
  })
})
