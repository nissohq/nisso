// The coexistence TEST build's engine overrides (src/main/engine/test-build.ts), never in a normal build.
//
//   node scripts/engine/test-build.mjs --kit /Users/Shared/nisse-kit --pubkey <DEV pub pem> --out <json> [--auto core,memory,memory-local]
//
// core, memory and memory-local are pinned from the kit dir's pack files (id from pack.json, sha256 and size from the
// file itself) at file:// urls.
//
// writes the config; `ENGINE_TEST_BUILD=<json> pnpm build` then inlines it (electron.vite.config.ts defines
// __ENGINE_TEST_BUILD__ from engineTestBuildFromEnv, which is `null` without the env var). electron-builder refuses a
// signed or release build with ENGINE_TEST_BUILD set (electron-builder.config.cjs).
import fs from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { PACK_KINDS, packIdOf, packRefFromDir } from './pack-ref.mjs'

export const ENV_VAR = 'ENGINE_TEST_BUILD'
/** Kept equal to scripts/release/test-build-scan.cjs's TEST_BUILD_MARKER (a test checks it). */
export const TEST_BUILD_MARKER = 'ENGINE-TEST-BUILD:DO-NOT-SHIP'
const KINDS = PACK_KINDS

/** The define value: the parsed config file named by ENGINE_TEST_BUILD, or null when it is unset (every normal build). */
export function engineTestBuildFromEnv(env = process.env, readFile = (f) => fs.readFileSync(f, 'utf8')) {
  const file = env[ENV_VAR]
  if (!file) return null
  const c = JSON.parse(readFile(file))
  if (typeof c.publicKey !== 'string' || !c.publicKey.includes('BEGIN PUBLIC KEY')) throw new Error(`${ENV_VAR}: publicKey missing`)
  if (!c.packs?.core) throw new Error(`${ENV_VAR}: packs.core missing`)
  if (!Array.isArray(c.autoInstall) || c.autoInstall.some((k) => !KINDS.includes(k))) throw new Error(`${ENV_VAR}: bad autoInstall`)
  const packs = { core: c.packs.core, memory: c.packs.memory ?? null, 'memory-local': c.packs['memory-local'] ?? null }
  for (const [kind, ref] of Object.entries(packs)) {
    if (ref === null) continue
    if (typeof ref.id !== 'string' || !/^e-[0-9A-Za-z.+-]{1,60}$/.test(ref.id)) throw new Error(`${ENV_VAR}: packs.${kind}.id invalid`)
    if (!/^(file:|https:)/.test(String(ref.url))) throw new Error(`${ENV_VAR}: packs.${kind}.url must be file: or https:`)
    try {
      new URL(ref.url)
    } catch {
      throw new Error(`${ENV_VAR}: packs.${kind}.url invalid`)
    }
    if (!/^[0-9a-f]{64}$/.test(String(ref.sha256))) throw new Error(`${ENV_VAR}: packs.${kind}.sha256 invalid`)
    if (!Number.isInteger(ref.size) || ref.size <= 0) throw new Error(`${ENV_VAR}: packs.${kind}.size invalid`)
  }
  // The marker lets the release guard (scripts/release/test-build-scan.cjs) find these overrides in a built bundle.
  // The VPS packs of the kit (checked by lock.ts when they are used).
  return { marker: TEST_BUILD_MARKER, publicKey: c.publicKey, packs, autoInstall: c.autoInstall, ...(c.server ? { server: c.server } : {}), ...(c.serverMemory ? { serverMemory: c.serverMemory } : {}) }
}

/** A pack ref from the kit: `engine-darwin-arm64-<kind>.tar.xz` at its file:// url, sha256 and size from the file (a
 * `.sha256` sidecar must agree), the id from its pack.json. */
export function packRef(kit, kind, packId = packIdOf) {
  return packRefFromDir(kit, kind, (f) => pathToFileURL(f).href, packId)
}

function main(argv) {
  const arg = (k) => {
    const i = argv.indexOf(k)
    return i >= 0 ? argv[i + 1] : undefined
  }
  const kit = arg('--kit')
  const pub = arg('--pubkey')
  const out = arg('--out')
  if (!kit || !pub || !out) {
    console.error('usage: test-build.mjs --kit <dir> --pubkey <pem> --out <json> [--auto core,memory,memory-local]')
    return 2
  }
  const core = packRef(resolve(kit), 'core')
  if (!core) throw new Error(`no core pack in ${kit}`)
  const config = {
    publicKey: fs.readFileSync(pub, 'utf8'),
    packs: { core, memory: packRef(resolve(kit), 'memory'), 'memory-local': packRef(resolve(kit), 'memory-local') },
    autoInstall: (arg('--auto') ?? 'core').split(',').filter(Boolean)
  }
  fs.writeFileSync(out, `${JSON.stringify(config, null, 2)}\n`)
  console.log(`wrote ${out}: ${PACK_KINDS.map((k) => `${k} ${config.packs[k]?.id ?? '-'}`).join(', ')}`)
  return 0
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exit(main(process.argv.slice(2)))
