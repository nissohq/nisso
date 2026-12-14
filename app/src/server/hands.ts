import { SERVER_ENV, VPS_USER } from '../shared/legacy-names'
import fs from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { applyHands, handsProfileFile, oldHandsBots, removeHands, removeOldTerminal } from '../core/hands/profile'
import { tunnelUnit } from '../core/hands/tunnel'
import { createHandsWatch, type HandsKanban, type HandsWatch } from '../core/hands/watch'
import { clearHomebaseItem, raiseHomebaseItem } from '../core/homebase/items'
import type { Engine } from '../main/engine/types'
import type { InboxStore } from '../main/inbox/store'
import { tcpConnect } from '../main/hands/remote-login'
import { StateFile } from '../main/state-file'
import { LocalizedError } from '../shared/i18n/errors'

/** `<data>/hands.json`: where the Mac is, the tunnel's ports and the bots that use its browser. No secret (the relay path lives only in the profile). */
export const HANDS_FILE = 'hands.json'
export const DEFAULT_HANDS_KEY = `/home/${VPS_USER}/.ssh/hands`

const Forward = z.object({ local: z.number().int().min(1).max(65535), remote: z.number().int().min(1).max(65535) })
const EnableSchema = z.object({
  bots: z.array(z.string()).min(1),
  macHost: z.string(),
  macUser: z.string(),
  localCdpPort: z.number().int(),
  cdpSecretPath: z.string(),
  forwards: z.array(Forward).min(1)
})
const SetSchema = z.object({
  bots: z.array(z.string()),
  macHost: z.string(),
  macUser: z.string(),
  localCdpPort: z.number().int(),
  /** Per bot: the Mac relay's `/cdp/<secret>` of that profile. */
  cdpSecretPaths: z.record(z.string(), z.string()),
  forwards: z.array(Forward)
})
const ConfigSchema = z.object({ macHost: z.string(), macUser: z.string(), keyFile: z.string(), localCdpPort: z.number().int(), forwards: z.array(Forward), /** Absent in a file of 0.4.0. */ bots: z.array(z.string()).optional() })
export type HandsConfig = z.infer<typeof ConfigSchema>

export function readHandsConfig(dataDir: string): HandsConfig | null {
  const p = ConfigSchema.safeParse(new StateFile(join(dataDir, HANDS_FILE)).read<unknown>(null))
  return p.success ? p.data : null
}

/** The bots that use the Mac's browser. A config of 0.4.0 names none: there the bots' old SSH terminal is the mark. */
export function handsBots(dataDir: string, home: string): string[] {
  return [...new Set([...(readHandsConfig(dataDir)?.bots ?? []), ...oldHandsBots(home)])].sort()
}

type ProfileEngine = Pick<Engine, 'mode' | 'profileDir' | 'home'>
export interface HandsCliContext {
  dataDir: string
  engine: ProfileEngine
  env: NodeJS.ProcessEnv
  platform: NodeJS.Platform
  appId?: string
}

function patchProfile(ctx: HandsCliContext, bot: string, f: (yaml: string) => string): boolean {
  const file = handsProfileFile(ctx.engine, bot, { platform: ctx.platform, env: ctx.env })
  const dir = ctx.engine.profileDir(bot)
  if (!fs.existsSync(dir)) throw new LocalizedError('homebase.protectedHome')
  const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
  const after = f(before)
  if (after === before) return false
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, after, { mode: 0o600 })
  fs.renameSync(tmp, file)
  return true
}

