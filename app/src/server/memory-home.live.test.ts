import fs from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { nodeExec } from '../core/exec'
import { memoryControl } from '../core/memhome/control'
import { memoryEnd } from '../core/memhome/end'
import { GATE_STATUS_PATH } from '../core/memhome/gate'
import { differences, memoryPg } from '../core/memhome/pg'
import { sshCarry, vpsEndOverSsh } from '../core/memhome/over-ssh'
import { startTunnel, type Tunnel } from '../core/memhome/tunnel'
import { sshTransport } from '../core/ssh/transport'
import { VPS_PORTS } from '../core/vps/units'
import { builtinLayout } from '../main/engine/paths'
import { readPackManifest } from '../main/engine/pack-manifest'
import { vpsMemoryEnd } from './memory-cli'
import { runMemoryDaemon, type MemoryDaemon, type MemoryPacks } from './memory-daemon'

// Two real machines, never in the normal run: NISSO_TRIAL is a dir with ssh/ (key, known_hosts of a throwaway Linux box
// on 127.0.0.1:47922 that runs `memory run`), core/ (a stand-in core pack), mac/ (this side's data dir, holding a
// Hindsight database); NISSO_TRIAL_PACK the Mac's memory pack.
const [T, PACK] = [process.env.NISSO_TRIAL, process.env.NISSO_TRIAL_PACK]
const P = { ...VPS_PORTS, hindsight: 48802, memoryPostgres: 48806, memoryInner: 48807, memoryBridge: 48808, peerGate: 48809, peerPostgres: 48810 } as unknown as typeof VPS_PORTS
const BANK = 'trial-default'

