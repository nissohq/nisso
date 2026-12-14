// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { chooseEdge, edgeConfig, HTTPS_FIREWALL, type EdgeChoice, type EdgeProbe } from './edge'
import { COEXIST_CHECK, FIREWALL, installPlan, INSTALL_STEP_KEYS, PORTS_CHECK, TAILSCALE_REPO, TAILSCALE_UP, updateSteps } from './install-plan'

const SHA = 'a'.repeat(64)
const O = { appId: 'hermesapp', arch: 'x64' as const, hostname: 'anna', packFile: '/root/hermesapp-server-x64.tar.zst', packSha256: SHA, publicSshFrom: '203.0.113.7', ownerLogin: 'anna@example.com' }
const AUTH_KEY = 'tskey-auth-kSECRET-1234567890'

describe('install plan over https (spec https pairing §7.1)', () => {
  const probe: EdgeProbe = { p443: false, p80: false, ts443: false, p47843: false, p47805: false, p47880: false, ips: ['203.0.113.9'], ufw: false, publicListeners: false, passwordAuth: false }
  const edge = (p: Partial<EdgeProbe> = {}) => ({ choice: chooseEdge({ probe: { ...probe, ...p }, publicIp: '203.0.113.9' }) as EdgeChoice, host: '203.0.113.9' })
  const H = { ...O, ownerLogin: null, transport: 'https' as const, edge: edge() }

  it('no Tailscale anywhere, the edge instead, and no close-SSH step', () => {
    const plan = installPlan(H)
    const text = JSON.stringify(plan)
    expect(text).not.toMatch(/tailscale(?!-)/i)
    expect(plan.some((s) => s.closePublicSsh || s.stdinFrom)).toBe(false)
    const K = INSTALL_STEP_KEYS
    expect([...new Set(plan.map((s) => s.label))]).toEqual([K.check, K.user, K.packages, K.firewall, K.unpack, K.units, K.edge, K.handsKey, K.sudoers])
    expect(plan[0].argv).toEqual(['sh', '-c', PORTS_CHECK, 'sh', ...plan[0].argv.slice(4)])
    expect(plan[0].argv).toContain('47805')
    expect(plan.find((s) => s.label === K.firewall)!.argv).toEqual(['sh', '-c', HTTPS_FIREWALL, 'sh', '443', '1'])
    expect(plan.find((s) => s.argv.at(-1) === '/etc/hermesapp-edge.caddyfile')!.stdin).toBe(edgeConfig(H.edge))
    expect(plan.find((s) => s.argv.at(-1) === '/etc/default/hermesapp-brain')!.stdin).toContain('HERMESAPP_PUBLIC_ORIGINS=https://203.0.113.9\n')
    const cmds = plan.map((s) => s.argv.join(' '))
    expect(cmds.findIndex((c) => c.includes('enable --now hermesapp-edge'))).toBeGreaterThan(cmds.findIndex((c) => c.includes('enable --now hermesapp-brain')))
    expect(cmds.some((c) => c.includes('edge selfsign'))).toBe(false)
  })

  it('both ports taken: the certificate is made before the edge first starts; port 80 stays closed', () => {
    const cmds = installPlan({ ...H, edge: edge({ p443: true, p80: true }) }).map((s) => s.argv.join(' '))
    const sign = cmds.findIndex((c) => c.endsWith('edge selfsign 203.0.113.9'))
    expect(sign).toBeGreaterThan(0)
    expect(sign).toBeLessThan(cmds.findIndex((c) => c.includes('enable --now hermesapp-edge')))
    expect(cmds.find((c) => c.includes('nisso-edge'))!.endsWith('sh 47843 0')).toBe(true)
  })

  it('refuses unsafe inputs, and the tailnet plan still needs the owner login', () => {
    expect(() => installPlan({ ...H, edge: undefined })).toThrow()
    expect(() => installPlan({ ...H, edge: { ...H.edge, host: 'a b' } })).toThrow()
    expect(() => installPlan({ ...H, packSha256: 'nope' })).toThrow()
    expect(() => installPlan({ ...O, ownerLogin: null })).toThrow()
  })

  it('an update lays the pack down again and never touches the env, the edge config or the firewall (D38)', () => {
    const steps = updateSteps({ appId: 'hermesapp', packFile: O.packFile, packSha256: SHA, edge: true })
    const cmds = steps.map((s) => s.argv.join(' '))
    expect(cmds.some((c) => c.includes('tar --zstd'))).toBe(true)
    expect(cmds.some((c) => c.includes('hermesapp-edge.service'))).toBe(true)
    expect(cmds.some((c) => /etc\/default|caddyfile|ufw|tailscale/.test(c))).toBe(false)
  })
})

