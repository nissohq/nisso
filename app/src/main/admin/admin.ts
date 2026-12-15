import { botLabel, MAIN_BOT } from '../../shared/main-bot'
import type {
  AdminErrorCode,
  AdminProfile,
  AdminSkill,
  ArtifactSource,
  EnvKey,
  MessagingPlatform,
  PlatformUpdate,
  ProfileSoul,
  Toolset,
  McpServer,
  MemoryDetail,
  MemoryEntry,
  ModelInfo,
  ModelOptions,
  SetModelResult,
  SkillContent,
  UsageWindow
} from '../../shared/admin'
import { CLAUDE_SUBSCRIPTION_PROVIDER, adminErrorText, withDetail } from '../../shared/admin'
import { execFile } from 'node:child_process'
import { currentEngine } from '../engine/current'
import { realLaunchAgentsDir } from '../engine/paths'
import { createProfileViaCli, deleteProfileViaCli, renameProfileViaCli, type ProfileCliDeps } from '../engine/profile-cli'
import { AUTOMATIC_SOURCES, type StoredRow } from '../../shared/chat'
import { AuthRequiredError, ServerUnreachableError } from '../engine-api/auth'
import { EngineHttpError, type EngineHttp } from '../engine-api/http'
import { readSessionList, sessionListError } from '../engine-api/session-store'
import { LocalizedError, type ErrorParams } from '../../shared/i18n/errors'
import { tMain } from '../i18n'
import { ownProfiles, SHARE_PROFILE } from '../../shared/sharing'
import { assertBotNotShared } from '../share-lock'
import { assertGatewayHere, botRenamed, tellBotRenamed } from '../../core/sync/guard'

type Http = Pick<EngineHttp, 'get' | 'send'>

export type { AdminErrorCode }

/** An engine admin call that failed. `message` is `[code] ` + a translation code (⟦…⟧): IPC keeps
 * only the message, so the renderer reads the code back with `adminErrorCode` (shared/admin). */
export class AdminError extends LocalizedError {
  constructor(
    readonly code: AdminErrorCode,
    text: string,
    textParams?: ErrorParams,
    /** The server's own (often English) words, kept apart for a hover title (`adminErrorDetail`). */
    detail?: string
  ) {
    super(text, textParams)
    this.message = withDetail(`[${code}] ${this.message}`, detail)
    this.name = 'AdminError'
  }
}

const DEFAULT_PROFILE = 'default'
/** The `parse_reasoning_effort` levels a main-slot selector offers. */
const EFFORTS = ['low', 'medium', 'high']
const TRANSCRIPT_TAIL = 200

/** `multiplexed_profile_refusal` (hermes_cli/web_server_gateway.py) for a profile the host already serves. */
const ALREADY_SERVED = /already serve/i
/** `refusal_lines` (gateway_lifecycle_guards.py): "Refusing to stop the gateway: N live session(s)…". */
const LIVE_SESSION = /live session/i

/** The error code (errors.*) for an engine gateway refusal (the English original goes along as detail). */
export function gatewayRefusalCode(detail: string, verb: 'start' | 'stop'): string {
  if (/does not get a gateway of its own/i.test(detail)) return 'bots.gatewayNoOwn'
  if (/standalone|rescan/i.test(detail)) return 'bots.gatewayStandalone'
  return verb === 'start' ? 'bots.gatewayStartRefused' : 'bots.gatewayStopRefused'
}

function detailOf(body: string): string {
  try {
    const d = JSON.parse(body)?.detail
    if (typeof d === 'string') return d
  } catch {
    /* not json */
  }
  return ''
}

/** EngineHttpError -> AdminError; auth/unreachable errors pass through with their own text. */
function adminError(e: unknown, on409?: AdminError): unknown {
  if (!(e instanceof EngineHttpError)) return e
  if (e.status === 409 && on409) return on409
  if (e.status === 404) return new AdminError('notfound', 'admin.notFound')
  const d = detailOf(e.body)
  return d ? new AdminError('http', 'admin.engineHttpDetail', { status: e.status, detail: d }) : new AdminError('http', 'admin.engineHttp', { status: e.status })
}