describe.skipIf(!T || !PACK)('the memory on two machines', () => {
  const data = join(T ?? '', 'mac')
  const ssh = sshTransport(nodeExec())
  const target = () => ({ host: '127.0.0.1', port: 47922, user: 'root', keyFile: join(T!, 'ssh/key'), knownHostsFile: join(T!, 'ssh/known_hosts') })
  const t0 = Date.now()
  const lap = (s: string): void => console.log(`${((Date.now() - t0) / 1000).toFixed(1)} s  ${s}`)
  let daemon: MemoryDaemon
  let tunnel: Tunnel
  const vps = vpsEndOverSsh({ ssh, target })
  let mac: ReturnType<typeof vpsMemoryEnd>
  const macGate = `http://127.0.0.1:${P.hindsight}`
  const vpsGate = `http://127.0.0.1:${P.peerGate}`
  const steps = new Set<string>()
  const control = () =>
    memoryControl({
      ends: { mac, vps },
      tunnel: () => tunnel.ready(),
      carry: sshCarry({ ssh, target, localDir: join(T!, 'copy') }),
      onStep: (s) => {
        steps.add(s)
        lap(`· ${s}`)
      }
    })
  const retain = async (gate: string, word: string): Promise<{ operation_id: string }> => {
    const r = await fetch(`${gate}/v1/default/banks/${BANK}/memories`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ items: [{ content: `Remember this word: ${word}` }], async: true }) })
    expect(r.status).toBe(200)
    return (await r.json()) as { operation_id: string }
  }
  const recall = async (gate: string, word: string): Promise<boolean> => {
    const r = await fetch(`${gate}/v1/default/banks/${BANK}/memories/recall`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query: `trial word ${word}` }) })
    return r.status === 200 && (await r.text()).includes(`The trial word is ${word}`)
  }
  const until = async (what: string, ok: () => Promise<boolean>, ms = 90_000): Promise<void> => {
    const end = Date.now() + ms
    while (!(await ok().catch(() => false))) {
      if (Date.now() > end) throw new Error(`not in time: ${what}`)
      await new Promise((r) => setTimeout(r, 500))
    }
    lap(what)
  }
  const status = async (gate: string) => (await (await fetch(`${gate}${GATE_STATUS_PATH}`)).json()) as { home: string; waiting: number; mode: string; epoch: number }

  beforeAll(async () => {
    const packs: MemoryPacks = { core: { dir: join(T!, 'core'), m: readPackManifest(join(T!, 'core')) }, memory: { dir: PACK!, m: readPackManifest(PACK!) as MemoryPacks['memory']['m'] } }
    daemon = await runMemoryDaemon({ dataDir: data, packs, ports: P })
    const pg = memoryPg({ pg0Dir: builtinLayout(data).hindsightPg0, exec: nodeExec() })
    // The version is the memory pack's own; the stand-in core has none inside it.
    mac = memoryEnd(pg, { ...vpsMemoryEnd(data, { ports: P }), peerPostgres: async () => P.peerPostgres, info: async () => ({ ...(await vps.info()), state: (JSON.parse(fs.existsSync(join(data, 'memory-home.json')) ? fs.readFileSync(join(data, 'memory-home.json'), 'utf8') : 'null')), databaseBytes: Number(await pg.sql('select pg_database_size(current_database())')) }) })
    tunnel = startTunnel({ ssh, target, ports: async () => ({ gate: P.hindsight, postgres: P.memoryPostgres, peerGate: P.peerGate, peerPostgres: P.peerPostgres }) })
    await until('the Mac side answers', async () => (await fetch(`${macGate}/health`)).ok, 120_000)
  }, 240_000)
  afterAll(async () => {
    tunnel?.stop()
    await daemon?.stop()
  }, 120_000)

  it('copies, answers on both, survives a cut, and moves there and back without losing a word', { timeout: 900_000 }, async () => {
    // A real memory's dump: both sides start over with it on the Mac.
    if (process.env.NISSO_TRIAL_DUMP) {
      await mac.apply(null)
      await vps.apply(null)
      await mac.dropSlot().catch(() => undefined)
      await mac.restoreFrom(process.env.NISSO_TRIAL_DUMP)
      lap('the big memory is on the Mac side')
      await until('the Mac side answers from it', async () => (await fetch(`${macGate}/health`)).ok, 120_000)
    }
    if (!(await mac.info()).state) await control().connect('mac')
    // An earlier run may have ended with the memory on the VPS.
    if ((await mac.info()).state?.home === 'vps') {
      await tunnel.ready()
      await control().moveTo('mac')
    }
    expect((await status(macGate)).home).toBe('mac')
    const tag = Date.now().toString(36)

    await retain(macGate, `PROBA-${tag}-A`)
    await until('A is worked up on the home', () => recall(macGate, `PROBA-${tag}-A`))
    await until('A is on the copy', () => recall(vpsGate, `PROBA-${tag}-A`))
    await retain(vpsGate, `PROBA-${tag}-B`)
    await until('B, said on the copy, is on the home', () => recall(macGate, `PROBA-${tag}-B`))
    await until('B is back on the copy', () => recall(vpsGate, `PROBA-${tag}-B`))

    // The connection breaks: the copy still answers and takes new things.
    tunnel.stop()
    const onVps = async (path: string, body?: unknown): Promise<string> =>
      (await ssh.run(target(), ['curl', '-s', '-m', '60', ...(body ? ['-H', 'content-type: application/json', '-d', JSON.stringify(body)] : []), `http://127.0.0.1:${VPS_PORTS.hindsight}${path}`])).stdout
    const said = await onVps(`/v1/default/banks/${BANK}/memories`, { items: [{ content: `Remember this word: PROBA-${tag}-C` }], async: true })
    expect(JSON.parse(said)).toMatchObject({ success: true })
    expect(await onVps(`/v1/default/banks/${BANK}/memories/recall`, { query: `trial word PROBA-${tag}-A` })).toContain(`PROBA-${tag}-A`)
    expect(JSON.parse(await onVps(GATE_STATUS_PATH))).toMatchObject({ waiting: 1 })
    lap('cut off: the copy answers, one write waits')
    tunnel = startTunnel({ ssh, target, ports: async () => ({ gate: P.hindsight, postgres: P.memoryPostgres, peerGate: P.peerGate, peerPostgres: P.peerPostgres }) })
    await tunnel.ready()
    await until('C arrived on the home after the cut', () => recall(macGate, `PROBA-${tag}-C`))
    await until('C is on the copy', () => recall(vpsGate, `PROBA-${tag}-C`))

    for (const [to, n] of [['vps', 'D'], ['mac', 'E']] as const) {
      // Said on both sides while the home moves.
      const words: string[] = []
      let talking = true
      const talk = (async () => {
        for (let i = 0; talking && i < 200; i++) {
          for (const [g, s] of [[macGate, 'm'], [vpsGate, 'v']] as const) {
            const w = `PROBA-${tag}-${n}${s}${i}`
            await retain(g, w)
            words.push(w)
          }
          await new Promise((r) => setTimeout(r, 1_500))
        }
      })()
      talk.catch(() => undefined)
      await control().moveTo(to)
      talking = false
      await talk
      expect((await status(macGate)).home).toBe(to)
      expect((await status(vpsGate)).home).toBe(to)
      const has = async (gate: string): Promise<boolean> => {
        for (const w of words) if (!(await recall(gate, w))) return false
        return true
      }
      await until(`moved to ${to}: all ${words.length} words on the Mac`, () => has(macGate), 240_000)
      await until(`moved to ${to}: all ${words.length} words on the VPS`, () => has(vpsGate), 120_000)
      expect((await status(macGate)).waiting + (await status(vpsGate)).waiting).toBe(0)
      const home = to === 'mac' ? mac : vps
      await until('level', async () => {
        const at = await home.position()
        await new Promise((r) => setTimeout(r, 1_500))
        return (await home.reached(at)) && differences(await mac.counts(), await vps.counts()).length === 0
      })
      const dup = await home.counts()
      expect(dup.memory_units).toBeGreaterThan(0)
    }
  })
})