/** `hands enable|disable|status`; the result is printed as JSON by the CLI. */
export function handsCommand(ctx: HandsCliContext, op: string, arg: string | undefined): unknown {
  switch (op) {
    case 'enable': {
      const o = EnableSchema.parse(JSON.parse(arg ?? ''))
      const keyFile = ctx.env[SERVER_ENV.HANDS_KEY] || DEFAULT_HANDS_KEY
      const bots = [...new Set([...handsBots(ctx.dataDir, ctx.engine.home()), ...o.bots])].sort()
      const cfg: HandsConfig = { macHost: o.macHost, macUser: o.macUser, keyFile, localCdpPort: o.localCdpPort, forwards: o.forwards, bots }
      // Validated up front (tunnel and profile) before any profile changes.
      const unit = tunnelUnit({ appId: ctx.appId ?? VPS_USER, user: VPS_USER, keyFile, macUser: o.macUser, macHost: o.macHost, forwards: o.forwards })
      for (const b of o.bots) handsProfileFile(ctx.engine, b, { platform: ctx.platform, env: ctx.env })
      for (const b of o.bots) patchProfile(ctx, b, (y) => applyHands(y, { macHost: o.macHost, macUser: o.macUser, keyFile, localCdpPort: o.localCdpPort, cdpSecretPath: o.cdpSecretPath }))
      new StateFile(join(ctx.dataDir, HANDS_FILE)).write(cfg, 0o600)
      return { bots: handsBots(ctx.dataDir, ctx.engine.home()), unit }
    }
    case 'set': {
      // Exactly these bots: the others lose their hands first, then each listed bot gets its own relay path.
      const o = SetSchema.parse(JSON.parse(arg ?? ''))
      const others = handsBots(ctx.dataDir, ctx.engine.home()).filter((b) => !o.bots.includes(b))
      if (others.length) handsCommand(ctx, 'disable', JSON.stringify(others))
      let unit: string | null = null
      for (const b of o.bots) {
        const path = o.cdpSecretPaths[b]
        if (!path) throw new LocalizedError('homebase.sshTarget')
        unit = (handsCommand(ctx, 'enable', JSON.stringify({ bots: [b], macHost: o.macHost, macUser: o.macUser, localCdpPort: o.localCdpPort, cdpSecretPath: path, forwards: o.forwards })) as { unit: string }).unit
      }
      if (!o.bots.length) handsCommand(ctx, 'disable', undefined)
      return { bots: handsBots(ctx.dataDir, ctx.engine.home()), unit }
    }
    case 'disable': {
      const all = handsBots(ctx.dataDir, ctx.engine.home())
      const which = arg ? z.array(z.string()).parse(JSON.parse(arg)) : all
      const done = which.filter((b) => all.includes(b))
      for (const b of done) if (fs.existsSync(ctx.engine.profileDir(b))) patchProfile(ctx, b, removeHands)
      const left = all.filter((b) => !done.includes(b))
      const file = new StateFile(join(ctx.dataDir, HANDS_FILE))
      const cfg = readHandsConfig(ctx.dataDir)
      if (left.length === 0) file.remove()
      else if (cfg) file.write({ ...cfg, bots: left }, 0o600)
      return { bots: done }
    }
    case 'status':
      return { bots: handsBots(ctx.dataDir, ctx.engine.home()), config: readHandsConfig(ctx.dataDir) }
    default:
      throw new Error(`unknown hands command: ${op}`)
  }
}

/** Server start: bots that 0.4.0 gave a terminal on the Mac keep the browser and get their own terminal back. */
export function upgradeHands(ctx: HandsCliContext): void {
  const old = oldHandsBots(ctx.engine.home())
  const cfg = readHandsConfig(ctx.dataDir)
  if (!cfg || old.length === 0) return
  try {
    new StateFile(join(ctx.dataDir, HANDS_FILE)).write({ ...cfg, bots: handsBots(ctx.dataDir, ctx.engine.home()) }, 0o600)
    for (const b of old) patchProfile(ctx, b, removeOldTerminal)
  } catch (e) {
    console.error('Hands upgrade failed:', e instanceof Error ? e.message : e)
  }
}

/** The kanban side of the watch over the home's HTTP API (`main/home.ts`). */
export function homeKanban(home: {
  boards(): Promise<{ slug: string }[]>
  board(slug: string): Promise<{ columns: { tasks: { id: string; status: string; assignee: string | null }[] }[] }>
  commentTask(board: string, id: string, text: string): Promise<void>
  updateTask(board: string, id: string, patch: { status: string }): Promise<unknown>
  resumeTask(board: string, id: string): Promise<void>
}): HandsKanban {
  return {
    async tasksFor(bots) {
      const out: { board: string; id: string; status: string }[] = []
      for (const { slug } of await home.boards()) {
        const v = await home.board(slug)
        for (const c of v.columns) for (const t of c.tasks) if (t.assignee && bots.includes(t.assignee)) out.push({ board: slug, id: t.id, status: t.status })
      }
      return out
    },
    async setBlocked(board, id, reason) {
      await home.commentTask(board, id, reason)
      await home.updateTask(board, id, { status: 'blocked' })
    },
    setReady: (board, id) => home.resumeTask(board, id)
  }
}

/**
 * The "waiting for the Mac" watch of a VPS home: only when hands are set up and at least one bot uses them.
 * The probe is the tunnel's local CDP forward (it listens only while the tunnel to the Mac is up).
 */
export function startHandsWatch(o: { dataDir: string; engine: ProfileEngine; inbox: InboxStore; kanban: HandsKanban; platform?: NodeJS.Platform }): HandsWatch | null {
  upgradeHands({ dataDir: o.dataDir, engine: o.engine, env: process.env, platform: o.platform ?? process.platform })
  const cfg = readHandsConfig(o.dataDir)
  const bots = () => handsBots(o.dataDir, o.engine.home())
  if (!cfg || bots().length === 0) return null
  const w = createHandsWatch({
    probe: () => tcpConnect('127.0.0.1', cfg.localCdpPort),
    kanban: o.kanban,
    handsBots: bots,
    inbox: { raise: () => void raiseHomebaseItem(o.inbox, 'macOffline'), clear: () => clearHomebaseItem(o.inbox, 'macOffline') },
    store: new StateFile(join(o.dataDir, 'hands-watch.json'))
  })
  w.start()
  return w
}
