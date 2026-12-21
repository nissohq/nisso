import fs from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import * as z from 'zod'
import { LocalizedError } from '../../shared/i18n/errors'

/** A path inside the pack: relative, no `..` segment, no backslash. */
const RelPath = z
  .string()
  .min(1)
  .refine((p) => !isAbsolute(p) && !p.includes('\\') && !p.split('/').includes('..'))

const PackManifestSchema = z
  .object({
    id: z.string().regex(/^e-[0-9A-Za-z.+-]{1,60}$/),
    kind: z.enum(['core', 'memory', 'memory-local']),
    hermes: z
      .object({
        version: z.string().min(1),
        commit: z.string().min(1),
        entry: RelPath,
        /** The core venv's interpreter (numpy, PyYAML, ...): the memory-local self-test and the nisso_memory CLI run
         * on it. Older packs: none. */
        python: RelPath.optional()
      })
      .optional(),
    /** Memory providers the core pack bundles into the engine tree (`hermes-agent/plugins/memory/<name>/`). The
     * self-test checks that each declared dir is there. `llmBridge`: nisso_memory carries the built-in Hindsight's LLM
     * bridge (`__main__.py bridge`, llm_bridge.py); older cores have none and Hindsight gets a key instead.
     * `nissoJail`: the Seatbelt jail plugin of a shared bot (`hermes-agent/plugins/nisso_jail`); older cores have none.
     * `nissoProjects`: tells the bots which project they work in (`hermes-agent/plugins/nisso_projects`); older cores have none.
     * `nissoFetch`: the page reader, web_extract without a key (`hermes-agent/plugins/web/nisso_fetch`); older cores have none. */
    plugins: z
      .object({ nissoMemory: RelPath.optional(), nissoJail: RelPath.optional(), nissoProjects: RelPath.optional(), nissoFetch: RelPath.optional(), hindsight: RelPath.optional(), llmBridge: z.boolean().optional() })
      .refine((p) => p.llmBridge !== true || p.nissoMemory !== undefined)
      .optional(),
    /** memory-local: an `onnxruntime` + `tokenizers` site dir built for the core's CPython (`python`, e.g. "3.14")
     * and the e5-small int8 model dir. nisso_memory gets the pack root as NISSO_MEMORY_LOCAL_DIR. */
    local: z
      .object({ site: RelPath, model: RelPath, python: z.string().regex(/^3\.\d+$/) })
      // nisso_memory reads `<dir>/site` and `<dir>/model` (embedders.py): siblings named so.
      .refine((l) => l.site.endsWith('site') && l.model === `${l.site.slice(0, -'site'.length)}model`)
      .optional(),
    hindsight: z
      .object({
        version: z.string().min(1),
        python: RelPath,
        /** May hold `{python}` and `{port}`; pg0's state dir comes from PG0_HOME, not the argv. */
        cmd: z.array(z.string()).min(1),
        health: z.string().startsWith('/'),
        /** Models shipped in the pack (build-pack.sh): an HF hub cache (HF_HUB_CACHE), a FlashRank cache dir and a
         * tiktoken cache dir. With them Hindsight starts offline (env.ts); without them (older packs) it downloads on
         * first use. */
        models: z.object({ hfHubCache: RelPath, flashrankCache: RelPath, tiktokenCache: RelPath }).optional()
      })
      .optional(),
    /** Task 15 sets `gatewayFleetIsolated` true only after the HERMES_HOME isolation audit. */
    audit: z.object({ gatewayFleetIsolated: z.boolean() }),
    updateMechanism: z.literal('external')
  })
  .refine((m) =>
    m.kind === 'core'
      ? m.hermes !== undefined
      : m.kind === 'memory'
        ? m.hindsight !== undefined && m.plugins === undefined
        : m.local !== undefined && m.plugins === undefined
  )

/** The pack contract (`pack.json` at the pack root): the entry points live in the pack, not in app code. */
export type PackManifest = z.infer<typeof PackManifestSchema>

export function parsePackManifest(v: unknown): PackManifest {
  const r = PackManifestSchema.safeParse(v)
  if (!r.success) throw new LocalizedError('engine.packInvalid')
  return r.data
}

/** The dir nisso_memory takes as NISSO_MEMORY_LOCAL_DIR: the parent of the pack's `site` and `model`. */
export function memoryLocalDir(packDir: string, m: PackManifest): string | null {
  if (!m.local) return null
  return dirname(join(packDir, m.local.site))
}

/** The core venv's interpreter: `hermes.python`, else (older packs) `venv/bin/python3` beside the entry's `bin/`. */
export function corePython(packDir: string, m: PackManifest): string | null {
  if (!m.hermes) return null
  if (m.hermes.python) return join(packDir, m.hermes.python)
  return join(packDir, dirname(dirname(m.hermes.entry)), 'venv', 'bin', 'python3')
}

/** The LLM bridge's interpreter and script in a core pack that declares it (`plugins.llmBridge`), else null. */
export function llmBridgeEntry(packDir: string, m: PackManifest): { python: string; script: string } | null {
  const plugin = m.plugins?.nissoMemory
  const python = corePython(packDir, m)
  if (m.plugins?.llmBridge !== true || !plugin || !python) return null
  return { python, script: join(packDir, plugin, '__main__.py') }
}

/** The core venv's CPython minor version ("3.14") from its `lib/python3.X` dir, or null when it cannot be told. */
export function coreCpython(packDir: string, m: PackManifest): string | null {
  const py = corePython(packDir, m)
  if (!py) return null
  try {
    const libs = fs.readdirSync(join(dirname(dirname(py)), 'lib')).filter((n) => /^python3\.\d+$/.test(n))
    return libs.length === 1 ? libs[0].slice('python'.length) : null
  } catch {
    return null
  }
}

/** `<dir>/pack.json`, parsed; `engine.packInvalid` when missing or invalid. */
/** The core pack in `dir` has the plugin that tells the bots their project. False for anything that cannot be read. */
export function packKnowsProjects(dir: string | null): boolean {
  if (!dir) return false
  try {
    return readPackManifest(dir).plugins?.nissoProjects !== undefined
  } catch {
    return false
  }
}

export function readPackManifest(dir: string): PackManifest {
  let raw: unknown
  try {
    raw = JSON.parse(fs.readFileSync(join(dir, 'pack.json'), 'utf8'))
  } catch {
    throw new LocalizedError('engine.packInvalid')
  }
  return parsePackManifest(raw)
}