async function wrap<T>(p: Promise<T>, on409?: AdminError): Promise<T> {
  try {
    return await p
  } catch (e) {
    throw adminError(e, on409)
  }
}

/** Memory node ids are `memory:<memory|profile>:<index>[:<12-hex sha256 fingerprint>]`
 * (agent/learning_mutations.py `_parse_memory_id`, learning_graph.py `memory_fingerprint`). Anything
 * else is a skill node: a PUT/DELETE on it would rewrite or archive the skill, so the memory calls refuse it.
 * Writes also require the fingerprint: without it the server resolves by index alone, which may now
 * point at a different entry. Reads accept the index-only form. */
const MEMORY_READ_ID = /^memory:(memory|profile):\d+(:[0-9a-f]+)?$/
const MEMORY_WRITE_ID = /^memory:(memory|profile):\d+:[0-9a-f]{6,}$/
function memoryId(id: unknown, write: boolean): string {
  const s = String(id ?? '')
  if (!(write ? MEMORY_WRITE_ID : MEMORY_READ_ID).test(s)) throw new AdminError('notfound', 'admin.invalidMemoryId')
  return s
}

/** `tools` on a server row is the config's raw filter dict `{include?, exclude?, resources?, prompts?}`
 * (tools/mcp_tool_registration.py `_make_tool_filter`): `include` (a list, or one name) is a whitelist
 * and wins over `exclude`; `include: []` registers nothing. No include and no exclude = every tool (`null`). */
