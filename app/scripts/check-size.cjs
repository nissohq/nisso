// Size budgets of the packaged app (fix wave I4): the DMG at most 150 MB, app.asar at most 60 MB (it held ~125 MB of
// renderer-only node_modules before scripts/asar-deps.cjs). electron-builder runs it after the artifacts
// (afterAllArtifactBuild), and this also looks whether the speech recogniser's library came along: without it dictation
// fails only after the owner's 650 MB download. The local `dir` build runs it as `node scripts/check-size.cjs release`.
const fs = require('node:fs')
const { join } = require('node:path')

const DMG_MAX = 150 * 1000 * 1000
const ASAR_MAX = 60 * 1000 * 1000
const RECOGNISER = 'node_modules/sherpa-onnx-darwin-arm64'
const RECOGNISER_FILES = ['sherpa-onnx.node', 'libsherpa-onnx-c-api.dylib', 'libonnxruntime.dylib']

/** Calls `found(path, size)` for every file in `paths` and under them, but not for what is unpacked beside an app.asar. */
function eachFile(paths, stat, found) {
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
    } else found(p, st.size)
  }
  for (const p of paths) visit(p, 0)
}

/** Over-budget files as `{ file, size, max }`: every .dmg in `paths`, and every app.asar under `paths` (dirs). */
function overBudget(paths, stat = (p) => fs.statSync(p)) {
  const out = []
  eachFile(paths, stat, (file, size) => {
    const max = file.endsWith('.dmg') ? DMG_MAX : file.endsWith('app.asar') ? ASAR_MAX : Infinity
    if (size > max) out.push({ file, size, max })
  })
  return out
}

/** The recogniser's files that are missing or empty beside an app.asar under `paths`. */
function missingRecogniser(paths) {
  const out = []
  eachFile(paths, (p) => fs.statSync(p), (asar) => {
    if (!asar.endsWith('app.asar')) return
    for (const f of RECOGNISER_FILES) {
      const file = join(`${asar}.unpacked`, RECOGNISER, f)
      if (!fs.statSync(file, { throwIfNoEntry: false })?.size) out.push(file)
    }
  })
  return out
}

function check(paths) {
  const bad = overBudget(paths)
  for (const b of bad) console.error(`Size budget: ${b.file} is ${(b.size / 1e6).toFixed(1)} MB, over ${(b.max / 1e6).toFixed(0)} MB`)
  if (bad.length) throw new Error(`size budget exceeded (${bad.length} file(s))`)
  const missing = missingRecogniser(paths)
  if (missing.length) throw new Error(`the speech recogniser's library is not in the app: ${missing.join(', ')}`)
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
