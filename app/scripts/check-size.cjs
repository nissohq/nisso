// Size budgets of the packaged app (fix wave I4): the DMG at most 150 MB, app.asar at most 60 MB (it held ~125 MB of
// renderer-only node_modules before scripts/asar-deps.cjs). electron-builder runs it after the artifacts
// (afterAllArtifactBuild); the local `dir` build runs it as `node scripts/check-size.cjs release`.
const fs = require('node:fs')
const { join } = require('node:path')

const DMG_MAX = 150 * 1000 * 1000
const ASAR_MAX = 60 * 1000 * 1000

/** Over-budget files as `{ file, size, max }`: every .dmg in `paths`, and every app.asar under `paths` (dirs). */
function overBudget(paths, stat = (p) => fs.statSync(p)) {
  const out = []
  const visit = (p, depth) => {
    let st
    try {
      st = stat(p)
    } catch {
      return
    }
    if (st.isDirectory()) {
      if (depth > 6 || p.endsWith('.asar.unpacked')) return
      for (const n of fs.readdirSync(p)) visit(join(p, n), depth + 1)
    } else if (p.endsWith('.dmg') && st.size > DMG_MAX) out.push({ file: p, size: st.size, max: DMG_MAX })
    else if (p.endsWith('app.asar') && st.size > ASAR_MAX) out.push({ file: p, size: st.size, max: ASAR_MAX })
  }
  for (const p of paths) visit(p, 0)
  return out
}

function check(paths) {
  const bad = overBudget(paths)
  for (const b of bad) console.error(`Size budget: ${b.file} is ${(b.size / 1e6).toFixed(1)} MB, over ${(b.max / 1e6).toFixed(0)} MB`)
  if (bad.length) throw new Error(`size budget exceeded (${bad.length} file(s))`)
}

/** electron-builder's afterAllArtifactBuild hook. */
module.exports = async function afterAllArtifactBuild(result) {
  check([...(result?.artifactPaths ?? []), result?.outDir].filter(Boolean))
  return []
}
module.exports.overBudget = overBudget
module.exports.DMG_MAX = DMG_MAX
module.exports.ASAR_MAX = ASAR_MAX

if (require.main === module) {
  try {
    check(process.argv.slice(2))
    console.log('Size budget OK')
  } catch (e) {
    console.error(e.message)
    process.exitCode = 1
  }
}