function toolFilter(v: unknown): McpServer['tools'] {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null
  const f = v as Record<string, unknown>
  const names = (x: unknown): string[] | null =>
    typeof x === 'string' ? [x] : Array.isArray(x) ? x.filter((n): n is string => typeof n === 'string') : null
  const include = names(f.include)
  const exclude = names(f.exclude) ?? []
  if (include === null && exclude.length === 0) return null
  return { include, exclude }
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const strOrNull = (v: unknown): string | null => (typeof v === 'string' ? v : null)
/** `«redacted:ab12...ef34»` (the server's credential preview) -> `ab12…ef34`. */
const preview = (v: unknown): string => str(v).replace(/^«redacted:(.*)»$/, '$1').replace('...', '…')

export function createAdmin(http: Http, { storeRetrySleep }: { storeRetrySleep?: (ms: number) => Promise<void> } = {}) {
  const storeRetry = storeRetrySleep ? { sleep: storeRetrySleep } : {}
  const q = (profile?: string) => ({ profile: profile || DEFAULT_PROFILE })

  // ---- skills ----
  async function skills(profile?: string): Promise<AdminSkill[]> {
    const r = await wrap(http.get<unknown>('/api/skills', q(profile)))
    return (Array.isArray(r) ? r : []).map((s) => ({
      name: str(s?.name),
      description: str(s?.description),
      category: strOrNull(s?.category),
      enabled: s?.enabled !== false,
      locked: s?.locked === true,
      usage: typeof s?.usage === 'number' ? s.usage : 0,
      provenance: str(s?.provenance)
    }))
  }

  async function skillContent(name: string, profile?: string): Promise<SkillContent> {
    const r = await wrap(http.get<{ name?: string; content?: string; path?: string }>('/api/skills/content', { name: String(name), ...q(profile) }))
    return { name: str(r?.name) || String(name), content: str(r?.content), path: str(r?.path) }
  }

  async function setSkillEnabled(name: string, enabled: boolean, profile?: string): Promise<void> {
    await wrap(http.send('PUT', '/api/skills/toggle', { name: String(name), enabled: Boolean(enabled) }, q(profile)))
  }

  /** The real PUT has no version check, so compare the server copy with `base` (what the editor
   * loaded) first: a skill changed meanwhile (agent, curator, the user elsewhere) is not overwritten. */
  async function saveSkillContent(name: string, content: string, profile: string | undefined, base: string): Promise<void> {
    const current = await skillContent(name, profile)
    if (typeof base !== 'string' || current.content !== base) {
      throw new AdminError('conflict', 'admin.skillChanged')
    }
    await wrap(http.send('PUT', '/api/skills/content', { name: String(name), content: String(content ?? '') }, q(profile)))
  }

  // ---- mcp ----
  async function mcpServers(profile?: string): Promise<McpServer[]> {
    const r = await wrap(http.get<{ servers?: Record<string, unknown>[] }>('/api/mcp/servers', q(profile)))
    return (r?.servers ?? []).map((s) => ({
      name: str(s.name),
      transport: str(s.transport),
      url: strOrNull(s.url),
      command: strOrNull(s.command),
      enabled: s.enabled !== false,
      tools: toolFilter(s.tools),
      source: str(s.source) || 'config',
      plugin: strOrNull(s.plugin)
    }))
  }

  async function setMcpEnabled(name: string, enabled: boolean, profile?: string): Promise<void> {
    const n = String(name)
    await wrap(
      http.send('PUT', `/api/mcp/servers/${encodeURIComponent(n)}/enabled`, { enabled: Boolean(enabled) }, q(profile)),
      new AdminError('plugin', 'admin.pluginServer', { name: n })
    )
  }

  /** A whole entry with any of its fields, headers too, which `POST /api/mcp/servers` does not take. The server merges it
   * into one of that name, so look first whether there is one. */
  async function addMcpServer(name: string, config: Record<string, unknown>, profile?: string): Promise<void> {
    if (!name.trim()) throw new AdminError('http', 'admin.engineHttp', { status: 400 })
    await wrap(http.send('PUT', '/api/config', { config: { mcp_servers: { [name]: config } } }, q(profile)))
  }

  // ---- memory ----
  async function memoryEntries(profile?: string): Promise<MemoryEntry[]> {
    const r = await wrap(http.get<{ nodes?: Record<string, unknown>[] }>('/api/learning/graph', q(profile)))
    return (r?.nodes ?? [])
      .filter((n) => n.kind === 'memory')
      .map((n) => ({
        id: str(n.id),
        label: str(n.label),
        source: str(n.memorySource),
        timestamp: typeof n.timestamp === 'number' ? n.timestamp : null,
        pinned: n.pinned === true
      }))
  }

  async function memoryEntry(id: string, profile?: string): Promise<MemoryDetail> {
    const mid = memoryId(id, false)
    const r = await wrap(http.get<{ id?: string; label?: string; content?: string }>('/api/learning/node', { id: mid, ...q(profile) }))
    return { id: str(r?.id) || mid, label: str(r?.label), content: str(r?.content) }
  }

  async function saveMemory(id: string, content: string, profile?: string): Promise<void> {
    const mid = memoryId(id, true)
    await wrap(http.send('PUT', '/api/learning/node', { id: mid, content: String(content ?? '') }, q(profile)))
  }

  /** The deleted entry's id is gone; the others still resolve (by fingerprint). Reload `memoryEntries`. */
  async function deleteMemory(id: string, profile?: string): Promise<void> {
    const mid = memoryId(id, true)
    await wrap(http.send('DELETE', '/api/learning/node', { id: mid }, q(profile)))
  }

  // ---- model / profiles ----
  /** Main-slot reasoning effort (`agent.reasoning_effort`); '' when the config can't be read or has none. */
  async function mainEffort(profile?: string): Promise<string> {
    try {
      const c = await http.get<{ agent?: { reasoning_effort?: unknown } }>('/api/config', { ...q(profile), include_defaults: false })
      const e = c?.agent?.reasoning_effort
      return typeof e === 'string' && EFFORTS.includes(e.toLowerCase()) ? e.toLowerCase() : ''
    } catch (e) {
      if (e instanceof AuthRequiredError || e instanceof ServerUnreachableError) throw e
      return ''
    }
  }

  async function modelInfo(profile?: string): Promise<ModelInfo> {
    const effort = await mainEffort(profile)
    const r = await wrap(http.get<Record<string, unknown>>('/api/model/info', q(profile)))
    return {
      effort,
      model: str(r?.model),
      provider: str(r?.provider),
      effectiveContextLength: typeof r?.effective_context_length === 'number' ? r.effective_context_length : 0,
      capabilities: r?.capabilities && typeof r.capabilities === 'object' ? (r.capabilities as Record<string, unknown>) : {}
    }
  }

  /** `usage.windows`, or for a multi-account pool the first account that reports windows. */
  function usageWindows(u: unknown): UsageWindow[] {
    if (!u || typeof u !== 'object') return []
    const o = u as { windows?: unknown; accounts?: unknown }
    let raw: unknown = o.windows
    if ((!Array.isArray(raw) || raw.length === 0) && Array.isArray(o.accounts)) {
      raw = (o.accounts as { windows?: unknown }[]).find((a) => Array.isArray(a?.windows) && a.windows.length)?.windows
    }
    if (!Array.isArray(raw)) return []
    return raw
      .filter((w): w is Record<string, unknown> => !!w && typeof w === 'object' && typeof (w as any).used_percent === 'number')
      .map((w) => ({
        label: str(w.label),
        usedPercent: Math.max(0, Math.min(100, w.used_percent as number)),
        resetsAt: typeof w.resets_at === 'string' ? w.resets_at : null,
        scope: w.scope === 'model' ? 'model' : 'account'
      }))
  }

  /** `includeUnconfigured`: also the providers not set up yet (the engine lists only authenticated ones by default). */
  async function modelOptions(profile?: string, opts?: { includeUnconfigured?: boolean }): Promise<ModelOptions> {
    const query = opts?.includeUnconfigured ? { ...q(profile), include_unconfigured: true } : q(profile)
    const r = await wrap(http.get<{ model?: string; provider?: string; providers?: Record<string, unknown>[] }>('/api/model/options', query))
    return {
      model: str(r?.model),
      provider: str(r?.provider),
      providers: (r?.providers ?? []).map((p) => ({
        slug: str(p.slug),
        // The plugin's own display name is a developer's label; the app has one of its own.
        name: str(p.slug) === CLAUDE_SUBSCRIPTION_PROVIDER ? tMain('shell.usage.claude') : str(p.name) || str(p.slug),
        isCurrent: p.is_current === true,
        models: Array.isArray(p.models) ? p.models.filter((m): m is string => typeof m === 'string') : [],
        usage: usageWindows(p.usage)
      }))
    }
  }

  /** Main slot, new sessions only. An expensive model first answers `confirmRequired`. */
  async function setModel(provider: string, model: string, confirm = false, profile?: string): Promise<SetModelResult> {
    const body = { scope: 'main', provider: String(provider), model: String(model), ...(confirm ? { confirm_expensive_model: true } : {}) }
    const r = await wrap(http.send<{ ok?: boolean; confirm_required?: boolean; confirm_message?: string }>('POST', '/api/model/set', body, q(profile)))
    if (r?.confirm_required) {
      if (confirm) throw new AdminError('confirm', 'admin.confirmTwice')
      return { confirmRequired: true, message: str(r.confirm_message) || tMain('errors.admin.expensiveModel') }
    }
    if (r?.ok !== true) throw new AdminError('http', 'admin.modelSwitchFailed')
    return { ok: true }
  }

  /**
   * Main-slot reasoning effort, new sessions only. `POST /api/model/set` carries `reasoning_effort` with the
   * CURRENT provider+model (the server applies it to auxiliary slots only), so the effective write is the
   * minimal effort-only `PUT /api/config {config:{agent:{reasoning_effort}}}` (deep-merged server-side).
   */
  async function setModelEffort(effort: string, profile?: string): Promise<{ ok: true }> {
    const e = String(effort ?? '').trim().toLowerCase()
    if (!EFFORTS.includes(e)) throw new AdminError('http', 'admin.unknownEffort')
    const cur = await wrap(http.get<{ model?: string; provider?: string }>('/api/model/options', q(profile)))
    const provider = str(cur?.provider)
    const model = str(cur?.model)
    if (!provider || !model) throw new AdminError('http', 'admin.modelUnreadable')
    // A confirm_required answer (expensive current model) is irrelevant here: nothing is switched.
    await wrap(http.send('POST', '/api/model/set', { scope: 'main', provider, model, reasoning_effort: e }, q(profile)))
    await wrap(http.send('PUT', '/api/config', { config: { agent: { reasoning_effort: e } } }, q(profile)))
    return { ok: true }
  }

  /** Stage one user-picked file on the host (`POST /api/chat/file-upload`, multipart `file`); returns the host path. */
  async function uploadFile(bytes: Uint8Array | ArrayBuffer, filename: string, profile?: string): Promise<{ path: string; size: number }> {
    const name = String(filename ?? '').split(/[\\/]/).pop() || 'attachment'
    const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
    const form = new FormData()
    form.append('file', new Blob([data as Uint8Array<ArrayBuffer>]), name)
    const r = await wrap(http.send<{ ok?: boolean; path?: string; size?: number }>('POST', '/api/chat/file-upload', form, q(profile)))
    if (r?.ok !== true || typeof r.path !== 'string' || !r.path) throw new AdminError('http', 'admin.uploadFailed')
    return { path: r.path, size: typeof r.size === 'number' ? r.size : data.byteLength }
  }

  /** `GET /api/profiles` takes no profile: it lists all of them. */
  async function profiles(): Promise<AdminProfile[]> {
    const r = await wrap(http.get<{ profiles?: Record<string, unknown>[] }>('/api/profiles'))
    // A share is not one of the owner's bots. (The share service reads the disk and its own profile, not this list.)
    return ownProfiles<Record<string, unknown> & { name: string }>((r?.profiles ?? []).map((p) => ({ ...p, name: str(p.name) }))).map((p) => ({
      name: str(p.name),
      displayName: botLabel(p.is_default === true ? MAIN_BOT : str(p.name), str(p.display_name)),
      isDefault: p.is_default === true,
      model: strOrNull(p.model),
      provider: strOrNull(p.provider),
      skillCount: typeof p.skill_count === 'number' ? p.skill_count : 0,
      description: strOrNull(p.description),
      gatewayRunning: p.gateway_running === true,
      hasAlias: p.has_alias === true
    }))
  }

  // ---- bot lifecycle (round 24): create, delete, export, gateway ----
  /** Writes that address one non-default bot: the default profile is never stopped or deleted. */
  const botName = (name: unknown): string => {
    const n = typeof name === 'string' ? name.trim() : ''
    if (!n) throw new AdminError('http', 'bots.missingBot')
    if (n === DEFAULT_PROFILE) throw new AdminError('http', 'bots.defaultProtected')
    return n
  }

  /** Built-in mode runs the profile lifecycle through the pinned CLI with a home shim, never serve's API (fix wave C1:
   * serve's create/rename/delete write and delete wrappers in the user's own `~/.local/bin`). Null: external mode. */
  const cliProfiles = (): ProfileCliDeps | null => {
    const engine = currentEngine()
    if (engine.mode !== 'builtin') return null
    return {
      engine,
      launchAgentsDir: realLaunchAgentsDir(),
      processes: () =>
        new Promise((resolve, reject) =>
          execFile('/bin/ps', ['-axww', '-o', 'pid=,command='], { maxBuffer: 16 * 1024 * 1024 }, (err, stdout) =>
            err ? reject(err) : resolve(String(stdout).split('\n').filter(Boolean)))
        ),
      saveSoul: (p, c) => saveSoul(p, c),
      setModel: (provider, model, p) =>
        setModel(provider, model, true, p).then(
          () => null,
          (e: unknown) => adminErrorText(e, (k, o) => tMain(k, o)) || tMain('errors.common.unknown')
        ),
      skills: (p) => skills(p),
      setSkillEnabled: (n, on, p) => setSkillEnabled(n, on, p)
    }
  }

  /** `POST /api/profiles` (ProfileCreate). The post-create steps are best-effort on the server: their trouble is in `warnings`. */
  async function createProfile(body: Record<string, unknown>): Promise<{ name: string; path: string; modelError: string | null; warnings: string[] }> {
    const viaCli = cliProfiles()
    if (viaCli) return createProfileViaCli(viaCli, body)
    const r = await wrap(http.send<Record<string, unknown>>('POST', '/api/profiles', body))
    return {
      name: str(r?.name) || String(body?.name ?? ''),
      path: str(r?.path),
      modelError: strOrNull(r?.model_error) || null,
      warnings: Array.isArray(r?.warnings) ? r.warnings.filter((w): w is string => typeof w === 'string') : []
    }
  }

  /** `DELETE /api/profiles/{name}`; may block ~10 s. `settlement_pending`: the folder is gone, some identity links are still being settled. */
  async function deleteProfile(name: string): Promise<{ settlementPending: boolean; retryCommand: string | null }> {
    const n = botName(name)
    // A share's own profile goes with the share (the share service); a bot others were lent from stays while it has shares.
    if (!SHARE_PROFILE.test(n)) assertBotNotShared(n)
    const viaCli = cliProfiles()
    if (viaCli) return deleteProfileViaCli(viaCli, n)
    const r = await wrap(http.send<Record<string, unknown>>('DELETE', profPath(n)))
    return { settlementPending: r?.settlement_pending === true, retryCommand: strOrNull(r?.retry_command) }
  }

  /** `.tar.gz` of the profile without its keys. */
  async function exportProfile(name: string, output: string): Promise<{ archive: string }> {
    const n = botName(name)
    const r = await wrap(http.send<{ archive?: string }>('POST', profPath(n, '/export'), { output: String(output ?? '') }))
    return { archive: str(r?.archive) || String(output ?? '') }
  }

  /** 409 "already serves" = the profile is already served (by the multiplexer): not an error. Any other 409 is
   * the engine refusing the start (no host gateway, a standalone rescan…): a `refused` AdminError in Hungarian. */
  async function gatewayStart(profile: string): Promise<{ already: boolean }> {
    const n = typeof profile === 'string' ? profile.trim() : ''
    if (!n) throw new AdminError('http', 'bots.missingBot')
    try {
      await http.send('POST', '/api/gateway/start', undefined, { profile: n })
      return { already: false }
    } catch (e) {
      if (e instanceof EngineHttpError && e.status === 409) {
        const d = detailOf(e.body)
        if (ALREADY_SERVED.test(d)) return { already: true }
        throw new AdminError('refused', gatewayRefusalCode(d, 'start'), {}, d)
      }
      throw adminError(e)
    }
  }

  /** Under a multiplexer this parks the profile. 409 with live sessions (needs `interrupt`) = a `conflict`
   * AdminError; any other 409 is a refusal (`refused`). Both carry the server's text as detail only. */
  async function gatewayStop(profile: string, interrupt: boolean): Promise<void> {
    const n = botName(profile)
    try {
      await http.send('POST', '/api/gateway/stop', undefined, { profile: n, interrupt: interrupt === true })
    } catch (e) {
      if (e instanceof EngineHttpError && e.status === 409) {
        const d = detailOf(e.body)
        if (LIVE_SESSION.test(d) || !d) throw new AdminError('conflict', 'bots.liveSession', {}, d)
        throw new AdminError('refused', gatewayRefusalCode(d, 'stop'), {}, d)
      }
      throw adminError(e)
    }
  }

  /** Number of sessions (every source) of one profile. A session store that is not up yet (or stays busy) is an
   * error, never a 0: the caller shows the count as unknown. */
  async function sessionCount(profile: string): Promise<number> {
    const { value: r, state } = await wrap(
      readSessionList(() => http.get<{ total?: number } | null>('/api/sessions', { profile: profile || DEFAULT_PROFILE, limit: 1 }), null, storeRetry)
    )
    if (state !== 'ready') throw sessionListError(state)
    return typeof r?.total === 'number' ? r.total : 0
  }

  // ---- bot profile: SOUL, description, rename ----
  const profPath = (profile: string, tail = '') => `/api/profiles/${encodeURIComponent(profile || DEFAULT_PROFILE)}${tail}`
  async function soul(profile: string): Promise<ProfileSoul> {
    const r = await wrap(http.get<{ content?: string; exists?: boolean }>(profPath(profile, '/soul')))
    return { content: str(r?.content), exists: r?.exists === true }
  }
  async function saveSoul(profile: string, content: string): Promise<void> {
    await wrap(http.send('PUT', profPath(profile, '/soul'), { content: String(content ?? '') }))
  }
  async function saveDescription(profile: string, description: string): Promise<void> {
    await wrap(http.send('PUT', profPath(profile, '/description'), { description: String(description ?? '') }))
  }
  /** The default profile only gets a display name; others are renamed on disk (the server stops their gateway). */
  async function renameProfile(profile: string, newName: string): Promise<{ name: string }> {
    // A share's profile is not the owner's bot, and no bot gets a name that looks like a share's.
    if (SHARE_PROFILE.test(profile)) throw new AdminError('notfound', 'bots.noSuchBot')
    if (String(newName ?? '').trim().toLowerCase().startsWith('share-')) throw new AdminError('http', 'bots.shareName')
    assertBotNotShared(profile)
    const viaCli = profile && profile !== DEFAULT_PROFILE ? cliProfiles() : null
    if (viaCli) {
      const r = await renameProfileViaCli(viaCli, profile, String(newName ?? ''))
      tellBotRenamed(profile, r.name)
      return r
    }
    const r = await wrap(http.send<{ name?: string }>('PATCH', profPath(profile), { new_name: String(newName ?? '') }))
    const name = str(r?.name) || profile
    // The main bot only gets another shown name.
    if (profile && profile !== DEFAULT_PROFILE && name !== profile) botRenamed(profile, name)
    return { name }
  }

  // ---- toolsets ----
  async function toolsets(profile?: string): Promise<Toolset[]> {
    const r = await wrap(http.get<Record<string, unknown>[]>('/api/tools/toolsets', q(profile)))
    return (Array.isArray(r) ? r : []).map((t) => ({
      name: str(t.name),
      label: str(t.label) || str(t.name),
      description: str(t.description),
      platformLabel: str(t.platform_label),
      enabled: t.enabled === true,
      configured: t.configured === true,
      tools: Array.isArray(t.tools) ? t.tools.filter((x): x is string => typeof x === 'string') : []
    }))
  }
  async function setToolset(name: string, enabled: boolean, profile: string): Promise<void> {
    await wrap(http.send('PUT', `/api/tools/toolsets/${encodeURIComponent(name)}`, { enabled: Boolean(enabled), profile }, q(profile)))
  }

  // ---- messaging channels ----
  async function messagingPlatforms(profile?: string): Promise<MessagingPlatform[]> {
    const r = await wrap(http.get<{ platforms?: Record<string, unknown>[] }>('/api/messaging/platforms', q(profile)))
    return (r?.platforms ?? []).map((p) => ({
      id: str(p.id),
      name: str(p.name) || str(p.id),
      description: str(p.description),
      docsUrl: strOrNull(p.docs_url),
      enabled: p.enabled === true,
      configured: p.configured === true,
      gatewayRunning: p.gateway_running === true,
      state: str(p.state),
      errorMessage: strOrNull(p.error_message),
      envVars: (Array.isArray(p.env_vars) ? (p.env_vars as Record<string, unknown>[]) : []).map((v) => ({
        key: str(v.key),
        prompt: str(v.prompt) || str(v.key),
        description: str(v.description),
        help: str(v.help),
        url: strOrNull(v.url),
        required: v.required === true,
        isSet: v.is_set === true,
        isPassword: v.is_password === true,
        isList: v.is_list === true,
        value: strOrNull(v.value),
        redacted: preview(v.redacted_value),
        advanced: v.advanced === true
      }))
    }))
  }
  async function updatePlatform(id: string, update: PlatformUpdate, profile: string): Promise<void> {
    // Two machines (spec 2026-12-12 §8): never a second poller of a bot the other machine owns.
    if (update.enabled === true) assertGatewayHere(profile, String(id))
    const body: Record<string, unknown> = { profile }
    if (typeof update.enabled === 'boolean') body.enabled = update.enabled
    if (update.env && typeof update.env === 'object') body.env = Object.fromEntries(Object.entries(update.env).map(([k, v]) => [String(k), String(v ?? '')]))
    if (Array.isArray(update.clearEnv)) body.clear_env = update.clearEnv.map(String)
    await wrap(http.send('PUT', `/api/messaging/platforms/${encodeURIComponent(id)}`, body, q(profile)))
  }
  async function testPlatform(id: string, profile: string): Promise<{ ok: boolean; message: string }> {
    const r = await wrap(http.send<{ ok?: boolean; message?: string }>('POST', `/api/messaging/platforms/${encodeURIComponent(id)}/test`, {}, q(profile)))
    return { ok: r?.ok === true, message: str(r?.message) }
  }

  // ---- .env keys ----
  async function envKeys(profile?: string): Promise<EnvKey[]> {
    const r = await wrap(http.get<Record<string, Record<string, unknown>>>('/api/env', q(profile)))
    return Object.entries(r && typeof r === 'object' ? r : {})
      .filter(([, v]) => v && typeof v === 'object' && v.channel_managed !== true)
      .map(([key, v]) => ({
        key,
        isSet: v.is_set === true,
        redacted: preview(v.redacted_value),
        description: str(v.description),
        url: strOrNull(v.url),
        category: str(v.category),
        isPassword: v.is_password !== false,
        custom: v.custom === true,
        advanced: v.advanced === true,
        provider: str(v.provider_label) || str(v.provider)
      }))
  }
  async function setEnvKey(key: string, value: string, profile: string): Promise<void> {
    await wrap(http.send('PUT', '/api/env', { key: String(key), value: String(value ?? ''), profile }, q(profile)))
  }
  async function deleteEnvKey(key: string, profile: string): Promise<void> {
    await wrap(http.send('DELETE', '/api/env', { key: String(key), profile }, q(profile)))
  }

  // ---- artifacts ----
  /** The latest `limit` interactive sessions with their last 200 transcript rows (chronological). */
  async function recentArtifactsSource(limit = 10, profile?: string): Promise<ArtifactSource[]> {
    const n = Math.max(1, Math.min(100, Math.floor(Number(limit) || 10)))
    const prof = profile || DEFAULT_PROFILE
    // The engine still starting (session store not initialized): nothing to show yet.
    const { value: r, state } = await wrap(
      readSessionList(
        () =>
          http.get<{ sessions?: { id: string; title?: string | null; profile?: string | null }[] } | null>('/api/sessions', {
            profile: prof,
            order: 'recent',
            archived: 'exclude',
            limit: n,
            exclude_sources: AUTOMATIC_SOURCES.join(',')
          }),
        null,
        storeRetry
      )
    )
    if (state === 'busy') throw sessionListError(state)
    const sessions = (r?.sessions ?? []).filter((s) => s && s.id)
    const settled = await Promise.allSettled(
      sessions.map(async (s): Promise<ArtifactSource> => {
        const sp = s.profile || prof
        const m = await http.get<{ messages?: StoredRow[] }>(`/api/sessions/${encodeURIComponent(String(s.id))}/messages`, {
          profile: sp,
          order: 'latest',
          limit: TRANSCRIPT_TAIL,
          include_compacted: false,
          inline_images: false
        })
        // order=latest returns the newest page already in chronological order.
        return { session: { id: String(s.id), title: s.title ?? null, profile: sp }, rows: Array.isArray(m?.messages) ? m.messages : [] }
      })
    )
    // Auth/unreachable affect every session: surface them. A per-session HTTP error only skips that session.
    for (const x of settled) {
      if (x.status === 'rejected' && (x.reason instanceof AuthRequiredError || x.reason instanceof ServerUnreachableError)) throw x.reason
    }
    for (const x of settled) if (x.status === 'rejected' && !(x.reason instanceof EngineHttpError)) throw x.reason
    return settled.flatMap((x) => (x.status === 'fulfilled' ? [x.value] : []))
  }

  return {
    skills,
    skillContent,
    setSkillEnabled,
    saveSkillContent,
    mcpServers,
    setMcpEnabled,
    addMcpServer,
    memoryEntries,
    memoryEntry,
    saveMemory,
    deleteMemory,
    modelInfo,
    modelOptions,
    setModel,
    setModelEffort,
    uploadFile,
    profiles,
    recentArtifactsSource,
    soul,
    saveSoul,
    saveDescription,
    renameProfile,
    toolsets,
    setToolset,
    messagingPlatforms,
    updatePlatform,
    testPlatform,
    envKeys,
    setEnvKey,
    deleteEnvKey,
    createProfile,
    deleteProfile,
    exportProfile,
    gatewayStart,
    gatewayStop,
    sessionCount
  }
}

export type EngineAdmin = ReturnType<typeof createAdmin>