describe('vps install plan', () => {
  it('install plan never puts the auth key in argv', () => {
    const plan = installPlan(O)
    const up = plan.filter((s) => s.label === INSTALL_STEP_KEYS.tailscaleUp)
    expect(up).toHaveLength(1)
    expect(up[0]).toMatchObject({ argv: ['sh', '-c', TAILSCALE_UP, 'sh', 'anna-home'], stdinFrom: 'tailscaleAuthKey' })
    expect(TAILSCALE_UP).toContain('tailscale up --auth-key=file:/dev/stdin --hostname "$1"')
    expect(plan.filter((s) => s.stdinFrom)).toHaveLength(1)
    // The plan is data: the key is not a parameter at all, so it cannot leak into any argv.
    expect(JSON.stringify(plan)).not.toContain('tskey')
    expect(JSON.stringify(plan)).not.toContain(AUTH_KEY)
  })

  it('ufw allows only tailscale0 and the installer IP', () => {
    const fw = installPlan(O).filter((s) => s.label === INSTALL_STEP_KEYS.firewall)
    expect(fw.map((s) => s.argv)).toEqual([['sh', '-c', FIREWALL, 'sh', '203.0.113.7']])
    expect(FIREWALL).toContain('ufw default deny incoming; ufw allow in on tailscale0; ufw allow from "$from" to any port 22 proto tcp; ufw --force enable')
    const close = installPlan(O).filter((s) => s.closePublicSsh)
    expect(close).toHaveLength(1)
    expect(close[0].argv).toEqual(['ufw', 'delete', 'allow', 'from', '203.0.113.7', 'to', 'any', 'port', '22', 'proto', 'tcp'])
    expect(installPlan(O).at(-1)!.closePublicSsh).toBe(true)
  })

  it('runs the steps in the spec order, every label localized', () => {
    const labels = [...new Set(installPlan(O).map((s) => s.label))]
    expect(labels).toEqual([
      INSTALL_STEP_KEYS.check,
      INSTALL_STEP_KEYS.user,
      INSTALL_STEP_KEYS.tailscale,
      INSTALL_STEP_KEYS.tailscaleUp,
      INSTALL_STEP_KEYS.firewall,
      INSTALL_STEP_KEYS.unpack,
      INSTALL_STEP_KEYS.units,
      INSTALL_STEP_KEYS.serve,
      INSTALL_STEP_KEYS.handsKey,
      INSTALL_STEP_KEYS.sudoers,
      INSTALL_STEP_KEYS.closeSsh
    ])
    expect(installPlan(O)[1].argv).toEqual(['useradd', '--system', '--create-home', 'hermesapp'])
    expect(installPlan(O).map((s) => s.argv)).toContainEqual(['install', '-m', '0755', '/home/hermesapp/units/hermesapp-brain', '/usr/local/bin/hermesapp-brain'])
    const keygen = installPlan(O).find((s) => s.argv.includes('ssh-keygen'))!
    expect(keygen.argv.slice(-7)).toEqual(['ssh-keygen', '-t', 'ed25519', '-N', '', '-f', '/home/hermesapp/.ssh/hands'])
    for (const s of installPlan(O).filter((x) => x.argv[0] === 'tailscale' && x.argv[1] === 'serve')) expect(s.argv.at(-1)).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
  })

  it('refuses unsafe inputs', () => {
    expect(() => installPlan({ ...O, hostname: 'a b' })).toThrow()
    expect(() => installPlan({ ...O, publicSshFrom: '0.0.0.0/0' })).toThrow()
    expect(() => installPlan({ ...O, publicSshFrom: 'any' })).toThrow()
    expect(() => installPlan({ ...O, packFile: 'rel.tar.zst' })).toThrow()
    expect(() => installPlan({ ...O, appId: 'x;y' })).toThrow()
    expect(() => installPlan({ ...O, packSha256: 'nope' })).toThrow()
    expect(() => installPlan({ ...O, ownerLogin: 'a b' })).toThrow()
  })

  it('I8f: root checks a root-only copy of the pushed pack against the verified sha256 and extracts that copy, in one shell', () => {
    const plan = installPlan(O)
    const unpack = plan.filter((s) => s.argv.some((a) => a.includes('sha256sum')))
    expect(unpack).toHaveLength(1)
    expect(plan.some((s) => s.argv[0] === 'tar')).toBe(false)
    const [sh, c, script, name, sha, file, root] = unpack[0].argv
    expect([sh, c, name, sha, file, root]).toEqual(['sh', '-c', 'sh', SHA, O.packFile, '/home/hermesapp'])
    expect(script).toMatch(/mktemp -d/)
    expect(script.indexOf('sha256sum -c')).toBeLessThan(script.indexOf('tar --zstd --no-same-owner "$@" -xf "$d/pack"'))
    expect(script).toContain('set -eu')
  })

  it('I8f: the shell really refuses a pack whose copy does not match (run with stand-ins for root-only tools)', async () => {
    const { execFileSync } = await import('node:child_process')
    const fs = (await import('node:fs')).default
    const os = (await import('node:os')).default
    const { join } = await import('node:path')
    const d = fs.mkdtempSync(join(os.tmpdir(), 'unpack-'))
    try {
      const bin = join(d, 'bin')
      fs.mkdirSync(bin)
      // install (no chown as a normal user), sha256sum (shasum on macOS) and tar (records that it ran).
      fs.writeFileSync(join(bin, 'install'), '#!/bin/sh\nwhile [ $# -gt 2 ]; do shift; done\ncp "$1" "$2"\n', { mode: 0o755 })
      fs.writeFileSync(join(bin, 'sha256sum'), '#!/bin/sh\nexec shasum -a 256 -c --status -\n', { mode: 0o755 })
      fs.writeFileSync(join(bin, 'tar'), `#!/bin/sh\necho extracted > ${join(d, 'tar-ran')}\n`, { mode: 0o755 })
      const pack = join(d, 'pack.tar.zst')
      fs.writeFileSync(pack, 'pack bytes')
      const good = (await import('node:crypto')).createHash('sha256').update('pack bytes').digest('hex')
      const script = installPlan(O).find((s) => s.argv.some((a) => a.includes('sha256sum')))!.argv[2]
      const run = (sha: string) => {
        try {
          execFileSync('/bin/sh', ['-c', script, 'sh', sha, pack, d], { env: { PATH: `${bin}:/usr/bin:/bin` }, stdio: 'pipe' })
          return 0
        } catch (e) {
          return (e as { status: number }).status
        }
      }
      expect(run('0'.repeat(64))).not.toBe(0)
      expect(fs.existsSync(join(d, 'tar-ran'))).toBe(false)
      expect(run(good)).toBe(0)
      expect(fs.existsSync(join(d, 'tar-ran'))).toBe(true)
    } finally {
      fs.rmSync(d, { recursive: true, force: true })
    }
  })

  it('C2: only the brain is enabled; the env file goes in as root; the MCP is not published; sudoers checked before install', () => {
    const plan = installPlan(O)
    const argvs = plan.map((s) => s.argv)
    expect(argvs).toContainEqual(['systemctl', 'enable', '--now', 'hermesapp-brain.service'])
    expect(argvs.filter((a) => a[0] === 'systemctl' && a[1] === 'enable')).toHaveLength(1)
    const env = plan.find((s) => s.argv.includes('/etc/default/hermesapp-brain'))!
    expect(env.stdin).toContain('HERMESAPP_OWNER_LOGIN=anna@example.com')
    expect(argvs.filter((a) => a[0] === 'tailscale' && a[1] === 'serve')).toEqual([['tailscale', 'serve', '--bg', '--https=443', 'http://127.0.0.1:47803']])
    const visudo = argvs.findIndex((a) => a[0] === 'visudo')
    const install = argvs.findIndex((a) => a.at(-1) === '/etc/sudoers.d/hermesapp')
    expect(argvs[visudo]).toEqual(['visudo', '-cf', '/home/hermesapp/units/hermesapp.sudoers'])
    expect(visudo).toBeLessThan(install)
    expect(argvs).toContainEqual(['install', '-m', '0755', '-o', 'root', '-g', 'root', '/home/hermesapp/units/hermesapp-hands-tunnel', '/usr/local/sbin/hermesapp-hands-tunnel'])
    // units/ is never handed to hermesapp.
    const chown = argvs.find((a) => a[0] === 'chown')!
    expect(chown).not.toContain('/home/hermesapp')
    expect(chown.some((a) => a.endsWith('/units'))).toBe(false)
  })

  it('install plan skips memory pack for nisso', () => {
    for (const memory of [undefined, 'nisso', 'none'] as const) {
      const plan = installPlan({ ...O, memory })
      const unpack = plan.find((s) => s.argv.some((a) => a.includes('sha256sum')))!
      expect(unpack.argv.slice(7)).toEqual(['--exclude=engine-pack/memory'])
      expect(plan.some((s) => s.argv.some((a) => a.includes('hindsight')))).toBe(false)
    }
    const hs = installPlan({ ...O, memory: 'hindsight' })
    expect(hs.find((s) => s.argv.some((a) => a.includes('sha256sum')))!.argv.slice(7)).toEqual([])
    expect(hs.map((s) => s.argv)).toContainEqual(['install', '-m', '0644', '/home/hermesapp/units/hermesapp-hindsight.service', '/etc/systemd/system/hermesapp-hindsight.service'])
  })

  it('the exclude really reaches tar (run with a stand-in tar)', async () => {
    const { execFileSync } = await import('node:child_process')
    const fs = (await import('node:fs')).default
    const os = (await import('node:os')).default
    const { join } = await import('node:path')
    const d = fs.mkdtempSync(join(os.tmpdir(), 'unpack-'))
    try {
      const bin = join(d, 'bin')
      fs.mkdirSync(bin)
      fs.writeFileSync(join(bin, 'install'), '#!/bin/sh\nwhile [ $# -gt 2 ]; do shift; done\ncp "$1" "$2"\n', { mode: 0o755 })
      fs.writeFileSync(join(bin, 'sha256sum'), '#!/bin/sh\nexec shasum -a 256 -c --status -\n', { mode: 0o755 })
      fs.writeFileSync(join(bin, 'tar'), `#!/bin/sh\necho "$@" > ${join(d, 'tar-args')}\n`, { mode: 0o755 })
      const pack = join(d, 'pack.tar.zst')
      fs.writeFileSync(pack, 'pack bytes')
      const good = (await import('node:crypto')).createHash('sha256').update('pack bytes').digest('hex')
      const argv = installPlan({ ...O, packFile: pack, packSha256: good }).find((s) => s.argv.some((a) => a.includes('sha256sum')))!.argv
      execFileSync('/bin/sh', ['-c', argv[2], 'sh', good, pack, d, ...argv.slice(7)], { env: { PATH: `${bin}:/usr/bin:/bin` }, stdio: 'pipe' })
      const args = fs.readFileSync(join(d, 'tar-args'), 'utf8').trim()
      expect(args).toMatch(/^--zstd --no-same-owner --exclude=engine-pack\/memory -xf \S+\/pack -C /)
      expect(args.endsWith(`-C ${d}`)).toBe(true)
    } finally {
      fs.rmSync(d, { recursive: true, force: true })
    }
  })

  describe('coexistence with the owner\'s own engine, Tailscale and firewall (run with stand-in tools)', { timeout: 30_000 }, () => {
    const sh = async (script: string, args: string[], tools: Record<string, string>) => {
      const { spawnSync } = await import('node:child_process')
      const fs = (await import('node:fs')).default
      const os = (await import('node:os')).default
      const { join } = await import('node:path')
      const d = fs.mkdtempSync(join(os.tmpdir(), 'coexist-'))
      try {
        const bin = join(d, 'bin')
        fs.mkdirSync(bin)
        const log = join(d, 'calls')
        fs.writeFileSync(log, '')
        for (const [name, body] of Object.entries(tools)) fs.writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> ${log}\n${body}\n`, { mode: 0o755 })
        const r = spawnSync('/bin/sh', ['-c', script, 'sh', ...args], { env: { PATH: `${bin}:/usr/bin:/bin` }, input: 'tskey-stdin', encoding: 'utf8' })
        return { code: r.status, stderr: r.stderr, calls: fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) }
      } finally {
        fs.rmSync(d, { recursive: true, force: true })
      }
    }
    const check = installPlan(O)[0]
    const serveJson = (target: string) => `cat <<'J'\n{"TCP":{"443":{"HTTPS":true}},"Web":{"x.ts.net:443":{"Handlers":{"/":{"Proxy":"${target}"}}}}}\nJ`
    const ssOut = (...addrs: string[]) => `cat <<'J'\n${addrs.map((a) => `LISTEN 0 4096 ${a} 0.0.0.0:*`).join('\n')}\nJ`

    it('the check refuses when tailscale serve already publishes 443 for something else, and is read-only', async () => {
      expect(check.label).toBe(INSTALL_STEP_KEYS.check)
      const r = await sh(COEXIST_CHECK, check.argv.slice(4), { tailscale: `[ "$1" = serve ] && ${serveJson('http://127.0.0.1:8642')}`, ss: ssOut('0.0.0.0:22') })
      expect(r.code).toBe(3)
      expect(r.stderr).toMatch(/443/)
      expect(r.calls.every((c) => /^(tailscale serve status|ss -Hltn)/.test(c))).toBe(true)
    })

    it('the check passes with no serve config, or with ours; it refuses a taken loopback port of ours', async () => {
      expect((await sh(COEXIST_CHECK, check.argv.slice(4), { tailscale: 'echo "{}"', ss: ssOut('0.0.0.0:22', '127.0.0.1:8642', '127.0.0.1:9119') })).code).toBe(0)
      expect((await sh(COEXIST_CHECK, check.argv.slice(4), { tailscale: `${serveJson('http://127.0.0.1:47803')}`, ss: ssOut('0.0.0.0:22') })).code).toBe(0)
      const taken = await sh(COEXIST_CHECK, check.argv.slice(4), { tailscale: 'echo "{}"', ss: ssOut('0.0.0.0:22', '127.0.0.1:47801') })
      expect(taken.code).toBe(3)
      expect(taken.stderr).toMatch(/47801/)
    })

    it('a node that is already up keeps its name, tailnet and flags: no tailscale up', async () => {
      const up = await sh(TAILSCALE_UP, ['anna-home'], { tailscale: '[ "$1" = status ] && printf \'{\\n  "BackendState": "Running",\\n  "Self": {}\\n}\\n\'' })
      expect(up.code).toBe(0)
      expect(up.calls).toEqual(['tailscale status --json'])
      const fresh = await sh(TAILSCALE_UP, ['anna-home'], { tailscale: '[ "$1" = status ] && echo \'{"BackendState": "NeedsLogin"}\'; exit 0' })
      expect(fresh.calls).toEqual(['tailscale status --json', 'tailscale up --auth-key=file:/dev/stdin --hostname anna-home'])
    })

    it('an installed Tailscale keeps its apt source and version', async () => {
      const r = await sh(TAILSCALE_REPO, [], { tailscale: 'exit 0', curl: 'exit 0' })
      expect(r.code).toBe(0)
      expect(r.calls.some((c) => c.startsWith('curl'))).toBe(false)
      expect(installPlan(O).map((s) => s.argv)).toContainEqual(['apt-get', 'install', '-y', '--no-upgrade', 'tailscale', 'ufw', 'zstd', 'libatomic1'])
    })

    it('an active ufw only gains the tailscale0 rule (the owner\'s policy and rules stay)', async () => {
      const r = await sh(FIREWALL, ['203.0.113.7'], { ufw: '[ "$1" = status ] && echo "Status: active"; exit 0', ss: ssOut('0.0.0.0:22', '0.0.0.0:443') })
      expect(r.code).toBe(0)
      expect(r.calls.filter((c) => c.startsWith('ufw'))).toEqual(['ufw status', 'ufw allow in on tailscale0'])
    })

    it('an inactive ufw stays off when the owner\'s services listen publicly', async () => {
      const r = await sh(FIREWALL, ['203.0.113.7'], { ufw: '[ "$1" = status ] && echo "Status: inactive"; exit 0', ss: ssOut('0.0.0.0:22', '[::]:22', '127.0.0.53%lo:53', '0.0.0.0:8644', '100.101.102.103:41641') })
      expect(r.code).toBe(0)
      expect(r.calls.filter((c) => c.startsWith('ufw'))).toEqual(['ufw status'])
    })

    it('an inactive ufw on a server with only SSH public: the spec setup', async () => {
      const r = await sh(FIREWALL, ['203.0.113.7'], { ufw: '[ "$1" = status ] && echo "Status: inactive"; exit 0', ss: ssOut('0.0.0.0:22', '[::]:22', '127.0.0.1:8642', '127.0.0.53%lo:53', '[::1]:631', '100.101.102.103:41641', '[fd7a:115c:a1e0::1]:41641') })
      expect(r.code).toBe(0)
      expect(r.calls.filter((c) => c.startsWith('ufw'))).toEqual([
        'ufw status',
        'ufw default deny incoming',
        'ufw allow in on tailscale0',
        'ufw allow from 203.0.113.7 to any port 22 proto tcp',
        'ufw --force enable'
      ])
    })
  })
})
